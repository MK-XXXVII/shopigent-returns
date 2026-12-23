import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Session } from "@shopify/shopify-api";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import { PrismaClient } from "@prisma/client";

// Run in a separate node:test process. No stored credentials or production database.
const dir = mkdtempSync(join(tmpdir(), "sr-"));
const db = new PGlite();
const server = new PGLiteSocketServer({ db, path: join(dir, ".s.PGSQL.5432"), maxConnections: 1 });
const prisma = new PrismaClient({ datasourceUrl:
  `postgresql://postgres@localhost:5432/postgres?host=${encodeURIComponent(dir)}&connection_limit=1&sslmode=disable` });
const origin = "https://returns.example.invalid", relay = "https://relay.example.invalid";
const email = "buyer@example.invalid";
let action, handleMcpRequest, getOrdersByEmail;

before(async () => {
  const migrations = new URL("../../prisma/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(n => /^\d+_/.test(n)).sort()) {
    await db.exec(readFileSync(new URL(`${name}/migration.sql`, migrations), "utf8"));
  }
  await server.start();
  Object.assign(process.env, { NODE_ENV: "test", SHOPIFY_APP_URL: origin, SHOPIFY_API_KEY: randomUUID(),
    SHOPIFY_API_SECRET: randomUUID(), MAIL_RELAY_URL: relay, MAIL_RELAY_KEY: randomUUID(),
    SHOPIFY_PARTNER_ID: "2", SHOPIFY_PARTNER_ACCESS_TOKEN: randomUUID(), SHOPIFY_GROWTH_HANDLE: "fixture-growth" });
  globalThis.__prisma = prisma;
  globalThis.fetch = async () => { throw new Error("Unmocked transport"); };
  ({ action } = await import("../../app/routes/return.tsx"));
  ({ handleMcpRequest } = await import("../../app/lib/mcp-handler.server.ts"));
  ({ getOrdersByEmail } = await import("../../app/lib/shopify-admin.server.ts"));
});
after(async () => {
  await prisma.$disconnect();
  await server.stop();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

// One installation per case. Valid sessions and expired ones differ only at the API boundary.
async function fixture(t, { expired = false, contractOffline = false, uninstalled = false } = {}) {
  const shop = `${randomUUID()}.myshopify.com`, id = `offline_${shop}`;
  const access = randomUUID(), refresh = randomUUID(), rotated = randomUUID(), next = randomUUID();
  const identity = { id: "gid://shopify/Shop/42", myshopifyDomain: shop };
  const calls = { refresh: 0, contracts: 0, unexpected: 0, mail: 0, orders: 0 };
  let code;
  await prisma.shop.create({ data: { id: shop, shop, exchangeRequests: true, uninstalledAt: uninstalled ? new Date() : null } });
  await prisma.session.create({ data: { id, shop, state: "fixture", accessToken: access, refreshToken: refresh,
    expires: new Date(Date.now() + (expired ? -60000 : 3600000)), refreshTokenExpires: new Date(Date.now() + 7200000) } });
  const result = () => Response.json({ access_token: rotated, refresh_token: next,
    expires_in: 3600, refresh_token_expires_in: 7776000 });
  const hooks = { rotate: result };
  const bad = () => { calls.unexpected++; throw new Error("Unexpected request or tenant"); };
  t.after(() => assert.equal(calls.unexpected, 0));
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input), auth = new Headers(options.headers).get("X-Shopify-Access-Token");
    if (input === relay) {
      calls.mail++;
      code = JSON.parse(options.body).text.match(/\b\d{6}\b/)?.[0];
      return new Response(null, { status: 200 });
    }
    if (url.host === "partners.shopify.com") {
      if (auth !== process.env.SHOPIFY_PARTNER_ACCESS_TOKEN || !JSON.parse(options.body).query.includes("query Contract")) return bad();
      calls.contracts++;
      if (contractOffline) return new Response(null, { status: 503 });
      return Response.json({ data: { activeSubscription: { shop: identity, billingPeriod: "EVERY_30_DAYS",
        cancelAtEndOfCycle: false, trialEndsAt: null, pendingUpdate: null,
        currentBillingCycle: { startTime: new Date(Date.now() - 60_000).toISOString(), endTime: new Date(Date.now() + 60 * 60 * 1000).toISOString() },
        items: [{ handle: "fixture-growth", price: { __typename: "FlatRatePrice", amount: "29.00", active: true, currency: "USD" } }] } } });
    }
    if (url.host !== shop) return bad();
    if (url.pathname === "/admin/oauth/access_token") {
      const form = new URLSearchParams(options.body);
      if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== refresh) return bad();
      calls.refresh++;
      hooks.options = options;
      return hooks.rotate();
    }
    if (auth !== access && auth !== rotated) return bad();
    if (auth === access && expired) {
      await hooks.beforeUnauthorized?.();
      return new Response(null, { status: 401 });
    }
    if (url.pathname.endsWith("/orders.json")) {
      calls.orders++;
      const order = { id: 101, name: "#101", email, fulfillment_status: "fulfilled",
        line_items: [{ id: 11, variant_id: 21, title: "Sample", quantity: 1, price: "7.25" }] };
      return Response.json({ orders: [order, { ...order, id: 102, email: null }, { ...order, id: 103, email: "other@example.invalid" }] });
    }
    if (!url.pathname.endsWith("/graphql.json")) return bad();
    const { query } = JSON.parse(options.body);
    if (query.includes("query BillingIdentity")) return Response.json({ data: {
      shop: identity, currentAppInstallation: { app: { id: "gid://shopify/App/98" } } } });
    if (query.includes("query PreventionCatalog")) return Response.json({ data: { shop: identity, nodes: [] } });
    return bad();
  });
  async function portal() {
    async function post(fields) {
      const request = new Request(`${origin}/return?shop=${shop}`, { method: "POST", headers: { origin },
        body: new URLSearchParams({ shop, email, ...fields }) });
      const response = await action({ request });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("Cache-Control"), /no-store/);
      return response.json();
    }
    const { challengeId } = await post({ _action: "request_otp" });
    assert.ok(code && challengeId);
    assert.equal(calls.refresh, 0, "no renewal before verification");
    const view = await post({ _action: "verify_otp", challengeId, code });
    assert.equal(view.verified, true);
    assert.deepEqual(view.orders.map(o => String(o.id)), ["101"]);
    assert.equal(calls.mail, 1);
    return view;
  }
  const rpc = (method, params) => handleMcpRequest({ id: 1, jsonrpc: "2.0", method, params }, shop);
  const suggest = returnId => rpc("tools/call", { name: "suggest_resolution",
    arguments: { returnId, recommendation: "review", reason: "Check the items" } });
  const pending = (owner = shop) => prisma.returnRequest.create({ data: { shop: owner, orderId: "101" } });
  const row = () => prisma.session.findUniqueOrThrow({ where: { id } });
  return { shop, id, access, rotated, next, row, calls, hooks, result, portal, suggest, pending,
    list: () => rpc("tools/list"), orders: () => getOrdersByEmail(shop, email) };
}

