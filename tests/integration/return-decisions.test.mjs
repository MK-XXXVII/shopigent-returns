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
let handleMcpRequest, reservePortalReturns;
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
  ({ reservePortalReturns } = await import("../../app/lib/portal-requests.server.ts"));
  process.env.CONFIRMATION_TOKEN_SECRET = randomBytes(32).toString("hex");
});

after(async () => {
  await prisma.$disconnect();
  await server.stop();
  await db.close();
  rmSync(folder, { recursive: true, force: true });
});

const item = { id: "22", variantId: "gid://shopify/ProductVariant/2", title: "Sample", price: "50.00", quantity: 1, sku: "" };
const call = (name, args, tenant = shop) => handleMcpRequest({ method: "tools/call", id: 1, params: { name, arguments: args } }, tenant);

test("merchant and agent see the portal policy snapshot even after policies change", async () => {
  const contactHash = randomUUID(), tokenHash = randomUUID();
  await prisma.portalSession.create({ data: { shop, contactHash, tokenHash, expiresAt: new Date(Date.now() + 60_000) } });
  const policy = await prisma.policy.create({ data: { shop, name: "30 days", conditions: [
    { field: "maxDays", operator: "lte", value: 30 }, { field: "maxAmount", operator: "lte", value: 100 },
    { field: "autoApprove", operator: "eq", value: true },
  ] } });
  const [{ record }] = await reservePortalReturns(prisma, { shop, email, contactHash, tokenHash }, "other", [{
    orderId: "11", orderName: "#11", items: [item], orderedAt: new Date(Date.now() - 86400000).toISOString(), fulfilled: true, currency: "EUR",
  }]);
  await prisma.policy.delete({ where: { id: policy.id } });
  assert.equal(record.status, "PENDING");
  assert.equal(record.policyReview.recommendation, "approve");
  assert.equal(await prisma.decisionLog.count({ where: { returnId: record.id, action: "policy_review" } }), 1);
  for (const name of ["analyze_return", "get_policy_recommendation"]) {
    const result = await call(name, { returnId: record.id });
    const report = JSON.parse(result.result.content[0].text);
    assert.deepEqual(report.review, record.policyReview);
    assert.equal(report.advisoryOnly, true);
    assert.ok(report.draft);
    assert.equal((await call(name, { returnId: record.id }, other)).error.code, -32602);
  }
});

test("agents cannot self-confirm, approve, deny, or read other shops", async () => {
  const row = await prisma.returnRequest.create({ data: { shop: other, orderId: "21", items: [item] } });
  await prisma.shop.create({ data: { shop, id: shop, planName: "pro" } });
  const list = await handleMcpRequest({ method: "tools/list", id: 2 }, shop);
  for (const name of ["issue_confirmation_token", "approve_return", "deny_return"]) {
    assert.ok(!list.result.tools.some((tool) => tool.name === name));
    assert.equal((await call(name, { returnId: row.id })).error.code, -32601);
  }
  assert.equal((await call("check_fraud", { returnId: row.id })).error.code, -32602);
  assert.ok(!(await call("list_returns", { shop: other })).result.content[0].text.includes(row.id));
});

test("quick action cannot turn an agent key into a refund or approval", async () => {
  const { createHash } = await import("node:crypto");
  const { action } = await import("../../app/routes/api.quick-action.tsx");
  const bearer = randomUUID();
  await prisma.shop.upsert({ where: { shop }, update: { mcpApiKeyHash: createHash("sha256").update(bearer).digest("hex") },
    create: { shop, id: shop, mcpApiKeyHash: createHash("sha256").update(bearer).digest("hex") } });
  const row = await prisma.returnRequest.create({ data: { shop, orderId: "23" } });
  const request = new Request(`${origin}/api/quick-action`, { method: "POST", headers: { authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ action: "issue_token", returnId: row.id }) });
  assert.equal((await action({ request })).status, 403);
});

// Transport boundary only: exercise the real Shopify query construction and Prisma writes.
const gid = "gid://shopify/Order/901";
const lineId = "gid://shopify/LineItem/22";
const payment = "gid://shopify/OrderTransaction/1";
const money = (amount, currencyCode = "EUR") => ({ presentmentMoney: { amount, currencyCode } });
function estimate() {
  return { data: { order: { id: gid, refundable: true, presentmentCurrencyCode: "EUR", suggestedRefund: {
    amountSet: money("42.35"), maximumRefundableSet: money("80.00"), totalTaxSet: money("7.35"),
    discountedSubtotalSet: money("35.00"), refundLineItems: [{ lineItem: { id: lineId, refundableQuantity: 2 }, quantity: 1 }],
    suggestedTransactions: [{ kind: "SUGGESTED_REFUND", gateway: "shopify_payments", amountSet: money("42.35"),
      parentTransaction: { id: payment, status: "SUCCESS", kind: "SALE", manualPaymentGateway: false } }],
  } } } };
}
function receipt() {
  return { data: { refundCreate: { userErrors: [], refund: {
    id: "gid://shopify/Refund/555", order: { id: gid }, totalRefundedSet: money("42.35"),
    transactions: { pageInfo: { hasNextPage: false }, nodes: [{ status: "SUCCESS", kind: "REFUND", parentTransaction: { id: payment }, amountSet: money("42.35") }] },
  } } } };
}
const candidate = (data = {}) => prisma.returnRequest.create({ data: { shop, orderId: "901", status: "APPROVED", items: [item], ...data } });
const reload = (row) => prisma.returnRequest.findUniqueOrThrow({ where: { id: row.id }, include: { decisionLogs: true } });
function transport(t, mutate = receipt, calculate = estimate) {
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(new URL(url).host, shop);
    const body = JSON.parse(opts.body);
    if (body.query.includes("refundCreate")) {
      writes.push(body);
      return Response.json(await mutate());
    }
    assert.match(body.query, /suggestedRefund/);
    return Response.json(await calculate());
  });
  return writes;
}
async function step(row, confirmation) {
  const { refundStep } = await import("../../app/lib/refund.server.ts");
  return refundStep(prisma, row, key, confirmation);
}
test("Shopify quotes the selected quantity after discounts and tax; concurrent confirmations claim once", async (t) => {
  const writes = transport(t);
  const row = await candidate();
  const quote = await step(row);
  assert.equal(quote.amount, "42.35");
  assert.equal(quote.tax, "7.35");
  assert.equal(quote.currency, "EUR");
  assert.equal(writes.length, 0);
  const outcomes = await Promise.all([step(row, quote.token), step(row, quote.token)]);
  assert.equal(outcomes.filter((r) => r.success).length, 1);
  assert.equal(writes.length, 1);
  const [{ query, variables }] = writes;
  assert.match(query, /@idempotent\(key: \$key\)/);
  assert.deepEqual(variables.input.refundLineItems, [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }]);
  assert.equal(variables.input.transactions[0].amount, "42.35");
  assert.equal(variables.input.transactions[0].parentId, payment);
  assert.equal(variables.input.notify, false);
  const saved = await reload(row);
  assert.equal(saved.operationKey, variables.key);
  assert.equal(saved.status, "REFUNDED");
  assert.equal(saved.refundCurrency, "EUR");
  assert.equal(saved.refundAmount.toString(), "42.35");
  assert.ok(saved.decisionLogs.some((log) => log.action === "refund_confirmed"));
});

for (const scenario of ["timeout", "userErrors", "pending", "mismatch", "missing ID", "graphql"]) {
  test(`${scenario}: uncertain payments stay locked without a refund record, email or second mutation`, async (t) => {
    const writes = transport(t, () => {
      if (scenario === "timeout") throw new Error("Unavailable");
      const response = receipt();
      const result = response.data.refundCreate;
      if (scenario === "userErrors") result.userErrors.push({ field: "input" });
      if (scenario === "pending") result.refund.transactions.nodes[0].status = "PENDING";
      if (scenario === "mismatch") result.refund.totalRefundedSet = money("99");
      if (scenario === "missing ID") delete result.refund.id;
      if (scenario === "graphql") response.errors = [{ message: "error" }];
      return response;
    });
    const row = await candidate({ customerEmail: email });
    const quote = await step(row);
    assert.ok((await step(row, quote.token)).error);
    const saved = await reload(row);
    assert.equal(saved.operation, "review_refund");
    assert.equal(saved.refundAmount, null);
    assert.equal(saved.status, "APPROVED");
    assert.ok((await step(saved, quote.token)).error);
    assert.equal(writes.length, 1);
    assert.equal(globalThis.fetch.mock.calls.length, 3);
  });
}

test("refuse stale previews, mismatched currencies, missing lines and insufficient balances", async (t) => {
  const data = estimate();
  const writes = transport(t, receipt, () => data);
  const suggestion = data.data.order.suggestedRefund;
  const row = await candidate();
  const quote = await step(row);
  suggestion.totalTaxSet = money("8");
  assert.ok((await step(row, quote.token)).error);
  suggestion.totalTaxSet = money("7.35", "USD");
  assert.ok((await step(row)).error);
  suggestion.totalTaxSet = money("7.35");
  suggestion.maximumRefundableSet = money("40");
  assert.ok((await step(row)).error);
  suggestion.maximumRefundableSet = money("50");
  suggestion.refundLineItems[0].lineItem.refundableQuantity = 0;
  assert.ok((await step(row)).error);
  for (const status of ["PENDING", "DENIED", "CLOSED", "REFUNDED", "EXCHANGE"]) assert.ok((await step({ ...row, status })).error);
  assert.equal(writes.length, 0);
});

