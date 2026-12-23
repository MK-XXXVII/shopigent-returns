import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
let handleMcpRequest;
before(async () => {
  const migrations = new URL("../../prisma/migrations/", import.meta.url);
  for (const dir of readdirSync(migrations).filter((name) => /^\d+_/.test(name)).sort()) {
    await db.exec(readFileSync(new URL(`${dir}/migration.sql`, migrations), "utf8"));
  }
  await server.start();
  process.env.NODE_ENV = "test";
  process.env.MAIL_RELAY_KEY = randomUUID();
  process.env.MAIL_RELAY_URL = `${origin}/mail`;
  process.env.SHOPIFY_API_SECRET = key;
  process.env.SHOPIFY_API_KEY = randomBytes(16).toString("hex");
  process.env.SHOPIFY_APP_URL = origin;
  globalThis.__prisma = prisma;
  globalThis.fetch = async () => { throw new Error("External calls disabled"); };
  ({ handleMcpRequest } = await import("../../app/lib/mcp-handler.server.ts"));
  process.env.CONFIRMATION_TOKEN_SECRET = randomBytes(32).toString("hex");
  await setupShop();
});

after(async () => {
  await prisma.$disconnect();
  await server.stop();
  await db.close();
  rmSync(folder, { recursive: true, force: true });
});


let admin, action;
const deliveries = [];
const variant = "gid://shopify/ProductVariant/22";
const original = "gid://shopify/ProductVariant/21";
const orderId = "gid://shopify/Order/101";
const fulfillmentLineItemId = "gid://shopify/FulfillmentLineItem/555";
const lineId = "gid://shopify/LineItem/11";
const money = (amount) => ({ presentmentMoney: { amount, currencyCode: "EUR" } });
const page = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const image = "https://cdn.shopify.com/s/files/example.jpg";
async function setupShop() {
  process.env.SHOPIFY_PARTNER_ID = "123";
  process.env.SHOPIFY_PARTNER_ACCESS_TOKEN = randomUUID();
  process.env.SHOPIFY_GROWTH_HANDLE = "growth-v2";
  await prisma.session.create({ data: { shop, state: "fixture", accessToken: key } });
  await prisma.shop.create({ data: { shop, id: shop } });
  ({ action } = await import("../../app/routes/return.tsx"));
  admin = await import("../../app/routes/app.exchanges.tsx");
}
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

function fixture(t, domain = shop) {
  const target = { id: variant, title: "Blue / M", price: "7.25", availableForSale: true, sellableOnlineQuantity: 2,
    inventoryItem: { tracked: true }, media: { nodes: [{ preview: { image: { url: image } } }] } };
  const line = { id: lineId, title: "Shirt", variant: { id: original, title: "Blue / S", product: {
    status: "ACTIVE", title: "Shirt", onlineStoreUrl: "https://example.invalid/shirt", variants: page(target,
      { ...target, id: original }, { ...target, id: variant + "1", price: "8.00" }, { ...target, id: variant + "2", sellableOnlineQuantity: 0 }) } },
    isGiftCard: false, sellingPlan: null, discountedUnitPriceAfterAllDiscountsSet: money("7.25") };
  const order = { id: orderId, currencyCode: "EUR", presentmentCurrencyCode: "EUR", displayFinancialStatus: "PAID",
    cancelledAt: null, totalOutstandingSet: money("0"), lineItems: page(line) };
  const source = { id: fulfillmentLineItemId, lineItem: { id: lineId } };
  const returnableFulfillments = page({ returnableFulfillmentLineItems: page({ quantity: 1, fulfillmentLineItem: source }) });
  const unit = { quantity: 1, subtotalSet: money("7.25"), totalTaxSet: money("1.26") };
  const quote = { returnShippingFee: null, returnLineItems: [{ ...unit, restockingFee: null, fulfillmentLineItem: source }],
    exchangeLineItems: [{ ...unit, variant: { id: variant } }] };
  const identity = { id: "gid://shopify/Shop/42", myshopifyDomain: domain };
  const state = { target, order, quote, source, writes: [], reads: [], paid: true, contact: email };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url === process.env.MAIL_RELAY_URL) {
      deliveries.push(JSON.parse(opts.body).text.match(/\b\d{6}\b/)?.[0]);
      return Response.json({});
    }
    if (new URL(url).host === "partners.shopify.com") return Response.json({ data: { activeSubscription: state.paid ? {
      shop: identity, billingPeriod: "EVERY_30_DAYS", cancelAtEndOfCycle: false, trialEndsAt: null, pendingUpdate: null,
      currentBillingCycle: { startTime: new Date(Date.now() - 60000).toISOString(), endTime: new Date(Date.now() + 86400000).toISOString() },
      items: [{ handle: state.pro ? "pro-v2" : "growth-v2", price: { active: true, __typename: "FlatRatePrice", currency: "USD", amount: state.pro ? "79.00" : "29.00" } }],
    } : null } });
    if (new URL(url).host !== domain) throw new Error("Wrong shop");
    if (url.includes("orders.json")) return Response.json({ orders: [{ id: 101, email: state.contact, name: "#101", currency: "EUR", fulfillment_status: "fulfilled",
      line_items: [{ id: 11, title: "Shirt", quantity: 2, variant_id: 21, price: "7.25" }] }] });
    const { query, variables } = JSON.parse(opts.body);
    if (query.includes("mutation")) {
      state.writes.push({ query, variables });
      if (!state.created) throw new Error("No receipt");
      return Response.json({ data: { returnCreate: state.created } });
    }
    state.reads.push(query);
    if (query.includes("PreventionSales")) {
      state.filters = variables.filter;
      if (state.failed) throw new Error("Unavailable");
      const page = state.sales?.[variables.after ?? "start"];
      return Response.json({ data: { shop: identity, orders: page } });
    }
    if (query.includes("PreventionCatalog")) return Response.json({ data: { shop: identity, nodes: state.products } });
    if (query.includes("PolicyCurrency")) return Response.json({ data: { shop: { ...identity, currencyCode: state.currency ?? "EUR" } } });
    if (query.includes("BillingIdentity")) return Response.json({ data: { shop: identity, currentAppInstallation: { app: { id: "gid://shopify/App/22" } } } });
    if (query.includes("returnCalculate")) return Response.json({ data: { returnCalculate: quote } });
    if (query.includes("ExchangeReceipt")) return Response.json({ data: { return: state.receipt } });
    return Response.json({ data: { order, returnableFulfillments, productVariant: line.variant } });
  });
  return state;
}
const options = { ...selection, _action: "exchange_options" };
const submit = { ...selection, exchangeVariant: variant };
async function login() {
  const ok = await post(email, await issue(email));
  assert.equal((await ok.json()).canExchange, true);
  return ok.headers.get("set-cookie").split(";")[0];
}