test("paid portal shows only the verified order, never foreign or redacted contacts", async t => {
  const f = await fixture(t);
  assert.equal((await f.portal()).canExchange, true);
  assert.equal(f.calls.refresh, 0);
  assert.equal(f.calls.contracts, 1);
});

test("unavailable subscription keeps orders usable but denies exchanges and paid tools", async t => {
  const f = await fixture(t, { contractOffline: true });
  assert.equal((await f.portal()).canExchange, false);
  const item = await f.pending();
  assert.equal((await f.list()).result.tools.some(x => x.name === "suggest_resolution"), false);
  assert.equal((await f.suggest(item.id)).error?.code, -32001);
  assert.ok(f.calls.contracts > 0);
  assert.equal((await prisma.returnRequest.findUniqueOrThrow({ where: { id: item.id } })).aiDecision, null);
  assert.equal(await prisma.decisionLog.count({ where: { returnId: item.id } }), 0);
});

test("paid agent may suggest for this shop only and cannot approve a return", async t => {
  const f = await fixture(t);
  const item = await f.pending(), foreign = await f.pending(`${randomUUID()}.myshopify.com`);
  assert.equal((await f.suggest(foreign.id)).error?.code, -32602);
  assert.ok((await f.suggest(item.id)).result);
  const saved = await prisma.returnRequest.findUniqueOrThrow({ where: { id: item.id } });
  assert.equal(saved.status, "PENDING");
  assert.equal(saved.aiDecision.recommendation, "review");
  assert.equal(await prisma.decisionLog.count({ where: { returnId: item.id } }), 1);
  assert.equal((await prisma.returnRequest.findUniqueOrThrow({ where: { id: foreign.id } })).aiDecision, null);
  assert.equal(await prisma.decisionLog.count({ where: { returnId: foreign.id } }), 0);
});