test("blocked and completed payments survive a live status refresh", async (t) => {
  const { syncReturnFromShopify } = await import("../../app/lib/shopify-sync.server.ts");
  const ret = "gid://shopify/Return/952";
  await prisma.session.create({ data: { shop, state: "", accessToken: key } });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: { return: { id: ret, status: "CLOSED" } } }));
  for (const row of [await candidate({ status: "REFUNDED", shopifyReturnId: ret }), await candidate({ operation: "review_refund", operationKey: randomUUID(), shopifyReturnId: ret })]) {
    await syncReturnFromShopify(shop, ret, row.id);
    assert.equal((await reload(row)).status, row.status);
  }
});

test("approval is scoped to the chosen decision and never issues a refund", async (t) => {
  const { decide } = await import("../../app/lib/return-actions.server.ts");
  const row = await candidate({ status: "PENDING", shopifyReturnId: "gid://shopify/Return/23" });
  const calls = t.mock.method(globalThis, "fetch", async (url, opts) => {
    const { query } = JSON.parse(opts.body);
    assert.match(query, /returnApproveRequest/);
    return Response.json({ data: { returnApproveRequest: { return: { id: row.shopifyReturnId, status: "OPEN" }, userErrors: [] } } });
  });
  const { token } = await decide(prisma, row, key, "approve");
  assert.ok((await decide(prisma, row, key, "deny", token)).error);
  assert.ok((await decide(prisma, row, key, "approve", token)).success);
  assert.ok((await decide(prisma, row, key, "approve", token)).error);
  assert.equal(calls.mock.calls.length, 1);
  const saved = await reload(row);
  assert.equal(saved.status, "APPROVED");
  assert.equal(saved.operationKey, null);
  assert.equal(saved.refundAmount, null);
});

test("an unconfirmed approval cannot notify success or move a pending return", async (t) => {
  const { decide } = await import("../../app/lib/return-actions.server.ts");
  const row = await candidate({ status: "PENDING", shopifyReturnId: "gid://shopify/Return/20" });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: { returnApproveRequest: { return: { id: row.shopifyReturnId, status: "REQUESTED" }, userErrors: [] } } }));
  const { token } = await decide(prisma, row, key, "approve");
  assert.ok((await decide(prisma, row, key, "approve", token)).error);
  assert.equal((await reload(row)).status, "PENDING");
});

test("creation uses the correct fulfilled order line even when variants repeat", async (t) => {
  const { createShopifyReturn } = await import("../../app/lib/shopify-return.server.ts");
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const { query, variables } = JSON.parse(opts.body);
    if (query.includes("fulfillmentLineItems")) return Response.json({ data: { order: { id: gid, fulfillments: [{ fulfillmentLineItems: {
      edges: [20, 22].map((id) => ({ node: { id: `gid://shopify/FulfillmentLineItem/${id}`, quantity: 1,
        lineItem: { id: `gid://shopify/LineItem/${id}`, variant: { id: item.variantId } } } })),
    } }] } } });
    payloads.push(variables.input);
    return Response.json({ data: { returnRequest: { return: { id: "gid://shopify/Return/3", status: "REQUESTED" }, userErrors: [] } } });
  });
  await createShopifyReturn(shop, key, gid, [item]);
  assert.equal(payloads[0].returnLineItems[0].fulfillmentLineItemId, "gid://shopify/FulfillmentLineItem/22");
  await createShopifyReturn(shop, key, gid, [{ ...item, quantity: 2 }]);
  assert.equal(payloads.length, 1);
});

test("an eligible agent can save a clearly attributed proposal, not change a decision or pay", async (t) => {
  const fixture = partnerFixture(t, shop, "pro-v2");
  await prisma.session.upsert({ where: { shop_isOnline: { shop, isOnline: false } }, update: { accessToken: key },
    create: { shop, state: "fixture", accessToken: key } });
  const pro = fixture.contract;
  fixture.contract = null;
  const row = await candidate({ status: "PENDING" });
  const args = { returnId: row.id, recommendation: "review", reason: "Check the seal before accepting this item." };
  await prisma.shop.upsert({ where: { shop }, update: { planStatus: "cancelled" }, create: { shop, id: shop, planName: "pro", planStatus: "cancelled" } });
  assert.ok((await call("suggest_resolution", args)).error);
  await prisma.shop.update({ where: { shop }, data: { planName: "pro", planStatus: "active" } });
  assert.ok((await call("suggest_resolution", args)).error);
  fixture.contract = pro;
  assert.ok((await call("suggest_resolution", { ...args, recommendation: "refund" })).error);
  const foreign = await candidate({ shop: other, status: "PENDING" });
  assert.ok((await call("suggest_resolution", { ...args, returnId: foreign.id })).error);
  assert.ok((await call("suggest_resolution", args)).result);
  const saved = await reload(row);
  assert.equal(saved.aiDecision.reason, args.reason);
  assert.equal(saved.status, "PENDING");
  assert.equal(saved.refundAmount, null);
  assert.equal(saved.decisionLogs[0].actor, "agent");
  assert.equal((await reload(foreign)).aiDecision, null);
});

test("merchant action previews before payment, rejects bare POST and scopes records by shop", async (t) => {
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop, accessToken: key } }));
  const { action, loader } = await import("../../app/routes/returns.$id.tsx");
  const writes = transport(t);
  const submit = (row, fields) => action({ params: { id: row.id }, request: new Request(origin, {
    method: "POST", body: new URLSearchParams(fields),
  }) });
  const row = await candidate();
  const foreign = await candidate({ shop: other });
  const loaded = await (await loader({ params: { id: row.id }, request: new Request(origin) })).json();
  assert.ok(!("operationKey" in loaded.record));
  await assert.rejects(loader({ params: { id: foreign.id }, request: new Request(origin) }), { status: 404 });
  assert.equal((await submit(foreign, { _action: "preview_refund" })).status, 404);
  assert.equal((await submit(row, { _action: "process_refund" })).status, 400);
  const preview = await (await submit(row, { _action: "preview_refund" })).json();
  assert.equal(preview.currency, "EUR");
  assert.equal(writes.length, 0);
  const response = await submit(row, { _action: "process_refund", confirmationToken: preview.token });
  assert.ok((await response.json()).success);
  assert.equal(writes.length, 1);
});

test("policy changes cannot modify another tenant and a zero-day limit is not increased", async (t) => {
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop } }));
  const { action } = await import("../../app/routes/policies.tsx");
  const submit = (fields) => action({ request: new Request(origin, { method: "POST", body: new URLSearchParams(fields) }) });
  const row = await prisma.policy.create({ data: { shop: other, name: "Private" } });
  await submit({ _action: "toggle", id: row.id });
  assert.equal((await prisma.policy.findUniqueOrThrow({ where: { id: row.id } })).isActive, true);
  await submit({ _action: "create", name: "Zero", maxDays: "0", maxAmount: "0", restockingFee: "0", description: "" });
  const saved = await prisma.policy.findFirstOrThrow({ where: { shop, name: "Zero" } });
  assert.equal(saved.conditions[0].value, 0);
  assert.equal(saved.conditions[1].value, 0);
});

test("reported totals never add currencies together", async () => {
  const { refundTotals } = await import("../../app/lib/refund.server.ts");
  for (const [refundCurrency, refundAmount] of [["EUR", "3.4"], ["EUR", "0.6"], ["USD", "5.2"], [null, "10"]]) {
    await candidate({ shop: other, status: "REFUNDED", refundCurrency, refundAmount });
  }
  assert.equal(await refundTotals(prisma, other), "EUR 4.00 · USD 5.20 · 1 unverified");
});

test("a failed order lookup never falls back to a mutation, even at confirmation", async (t) => {
  const row = await candidate();
  const writes = transport(t, receipt, () => { throw new Error("Unavailable"); });
  assert.ok((await step(row, "missing")).error);
  assert.equal(writes.length, 0);
  assert.equal((await reload(row)).operationKey, null);
});

test("split payments must reconcile all successful transactions before customer notification", async (t) => {
  const row = await candidate({ customerEmail: email });
  const allocated = estimate();
  const first = allocated.data.order.suggestedRefund.suggestedTransactions[0];
  first.amountSet = money("40");
  const secondId = "gid://shopify/OrderTransaction/2";
  allocated.data.order.suggestedRefund.suggestedTransactions.push({ ...first, amountSet: money("2.35"), parentTransaction: { ...first.parentTransaction, id: secondId } });
  const complete = receipt();
  const nodes = complete.data.refundCreate.refund.transactions.nodes;
  nodes[0].amountSet = money("40");
  nodes.push({ ...nodes[0], parentTransaction: { id: secondId }, amountSet: money("2.35") });
  const notifications = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (!body.query) {
      notifications.push({ status: (await reload(row)).status, text: body.text });
      return new Response(null, { status: 200 });
    }
    return Response.json(body.query.includes("refundCreate") ? complete : allocated);
  });
  const { token } = await step(row);
  assert.equal(notifications.length, 0);
  assert.ok((await step(row, token)).success);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].status, "REFUNDED");
  assert.match(notifications[0].text, /EUR 42.35/);
});

test("a non-success HTTP response cannot approve a return", async (t) => {
  const { decide } = await import("../../app/lib/return-actions.server.ts");
  const row = await candidate({ status: "PENDING", shopifyReturnId: "gid://shopify/Return/55" });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: { returnApproveRequest: { return: { id: row.shopifyReturnId, status: "OPEN" }, userErrors: [] } } }, { status: 502 }));
  const { token } = await decide(prisma, row, key, "approve");
  assert.ok((await decide(prisma, row, key, "approve", token)).error);
  assert.equal((await reload(row)).status, "PENDING");
});