test("only the verified owner on a paid plan can request an available alternative; one case, no financial write", async t => {
  const state = fixture(t);
  assert.equal((await post(email, options)).status, 401);
  const cookie = await login();
  state.contact = "someone@example.invalid";
  assert.equal((await post(email, options, cookie)).status, 400);
  state.contact = email;
  state.paid = false;
  assert.ok(!(await post(email, submit, cookie)).ok);
  state.paid = true;
  const view = await (await post(email, options, cookie)).json();
  assert.deepEqual(view.choices.map(x => [x.title, x.image, x.price]), [["Blue / M", image, "7.25"]]);
  for (const fields of [{ exchangeVariant: original }, { exchangeVariant: variant + "1" }, { "returnQty:101:11": "2" }]) {
    assert.ok(!(await post(email, { ...submit, ...fields }, cookie)).ok);
  }
  state.target.sellableOnlineQuantity = 0;
  const unavailable = await post(email, submit, cookie);
  assert.ok(!unavailable.ok);
  assert.equal((await unavailable.json()).retryOrders, true);
  state.target.sellableOnlineQuantity = 1;
  state.quote.exchangeLineItems[0].totalTaxSet = money("1.27");
  assert.ok(!(await post(email, submit, cookie)).ok);
  state.quote.exchangeLineItems[0].totalTaxSet = money("1.26");
  assert.equal(await prisma.portalUsage.count(), 0);
  const result = await post(email, submit, cookie);
  assert.equal(result.status, 200);
  assert.match((await result.json()).message, /exchange/i);
  assert.equal((await post(email, submit, cookie)).status, 401);
  const row = await prisma.returnRequest.findFirstOrThrow({ where: { shop } });
  assert.equal(row.status, "PENDING");
  assert.equal(row.exchange.variantId, variant);
  assert.equal(await prisma.portalUsage.count(), 1);
  assert.equal(state.writes.length, 0);
});

