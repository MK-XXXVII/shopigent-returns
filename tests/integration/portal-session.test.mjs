import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaClient } from "@prisma/client";

// Private Unix socket, one connection. Proves transaction semantics, not multi-client contention.
const origin = "https://returns.example.invalid";
const shop = "fixture.myshopify.com";
const relay = "https://relay.example.invalid";
const folder = mkdtempSync(join(tmpdir(), "returns-"));
const db = new PGlite();
const server = new PGLiteSocketServer({ db, path: join(folder, ".s.PGSQL.5432"), maxConnections: 1 });
const prisma = new PrismaClient({
  datasourceUrl: `postgresql://postgres@localhost:5432/postgres?host=${encodeURIComponent(folder)}&connection_limit=1&sslmode=disable`,
});
let action;
const deliveries = [];
let relayOk = true;
let lookups = 0;
let lookupOk = true;

before(async () => {
  const migrations = new URL("../../prisma/migrations/", import.meta.url);
  for (const dir of readdirSync(migrations).filter((name) => /^\d+_/.test(name)).sort()) {
    await db.exec(readFileSync(new URL(`${dir}/migration.sql`, migrations), "utf8"));
  }
  await server.start();
  process.env.NODE_ENV = "test";
  process.env.SHOPIFY_API_SECRET = randomBytes(32).toString("hex");
  process.env.SHOPIFY_APP_URL = origin;
  process.env.MAIL_RELAY_URL = relay;
  process.env.MAIL_RELAY_KEY = randomBytes(32).toString("hex");
  globalThis.__prisma = prisma;
  await prisma.session.create({ data: { shop, state: "fixture", accessToken: "fixture" } });
  globalThis.fetch = async (input, options) => {
    if (input === relay) {
      const mail = JSON.parse(options.body);
      deliveries.push(mail.text.match(/\b\d{6}\b/)?.[0]);
      return new Response(null, { status: relayOk ? 200 : 503 });
    }
    const url = new URL(input);
    assert.equal(url.host, shop);
    assert.ok(url.pathname.endsWith("/orders.json"));
    lookups++;
    if (!lookupOk) return new Response(null, { status: 503 });
    return Response.json({ orders: [{
      id: 101, name: "#101", email: url.searchParams.get("email"),
      line_items: [{ id: 11, variant_id: 21, title: "Sample", quantity: 1, current_quantity: 1, price: "7.25" }],
    }] });
  };
  ({ action } = await import("../../app/routes/return.tsx"));
});

after(async () => {
  await prisma.$disconnect();
  await server.stop();
  await db.close();
  rmSync(folder, { recursive: true, force: true });
});

async function post(email, fields, cookie = "") {
  const body = new URLSearchParams({ shop, email, ...fields });
  const request = new Request(`${origin}/return?shop=${shop}`, { method: "POST", body, headers: { origin, cookie } });
  const response = await action({ request });
  assert.match(response.headers.get("cache-control"), /no-store/);
  return response;
}

const send = (email) => post(email, { _action: "request_otp" });
async function issue(email) {
  const response = await send(email);
  assert.equal(response.status, 200);
  const body = await response.json();
  const code = deliveries.at(-1);
  assert.ok(/^\d{6}$/.test(code));
  assert.deepEqual(Object.keys(body).sort(), ["challengeId", "email", "otpSent"]);
  const row = await prisma.portalChallenge.findUniqueOrThrow({ where: { id: body.challengeId } });
  assert.ok(row.delivered && row.codeHash?.length === 64 && row.contactHash.length === 64);
  assert.ok(!JSON.stringify(row).includes(email));
  return { _action: "verify_otp", challengeId: row.id, code };
}
const selection = { _action: "submit_return", reason: "other", selectedItemIds: "101:11", "returnQty:101:11": "1" };