test("a verified refusal without a refund unlocks a fresh preview, not replay of the previous token", async (t) => {
  const row = await candidate();
  const writes = transport(t, () => ({ data: { refundCreate: { refund: null, userErrors: [{ field: ["input", "transactions"] }] } } }));
  const { token } = await step(row);
  assert.ok((await step(row, token)).error);
  const saved = await reload(row);
  assert.equal(saved.operation, null);
  assert.equal(saved.operationKey, null);
  assert.equal(saved.refundAmount, null);
  assert.ok(saved.decisionLogs.some((log) => log.action === "refund_rejected"));
  assert.ok((await step(saved, token)).error);
  assert.ok((await step(saved)).token);
  assert.equal(writes.length, 1);
});

test("Shopify rejecting an approval leaves a pending request available for a new decision", async (t) => {
  const { decide } = await import("../../app/lib/return-actions.server.ts");
  const row = await candidate({ status: "PENDING", shopifyReturnId: "gid://shopify/Return/221" });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: { returnApproveRequest: { return: null, userErrors: [{ message: "Rejected" }] } } }));
  const { token } = await decide(prisma, row, key, "approve");
  assert.ok((await decide(prisma, row, key, "approve", token)).error);
  const saved = await reload(row);
  assert.equal(saved.operation, null);
  assert.equal(saved.status, "PENDING");
  assert.ok(saved.decisionLogs.some((log) => log.action === "approve_rejected"));
});

test("totals explicitly disclose refunded returns without verified amounts", async () => {
  const tenant = "unpriced.myshopify.com";
  const { refundTotals } = await import("../../app/lib/refund.server.ts");
  await candidate({ shop: tenant, status: "REFUNDED", refundId: "123" });
  await candidate({ shop: tenant, status: "REFUNDED", refundCurrency: "EUR", refundAmount: "4" });
  assert.equal(await refundTotals(prisma, tenant), "EUR 4.00 · 1 unverified");
});

test("an incomplete refusal payload stays locked for investigation", async (t) => {
  const row = await candidate();
  transport(t, () => ({ data: { refundCreate: { refund: null, userErrors: [null] } } }));
  const { token } = await step(row);
  assert.ok((await step(row, token)).error);
  assert.equal((await reload(row)).operation, "review_refund");
});

test("refund claim persists exact payment evidence before dispatch without exposing the private key in the note", async (t) => {
  const row = await candidate();
  let claim;
  const writes = transport(t, async () => {
    claim = await reload(row);
    throw new Error("interrupted");
  });
  await step(row, (await step(row)).token);
  const { input, key: operationKey } = writes[0].variables;
  assert.match(input.note, /^Shopigent Returns [a-f0-9]{64}$/);
  assert.ok(!input.note.includes(operationKey));
  assert.equal(claim.operationKey, operationKey);
  assert.deepEqual(claim.decisionLogs.find(l => l.action === "refund_started").details, {
    reference: input.note, orderId: gid, amount: "42.35", currency: "EUR",
    items: [{ lineItemId: lineId, quantity: 1 }], payments: [{ parentId: payment, amount: "42.35" }],
  });
});

// Interrupt the original request, then exercise the authenticated route with a read-only transport.
async function interruption(t, crash = false) {
  const row = await candidate({ customerEmail: email });
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop, accessToken: key } }));
  const { action } = await import("../../app/routes/returns.$id.tsx");
  const check = async (target = row, fields = { _action: "verify_refund" }) => {
    const response = await action({ params: { id: target.id }, request: new Request(origin, {
      method: "POST", body: new URLSearchParams(fields),
    }) });
    return { status: response.status, ...await response.json() };
  };
  const refund = receipt().data.refundCreate.refund;
  const tx = refund.transactions.nodes[0];
  tx.id = "gid://shopify/OrderTransaction/2";
  refund.refundLineItems = { pageInfo: { hasNextPage: false }, nodes: [{ quantity: 1, lineItem: { id: lineId } }] };
  const order = { id: gid, refunds: [] };
  const calls = [], mail = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url === `${origin}/mail`) {
      mail.push((await reload(row)).status);
      return Response.json({});
    }
    const { query, variables } = JSON.parse(opts.body);
    calls.push({ query, variables, host: new URL(url).host });
    if (query.includes("suggestedRefund")) return Response.json(estimate());
    if (query.includes("refundCreate")) {
      refund.note = variables.input.note;
      order.refunds.push({ id: refund.id, note: refund.note });
      if (crash) return Response.json(receipt());
      throw new Error("lost response");
    }
    if (query.includes("RecoveryIndex")) return Response.json({ data: { order } });
    if (query.includes("RecoveryReceipt")) return Response.json({ data: { refund } });
    throw new Error("Unexpected request");
  });
  const { token } = await step(row);
  if (crash) {
    await db.exec(`ALTER TABLE "DecisionLog" ADD CONSTRAINT stop_commit CHECK (action <> 'refund_confirmed') NOT VALID`);
    try { await assert.rejects(step(row, token), /stop_commit/); }
    finally { await db.exec(`ALTER TABLE "DecisionLog" DROP CONSTRAINT stop_commit`); }
  } else assert.ok((await step(row, token)).error);
  const reads = calls.length;
  t.after(() => {
    assert.equal(calls.filter(c => c.query.includes("refundCreate")).length, 1);
    assert.ok(calls.slice(reads).every(c => c.host === shop && /^query Recovery/.test(c.query)));
  });
  return { row, check, order, refund, tx, mail, queries: () => calls.slice(reads) };
}

test("merchant recovery confirms one exact receipt once, even on parallel checks and replay", async (t) => {
  const { row, check, order, refund, queries, mail } = await interruption(t);
  order.refunds.unshift({ id: "gid://shopify/Refund/556", note: "unrelated" });
  const foreign = await candidate({ shop: other });
  assert.equal((await check(foreign)).status, 404);
  assert.equal((await check(row, [ ["_action", "verify_refund"], ["_action", "process_refund"] ])).status, 400);
  assert.equal(queries().length, 0);
  const results = await Promise.all([check(), check()]);
  assert.equal(results.filter(r => r.success).length, 1);
  const saved = await reload(row);
  assert.equal(saved.status, "REFUNDED");
  assert.equal(saved.refundId, refund.id);
  assert.equal(saved.refundAmount.toString(), "42.35");
  assert.equal(saved.refundCurrency, "EUR");
  assert.equal(saved.decisionLogs.filter(l => l.action === "refund_reconciled").length, 1);
  assert.ok(queries().every(c => c.variables.id === (c.query.includes("Index") ? gid : refund.id)));
  const count = queries().length;
  assert.ok((await check()).error);
  assert.equal(queries().length, count);
  assert.deepEqual(mail, ["REFUNDED"]);
});

test("interrupted local commit can recover after the in-flight window", async (t) => {
  const { row, check, queries, mail } = await interruption(t, true);
  assert.equal((await reload(row)).operation, "refund");
  assert.ok((await check()).error);
  assert.equal(queries().length, 0);
  await prisma.returnRequest.update({ where: { id: row.id }, data: { updatedAt: new Date(Date.now() - 120000) } });
  assert.ok((await check()).success);
  assert.deepEqual(mail, ["REFUNDED"]);
});

test("pending and failed transactions remain locked and visible until a proven success", async (t) => {
  const { row, check, tx, refund, mail } = await interruption(t);
  const initial = await reload(row);
  for (const [status, operation] of [["AWAITING_RESPONSE", "pending_refund"], ["PENDING", "pending_refund"], ["FAILURE", "failed_refund"], ["UNKNOWN", "review_refund"]]) {
    tx.status = status;
    refund.totalRefundedSet = money("0");
    await check();
    const saved = await reload(row);
    assert.equal(saved.operation, operation);
    assert.equal(saved.operationKey, initial.operationKey);
    assert.equal(saved.refundId, null);
    assert.equal(saved.refundAmount, null);
    assert.ok((await step(saved)).error);
    assert.deepEqual(mail, []);
  }
  tx.status = "SUCCESS";
  refund.totalRefundedSet = money("42.35");
  assert.ok((await check()).success);
});

test("no proof, duplicate references, wrong identity, incomplete or inconsistent receipts cannot settle", async (t) => {
  const { row, order, check, refund, mail, queries } = await interruption(t);
  const original = structuredClone(refund);
  const entry = order.refunds.pop();
  for (const entries of [[], [{ ...entry, note: "other" }], [entry, { ...entry, id: "gid://shopify/Refund/777" }]]) {
    order.refunds = entries;
    assert.ok((await check()).error);
  }
  assert.equal(queries().filter(c => c.query.includes("Receipt")).length, 0);
  order.refunds = [entry];
  for (const change of [r => r.id += "1", r => r.note += "!", r => r.order.id += "1", r => r.refundLineItems.nodes[0].quantity++,
    r => r.refundLineItems.nodes[0].lineItem.id += "1", r => r.refundLineItems.pageInfo.hasNextPage = true,
    r => r.transactions.pageInfo.hasNextPage = true, r => r.transactions.nodes[0].parentTransaction.id += "1",
    r => r.transactions.nodes[0].amountSet = money("42.35", "USD"), r => r.transactions.nodes[0].amountSet = money("42.34"),
    r => r.transactions.nodes.push({ ...r.transactions.nodes[0], status: "FAILURE" }), r => r.totalRefundedSet = money("42.36")]) {
    Object.assign(refund, structuredClone(original));
    change(refund);
    assert.ok((await check()).error);
    assert.equal((await reload(row)).operation, "review_refund");
  }
  assert.ok(queries().some(c => c.query.includes("Receipt")));
  const count = queries().length;
  const legacy = await candidate({ operationKey: randomUUID(), operation: "review_refund" });
  assert.match((await check(legacy)).error, /manual/i);
  assert.equal(queries().length, count);
  assert.deepEqual(mail, []);
});