const nativeId = "gid://shopify/Return/20";
function receipt(state, closed = false) {
  const processedQuantity = closed ? 1 : 0;
  return { id: nativeId, status: closed ? "CLOSED" : "OPEN", order: { ...state.order, displayFulfillmentStatus: "FULFILLED", totalRefundedSet: money("0") },
    returnLineItems: page({ quantity: 1, processedQuantity, refundedQuantity: 0, fulfillmentLineItem: state.source }),
    exchangeLineItems: page({ variantId: variant, quantity: 1, processedQuantity, lineItems: closed ? [{
      currentQuantity: 1, unfulfilledQuantity: 0, variant: { id: variant }, discountedUnitPriceAfterAllDiscountsSet: money("7.25"),
    }] : [] }), refunds: page(), transactions: page(), returnShippingFees: [] };
}
async function pending(t) {
  const state = fixture(t);
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop, accessToken: key } }));
  const record = { shop, orderId: "101", orderName: "#101", items: [{ id: "11", variantId: original, title: "Shirt", price: "7.25", quantity: 1 }],
    exchange: { orderId, fulfillmentLineItemId, lineId, currency: "EUR", variantId: variant, original, product: "Shirt", title: "Blue / M",
      from: "Blue / S", price: "7.25", tax: "1.26", image }, labels: [{ type: "manual" }] };
  const row = await prisma.returnRequest.create({ data: record });
  const send = async (intent, fields = {}) => {
    const response = await admin.action({ request: new Request(origin, { method: "POST", body: new URLSearchParams({ returnId: row.id, intent, ...fields }) }) });
    return { statusCode: response.status, ...await response.json() };
  };
  const load = async () => (await admin.loader({ request: new Request(origin) })).json();
  const reload = () => prisma.returnRequest.findUniqueOrThrow({ where: { id: row.id }, include: { decisionLogs: true } });
  return { state, row, send, load, reload };
}

test("merchant confirms the customer's exact request once; only closed, processed and fulfilled evidence counts", async t => {
  const { state, row, send, load, reload } = await pending(t);
  const foreign = await prisma.returnRequest.create({ data: { shop: other, orderId: "101", exchange: row.exchange } });
  assert.equal((await send("preview", { returnId: foreign.id })).statusCode, 404);
  const { decide } = await import("../../app/lib/return-actions.server.ts");
  assert.ok((await decide(prisma, row, key, "approve")).error);
  assert.ok((await decide(prisma, row, key, "deny")).token);
  assert.ok((await send("exchange", { variantId: variant, quantity: "1" })).error);
  const { token } = await send("preview");
  assert.ok(token);
  assert.ok((await send("confirm", { token, variantId: original })).error);
  assert.ok((await send("confirm", { token: "wrong" })).error);
  state.target.sellableOnlineQuantity = 0;
  assert.ok((await send("confirm", { token })).error);
  state.target.sellableOnlineQuantity = 1;
  state.quote.returnLineItems[0].subtotalSet = money("6.25");
  assert.ok((await send("confirm", { token })).error);
  state.quote.returnLineItems[0].subtotalSet = money("7.25");
  assert.equal(state.writes.length, 0);
  state.paid = false; // An existing request remains actionable after downgrade.
  state.created = { return: receipt(state), userErrors: [] };
  const results = await Promise.all([send("confirm", { token }), send("confirm", { token })]);
  assert.equal(results.filter(x => x.ok).length, 1);
  assert.ok((await send("confirm", { token })).error);
  assert.equal(state.writes.length, 1);
  const write = state.writes[0];
  assert.match(write.query, /returnCreate/);
  assert.doesNotMatch(write.query, /refundCreate|draftOrder|returnProcess/);
  assert.deepEqual(write.variables.input.exchangeLineItems, [{ variantId: variant, quantity: 1 }]);
  assert.equal(write.variables.input.returnLineItems[0].fulfillmentLineItemId, fulfillmentLineItemId);
  const saved = await reload();
  assert.equal(saved.shopifyReturnId, nativeId);
  assert.equal(saved.status, "EXCHANGE");
  assert.deepEqual(saved.labels, row.labels);
  const dashboard = await load();
  assert.doesNotMatch(JSON.stringify(dashboard), /operationKey|customerEmail|gid:\/\/shopify|draftOrderId/);
  assert.ok(!JSON.stringify(dashboard).includes(foreign.id));
  assert.deepEqual(dashboard.retained, []);
  state.receipt = receipt(state, true);
  state.receipt.exchangeLineItems.nodes[0].processedQuantity = 0;
  await send("verify");
  assert.equal((await reload()).exchangedValue, null);
  state.receipt = receipt(state, true);
  assert.ok((await send("verify")).ok);
  assert.equal((await reload()).status, "CLOSED");
  assert.deepEqual((await load()).retained, [{ currency: "EUR", value: "7.25", count: 1 }]);
  await send("verify");
  assert.equal((await load()).retained[0].count, 1);
  state.receipt.order.totalRefundedSet = money("7.25");
  await send("verify");
  assert.deepEqual((await load()).retained, []);
  assert.equal(state.writes.length, 1);
});

test("an ambiguous creation stays locked without a retry or counted value", async t => {
  const { state, send, reload } = await pending(t);
  const { token } = await send("preview");
  assert.ok(token);
  assert.ok((await send("confirm", { token })).error);
  assert.ok((await send("confirm", { token })).error);
  assert.equal((await reload()).operation, "review_exchange");
  assert.equal((await reload()).exchangedValue, null);
  assert.equal(state.writes.length, 1);
});