test("one code creates one scoped session; one committed submission consumes it", async () => {
  const email = "buyer@example.invalid";
  const fields = await issue(email);
  const responses = await Promise.all([post(email, fields), post(email, fields)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 401]);
  assert.equal(lookups, 1);
  const ok = responses.find((r) => r.ok);
  const header = ok.headers.get("set-cookie");
  for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=900"]) assert.ok(header.includes(flag));
  assert.ok(!header.includes("Domain="));
  const cookie = header.split(";")[0];
  assert.ok(cookie.startsWith("__Host-"));
  assert.ok(!(await ok.text()).includes(cookie.split("=")[1]));
  assert.equal(await prisma.portalSession.count(), 1);
  assert.equal((await post("other@example.invalid", selection, cookie)).status, 401);
  assert.equal(lookups, 1);
  const submitted = await post(email, selection, cookie);
  assert.equal(submitted.status, 200);
  assert.ok(submitted.headers.get("set-cookie").includes("Max-Age=0"));
  assert.equal(await prisma.portalSession.count(), 0);
  assert.equal((await post(email, selection, cookie)).status, 401);
  assert.equal(await prisma.returnRequest.count(), 1);
});

test("five incorrect codes lock the challenge even for the correct code", async () => {
  const email = "limit@example.invalid";
  const fields = await issue(email);
  const wrong = String((Number(fields.code) + 1) % 1_000_000).padStart(6, "0");
  for (let i = 0; i < 5; i++) assert.equal((await post(email, { ...fields, code: wrong })).status, 401);
  assert.equal((await post(email, fields)).status, 401);
  const row = await prisma.portalChallenge.findUniqueOrThrow({ where: { id: fields.challengeId } });
  assert.equal(row.attempts, 5);
  assert.ok(row.codeHash === null);
});

test("resend cooldown, replacement and expiry are enforced in the database", async () => {
  const email = "expiry@example.invalid";
  const old = await issue(email);
  const count = deliveries.length;
  assert.equal((await send(email)).status, 429);
  assert.equal(deliveries.length, count);
  await prisma.portalChallenge.update({ where: { id: old.challengeId }, data: { createdAt: new Date(Date.now() - 70_000) } });
  const latest = await issue(email);
  assert.equal((await post(email, old)).status, 401);
  await prisma.portalChallenge.update({ where: { id: latest.challengeId }, data: { expiresAt: new Date(0) } });
  assert.equal((await post(email, latest)).status, 401);
});

test("a failed delivery never leaves a usable challenge", async (t) => {
  t.mock.method(console, "error", () => {});
  relayOk = false;
  const email = "delivery@example.invalid";
  const before = await prisma.portalChallenge.count({ where: { delivered: false } });
  try { assert.equal((await send(email)).status, 503); } finally { relayOk = true; }
  assert.equal(await prisma.portalChallenge.count({ where: { delivered: false, codeHash: null } }), before + 1);
  assert.equal(await prisma.otpCode.count(), 0);
});

test("an order service outage does not require a second code", async (t) => {
  t.mock.method(console, "error", () => {});
  const email = "retry@example.invalid";
  const retry = { _action: "retry_orders" };
  assert.equal((await post(email, retry)).status, 401);
  const challenge = await issue(email);
  let response;
  lookupOk = false;
  try { response = await post(email, challenge); } finally { lookupOk = true; }
  assert.equal(response.status, 503);
  assert.equal((await response.json()).retryOrders, true);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const result = await post(email, retry, cookie);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).orders.length, 1);
  assert.equal((await post(email, challenge)).status, 401);
});

test("the send window still applies after waiting out the cooldown", async () => {
  const email = "quota@example.invalid";
  for (let i = 0; i < 3; i++) {
    const fields = await issue(email);
    await prisma.portalChallenge.update({ where: { id: fields.challengeId }, data: { createdAt: new Date(Date.now() - 90_000) } });
  }
  assert.equal((await send(email)).status, 429);
});

test("an insert failure rolls back the session claim", async (t) => {
  t.mock.method(console, "error", () => {});
  const email = "rollback@example.invalid";
  const response = await post(email, await issue(email));
  const cookie = response.headers.get("set-cookie").split(";")[0];
  await prisma.returnRequest.deleteMany();
  const metered = await prisma.portalUsage.count();
  await db.exec(`ALTER TABLE "ReturnRequest" ADD CONSTRAINT fixture_failure CHECK ("orderId" <> '101')`);
  try { assert.equal((await post(email, selection, cookie)).status, 503); }
  finally { await db.exec(`ALTER TABLE "ReturnRequest" DROP CONSTRAINT fixture_failure`); }
  assert.equal(await prisma.returnRequest.count(), 0);
  assert.equal(await prisma.portalUsage.count(), metered);
  assert.equal((await post(email, selection, cookie)).status, 200);
  assert.equal(await prisma.portalUsage.count(), metered + 1);
  assert.equal((await post(email, selection, cookie)).status, 401);
});