test("dashboard surfaces older open refunds across pages and excludes private keys, settled and foreign rows", async (t) => {
  const tenant = "queue.myshopify.com";
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant } }));
  const { loader } = await import("../../app/routes/_index.tsx");
  const list = await import("../../app/routes/returns._index.tsx");
  const page = async (n) => (await loader({ request: new Request(`${origin}/?refundPage=${n}`) })).json();
  const ids = [];
  for (const operation of ["review_refund", "pending_refund", "failed_refund", "refund", "review_refund", "review_refund"]) {
    const row = await candidate({ shop: tenant, operation, operationKey: randomUUID(), customerEmail: email });
    ids.push(row.id);
  }
  for (let i = 0; i < 11; i++) await candidate({ shop: tenant, status: "REFUNDED", operation: "confirmed", operationKey: randomUUID() });
  const first = await page("bad");
  const last = await page(999);
  assert.equal(first.queue.total, 6);
  assert.equal(first.queue.page, 1);
  assert.equal(last.queue.page, 2);
  assert.equal(first.queue.rows.length, 5);
  assert.deepEqual([...first.queue.rows, ...last.queue.rows].map(r => r.id).sort(), ids.sort());
  assert.ok(first.recentReturns.every(r => !ids.includes(r.id)));
  const listing = await (await list.loader({ request: new Request(origin) })).json();
  assert.doesNotMatch(JSON.stringify([first, last, listing]), /operationKey|customerEmail|policyReview/);
});

function partnerFixture(t, tenant, handle = "growth-v2") {
  const partner = randomUUID();
  const env = { SHOPIFY_PARTNER_ID: "123", SHOPIFY_PARTNER_ACCESS_TOKEN: partner,
    SHOPIFY_GROWTH_HANDLE: "growth-v2", SHOPIFY_PRO_HANDLE: "pro-v2" };
  const prior = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const k of Object.keys(env)) {
      if (prior[k] === undefined) delete process.env[k]; else process.env[k] = prior[k];
    }
  });
  const shop = { id: "gid://shopify/Shop/42", myshopifyDomain: tenant };
  const app = { id: "gid://shopify/App/22" };
  const plan = { shop, billingPeriod: "EVERY_30_DAYS", cancelAtEndOfCycle: false, trialEndsAt: null,
    currentBillingCycle: { startTime: new Date(Date.now() - 86400000).toISOString(), endTime: new Date(Date.now() + 29 * 86400000).toISOString() },
    items: [{ handle, price: { active: true, __typename: "FlatRatePrice", currency: "USD", amount: handle === "pro-v2" ? "79.00" : "29.00" } }],
    pendingUpdate: null };
  const fixture = { calls: [], contract: plan, errors: [], partner, app, shop };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const { query, variables } = JSON.parse(opts.body);
    const credential = new Headers(opts.headers).get("x-shopify-access-token");
    fixture.calls.push({ url, query, variables, redirect: opts.redirect, expectedCredential: credential === (new URL(url).host === tenant ? key : partner) });
    if (query.includes("PreventionCatalog")) return Response.json({ data: { shop: fixture.catalogShop ?? shop, nodes: fixture.products } });
    if (new URL(url).host === tenant) return Response.json({ data: { shop, currentAppInstallation: { app } } });
    return Response.json({ data: { activeSubscription: fixture.contract }, errors: fixture.errors });
  });
  return fixture;
}

test("hosted billing never grants a plan on click and only shows the verified current shop", async (t) => {
  const tenant = "hosted.myshopify.com";
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant, accessToken: key } }));
  const fixture = partnerFixture(t, tenant);
  const { action, loader } = await import("../../app/routes/app.billing.tsx");
  const request = new Request(`${origin}/app/billing?plan_handle=pro&shop=${other}`);
  const click = await action({ request: new Request(request.url, { method: "POST", body: new URLSearchParams({ planKey: "pro" }) }) });
  assert.equal(await prisma.shop.count({ where: { shop: tenant } }), 0);
  assert.equal(click.status, 405);
  const load = async () => (await loader({ request })).json();
  const view = await load();
  assert.equal(view.plan.tier, "growth");
  assert.equal(view.plan.state, "active");
  assert.equal(view.usage.used, 0);
  assert.equal(view.pricingUrl, "https://admin.shopify.com/store/hosted/charges/shopigent-returns/pricing_plans");
  assert.equal(fixture.calls.length, 2);
  assert.ok(fixture.calls.every(x => x.expectedCredential && x.redirect === "error" && !x.query.includes("mutation")));
  assert.equal(fixture.calls[1].url, "https://partners.shopify.com/123/api/2026-07/graphql.json");
  assert.deepEqual(fixture.calls[1].variables, { appId: fixture.app.id, shopId: fixture.shop.id });
  assert.ok(!JSON.stringify(view).includes(fixture.partner));
  fixture.errors = [{ message: "unavailable" }];
  assert.equal((await load()).plan.state, "unverified");
  fixture.errors = [];
  fixture.contract = null;
  assert.equal((await load()).plan.state, "free");
});

async function submitOrders(tenant, ids, accessToken) {
  const contactHash = randomUUID(), tokenHash = randomUUID();
  await prisma.portalSession.create({ data: { shop: tenant, contactHash, tokenHash, expiresAt: new Date(Date.now() + 60000) } });
  const result = await reservePortalReturns(prisma, { shop: tenant, email, contactHash, tokenHash }, "wrong_size",
    ids.map(orderId => ({ orderId, orderName: `#${orderId}`, items: [item, { ...item, id: "23" }],
      orderedAt: new Date().toISOString(), fulfilled: true, currency: "EUR" })), accessToken);
  return { result, tokenHash };
}

test("quota counts orders, not items, and rejects an entire batch before consuming the session", async () => {
  const tenant = "limit.myshopify.com";
  const ids = Array.from({ length: 9 }, (_, i) => String(i + 10));
  assert.equal((await submitOrders(tenant, ids)).result.length, 9);
  assert.equal((await submitOrders(tenant, ids)).result, null);
  const { result, tokenHash } = await submitOrders(tenant, ["200", "201"]);
  assert.ok(result === "limit");
  assert.equal(await prisma.portalSession.count({ where: { tokenHash } }), 1);
  assert.equal(await prisma.returnRequest.count({ where: { shop: tenant } }), 9);
  const competing = await Promise.all([submitOrders(tenant, ["202"]), submitOrders(tenant, ["203"])]);
  assert.equal(competing.filter(x => x.result === "limit").length, 1);
  assert.equal(await prisma.returnRequest.count({ where: { shop: tenant } }), 10);
  await prisma.returnRequest.deleteMany({ where: { shop: tenant } });
  assert.ok((await submitOrders(tenant, ["204"])).result === "limit");
  assert.equal((await submitOrders("separate.myshopify.com", ["204"])).result.length, 1);
});

test("MCP discovery and execution follow the current plan; Pro trends contain only aggregate categories", async (t) => {
  const tenant = "tools.myshopify.com";
  const fixture = partnerFixture(t, tenant);
  const { loader } = await import("../../app/routes/api.mcp.ts");
  const names = async () => (await handleMcpRequest({ method: "tools/list", id: 2 }, tenant)).result.tools.map(x => x.name);
  await prisma.shop.create({ data: { shop: tenant, id: tenant, planName: "pro", planStatus: "active" } });
  await prisma.session.create({ data: { shop: tenant, state: "fixture", accessToken: key } });
  const tools = await names();
  assert.ok(tools.includes("suggest_resolution"));
  assert.ok(!tools.includes("prevention_signals"));
  assert.equal((await call("prevention_signals", {}, tenant)).error.code, -32001);
  fixture.contract.items = [{ handle: "pro-v2", price: { ...fixture.contract.items[0].price, amount: "79" } }];
  assert.ok((await names()).includes("prevention_signals"));
  await candidate({ shop: tenant, reason: "wrong_size" });
  await candidate({ shop: tenant, reason: email });
  await candidate({ shop: other, reason: "wrong_size" });
  const report = JSON.parse((await call("prevention_signals", {}, tenant)).result.content[0].text);
  assert.deepEqual(report.categories, [{ reason: "wrong_size", count: 1 }]);
  assert.equal(report.advisoryOnly, true);
  assert.ok(!JSON.stringify(report).includes(email));
  fixture.contract = null;
  assert.deepEqual(await names(), (await (await loader()).json()).tools);
  assert.ok(!(await names()).includes("suggest_resolution"));
  assert.equal((await call("prevention_signals", {}, tenant)).error.code, -32001);
});

test("dashboard warns at 80%, matches billing boundaries and stops only new submissions on downgrade", async (t) => {
  const tenant = "cycle.myshopify.com";
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant, accessToken: key } }));
  const fixture = partnerFixture(t, tenant);
  const dashboard = await import("../../app/routes/_index.tsx");
  const bill = await import("../../app/routes/app.billing.tsx");
  const load = async route => (await route.loader({ request: new Request(origin) })).json();
  const { startTime, endTime } = fixture.contract.currentBillingCycle;
  const seed = (units, submittedAt) => prisma.portalUsage.create({ data: { shop: tenant, units, submittedAt } });
  await seed(79, new Date());
  await seed(1, new Date(Date.parse(startTime) - 1));
  await seed(1, new Date(endTime));
  assert.equal((await load(dashboard)).usage.warning, false);
  await seed(1, new Date(startTime));
  const home = await load(dashboard);
  assert.deepEqual(home.usage, { used: 80, remaining: 20, warning: true });
  assert.deepEqual(home.usage, (await load(bill)).usage);
  await seed(19, new Date());
  assert.equal((await submitOrders(tenant, ["321"], key)).result.length, 1);
  assert.ok((await submitOrders(tenant, ["322"], key)).result === "limit");
  fixture.contract = null;
  assert.ok((await submitOrders(tenant, ["323"], key)).result === "limit");
  const row = await candidate({ shop: tenant });
  t.mock.restoreAll();
  let mutations = 0;
  t.mock.method(globalThis, "fetch", async (_, opts) => {
    if (JSON.parse(opts.body).query.includes("refundCreate")) { mutations++; return Response.json(receipt()); }
    return Response.json(estimate());
  });
  assert.ok((await step(row, (await step(row)).token)).success);
  assert.equal(mutations, 1);
  assert.equal((await reload(row)).status, "REFUNDED");
});

