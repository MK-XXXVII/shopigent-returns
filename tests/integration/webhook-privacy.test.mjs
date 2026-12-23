import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaClient } from "@prisma/client";

// Private Unix socket, one connection. Proves transaction semantics, not multi-client contention.
const origin = "https://returns.example.invalid";
const shop = "fixture.myshopify.com";
const folder = mkdtempSync(join(tmpdir(), "returns-"));
const db = new PGlite();
const server = new PGLiteSocketServer({ db, path: join(folder, ".s.PGSQL.5432"), maxConnections: 1 });
const prisma = new PrismaClient({
  datasourceUrl: `postgresql://postgres@localhost:5432/postgres?host=${encodeURIComponent(folder)}&connection_limit=1&sslmode=disable`,
});
const other = "other.myshopify.com";
const email = "buyer@example.invalid";
const key = randomBytes(32).toString("hex");
let action;
before(async () => {
  const migrations = new URL("../../prisma/migrations/", import.meta.url);
  for (const dir of readdirSync(migrations).filter((name) => /^\d+_/.test(name)).sort()) {
    await db.exec(readFileSync(new URL(`${dir}/migration.sql`, migrations), "utf8"));
  }
  await server.start();
  process.env.NODE_ENV = "test";
  process.env.SHOPIFY_API_SECRET = key;
  process.env.SHOPIFY_API_KEY = randomBytes(16).toString("hex");
  process.env.SHOPIFY_APP_URL = origin;
  globalThis.__prisma = prisma;
  globalThis.fetch = async () => { throw new Error("External calls disabled"); };
  ({ action } = await import("../../app/routes/api.webhooks.ts"));
});

after(async () => {
  await prisma.$disconnect();
  await server.stop();
  await db.close();
  rmSync(folder, { recursive: true, force: true });
});

function deliver(topic, payload, options = {}) {
  const body = JSON.stringify(payload);
  const headers = {
    "Content-Type": "application/json",
    "X-Shopify-Topic": topic,
    "X-Shopify-Shop-Domain": options.shop ?? shop,
    "X-Shopify-API-Version": "2026-07",
    "X-Shopify-Webhook-Id": randomUUID(),
    "X-Shopify-Event-Id": options.event ?? randomUUID(),
    "X-Shopify-Triggered-At": options.at ?? new Date().toISOString(),
    "X-Shopify-Hmac-Sha256": createHmac("sha256", options.invalid ? randomBytes(32) : key).update(body).digest("base64"),
  };
  const request = new Request(`${origin}/api/webhooks`, { method: "POST", body, headers });
  return action({ request });
}

const contact = { shop_id: 1, shop_domain: shop, customer: { email } };

test("invalid signature is rejected without echoing payload or error details", async () => {
  const result = await deliver("customers/redact", contact, { invalid: true });
  assert.equal(result.status, 401);
  assert.equal(await result.text(), "");
});

test("authenticated fulfillment is not a request for a return", async () => {
  const result = await deliver("orders/fulfilled", { id: 501, email });
  assert.equal(result.status, 200);
  assert.equal(await prisma.returnRequest.count(), 0);
});

test("Shopify event redelivery creates one tenant-scoped status decision", async () => {
  const event = randomUUID();
  const data = { orderId: "201", shopifyReturnId: "gid://shopify/Return/17", items: [] };
  const first = await prisma.returnRequest.create({ data: { ...data, shop } });
  const second = await prisma.returnRequest.create({ data: { ...data, shop: other } });
  const payload = { id: 17, status: "OPEN", order_id: 201 };
  for (const response of await Promise.all([deliver("returns/update", payload, { event }), deliver("returns/update", payload, { event })])) {
    assert.equal(response.status, 200);
  }
  assert.equal(await prisma.decisionLog.count({ where: { returnId: first.id } }), 1);
  assert.equal(await prisma.decisionLog.count({ where: { returnId: second.id } }), 0);
  assert.equal((await deliver("returns/update", payload, { event, shop: other })).status, 200);
  assert.equal(await prisma.decisionLog.count({ where: { returnId: second.id } }), 1);
});

test("a failed transaction releases its receipt so Shopify can retry", async () => {
  const event = randomUUID();
  const row = await prisma.returnRequest.create({ data: { shop, orderId: "202", shopifyReturnId: "gid://shopify/Return/18" } });
  const payload = { id: "gid://shopify/Return/18", status: "OPEN" };
  await db.exec(`ALTER TABLE "DecisionLog" ADD CONSTRAINT fixture_failure CHECK (false) NOT VALID`);
  try {
    const failed = await deliver("returns/update", payload, { event });
    assert.equal(failed.status, 503);
    assert.equal(await failed.text(), "");
    assert.equal((await prisma.returnRequest.findUniqueOrThrow({ where: { id: row.id } })).status, "PENDING");
  } finally { await db.exec(`ALTER TABLE "DecisionLog" DROP CONSTRAINT fixture_failure`); }
  assert.equal((await deliver("returns/update", payload, { event })).status, 200);
  assert.equal(await prisma.decisionLog.count({ where: { returnId: row.id } }), 1);
});