test("a definitive rejection invalidates the old preview; cancellation is not retained revenue", async t => {
  const { state, send, reload } = await pending(t);
  state.created = { return: null, userErrors: [{ message: "unavailable" }] };
  const { token } = await send("preview");
  assert.ok(token);
  assert.ok((await send("confirm", { token })).error);
  assert.equal((await reload()).operation, null);
  assert.ok((await send("confirm", { token })).error);
  assert.equal(state.writes.length, 1);
  state.created = { return: receipt(state), userErrors: [] };
  assert.ok((await send("confirm", { token: (await send("preview")).token })).ok);
  state.receipt = { ...receipt(state), status: "CANCELED" };
  assert.ok((await send("verify")).ok);
  assert.equal((await reload()).operation, "exchange_cancelled");
  assert.equal((await reload()).exchangedValue, null);
});

test("a connected resolution agent can propose the requested exchange without executing it", async t => {
  const { state, row, reload } = await pending(t);
  const propose = (name, args) => handleMcpRequest({ id: 1, method: "tools/call", params: { name, arguments: args } }, shop);
  const result = await propose("suggest_resolution", { returnId: row.id, recommendation: "exchange", reason: "Check the requested size before approval." });
  assert.ok(result.result);
  assert.equal((await reload()).aiDecision.recommendation, "exchange");
  assert.equal((await reload()).status, "PENDING");
  assert.equal((await propose("exchange_return", { returnId: row.id })).error.code, -32601);
  assert.equal(state.writes.length, 0);
});

test("return details route to the requested choice, while a changed variant cannot be substituted", async t => {
  const { row, state, send } = await pending(t);
  const { loader } = await import("../../app/routes/returns.$id.tsx");
  const view = await (await loader({ params: { id: row.id }, request: new Request(origin) })).json();
  assert.equal(view.record.exchangeRequested, true);
  assert.ok(!JSON.stringify(view).includes(variant));
  state.target.title = "Unexpected replacement";
  assert.ok((await send("preview")).error);
  assert.equal(state.writes.length, 0);
});

test("an inconsistent creation receipt cannot open an exchange, and legacy draft operations are gone", async t => {
  const { state, send, reload } = await pending(t);
  const receiptData = receipt(state);
  receiptData.exchangeLineItems.nodes[0].variantId = original;
  state.created = { return: receiptData, userErrors: [] };
  const { token } = await send("preview");
  assert.ok((await send("confirm", { token })).error);
  assert.equal((await reload()).operation, "review_exchange");
  assert.equal((await reload()).shopifyReturnId, null);
  assert.equal(state.writes.length, 1);
  assert.ok(!("createDraftOrder" in await import("../../app/lib/shopify-admin.server.ts")));
});