test("command center prioritizes unresolved work independently of the feed and limits merchant data", async t => {
  const tenant = "command.myshopify.com";
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant, accessToken: key } }));
  const fixture = partnerFixture(t, tenant, "pro-v2");
  const { loader } = await import("../../app/routes/_index.tsx");
  const load = async () => {
    const result = await loader({ request: new Request(`${origin}/?shop=${other}&status=PENDING`) });
    assert.match(result.headers.get("Cache-Control"), /no-store/);
    const data = await result.json();
    assert.doesNotMatch(JSON.stringify(data), /customerName|customerEmail|policyReview|operationKey|private-note|private-title|gid:|@|foreign-data/i);
    return data;
  };
  const empty = await load();
  assert.equal(empty.nextCase, null);
  assert.equal(empty.activePolicies, 0);
  assert.equal(empty.tier, "pro");
  assert.equal(empty.trend.length, 7);
  assert.equal(empty.trend.reduce((n, d) => n + d.count, 0), 0);
  const old = days => new Date(Date.now() - days * 86400000);
  const pending = { shop: tenant, status: "PENDING", createdAt: old(15), orderName: "#801",
    customerEmail: email, customerName: "private-note", notes: "private-note", items: [{ ...item, title: "private-title" }] };
  await candidate({ ...pending, shop: other, orderName: "foreign-data", createdAt: old(30) });
  await candidate({ ...pending, operation: "exchange", operationKey: randomUUID(), createdAt: old(28) });
  await candidate({ ...pending, shopifyReturnId: "gid://shopify/Return/900", createdAt: old(29) });
  const next = await candidate(pending);
  await candidate({ ...pending, createdAt: old(10), orderName: "#803", exchange: { product: "private-note" } });
  await prisma.policy.createMany({ data: [{ shop: tenant, name: "private-note" }, { shop: other, name: "foreign-data" },
    { shop: tenant, name: "Draft", isActive: false }] });
  for (let i = 0; i < 12; i++) await candidate({ shop: tenant, status: "APPROVED", decidedAt: new Date(), createdAt: new Date(), customerEmail: email });
  for (const [currency, value] of [["EUR", "18.20"], ["USD", "55.50"], ["EUR", "20.12"]]) {
    await candidate({ shop: tenant, status: "CLOSED", operation: "exchange_complete", exchangedCurrency: currency, exchangedValue: value });
  }
  await candidate({ shop: tenant, status: "EXCHANGE", operation: "exchange_open", exchangedCurrency: "EUR", exchangedValue: "99" });
  await candidate({ shop: other, status: "CLOSED", operation: "exchange_complete", exchangedCurrency: "EUR", exchangedValue: "90" });
  fixture.products = [{ id: item.variantId, displayName: "Shirt · Large", media: { nodes: [{ preview: { image: { url: "https://cdn.shopify.com/s/files/example.jpg" } } }] } }];
  const home = await load();
  assert.equal(home.nextCase.id, next.id);
  assert.equal(home.nextCase.title, "Shirt · Large");
  assert.match(home.nextCase.image, /cdn\.shopify\.com/);
  assert.equal(home.nextCase.updatedAt, next.updatedAt.toISOString());
  assert.ok(home.recentReturns.every(row => row.id !== next.id));
  assert.equal(home.activePolicies, 1);
  assert.equal(home.stats.pendingReturns, 4);
  assert.equal(home.stats.approvedToday, 12);
  assert.equal(home.stats.openExchanges, 1);
  assert.equal(home.trend.reduce((n, d) => n + d.count, 0), 16);
  assert.deepEqual(home.retained, [{ currency: "EUR", value: "38.32", count: 2 }, { currency: "USD", value: "55.5", count: 1 }]);
  assert.ok(fixture.calls.every(({ query }) => !/mutation|PreventionSales|returnCalculate/.test(query)));
  assert.equal(fixture.calls.filter(({ query }) => query.includes("PreventionCatalog")).length, 1);
  fixture.contract = null;
  fixture.catalogShop = { myshopifyDomain: other };
  const free = await load();
  assert.equal(free.tier, "free");
  assert.equal(free.nextCase.image, null);
  assert.equal(free.nextCase.title, "Variant 2");
});

async function queueFixture(t, tenant) {
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant, accessToken: key } }));
  const fixture = partnerFixture(t, tenant);
  const route = await import("../../app/routes/returns._index.tsx");
  const url = `${origin}/returns?shop=${other}`;
  const load = async (filters = "") => route.loader({ request: new Request(url + filters) });
  const search = async fields => route.action({ request: new Request(url + "&index", {
    method: "POST", body: new URLSearchParams({ _action: "search_returns", ...fields }),
  }) });
  return { fixture, load, search };
}

test("return queue pages through tied dates beyond 50, keeps status links and isolates the store", async t => {
  const tenant = "pages.myshopify.com";
  const { load } = await queueFixture(t, tenant);
  const createdAt = new Date("2026-03-01T10:00:00Z");
  await prisma.returnRequest.createMany({ data: Array.from({ length: 53 }, (_, i) => ({
    shop: tenant, id: `page-${String(i).padStart(2, "0")}`, orderId: String(i + 1), createdAt, customerName: "private-name",
  })) });
  await candidate({ shop: tenant, status: "SHIPPED" });
  await candidate({ shop: other, status: "PENDING", orderName: "foreign-order" });
  const page = async number => {
    const response = await load(`&status=PENDING&page=${number}`);
    assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
    const data = await response.json();
    assert.equal(data.total, 53);
    assert.equal(data.pages, 6);
    assert.equal(data.status, "PENDING");
    assert.doesNotMatch(JSON.stringify(data), /private-name|foreign-order|customerName|customerEmail/);
    return data;
  };
  const rows = [];
  for (let n = 1; n <= 6; n++) rows.push(...(await page(n)).rows);
  assert.deepEqual(rows.map(r => r.id), Array.from({ length: 53 }, (_, i) => `page-${String(i).padStart(2, "0")}`));
  assert.equal((await page(999)).page, 6);
  assert.equal((await load("&status=invalid&page=-4").then(r => r.json())).total, 54);
  assert.equal((await load("&status=SHIPPED").then(r => r.json())).total, 1);
});

test("return queue searches privately across all pages with literal LIKE characters and combined filters", async t => {
  const tenant = "query.myshopify.com";
  const { search, load } = await queueFixture(t, tenant);
  const customerName = "Example_A%z\\Test";
  const old = await candidate({ shop: tenant, customerName, orderName: "#RX901", createdAt: new Date(0), notes: "secret memo" });
  await candidate({ shop: other, customerName, orderName: "#RX901" });
  await candidate({ shop: tenant, customerName: "ExampleXAlongz\\Test", orderName: "#RX902" });
  await candidate({ shop: tenant, status: "DENIED", customerName, orderName: "#RX903" });
  await prisma.returnRequest.createMany({ data: Array.from({ length: 51 }, (_, i) => ({ shop: tenant, orderId: String(i) })) });
  const response = await search({ q: customerName.toLowerCase(), status: "APPROVED", shop: other });
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  const data = await response.json();
  assert.doesNotMatch(JSON.stringify(data), /example_a|secret memo|customerName/i);
  assert.deepEqual(data.rows.map(r => r.id), [old.id]);
  assert.equal((await (await search({ q: "rx901" })).json()).total, 1);
  assert.equal((await (await search({ q: "RX90", sort: "oldest" })).json()).rows[0].id, old.id);
  assert.equal((await (await load("&q=RX90")).json()).total, 54);
  for (const fields of [{ q: "x" }, { q: "x".repeat(81) }, { q: "hi\0there" }, { _action: "refund" }]) {
    assert.equal((await search(fields)).status, 400);
  }
});

test("return queue distinguishes actionable, risk, exchange and held payments with contextual counts", async t => {
  const tenant = "priority.myshopify.com";
  const { search } = await queueFixture(t, tenant);
  const pending = { shop: tenant, status: "PENDING" };
  const flagged = await candidate({ ...pending, exchange: { variantId: "private" }, fraudSignals: { create: { score: 1, signal: "private" } } });
  const linked = await candidate({ ...pending, shopifyReturnId: "private", policyReview: { flagged: true } });
  await candidate({ ...pending, operationKey: randomUUID() });
  const held = await candidate({ shop: tenant, operation: "pending_refund", operationKey: randomUUID() });
  await candidate({ shop: tenant, status: "REFUNDED", refundId: "private", refundAmount: "12.30", refundCurrency: "EUR" });
  await candidate({ shop: other, operation: "pending_refund" });
  const get = async (focus, status = "all") => (await search({ focus, status })).json();
  const ready = await get("ready");
  assert.deepEqual(ready.counts, { all: 5, ready: 1, risk: 2, payment: 1, exchange: 1 });
  assert.deepEqual(ready.rows.map(r => r.id), [flagged.id]);
  assert.equal(ready.rows[0].flagged, true);
  assert.equal(ready.rows[0].exchange, true);
  assert.ok(ready.rows[0].ready);
  const risk = await get("risk", "PENDING");
  assert.equal(risk.counts.all, 3);
  assert.equal(risk.counts.payment, 0);
  assert.equal(risk.rows.find(r => r.id === linked.id).ready, false);
  assert.equal((await get("exchange")).total, 1);
  const payments = await get("payment");
  assert.deepEqual(payments.rows.map(r => r.id), [held.id]);
  assert.equal(payments.rows[0].payment, "Payment pending");
  const all = await get("all");
  assert.doesNotMatch(JSON.stringify(all), /private|operationKey|refundId|fraudSignals|policyReview/);
  assert.equal(all.rows.find(r => r.status === "REFUNDED").amount, "EUR 12.30");
});