const credentials = async (tenant, address) => {
  const contactHash = createHmac("sha256", key).update(JSON.stringify(["returns/v1", "contact", tenant, address])).digest("hex");
  const data = { shop: tenant, expiresAt: new Date(Date.now() + 60_000) };
  await prisma.portalSession.create({ data: { ...data, tokenHash: randomUUID(), contactHash } });
  await prisma.portalChallenge.create({ data: { ...data, id: randomUUID(), contactHash } });
  await prisma.otpCode.create({ data: { ...data, email: address.toUpperCase(), code: randomUUID() } });
};

const access = { ...contact, data_request: { id: 401 }, orders_requested: [301] };
test("access request is queued once, without raw customer data; export is private and scoped", async () => {
  for (const tenant of [shop, other]) {
    await credentials(tenant, email);
    await prisma.returnRequest.create({ data: {
      shop: tenant, orderId: "gid://shopify/Order/301", customerEmail: email.toUpperCase(),
      customerName: tenant === shop ? "Fixture" : "Foreign", labels: ["private-label"],
      items: [{ title: "Tea", quantity: 1, internal: "private-item" }],
      decisionLogs: { create: { actor: "system", action: "review" } },
      fraudSignals: { create: { score: 0.1, signal: "test" } },
    } });
  }
  await prisma.returnRequest.create({ data: { shop, orderId: "302", customerEmail: "unrelated@example.invalid" } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await deliver("customers/data_request", access);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
  }
  const tasks = await prisma.privacyRequest.findMany();
  assert.equal(tasks.length, 1);
  assert.doesNotMatch(JSON.stringify(tasks), /example.invalid|Fixture/);
  const { exportRequest } = await import("../../scripts/privacy-export.mjs");
  const file = join(folder, "output.json");
  await assert.rejects(exportRequest(prisma, other, "401", file));
  await exportRequest(prisma, shop, "401", file);
  await assert.rejects(exportRequest(prisma, shop, "401", file), { code: "EEXIST" });
  const json = readFileSync(file, "utf8");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(json, /Fixture/);
  assert.match(json, /Tea/);
  assert.doesNotMatch(json, /Foreign|unrelated|private-|tokenHash|contactHash|codeHash/);
});

test("redaction validates tenant and subject, deletes dependents and revokes only matching credentials", async () => {
  const row = await prisma.returnRequest.findFirstOrThrow({ where: { shop, orderId: "gid://shopify/Order/301" } });
  const selected = await prisma.returnRequest.create({ data: { shop, orderId: "303" } });
  await credentials(shop, "unrelated@example.invalid");
  assert.equal((await deliver("customers/redact", contact, { shop: other })).status, 400);
  assert.equal((await deliver("customers/redact", { ...contact, customer: {} })).status, 400);
  assert.equal((await deliver("shop/redact", contact)).status, 400);
  assert.equal((await deliver("customers/redact", contact, { invalid: true })).status, 401);
  assert.ok(await prisma.returnRequest.findUnique({ where: { id: row.id } }));
  assert.equal((await deliver("customers/redact", { ...contact, orders_to_redact: [303] })).status, 200);
  assert.equal(await prisma.returnRequest.count({ where: { id: { in: [row.id, selected.id] } } }), 0);
  assert.equal(await prisma.returnRequest.count({ where: { shop, orderId: "302" } }), 1);
  assert.equal(await prisma.returnRequest.count({ where: { shop: other, orderId: row.orderId } }), 1);
  for (const table of [prisma.decisionLog, prisma.fraudSignal]) assert.equal(await table.count({ where: { returnId: row.id } }), 0);
  for (const table of [prisma.portalSession, prisma.portalChallenge, prisma.otpCode]) {
    for (const tenant of [shop, other]) assert.equal(await table.count({ where: { shop: tenant } }), 1);
  }
  assert.equal(await prisma.privacyRequest.count(), 0);
});

const tenantData = { shop_domain: shop, shop_id: 1 };
const uninstall = { myshopify_domain: shop, id: 1 };
test("uninstall revokes access immediately, stale events do not wipe a reinstall", async () => {
  const at = new Date(Date.now() - 10_000).toISOString();
  await prisma.shop.create({ data: { id: shop, shop, installedAt: new Date(0), mcpApiKeyHash: randomUUID() } });
  await prisma.session.create({ data: { shop, state: "" } });
  await prisma.policy.create({ data: { shop, name: "Fixture" } });
  assert.equal((await deliver("app/uninstalled", uninstall, { at })).status, 200);
  const tenant = await prisma.shop.findUniqueOrThrow({ where: { shop } });
  assert.ok(tenant.uninstalledAt);
  assert.equal(tenant.mcpApiKeyHash, null);
  for (const table of [prisma.session, prisma.portalSession, prisma.portalChallenge, prisma.otpCode]) {
    assert.equal(await table.count({ where: { shop } }), 0);
  }
  const session = await prisma.session.create({ data: { shop, state: "" } });
  const { recordReinstall } = await import("../../app/lib/privacy.server.ts");
  await recordReinstall(prisma, shop, session.id);
  assert.equal((await deliver("app/uninstalled", uninstall, { at })).status, 200);
  assert.equal((await deliver("shop/redact", tenantData, { at })).status, 200);
  assert.equal((await prisma.shop.findUniqueOrThrow({ where: { shop } })).uninstalledAt, null);
  assert.equal(await prisma.session.count({ where: { shop } }), 1);
  assert.equal(await prisma.policy.count({ where: { shop } }), 1);
});

test("subscription events reconcile by subscription and time, never default to active", async () => {
  const send = (status, seconds, id = 1) => deliver("app_subscriptions/update", { app_subscription: {
    name: "Growth", status, admin_graphql_api_id: `gid://shopify/AppSubscription/${id}`,
    updated_at: new Date(Date.now() + seconds * 1000).toISOString(),
  } });
  const state = async () => (await prisma.shop.findUniqueOrThrow({ where: { shop } })).planStatus;
  assert.equal((await send("ACTIVE", 10)).status, 200);
  assert.equal(await state(), "active");
  await send("CANCELLED", 11, 2);
  await send("CANCELLED", 5);
  assert.equal(await state(), "active");
  await send("CANCELLED", 12);
  await send("UNKNOWN", 13);
  assert.equal(await state(), "cancelled");
});

test("shop redaction removes all tenant state, including receipts, and can be repeated", async () => {
  assert.equal((await deliver("app/uninstalled", uninstall)).status, 200);
  assert.equal((await deliver("customers/data_request", access)).status, 200);
  await prisma.portalUsage.create({ data: { shop, submittedAt: new Date(), units: 3 } });
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await deliver("shop/redact", tenantData)).status, 200);
  for (const table of [prisma.shop, prisma.policy, prisma.session, prisma.privacyRequest, prisma.webhookReceipt,
    prisma.portalChallenge, prisma.portalSession, prisma.otpCode, prisma.portalUsage, prisma.returnRequest]) {
    assert.equal(await table.count({ where: { shop } }), 0);
  }
  assert.ok(await prisma.returnRequest.count({ where: { shop: other } }));
});