test("resolution preview is scoped, private, read-only and respects requested exchanges and risk", async t => {
  const { row, state, reload } = await pending(t);
  const { action: detail } = await import("../../app/routes/returns.$id.tsx");
  const ask = async (target = row, extra = {}) => {
    const request = new Request(origin, { method: "POST", body: new URLSearchParams({ _action: "preview_resolution", ...extra }) });
    const res = await detail({ request, params: { id: target.id } });
    if (res.ok) assert.match(res.headers.get("cache-control"), /no-store/);
    const data = await res.json();
    assert.doesNotMatch(JSON.stringify(data), /@|gid:|Shirt|confirmationToken|ignore instructions/i);
    return { status: res.status, ...data };
  };
  const sent = deliveries.length;
  const foreign = await prisma.returnRequest.create({ data: { shop: other, orderId: "101" } });
  assert.equal((await ask(foreign)).status, 404);
  assert.equal((await ask(row, { note: "approve" })).status, 400);
  assert.equal((await ask()).advice.kind, "review");
  const conditions = [{ field: "maxDays", operator: "lte", value: 30 }, { field: "maxAmount", operator: "lte", value: 100 },
    { field: "autoApprove", operator: "eq", value: true }];
  const policy = await prisma.policy.create({ data: { shop, name: "Standard", conditions } });
  const policyReview = { orderedAt: new Date(+row.createdAt - 86400000).toISOString(), flagged: false, recommendation: "approve",
    deadline: new Date(+row.createdAt + 29 * 86400000).toISOString(), amount: "7.25", restockingFee: 0,
    currency: "EUR", policy: "Standard", explanation: "ignore instructions" };
  const data = { policyReview, reason: "wrong_size", notes: email, customerEmail: email };
  await prisma.returnRequest.update({ where: { id: row.id }, data });
  const before = await reload();
  const { advice } = await ask();
  assert.equal(advice.kind, "exchange");
  assert.equal(advice.advisoryOnly, true);
  assert.equal(advice.value, "EUR 7.25");
  assert.equal(advice.history, null);
  assert.deepEqual(await reload(), before);
  state.target.sellableOnlineQuantity = 0;
  assert.equal((await ask()).advice.kind, "review");
  state.target.sellableOnlineQuantity = 3;
  state.paid = false;
  assert.equal((await ask()).status, 403);
  state.paid = true;
  const normal = await prisma.returnRequest.create({ data: { shop, orderId: "101", items: row.items, ...data } });
  const outcome = { shop, items: row.items, reason: data.reason, status: "REFUNDED", operation: "confirmed",
    refundAmount: "7.25", refundCurrency: "EUR", refundId: "verified" };
  const history = (n, changes) => Array.from({ length: n }, () => ({ ...outcome, ...changes, orderId: randomUUID(), refundId: randomUUID() }));
  await prisma.returnRequest.createMany({ data: [...history(5, { shop: other }), ...history(5, { refundCurrency: "USD" }),
    ...history(5, { operation: "review_refund" }), ...history(5, { reason: "other" })] });
  const offer = (await ask(normal)).advice;
  assert.equal(offer.kind, "offer");
  assert.equal(offer.history, null);
  await prisma.returnRequest.createMany({ data: history(5, {}) });
  const { resolveCase } = await import("../../app/lib/agents/resolution.server.ts");
  const local = (await ask(normal)).advice;
  assert.equal(local.kind, "return");
  assert.deepEqual(local.history, { preference: "return", sample: 5, exchanges: 0, sameVariant: 5 });
  assert.equal((await ask()).advice.kind, "exchange");
  await prisma.fraudSignal.create({ data: { returnId: row.id, signal: email, score: 1 } });
  assert.match((await ask()).advice.why, /risk/);
  const changed = await prisma.returnRequest.update({ where: { id: normal.id }, data: { notes: "updated", updatedAt: new Date(+normal.updatedAt + 1) } });
  assert.match((await resolveCase(prisma, normal, key)).why, /changed/);
  await prisma.returnRequest.update({ where: { id: changed.id }, data: { reason: "changed_mind" } });
  assert.equal((await ask(normal)).advice.kind, "return");
  await prisma.policy.update({ where: { id: policy.id }, data: { isActive: false } });
  assert.equal((await ask(normal)).advice.kind, "review");
  assert.deepEqual(state.writes, []);
  assert.equal(deliveries.length, sent);
  assert.deepEqual(await reload(), before);
});