test("return queue uses one shop catalog read, checks amounts and limits advisor access", async t => {
  const tenant = "products.myshopify.com";
  const { fixture, load } = await queueFixture(t, tenant);
  const pending = { shop: tenant, status: "PENDING", reason: "wrong_size", items: [{ ...item, quantity: 2, price: "2.115" }],
    policyReview: { recommendation: "review", policy: null, explanation: "private", currency: "EUR", amount: "4.23",
      orderedAt: null, deadline: null, flagged: false, restockingFee: null } };
  const valid = await candidate(pending);
  const invalid = await candidate({ ...pending, reason: "private", items: [item] });
  fixture.products = [{ id: item.variantId, displayName: "Canvas bag · Sand", media: { nodes: [
    { preview: { image: { url: "https://cdn.shopify.com/s/files/bag.jpg" } } }] } }];
  const first = await (await load()).json();
  const row = first.rows.find(r => r.id === valid.id);
  assert.equal(first.advisor, true);
  assert.equal(row.title, "Canvas bag · Sand");
  assert.equal(row.image, "https://cdn.shopify.com/s/files/bag.jpg");
  assert.equal(row.reason, "wrong_size");
  assert.equal(row.amount, "EUR 4.23");
  assert.equal(first.rows.find(r => r.id === invalid.id).amount, null);
  assert.doesNotMatch(JSON.stringify(first), /private|gid:|Sample/);
  assert.deepEqual(fixture.calls.filter(x => x.query.includes("PreventionCatalog")).map(x => x.variables.ids), [[item.variantId]]);
  assert.ok(fixture.calls.every(x => !/mutation|returnCalculate/.test(x.query)));
  fixture.catalogShop = { myshopifyDomain: other };
  fixture.contract = null;
  const free = await (await load()).json();
  assert.equal(free.advisor, false);
  assert.equal(free.rows[0].image, null);
  assert.equal(free.rows[0].title, "Variant 2");
});

test("return queue short order searches ignore random request ID fragments; a displayed reference works", async t => {
  const tenant = "reference.myshopify.com";
  const { search } = await queueFixture(t, tenant);
  await candidate({ shop: tenant, id: "f1234567-0000-0000-0000-000000000000" });
  const match = await candidate({ shop: tenant, id: "abcde000-0000-0000-0000-000000000000", orderName: "#123" });
  assert.deepEqual((await (await search({ q: "123" })).json()).rows.map(r => r.id), [match.id]);
  assert.equal((await (await search({ q: "F1234567" })).json()).total, 1);
});

test("return queue does not expose a failed search or reload the list for read-only previews", async t => {
  const { search } = await queueFixture(t, "failure.myshopify.com");
  const { shouldRevalidate } = await import("../../app/routes/returns._index.tsx");
  const currentUrl = new URL(`${origin}/returns`);
  for (const intent of ["search_returns", "preview_resolution", "confirm"]) {
    const formData = new FormData();
    formData.set("_action", intent);
    const args = { formMethod: "post", currentUrl, nextUrl: currentUrl, formData, defaultShouldRevalidate: true };
    assert.equal(shouldRevalidate(args), intent === "confirm");
    assert.equal(shouldRevalidate({ ...args, nextUrl: new URL(`${currentUrl}?page=2`) }), true);
  }
  const original = prisma.$transaction;
  t.after(() => { prisma.$transaction = original; });
  prisma.$transaction = async () => { throw new Error("private-query"); };
  const response = await search({ q: "private-query" });
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /private-query/);
});

async function workspaceFixture(t, tenant) {
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant, accessToken: key } }));
  const fixture = partnerFixture(t, tenant);
  const { loader } = await import("../../app/routes/returns.$id.tsx");
  const load = row => loader({ params: { id: row.id }, request: new Request(`${origin}/returns/${row.id}?shop=${other}`) });
  return { fixture, load };
}
const snapshot14 = { recommendation: "review", policy: "Original rule", explanation: "Review before deciding.",
  currency: "EUR", amount: "4.23", orderedAt: null, deadline: null, flagged: true, restockingFee: 0 };

test("return workspace minimizes detail fields and checks the catalog and line totals for this shop only", async t => {
  const tenant = "workspace.myshopify.com";
  const { fixture, load } = await workspaceFixture(t, tenant);
  const line = { ...item, price: "2.115", title: "Original shirt", injected: "private-data" };
  const pending = { shop: tenant, status: "PENDING", reason: "wrong_size", policyReview: snapshot14,
    items: [line, { ...line, id: "23" }], fraudSignals: { create: { score: 0.8, signal: "max_returns_per_customer", details: { key: "private-data" } } },
    decisionLogs: { create: [{ action: "suggest_resolution", actor: "agent", createdAt: new Date(5000), details: { note: "private-data" } },
      { action: "policy_review", actor: "policy", createdAt: new Date(2000) }] } };
  const row = await candidate(pending);
  const foreign = await candidate({ ...pending, shop: other });
  await assert.rejects(load(foreign), { status: 404 });
  assert.equal(fixture.calls.length, 0);
  fixture.products = [{ id: line.variantId, displayName: "Linen shirt · Olive", media: { nodes: [
    { preview: { image: { url: "https://cdn.shopify.com/s/files/shirt.jpg" } } }] } }];
  const response = await load(row);
  assert.match(response.headers.get("Cache-Control") ?? "", /private, no-store/);
  const result = await response.json();
  assert.equal(result.record.items.length, 2);
  assert.equal(result.record.items[0].title, "Linen shirt · Olive");
  assert.equal(result.record.items[0].image, "https://cdn.shopify.com/s/files/shirt.jpg");
  assert.equal(result.record.items[0].unit, "EUR 2.115");
  assert.equal(result.record.itemValue, "EUR 4.23");
  assert.equal(result.record.refund, null);
  assert.equal(result.review.policy, "Original rule");
  assert.deepEqual(result.record.decisionLogs.map(log => log.action), ["suggest_resolution", "policy_review"]);
  assert.equal(result.record.fraudSignals[0].signal, "max_returns_per_customer");
  assert.doesNotMatch(JSON.stringify(result), /private-data|gid:|operationKey|refundId|score|variantId/);
  assert.deepEqual(fixture.calls.filter(c => c.query.includes("PreventionCatalog")).map(c => c.variables.ids), [[line.variantId]]);
  fixture.catalogShop = { myshopifyDomain: other };
  const deleted = (await (await load(row)).json()).record.items[0];
  assert.equal(deleted.title, "Original shirt");
  assert.equal(deleted.image, null);
  assert.ok(fixture.calls.every(c => !/mutation|suggestedRefund|returnCalculate/.test(c.query)));
});

test("return workspace separates verified exchange value, item totals and recorded refunds", async t => {
  const tenant = "ledger.myshopify.com";
  const { load } = await workspaceFixture(t, tenant);
  const get = async data => (await load(await candidate({ shop: tenant, ...data }))).json();
  const exchange = { status: "CLOSED", operation: "exchange_complete", exchangedCurrency: "KWD", exchangedValue: "20.135",
    exchange: { variantId: "private-id" }, operationKey: randomUUID() };
  const done = await get(exchange);
  assert.equal(done.record.exchangeValue, "KWD 20.135");
  assert.equal(done.record.refund, null);
  assert.doesNotMatch(JSON.stringify(done), /private-id|operationKey/);
  for (const operation of ["exchange_open", "exchange_cancelled", "review_exchange"]) {
    assert.equal((await get({ ...exchange, operation, operationKey: randomUUID() })).record.exchangeValue, null);
  }
  const paid = await get({ status: "REFUNDED", refundCurrency: "GBP", refundAmount: "4.20", refundId: "private-id",
    policyReview: snapshot14, items: [{ ...item, price: "2.115", quantity: 2 }] });
  assert.equal(paid.record.itemValue, "EUR 4.23");
  assert.equal(paid.record.refund, "GBP 4.20");
  assert.equal((await get({ status: "REFUNDED", refundAmount: "4.20" })).record.refund, null);
  for (const items of [[null, {}], [item, item], [{ ...item, price: "-1" }], [{ ...item, price: "4.22" }]]) {
    const { record } = await get({ items, policyReview: snapshot14 });
    assert.equal(record.itemValue, null);
    assert.ok(record.items.every(line => line.unit === null));
  }
});

test("return workspace defaults to manual checks on stale status, locks and fees without losing verification", async t => {
  const tenant = "gates.myshopify.com";
  const { load, fixture } = await workspaceFixture(t, tenant);
  const get = async data => (await (await load(await candidate({ shop: tenant, ...data }))).json()).record;
  const pending = { status: "PENDING" };
  const ready = await get(pending);
  assert.equal(ready.mode, "review");
  assert.equal(ready.advisor, true);
  fixture.contract = null;
  const free = await get(pending);
  assert.equal(free.advisor, false);
  assert.equal(free.mode, "review");
  assert.equal((await get({})).mode, "refund");
  assert.equal((await get({ status: "SHIPPED" })).mode, "refund");
  assert.equal((await get({ status: "REFUNDED" })).mode, "closed");
  assert.equal((await get({ policyReview: { ...snapshot14, restockingFee: 5 } })).mode, "fee");
  assert.equal((await get({ shopifyReturnId: "gid://shopify/Return/990" })).mode, "stale");
  assert.equal((await get({ operationKey: randomUUID() })).mode, "locked");
  assert.equal((await get({ ...pending, refundId: "saved" })).mode, "locked");
  assert.equal((await get({ ...pending, operation: "review_approve" })).mode, "locked");
  assert.equal((await get({ status: "EXCHANGE", operation: "exchange_open" })).mode, "exchange");
  for (const operation of ["refund", "review_refund", "pending_refund", "failed_refund"]) {
    assert.equal((await get({ operation, operationKey: randomUUID() })).mode, "verify");
    assert.equal((await get({ operation })).mode, "locked");
  }
  assert.ok(fixture.calls.every(c => !/mutation|suggestedRefund|returnCalculate/.test(c.query)));
});
const portalTheme = { logo: "https://cdn.shopify.com/s/files/1/logo.png?v=123", primary: "#203b51", accent: "#176957",
  shape: "pill", welcome: "Welcome to Cedar.", instructions: "Wait for our reply before shipping.", contact: "help@example.invalid" };