test("Shopify 2026-07 return deltas flag linked records without inferring approval or payment", async () => {
  const tenant = "delta.myshopify.com";
  const gid = "gid://shopify/Return/123134564567890";
  const row = await prisma.returnRequest.create({ data: { shop: tenant, orderId: "77", shopifyReturnId: gid } });
  const payload = { admin_graphql_api_id: gid, return_line_items: { removals: [{ delta: 2 }] }, restocking_fees: { updates: [] } };
  const response = await deliver("returns/update", payload, { shop: tenant });
  assert.equal(response.status, 200);
  const updated = await prisma.returnRequest.findUniqueOrThrow({ where: { id: row.id }, include: { decisionLogs: true } });
  assert.equal(updated.status, "PENDING");
  assert.equal(updated.decisionLogs[0].action, "sync_required");
});

test("numeric identifiers beyond JS safe integer range keep exact identity", async () => {
  const tenant = "large.myshopify.com";
  const orderId = "706405506930370085";
  await prisma.returnRequest.create({ data: { shop: tenant, orderId } });
  const payload = { shop_id: 1, shop_domain: tenant, customer: { id: 501 }, orders_to_redact: [JSON.rawJSON(orderId)] };
  assert.equal((await deliver("customers/redact", payload, { shop: tenant })).status, 200);
  assert.equal(await prisma.returnRequest.count({ where: { shop: tenant } }), 0);
});

test("access payload cannot be interpreted as a deletion or match a different address", async () => {
  const tenant = "private.myshopify.com";
  const data = { shop: tenant, orderId: "81", customerEmail: "a_b@example.invalid" };
  await prisma.returnRequest.create({ data });
  await prisma.returnRequest.create({ data: { ...data, orderId: "82", customerEmail: "axb@example.invalid" } });
  const payload = { shop_id: 1, shop_domain: tenant, customer: { email: data.customerEmail } };
  assert.equal((await deliver("customers/redact", { ...payload, data_request: { id: 27 } }, { shop: tenant })).status, 400);
  assert.equal((await deliver("customers/redact", payload, { shop: tenant })).status, 200);
  assert.equal(await prisma.returnRequest.count({ where: { shop: tenant } }), 1);
});

test("no status change without identity or payment evidence, and no refund downgrade", async () => {
  const tenant = "returns.myshopify.com";
  const where = { shop: tenant, orderId: "901" };
  await prisma.returnRequest.create({ data: { ...where, shopifyReturnId: "999" } });
  const status = async () => (await prisma.returnRequest.findFirstOrThrow({ where })).status;
  const send = async (payload) => assert.equal((await deliver("returns/update", payload, { shop: tenant })).status, 200);
  await send({ id: 999, status: "COMPLETED" });
  assert.notEqual(await status(), "REFUNDED");
  await send({ status: "OPEN", order_id: 901 });
  assert.notEqual(await status(), "APPROVED");
  await send({ id: 999, status: "REFUNDED", refund: { id: 3 } });
  await send({ id: 999, status: "CLOSED" });
  assert.equal(await status(), "REFUNDED");
});