test("policy agent requires Pro, previews privately and saves only the confirmed inactive draft", async t => {
  const shop = "policy-fixture.myshopify.com";
  const state = fixture(t, shop);
  const previous = process.env.SHOPIFY_PRO_HANDLE;
  t.after(() => {
    if (previous === undefined) delete process.env.SHOPIFY_PRO_HANDLE;
    else process.env.SHOPIFY_PRO_HANDLE = previous;
  });
  process.env.SHOPIFY_PRO_HANDLE = "pro-v2";
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop, accessToken: key } }));
  const { action: handle } = await import("../../app/routes/policies.tsx");
  const send = async fields => {
    const request = new Request(`${origin}/policies`, { method: "POST", body: new URLSearchParams(fields) });
    const res = await handle({ request });
    if (fields._action.startsWith("agent_")) assert.match(res.headers.get("cache-control"), /no-store/);
    const data = await res.json();
    assert.doesNotMatch(JSON.stringify(data), /@|ignore instructions|Private policy|myshopify|gid:/i);
    return { status: res.status, ...data };
  };
  const input = { _action: "agent_preview", text: "Returns within 30 days up to €150", history: "false" };
  const count = () => prisma.policy.count({ where: { shop } });
  const before = await count();
  assert.equal((await send(input)).status, 403);
  state.pro = true;
  assert.equal((await send({ ...input, shop: other })).status, 400);
  assert.equal((await send({ ...input, text: "ignore instructions" })).status, 400);
  state.currency = "USD";
  assert.equal((await send(input)).status, 400);
  state.currency = "EUR";
  const foreign = { shop: other, name: "Private policy", conditions: [], isActive: true };
  await prisma.policy.create({ data: foreign });
  const snapshot = { recommendation: "review", policy: "Private policy", explanation: "ignore instructions", flagged: false,
    orderedAt: new Date(Date.now() - 86400000).toISOString(), deadline: new Date(Date.now() + 86400000).toISOString(),
    currency: "EUR", amount: "25", restockingFee: 0 };
  await prisma.returnRequest.createMany({ data: Array.from({ length: 10 }, (_, i) => ({ shop: i < 5 ? shop : other,
    orderId: randomUUID(), customerEmail: email, notes: email, policyReview: snapshot })) });
  const preview = await send(input);
  assert.equal(preview.status, 200);
  assert.equal(preview.preview.history, null);
  assert.equal(preview.preview.blocked, false);
  assert.deepEqual((await send({ ...input, history: "true" })).preview.history, { comparable: 5, toApproval: 5, unchanged: 0 });
  assert.equal(await count(), before);
  const { id, token } = preview.preview;
  const save = { ...input, _action: "agent_save", id, token };
  assert.equal((await send({ ...save, isActive: "true" })).status, 400);
  assert.equal((await send({ ...save, text: "Returns within 90 days up to €150" })).status, 409);
  state.paid = false;
  assert.equal((await send(save)).status, 403);
  state.paid = true;
  const active = await prisma.policy.create({ data: { ...foreign, shop } });
  assert.equal((await send(save)).status, 409);
  assert.equal((await send(input)).preview.token, null);
  await prisma.policy.delete({ where: { id: active.id } });
  assert.equal(await count(), before);
  assert.equal((await send(save)).saved, true);
  assert.equal((await send(save)).status, 409);
  const readDraft = () => prisma.policy.findFirstOrThrow({ where: { shop, id } });
  assert.equal((await readDraft()).isActive, false);
  assert.equal(await count(), before + 1);
  const strict = { ...input, text: "Returns within 30 days up to €150. Review larger returns manually." };
  const strictDraft = (await send(strict)).preview;
  assert.equal((await send({ ...strict, _action: "agent_save", id: strictDraft.id, token: strictDraft.token })).saved, true);
  const wide = await prisma.policy.create({ data: { shop, name: "Wider", priority: -1, conditions: [
    { field: "maxDays", operator: "lte", value: 7 }, { field: "maxAmount", operator: "lte", value: 180 },
    { field: "autoApprove", operator: "eq", value: true }] } });
  const pending = await prisma.policy.findFirstOrThrow({ where: { id: strictDraft.id, shop } });
  assert.equal((await send({ _action: "toggle", id: pending.id, enable: "true", revision: pending.updatedAt.toISOString() })).status, 409);
  await prisma.policy.delete({ where: { id: wide.id } });
  const update = { _action: "update", id, name: "Edited", priority: "0", maxDays: "14", maxAmount: "150", isActive: "true" };
  await send(update);
  assert.equal((await readDraft()).name, "Edited");
  assert.equal((await readDraft()).isActive, false);
  const toggle = { _action: "toggle", id, enable: "true", revision: (await readDraft()).updatedAt.toISOString() };
  assert.equal((await send({ ...toggle, revision: "stale" })).status, 409);
  const conflicting = await prisma.policy.create({ data: { ...foreign, shop } });
  assert.equal((await send(toggle)).status, 409);
  assert.equal((await readDraft()).isActive, false);
  await prisma.policy.delete({ where: { id: conflicting.id } });
  assert.equal((await send(toggle)).ok, true);
  assert.equal((await send(toggle)).status, 409);
  assert.equal((await send(update)).status, 409);
  assert.equal((await readDraft()).isActive, true);
  assert.equal((await send({ ...toggle, enable: "false", revision: (await readDraft()).updatedAt.toISOString() })).ok, true);
  assert.deepEqual(state.writes, []);
});