async function brandingFixture(t) {
  const tenant = `brand-${randomUUID()}.myshopify.com`;
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant } }));
  const settings = await import("../../app/routes/settings.tsx");
  const portal = await import("../../app/routes/return.tsx");
  const url = `${origin}/settings?shop=${other}`;
  const load = async () => (await settings.loader({ request: new Request(url) })).json();
  const save = (fields, change = () => {}) => {
    const body = new URLSearchParams({ _action: "save_branding", revision: "0", ...portalTheme, ...fields });
    change(body);
    return settings.action({ request: new Request(url, { method: "POST", body }) });
  };
  const visible = async (target = tenant) => {
    const response = await portal.loader({ request: new Request(`${origin}/return?shop=${target}&primary=red`) });
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  };
  return { tenant, load, save, visible };
}

test("portal branding saves only the approved public fields for the authenticated shop and refuses stale changes", async t => {
  const { tenant, save, load, visible } = await brandingFixture(t);
  const config = { labelProvider: "shippo", shippoKey: "private-value", shopAddress: { city: "Private city" } };
  await prisma.shop.create({ data: { id: tenant, shop: tenant, name: "Cedar", config } });
  const before = await load();
  assert.equal(before.revision, 0);
  assert.equal((await save({})).status, 200);
  const saved = await load();
  assert.deepEqual(saved.branding, portalTheme);
  assert.equal(saved.revision, 1);
  assert.equal((await save({ welcome: "Stale" })).status, 409);
  const publicView = await visible();
  assert.deepEqual(publicView, { shop: tenant, storeName: "Cedar", branding: portalTheme });
  assert.notDeepEqual((await visible(other)).branding, portalTheme);
  assert.notDeepEqual((await visible(`${tenant}&shop=${other}`)).branding, portalTheme);
  assert.deepEqual((await prisma.shop.findUnique({ where: { shop: tenant } })).config, config);
  assert.equal((await save({ ...before.branding, revision: "1" })).status, 200);
  assert.deepEqual((await visible()).branding, before.branding);
});
test("portal branding rejects invalid styles, remote tracking and unknown or repeated fields before writing", async t => {
  const { tenant, save, visible } = await brandingFixture(t);
  for (const fields of [{ primary: "#ffffff" }, { accent: "#777777" }, { primary: "url(https://bad.invalid)" },
    { logo: "https://example.invalid/logo.png" }, { logo: "https://cdn.shopify.com/s/files/1/logo.svg" },
    { logo: "https://cdn.shopify.com/s/files/%2e%2e/logo.png" },
    { contact: "test@example.invalid?bcc=other@example.invalid" }, { instructions: "<a>test</a>" },
    { welcome: "x".repeat(161) }, { shop: other }, { shape: "custom" }]) assert.equal((await save(fields)).status, 400);
  assert.equal((await save({}, body => body.append("primary", "#101010"))).status, 400);
  assert.equal(await prisma.shop.count({ where: { shop: tenant } }), 0);
  assert.equal((await save({})).status, 200);
  assert.equal((await visible()).branding.welcome, portalTheme.welcome);
  await prisma.shop.update({ where: { shop: tenant }, data: { uninstalledAt: new Date() } });
  assert.equal((await visible()).branding.welcome, "");
  assert.equal((await save({ revision: "1" })).status, 409);
});

test("portal branding assistant uses active rules only, never publishes, and catches stale suggestions", async t => {
  const { tenant, load, save, visible } = await brandingFixture(t);
  const settings = await import("../../app/routes/settings.tsx");
  const draft = async () => {
    const request = new Request(`${origin}/settings?shop=${other}`, { method: "POST",
      body: new URLSearchParams({ _action: "suggest_branding", tone: "warm" }) });
    const response = await settings.action({ request });
    assert.match(response.headers.get("cache-control"), /no-store/);
    return (await response.json()).suggestion;
  };
  const policy = (days, shop = tenant, isActive = true) => prisma.policy.create({ data: { shop, isActive,
    name: "Private policy", description: "Untrusted free text", conditions: [
      { field: "maxDays", operator: "lte", value: days }, { field: "maxAmount", operator: "lte", value: 250 },
      { field: "restockingFee", operator: "eq", value: 5 }] } });
  await policy(92, other);
  await policy(95, tenant, false);
  assert.equal((await draft()).count, 0);
  await policy(30);
  const suggestion = await draft();
  assert.equal(suggestion.count, 1);
  assert.match(suggestion.instructions, /30 days of purchase/);
  assert.match(suggestion.instructions, /fee/);
  assert.doesNotMatch(JSON.stringify(suggestion), /Private policy|Untrusted free text|92 days|95 days|250/);
  assert.equal((await load()).revision, 0);
  assert.equal((await visible()).branding.instructions, "");
  await policy(7);
  assert.equal((await save({ source: suggestion.source, instructions: suggestion.instructions })).status, 409);
  const mixed = await draft();
  assert.doesNotMatch(mixed.instructions, /30 days|7 days/);
  assert.match(mixed.evidence, /different/);
  assert.equal((await save({ source: mixed.source, instructions: "Edited by the store." })).status, 200);
  assert.equal((await visible()).branding.instructions, "Edited by the store.");
  await prisma.policy.deleteMany({ where: { shop: tenant } });
  await policy(0);
  const zero = await draft();
  assert.match(zero.evidence, /0-day window/);
  assert.doesNotMatch(zero.instructions, /days|fee|closed|eligible/);
  await policy(10);
  await prisma.policy.create({ data: { shop: tenant, isActive: true, name: "Missing amount", conditions: [] } });
  const incomplete = await draft();
  assert.match(incomplete.evidence, /incomplete/);
  assert.doesNotMatch(incomplete.instructions, /days|fee/);
});

async function onboarding(t) {
  const tenant = `setup-${randomUUID()}.myshopify.com`;
  const { default: sdk } = await import("../../app/shopify.server.ts");
  t.mock.method(sdk.authenticate, "admin", async () => ({ session: { shop: tenant, accessToken: key } }));
  const fixture = partnerFixture(t, tenant);
  const route = await import("../../app/routes/_index.tsx");
  const url = `${origin}/?index&shop=${other}`;
  const load = async () => (await route.loader({ request: new Request(url) })).json();
  const send = async (intent, revision, fields = {}, edit = () => {}) => {
    const body = new URLSearchParams({ _action: `setup_${intent}`, revision: String(revision), ...fields });
    edit(body);
    const reply = await route.action({ request: new Request(url, { method: "POST", body }) });
    assert.match(reply.headers.get("Cache-Control"), /no-store/);
    return reply;
  };
  return { tenant, load, send, fixture };
}

test("onboarding resumes the authenticated store, rejects stale, skipped and cross-shop writes", async t => {
  const { tenant, load, send } = await onboarding(t);
  const first = (await load()).setup;
  assert.equal(first.step, 0);
  assert.equal(first.revision, 0);
  assert.equal(first.mail, true);
  assert.equal(first.exchanges, true);
  assert.equal((await send("next", 0, { shop: other })).status, 400);
  assert.equal((await send("next", 0, { step: "6" })).status, 400);
  assert.equal((await send("next", 0, {}, b => b.append("revision", "0"))).status, 400);
  assert.equal((await send("next", 0)).status, 200);
  assert.equal((await send("pause", 0)).status, 409);
  assert.equal((await send("next", 1)).status, 409);
  assert.equal((await send("pause", 1)).status, 200);
  const saved = (await load()).setup;
  assert.equal(saved.paused, true);
  assert.equal(saved.step, 1);
  assert.equal((await send("resume", 2)).status, 200);
  assert.equal((await send("back", 3)).status, 200);
  assert.equal((await load()).setup.step, 0);
  await prisma.shop.update({ where: { shop: tenant }, data: { uninstalledAt: new Date() } });
  assert.equal((await send("next", 4)).status, 409);
});

const starter = { days: "30", amount: "75.50" };
test("onboarding adds a single manual rule and respects exchange opt-out without consuming a request", async t => {
  const { tenant, load, send } = await onboarding(t);
  assert.equal((await send("create", 0, starter)).status, 409);
  await send("next", 0);
  for (const invalid of [{ days: "0" }, { amount: "0.00" }, { days: "1.5" }, { amount: "1e5" }, { autoApprove: "true" }])
    assert.equal((await send("create", 1, { ...starter, ...invalid })).status, 400);
  assert.equal((await send("create", 1, starter)).status, 200);
  assert.equal((await load()).setup.step, 2);
  const rule = await prisma.policy.findFirstOrThrow({ where: { shop: tenant } });
  assert.equal(rule.isActive, true);
  assert.equal(rule.conditions.find(c => c.field === "autoApprove").value, false);
  assert.equal(rule.conditions.find(c => c.field === "maxAmount").value, 75.5);
  await send("back", 2);
  assert.equal((await send("create", 3, starter)).status, 409);
  await send("next", 3);
  assert.equal((await send("preferences", 4, { exchanges: "off" })).status, 200);
  assert.equal((await load()).setup.exchanges, false);
  const contactHash = randomUUID(), tokenHash = randomUUID();
  await prisma.portalSession.create({ data: { shop: tenant, contactHash, tokenHash, expiresAt: new Date(Date.now() + 60000) } });
  const order = { orderId: "103", orderName: "#103", items: [item], orderedAt: new Date().toISOString(), fulfilled: true, currency: "EUR" };
  const identity = { shop: tenant, email, contactHash, tokenHash };
  assert.equal(await reservePortalReturns(prisma, identity, "wrong_size", [{ ...order, exchange: { variantId: "different" } }], key), "unavailable");
  assert.equal(await prisma.portalUsage.count({ where: { shop: tenant } }), 0);
  assert.equal((await reservePortalReturns(prisma, identity, "wrong_size", [order], key)).length, 1);
});