test("verified portal shows only the ordered variants with one bounded catalog lookup", async t => {
  const email = "display@example.invalid";
  const fields = await issue(email);
  const photo = "https://cdn.shopify.com/s/files/item.jpg";
  const queries = [];
  const lines = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, variant_id: 21 + i, title: "Sample", quantity: 2,
    sku: "private-sku", variant_title: "Olive / M", price: "7.25" }));
  const foreign = { id: 33, name: "#33", email: "elsewhere@example.invalid", line_items: [{ ...lines[0], variant_id: 9999 }] };
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (new URL(input).pathname.endsWith("/orders.json")) return Response.json({ orders: [foreign, { id: 101, name: "#101", email, line_items: lines }] });
    const { query, variables } = JSON.parse(init.body);
    if (!query.includes("PreventionCatalog")) return new Response(null, { status: 503 });
    queries.push(variables.ids);
    const nodes = [photo, "https://example.invalid/track"].map((url, i) => ({ id: variables.ids[i], displayName: "Renamed",
      media: { nodes: [{ preview: { image: { url } } }] } }));
    return Response.json({ data: { shop: { myshopifyDomain: queries.length === 1 ? shop : "another.myshopify.com" }, nodes } });
  });
  const response = await post(email, fields);
  const data = (await response.json()).orders;
  assert.equal(data[0].items[0].image, photo);
  assert.equal(data[0].items[1].image, null);
  assert.equal(data[0].items[0].title, "Sample");
  assert.equal(data[0].items[0].variant, "Olive / M");
  assert.equal(data[0].items.length, 60);
  assert.equal(queries.length, 1);
  assert.equal(queries[0].length, 50);
  assert.ok(!queries[0].includes("gid://shopify/ProductVariant/9999"));
  assert.doesNotMatch(JSON.stringify(data), /private-sku|gid:|example.invalid|Renamed/);
  const retry = await post(email, { _action: "retry_orders" }, response.headers.get("set-cookie").split(";")[0]);
  assert.equal((await retry.json()).orders[0].items[0].image, null);
});

test("an expired session cannot load orders or submit", async () => {
  const email = "expired@example.invalid";
  const verified = await post(email, await issue(email));
  const cookie = verified.headers.get("set-cookie").split(";")[0];
  await prisma.portalSession.updateMany({ data: { expiresAt: new Date(0) } });
  const before = lookups;
  assert.equal((await post(email, { _action: "retry_orders" }, cookie)).status, 401);
  assert.equal((await post(email, selection, cookie)).status, 401);
  assert.equal(lookups, before);
});

test("the contact hourly quota counts all attempts, not just active challenges", async () => {
  const email = "hour@example.invalid";
  for (let i = 0; i < 5; i++) {
    const fields = await issue(email);
    await prisma.portalChallenge.update({ where: { id: fields.challengeId }, data: { createdAt: new Date(Date.now() - 15 * 60_000) } });
  }
  assert.equal((await send(email)).status, 429);
});

test("portal limit shows a store contact fallback, preserves the session and does not create an order", async () => {
  const email = "contact@example.invalid";
  const response = await post(email, await issue(email));
  const cookie = response.headers.get("set-cookie").split(";")[0];
  await prisma.returnRequest.deleteMany();
  await prisma.portalUsage.create({ data: { shop, submittedAt: new Date(), units: 10 } });
  const limited = await post(email, { ...selection, planName: "pro" }, cookie);
  assert.equal(limited.status, 409);
  assert.match((await limited.json()).error, /contact the store/i);
  assert.equal(await prisma.returnRequest.count(), 0);
  assert.equal((await post(email, { _action: "retry_orders" }, cookie)).status, 200);
});

test("shop quota caps relay use across different contacts", async () => {
  await prisma.portalChallenge.createMany({ data: Array.from({ length: 60 }, (_, i) => ({
    id: `test-${i}`, shop, contactHash: `fixture-${i}`, expiresAt: new Date(Date.now() + 60_000),
  })) });
  const count = deliveries.length;
  assert.equal((await send("new@example.invalid")).status, 429);
  assert.equal(deliveries.length, count);
});