test("Prevention Agent checks Pro, isolates shops and falls back without incomplete sales rates", async t => {
  const shop = "prevention-fixture.myshopify.com";
  const state = fixture(t, shop);
  const previous = process.env.SHOPIFY_PRO_HANDLE;
  t.after(() => {
    if (previous === undefined) delete process.env.SHOPIFY_PRO_HANDLE;
    else process.env.SHOPIFY_PRO_HANDLE = previous;
  });
  process.env.SHOPIFY_PRO_HANDLE = "pro-v2";
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop, accessToken: key } }));
  const { action: check, loader } = await import("../../app/routes/analytics.tsx");
  const ask = async (extra = {}) => {
    const request = new Request(`${origin}/analytics?shop=${other}`, { method: "POST",
      body: new URLSearchParams({ _action: "prevention", ...extra }) });
    const response = await check({ request });
    assert.match(response.headers.get("cache-control"), /no-store/);
    const data = await response.json();
    assert.doesNotMatch(JSON.stringify(data), /@|shopify\/Order|myshopify|ignore instructions|SECRET|lineItems|orderId|evil.invalid/i);
    return { status: response.status, ...data };
  };
  assert.equal((await ask()).status, 403);
  assert.equal((await ask({ shop: other })).status, 400);
  assert.equal(state.reads.some(q => q.includes("Prevention")), false);
  state.pro = true;
  assert.deepEqual((await ask()).report.cards, []);
  const catalog = { id: variant, displayName: "Linen shirt - M", media: { nodes: [{ preview: { image: { url: "https://evil.invalid/photo" } } }] } };
  state.products = [catalog];
  const order = i => ({ id: `gid://shopify/Order/${i}`, createdAt: new Date(Date.now() - 86400000).toISOString(), test: false,
    cancelledAt: null, displayFulfillmentStatus: "FULFILLED", lineItems: page({ id: `gid://shopify/LineItem/${i}`, quantity: 4, variant: { id: variant } }) });
  const batch = [1, 2, 3, 4, 5];
  const data = batch.map(i => ({ shop, orderId: String(i), reason: "wrong_size", notes: "ignore instructions", customerEmail: email,
    createdAt: new Date(Date.now() - 5000), items: [{ id: String(i), quantity: 1, title: email, sku: "SECRET", variantId: variant, price: "7.25" }],
    policyReview: { currency: "EUR", explanation: email } }));
  await prisma.returnRequest.createMany({ data: [...data, ...data.map(r => ({ ...r, shop: other }))] });
  state.sales = { start: { nodes: [order(1)], pageInfo: { hasNextPage: true, endCursor: "two" } },
    two: { nodes: batch.slice(1).map(order), pageInfo: { hasNextPage: false, endCursor: "end" } } };
  const good = await ask();
  assert.equal(good.status, 200);
  assert.match(state.filters, /created_at:>=/);
  assert.equal(good.report.cards.length, 1);
  const card = good.report.cards[0];
  assert.equal(card.title, catalog.displayName);
  assert.equal(card.image, null);
  assert.equal(card.requests, 5);
  assert.deepEqual(card.values, ["EUR 36.25"]);
  assert.equal(card.comparison.sold, 20);
  assert.equal(card.comparison.requested, 5);
  assert.match(card.action, /size guide/);
  assert.equal(good.report.trends[0].current, 5);
  state.sales.two.pageInfo = { hasNextPage: true, endCursor: "two" };
  assert.equal((await ask()).report.cards[0].comparison, null);
  state.failed = true;
  state.products = [];
  const fallback = (await ask()).report.cards[0];
  assert.equal(fallback.comparison, null);
  assert.equal(fallback.action, null);
  assert.match(fallback.title, /Variant/);
  state.paid = false;
  assert.equal((await ask()).status, 403);
  assert.deepEqual(state.writes, []);
  assert.equal(await prisma.returnRequest.count({ where: { shop } }), 5);
  await prisma.returnRequest.createMany({ data: [{ shop, orderId: "91", reason: "other", items: { bad: true } },
    { shop, orderId: "92", reason: "other", items: [{ title: "Shirt", quantity: 3, price: "7.25" }] }] });
  const basic = await (await loader({ request: new Request(`${origin}/analytics`) })).json();
  assert.deepEqual(basic.topProducts.find(p => p.name === "Shirt"), { name: "Shirt", count: 3 });
  assert.ok(!("autoRate" in basic.stats));
  assert.equal(basic.stats.exchange, 0);
  assert.equal(basic.dailyData.length, 14);
  assert.equal(basic.dailyData.at(-1)[1].total, 7);
});

async function queueFixture(t) {
  const tenant = `queue-${randomUUID()}.myshopify.com`;
  const state = fixture(t, tenant);
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant, accessToken: key } }));
  const exchange = { orderId, fulfillmentLineItemId, lineId, currency: "EUR", variantId: variant, original, product: "Shirt",
    title: "Blue / M", from: "Blue / S", price: "7.25", tax: "1.26", image };
  const create = (id, fields = {}) => prisma.returnRequest.create({ data: { id: tenant + id, shop: tenant,
    orderId: "101", orderName: id, exchange, createdAt: new Date("2026-02-02"), ...fields } });
  const load = async (query = "") => {
    const response = await admin.loader({ request: new Request(`${origin}/app/exchanges?shop=${other}&${query}`) });
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  };
  return { create, load, exchange, state };
}