test("onboarding dry run uses real ordered policy logic with no customer, quota, network or order writes", async t => {
  const { tenant, load, send, fixture } = await onboarding(t);
  await send("next", 0);
  await send("create", 1, starter);
  await send("preferences", 2, { exchanges: "on" });
  await send("next", 3);
  await send("next", 4);
  const preview = async () => (await send("sample", 5)).json();
  const before = await prisma.shop.findUnique({ where: { shop: tenant } });
  const calls = fixture.calls.length;
  const sample = await preview();
  assert.equal(sample.rows[0].recommendation, "review");
  assert.equal(sample.rows[0].matched, true);
  assert.doesNotMatch(sample.rows[0].explanation, /EUR|USD/);
  assert.equal(sample.rows[1].matched, false);
  assert.equal((await send("sample", 5, { email })).status, 400);
  assert.equal((await send("next", 5)).status, 409);
  assert.equal(fixture.calls.length, calls);
  assert.deepEqual(await prisma.shop.findUnique({ where: { shop: tenant } }), before);
  for (const model of [prisma.portalUsage, prisma.returnRequest, prisma.portalSession]) assert.equal(await model.count({ where: { shop: tenant } }), 0);
  const change = () => prisma.policy.create({ data: { shop: tenant, name: "Private policy", priority: -1, conditions: [
    { field: "maxDays", operator: "lte", value: 90 }, { field: "maxAmount", operator: "lte", value: 500 },
    { field: "autoApprove", operator: "eq", value: true }] } });
  await change();
  assert.equal((await send("review", 5, { stamp: sample.stamp })).status, 409);
  const fresh = await preview();
  assert.equal(fresh.rows[0].recommendation, "approve");
  assert.doesNotMatch(JSON.stringify(fresh), /Private policy|myshopify|@/);
  assert.equal((await send("review", 5, { stamp: fresh.stamp })).status, 200);
  await change();
  assert.equal((await load()).setup.tested, false);
  assert.equal((await send("finish", 6)).status, 409);
  assert.equal((await send("back", 6)).status, 200);
  const again = await (await send("sample", 7)).json();
  assert.equal((await send("review", 7, { stamp: again.stamp })).status, 200);
  fixture.errors = [{ message: "unavailable" }];
  assert.equal((await send("finish", 8)).status, 409);
  fixture.errors = [];
  const usage = await prisma.portalUsage.create({ data: { shop: tenant, units: 100, submittedAt: new Date() } });
  assert.equal((await send("finish", 8)).status, 409);
  await prisma.portalUsage.delete({ where: { id: usage.id } });
  assert.equal((await send("finish", 8)).status, 200);
  assert.equal((await load()).setup.step, 7);
  assert.equal((await send("restart", 9)).status, 200);
  assert.equal((await load()).setup.active, 3);
});

async function communications(t) {
  const { tenant, load } = await brandingFixture(t);
  const settings = await import("../../app/routes/settings.tsx");
  const save = (fields, edit = () => {}) => {
    const body = new URLSearchParams({ _action: "save_notice", revision: "0", event: "declined", message: "Contact {{store}} about {{order}}.", ...fields });
    edit(body);
    return settings.action({ request: new Request(`${origin}/settings?shop=${other}`, { method: "POST", body }) });
  };
  return { tenant, load, save };
}

test("communications limits editable copy to its store; stale, uninstalled, and ambiguous writes fail", async t => {
  const { tenant, load, save } = await communications(t);
  const calls = t.mock.method(globalThis, "fetch", async () => { throw new Error("external call"); });
  assert.equal((await load()).noticesRevision, 0);
  for (const fields of [{ event: "otp" }, { event: "constructor" }, { shop: other }, { to: email }, { message: "{{email}}" },
    { message: "{{order" }, { message: "https://example.invalid/account" }, { message: "<a href='bad'>" }, { message: "x".repeat(401) }]) assert.equal((await save(fields)).status, 400);
  assert.equal((await save({}, body => body.append("event", "refund"))).status, 400);
  assert.equal((await save({ _action: "test_label" })).status, 400);
  assert.equal((await save({})).status, 200);
  assert.equal((await save({ message: "Old tab" })).status, 409);
  assert.equal((await save({ revision: "1", event: "refund", message: "Thanks!" })).status, 200);
  const latest = await load();
  assert.equal(latest.notices.declined, "Contact {{store}} about {{order}}.");
  assert.equal(latest.notices.refund, "Thanks!");
  assert.equal(latest.noticesRevision, 2);
  assert.equal(latest.relayConfigured, true);
  await prisma.shop.update({ where: { shop: tenant }, data: { uninstalledAt: new Date() } });
  assert.equal((await save({ revision: "2" })).status, 409);
  assert.equal(calls.mock.callCount(), 0);
});

test("communications applies only approved text after local denial and confirmed refund, never on preview", async t => {
  const { tenant, save } = await communications(t);
  const { decide } = await import("../../app/lib/return-actions.server.ts");
  const { refundStep } = await import("../../app/lib/refund.server.ts");
  const deliveries = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (url === `${origin}/mail`) { deliveries.push(body); return Response.json({}); }
    return Response.json(body.query.includes("refundCreate") ? receipt() : estimate());
  });
  await save({});
  await save({ revision: "1", event: "refund", message: "Refund note for {{order}}." });
  await prisma.shop.update({ where: { shop: tenant }, data: { name: "Tea & Co" } });
  const row = await candidate({ shop: tenant, status: "PENDING", customerEmail: email, orderName: "#501" });
  const { token } = await decide(prisma, row, key, "deny");
  assert.equal(deliveries.length, 0);
  assert.ok((await decide(prisma, row, key, "deny", token)).success);
  assert.match(deliveries[0].html, /Contact Tea &amp; Co about #501/);
  assert.match(deliveries[0].text, /Contact Tea & Co about #501/);
  const paymentRow = await candidate({ shop: tenant, customerEmail: email, orderName: "#502" });
  const preview = await refundStep(prisma, paymentRow, key);
  assert.equal(deliveries.length, 1);
  assert.ok((await refundStep(prisma, paymentRow, key, preview.token)).success);
  assert.match(deliveries[1].html, /EUR 42.35/);
  assert.match(deliveries[1].html, /Refund note for #502/);
  assert.equal(deliveries[1].to, email);
  assert.equal(deliveries.length, 2);
});

test("communications settings shows verified configuration separately from delivery and keeps test purchases out", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createMemoryRouter, RouterProvider } = await import("react-router-dom");
  const { AppProvider } = await import("@shopify/polaris");
  const { default: Page } = await import("../../app/routes/settings.tsx");
  const { defaults } = await import("../../app/lib/communications.ts");
  const { defaults: branding } = await import("../../app/lib/portal-branding.ts");
  const data = { store: "Tea", shopDomain: "tea.myshopify.com", labelConfig: { provider: "" }, shopAddress: {},
    notices: defaults, noticesRevision: 0, relayConfigured: false, active: 0, branding, revision: 0 };
  const router = createMemoryRouter([{ path: "/settings", Component: Page, loader: () => data, id: "settings" }],
    { initialEntries: ["/settings"], hydrationData: { loaderData: { settings: data } } });
  const html = renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(RouterProvider, { router })));
  assert.match(html, /Health check/);
  assert.match(html, /Email not configured/);
  assert.match(html, /Communication Assistant/);
  assert.doesNotMatch(html, /Test Label Generation|notifications active via|automatically generate|Generate &amp; Send/);
});

test("communications shipping configuration checks do not buy a label, send mail or expose secrets", async t => {
  const { tenant, load } = await communications(t);
  const settings = await import("../../app/routes/settings.tsx");
  const calls = t.mock.method(globalThis, "fetch", async () => { throw new Error("external call"); });
  const address = { provider: "shippo", addrLine1: "Test Street 1", addrCity: "Test", addrZip: "1234", addrCountry: "NL" };
  const save = fields => settings.action({ request: new Request(`${origin}/settings`, { method: "POST",
    body: new URLSearchParams({ _action: "save_labels", ...address, ...fields }) }) });
  assert.equal((await save({ provider: "bad" })).status, 400);
  assert.equal((await save({ addrCountry: "ABC" })).status, 400);
  assert.equal((await save({ addrLine2: "Suite 1" })).status, 200);
  const secretValue = randomUUID();
  await prisma.shop.update({ where: { shop: tenant }, data: { config: { shippoKey: secretValue, keep: true } } });
  assert.equal((await save({ shippoKey: "***", addrLine2: "" })).status, 200);
  const data = await load();
  assert.equal(data.shopAddress.line2, "");
  assert.ok(!JSON.stringify(data).includes(secretValue));
  assert.equal(data.labelConfig.shippoKey, "***");
  const { config } = await prisma.shop.findUnique({ where: { shop: tenant } });
  assert.equal(config.shippoKey, secretValue);
  assert.equal(config.keep, true);
  assert.equal(calls.mock.callCount(), 0);
});