test("uninstalled shop cannot discover or invoke tools or trigger refresh", async t => {
  const f = await fixture(t, { expired: true, uninstalled: true });
  const item = await f.pending();
  assert.equal((await f.list()).error?.code, -32001);
  assert.equal((await f.suggest(item.id)).error?.code, -32001);
  assert.equal(f.calls.refresh, 0);
  assert.equal(f.calls.contracts, 0);
  assert.ok((await f.row()).accessToken === f.access);
});

test("a failed renewal is not an empty order history or a credential replacement", async t => {
  const f = await fixture(t, { expired: true });
  f.hooks.rotate = () => new Response(null, { status: 503 });
  await assert.rejects(f.orders());
  assert.equal(f.calls.refresh, 1);
  assert.ok((await f.row()).accessToken === f.access);
  assert.equal(f.calls.orders, 0);
});

test("paid portal keeps exchanges on the first response after token rotation", async t => {
  const f = await fixture(t, { expired: true });
  const page = await f.portal();
  assert.equal(f.calls.refresh, 1);
  assert.equal(page.canExchange, true);
  for (const value of [f.access, f.rotated, f.next]) assert.ok(!JSON.stringify(page).includes(value));
  assert.equal(f.calls.contracts, 1);
});

test("agent discovery restores verified paid tools after expiry", async t => {
  const f = await fixture(t, { expired: true });
  assert.ok((await f.list()).result.tools.some(x => x.name === "suggest_resolution"));
  assert.equal(f.calls.refresh, 1);
});

test("agent invocation can renew without requiring a previous discovery", async t => {
  const f = await fixture(t, { expired: true });
  const item = await f.pending();
  const reply = await f.suggest(item.id);
  assert.ok(reply.result);
  assert.equal(f.calls.refresh, 1);
  assert.equal((await prisma.returnRequest.findUniqueOrThrow({ where: { id: item.id } })).status, "PENDING");
  assert.equal(await prisma.decisionLog.count({ where: { returnId: item.id } }), 1);
});

test("rotation updates both expiry dates along with the credential pair", async t => {
  const f = await fixture(t, { expired: true });
  const start = Date.now();
  await f.orders();
  const row = await f.row();
  assert.ok(row.accessToken === f.rotated && row.refreshToken === f.next);
  for (const [expiry, seconds] of [[row.expires, 3600], [row.refreshTokenExpires, 7776000]]) {
    assert.ok(+expiry >= start + seconds * 1000 - 1000 && +expiry <= Date.now() + seconds * 1000 + 1000);
  }
});

test("refresh rejection does not print the provider response", async t => {
  const f = await fixture(t, { expired: true });
  const marker = randomUUID();
  let leaked = false;
  for (const level of ["log", "warn", "error", "info", "debug"]) {
    t.mock.method(console, level, (...args) => { if (args.some(arg => String(arg).includes(marker))) leaked = true; });
  }
  f.hooks.rotate = () => new Response(marker, { status: 400 });
  await assert.rejects(f.orders());
  assert.equal(f.calls.refresh, 1);
  assert.equal(leaked, false);
});

test("two overlapping readers share one rotation and both recover", { timeout: 10000 }, async t => {
  const f = await fixture(t, { expired: true });
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  // Either a lock or a shared promise is acceptable. Count rotations, not elapsed time.
  f.hooks.rotate = async () => {
    if (f.calls.refresh > 1) {
      release();
      return new Response(null, { status: 400 });
    }
    entered();
    await gate;
    return f.result();
  };
  const first = f.orders();
  const observed = first.then(() => false, () => false);
  assert.equal(await Promise.race([started.then(() => true), observed]), true, "first reader must enter renewal");
  const second = f.orders();
  // Fallback releases the first call when a correctly coordinated second reader waits.
  const timer = setTimeout(release, 800);
  t.after(() => clearTimeout(timer));
  const outcomes = await Promise.allSettled([first, second]);
  assert.equal(f.calls.refresh, 1);
  assert.ok(outcomes.every(o => o.status === "fulfilled" && o.value.orders.length > 0));
  assert.equal(f.calls.orders, 2); // Only the rotated credential is accepted for these expired fixtures.
  assert.ok((await f.row()).accessToken === f.rotated);
});