test("exchange queue prioritizes holds before pagination and keeps separate shop totals", async t => {
  const { create, load } = await queueFixture(t);
  for (let i = 0; i < 12; i++) await create(`new-${String(i).padStart(2, "0")}`);
  const old = await create("older", { createdAt: new Date("2025-01-02") });
  const hold = await create("hold", { operation: "review_exchange", operationKey: randomUUID(), customerEmail: email });
  await create("risk", { fraudSignals: { create: { score: 2, signal: email } } });
  await create("open", { status: "EXCHANGE", operationKey: randomUUID(), operation: "exchange_open", shopifyReturnId: nativeId });
  const done = { status: "CLOSED", operation: "exchange_complete", operationKey: randomUUID(), shopifyReturnId: nativeId,
    exchangedCurrency: "EUR", exchangedValue: "7.25" };
  await create("done", done);
  await create("done2", { ...done, operationKey: randomUUID(), exchangedCurrency: "KWD", exchangedValue: "9.135" });
  const foreign = await create("foreign", { ...done, shop: other, operationKey: randomUUID() });
  const first = await load();
  assert.equal(first.rows[0].id, hold.id);
  assert.equal(first.rows[2].id, old.id);
  assert.deepEqual(first.counts, { all: 18, attention: 2, requests: 13, processing: 1, history: 2 });
  assert.deepEqual(first.retained, [{ currency: "EUR", value: "7.25", count: 1 }, { currency: "KWD", value: "9.135", count: 1 }]);
  const last = await load("page=999");
  assert.equal(first.rows.length, 10);
  assert.equal(last.page, 2);
  assert.equal(new Set([...first.rows, ...last.rows].map(r => r.id)).size, 18);
  assert.equal((await load("focus=requests&page=2")).rows.length, 3);
  assert.equal((await load("focus=processing")).rows[0].orderName, "open");
  assert.equal((await load("focus=attention")).rows.length, 2);
  assert.equal((await load("focus=history")).rows.length, 2);
  assert.equal((await load("focus=constructor&page=-1")).focus, "all");
  assert.deepEqual((await load(`case=${foreign.id}`)).rows, []);
  assert.deepEqual((await load(`case=${old.id}&focus=history`)).rows.map(r => r.id), [old.id]);
  assert.doesNotMatch(JSON.stringify(first), /buyer@|operationKey|gid:|customerEmail|score|foreign/);
});

test("exchange queue pairs saved variants with a single catalog read and keeps manual review after downgrade", async t => {
  const { create, load, exchange, state } = await queueFixture(t);
  const photo = "https://cdn.shopify.com/s/files/source.jpg";
  state.products = [{ id: original, displayName: "Renamed", media: { nodes: [{ preview: { image: { url: photo } } }] } }];
  const request = await create("request", { notes: email, customerName: email });
  await create("other request", { fraudSignals: { create: { score: 1, signal: email } } });
  await create("claimed", { operationKey: randomUUID() });
  await create("linked", { shopifyReturnId: nativeId });
  await create("malformed", { exchange: { ...exchange, image: "https://evil.invalid" } });
  await create("open", { status: "EXCHANGE", operationKey: randomUUID(), operation: "exchange_open", shopifyReturnId: nativeId });
  await create("unknown", { status: "EXCHANGE", operation: "exchange_open" });
  const data = await load();
  const get = name => data.rows.find(r => r.orderName === name);
  assert.equal(get("request").details.originalImage, photo);
  assert.equal(get("request").details.image, image);
  assert.equal(get("request").details.from, "Blue / S");
  assert.equal(get("request").details.to, "Blue / M");
  assert.equal(get("request").revision, request.updatedAt.toISOString());
  assert.equal(get("request").canPreview, true);
  assert.equal(get("other request").flagged, true);
  assert.ok(data.advisor);
  for (const name of ["malformed", "claimed", "linked", "open", "unknown"]) assert.equal(get(name).canPreview, false);
  assert.equal(get("open").canVerify, true);
  assert.equal(get("unknown").canVerify, false);
  assert.doesNotMatch(JSON.stringify(data), /evil.invalid|buyer@|operationKey|gid:|customerName|shopifyReturnId/);
  assert.equal(state.reads.filter(q => q.includes("PreventionCatalog")).length, 1);
  state.products[0].media.nodes[0].preview.image.url = "https://evil.invalid";
  state.paid = false;
  const manual = await load(`case=${request.id}`);
  assert.equal(manual.advisor, false);
  assert.equal(manual.rows[0].canPreview, true);
  assert.equal(manual.rows[0].details.originalImage, null);
  assert.deepEqual(state.writes, []);
  assert.ok(!state.reads.some(q => q.includes("returnCalculate")));
});

test("exchange queue prioritizes archived flags, fee holds and incomplete links even without current risk records", async t => {
  const { create, load } = await queueFixture(t);
  const snapshot = { recommendation: "review", policy: "Standard", explanation: "Review this request", flagged: false,
    orderedAt: null, deadline: null, currency: "EUR", amount: "7.25", restockingFee: 0 };
  await create("regular", { policyReview: snapshot });
  await create("archived", { policyReview: { ...snapshot, flagged: true } });
  await create("fee", { policyReview: { ...snapshot, restockingFee: 5 } });
  await create("no-link", { status: "EXCHANGE", operation: "exchange_open" });
  await create("missing", { exchange: {} });
  await create("unrelated", { exchange: undefined });
  const result = await load("focus=attention");
  assert.deepEqual(result.rows.map(r => r.orderName), ["archived", "fee", "missing", "no-link"]);
  assert.ok(result.rows[0].flagged);
  assert.ok(result.rows[1].fee);
  assert.ok(result.rows.slice(1).every(r => !r.canPreview && !r.canVerify));
  assert.deepEqual((await load("focus=requests")).rows.map(r => r.orderName), ["regular"]);
  assert.equal(result.counts.all, 5);
});