test("late response cannot overwrite a newer installation with the same offline session ID", { timeout: 10000 }, async t => {
  const f = await fixture(t, { expired: true });
  const replacement = randomUUID(), replacementRefresh = randomUUID();
  const storage = new PrismaSessionStorage(prisma);
  let replaced = false;
  f.hooks.rotate = async () => {
    // Real adapter upsert while the old refresh request is awaiting its response.
    const session = new Session({ id: f.id, shop: f.shop, state: "replacement", isOnline: false });
    session.accessToken = replacement;
    session.refreshToken = replacementRefresh;
    session.expires = new Date(Date.now() + 60 * 60 * 1000);
    session.refreshTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
    replaced = await storage.storeSession(session) && (await f.row()).accessToken === replacement;
    return f.result();
  };
  await Promise.allSettled([f.orders()]);
  assert.equal(f.calls.refresh, 1);
  assert.equal(replaced, true, "new session must be present before the old response returns");
  const row = await f.row();
  assert.ok(row.accessToken === replacement && row.refreshToken === replacementRefresh);
});

test("early 401 renews once even before local expiry, with a bounded non-redirecting request", async t => {
  const f = await fixture(t, { expired: true });
  await prisma.session.update({ where: { id: f.id }, data: { expires: new Date(Date.now() + 600000) } });
  await f.orders();
  assert.equal(f.calls.refresh, 1);
  assert.equal(f.calls.orders, 1);
  assert.equal(f.hooks.options.redirect, "error");
  assert.ok(f.hooks.options.signal instanceof AbortSignal);
});

test("an expired refresh token is never transmitted", async t => {
  const f = await fixture(t, { expired: true });
  await prisma.session.update({ where: { id: f.id }, data: { refreshTokenExpires: new Date(0) } });
  await assert.rejects(f.orders());
  assert.equal(f.calls.refresh, 0);
});

test("incomplete credential response leaves both original credentials intact", async t => {
  const f = await fixture(t, { expired: true });
  const before = await f.row();
  f.hooks.rotate = () => Response.json({ access_token: f.rotated, expires_in: 3600 });
  await assert.rejects(f.orders());
  const after = await f.row();
  assert.ok(after.accessToken === before.accessToken && after.refreshToken === before.refreshToken);
  assert.deepEqual([after.expires, after.refreshTokenExpires], [before.expires, before.refreshTokenExpires]);
  assert.equal(f.calls.orders, 0);
});

test("a mutation rejected by Shopify is not repeated with the shop's offline authority", async t => {
  const f = await fixture(t, { expired: true });
  const { shopifyAdminQuery } = await import("../../app/lib/shopify-admin.server.ts");
  await assert.rejects(shopifyAdminQuery(f.shop, f.access, "mutation Example { example }", {}, randomUUID()));
  assert.equal(f.calls.refresh, 0);
});

test("uninstall during rotation prevents reuse or persistence of the response", async t => {
  const f = await fixture(t, { expired: true });
  f.hooks.rotate = async () => {
    await prisma.shop.update({ where: { shop: f.shop }, data: { uninstalledAt: new Date() } });
    return f.result();
  };
  await assert.rejects(f.orders());
  assert.equal(f.calls.orders, 0);
  assert.ok((await f.row()).accessToken === f.access);
});

test("refuse a non-Shopify destination before reading orders or sending credentials", async t => {
  const f = await fixture(t);
  const shop = `${f.shop}.invalid`;
  await prisma.session.create({ data: { id: `offline_${shop}`, shop, state: "fixture", accessToken: randomUUID() } });
  await assert.rejects(getOrdersByEmail(shop, email));
});

test("an abandoned claim expires, but a superseded owner cannot commit", async t => {
  const f = await fixture(t, { expired: true });
  const where = { id: f.id };
  await prisma.session.update({ where, data: { refreshClaim: randomUUID(), refreshClaimUntil: new Date(0) } });
  const owner = randomUUID();
  f.hooks.rotate = async () => {
    await prisma.session.update({ where, data: { refreshClaim: owner, refreshClaimUntil: new Date(Date.now() + 10000) } });
    return f.result();
  };
  await assert.rejects(f.orders());
  const row = await f.row();
  assert.ok(row.refreshClaim === owner && row.accessToken === f.access);
  assert.equal(f.calls.refresh, 1);
  assert.equal(f.calls.orders, 0);
});

test("concurrent waiter must not adopt a different installation's credentials", async t => {
  const f = await fixture(t, { expired: true });
  const where = { id: f.id };
  await prisma.session.update({ where, data: { expires: new Date(Date.now() + 600000) } });
  f.hooks.beforeUnauthorized = async () => {
    await prisma.session.update({ where, data: { state: "replacement", accessToken: f.rotated,
      refreshToken: f.next, expires: new Date(Date.now() + 600000) } });
  };
  await assert.rejects(f.orders());
  assert.equal(f.calls.orders, 0);
  assert.equal(f.calls.refresh, 0);
});
