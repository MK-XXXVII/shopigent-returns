import assert from "node:assert/strict";
import { test } from "node:test";
import { Prisma } from "@prisma/client";
import { createHmac, randomBytes } from "node:crypto";

// Synthetic order fixture only. No network, email, or database access.
process.env.NODE_ENV = "test";
const origin = "https://example.invalid";
const shop = "example.myshopify.com";
const secret = randomBytes(32).toString("hex");
process.env.SHOPIFY_API_SECRET = secret;
process.env.SHOPIFY_APP_URL = origin;
const sessionToken = randomBytes(32).toString("base64url");
const digest = (...parts) => createHmac("sha256", secret).update(JSON.stringify(["returns/v1", ...parts])).digest("hex");
const writes = [];
const usage = [];
const tx = { policy: { findMany: async () => [] }, shop: { findUnique: async () => null }, portalSession: {
  findUnique: async ({ where }) => where.tokenHash === digest("session", sessionToken) ? {
    ...where, shop, contactHash: digest("contact", shop, email), expiresAt: new Date(Date.now() + 60_000),
  } : null,
  deleteMany: async () => ({ count: 1 }),
}, portalUsage: {
  aggregate: async () => ({ _sum: { units: usage.reduce((sum, entry) => sum + entry.units, 0) } }),
  create: async ({ data }) => usage.push(data),
  deleteMany: async () => ({ count: 0 }),
}, returnRequest: {
  findFirst: async () => null,
  create: async ({ data }) => {
    writes.push(data);
    return { ...data, id: String(writes.length) };
  },
}};
globalThis.__prisma = {
  ...tx,
  $transaction: async (run) => run(tx),
  session: { findFirst: async () => ({ accessToken: "fixture" }) },
  policy: { findMany: async () => [] },
  shop: { findUnique: async () => null },
};
tx.returnRequest.count = async () => writes.length;
const { action } = await import("../../app/routes/return.tsx");
const email = "buyer@example.invalid";
const order = {
  id: 101, name: "#101", email,
  line_items: [{ id: 11, variant_id: 21, title: "Sample", quantity: 3, current_quantity: 2, price: "7.25" }],
};

async function submit(t, selections, orders = [order], status = 200, change = () => {}) {
  writes.length = 0;
  usage.length = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json({ orders }, { status }));
  const body = new FormData();
  for (const [key, value] of Object.entries({
    _action: "submit_return", shop: "example.myshopify.com", email,
    reason: "other", orderId: "101", orderName2: "ignored",
  })) body.set(key, value);
  for (const [key, quantity] of selections) {
    body.append("selectedItemIds", key);
    if (quantity !== null) body.append(`returnQty:${key}`, quantity);
  }
  change(body);
  const headers = { origin, cookie: `__Host-returns-session=${sessionToken}` };
  return action({ request: new Request(`${origin}/return`, { method: "POST", body, headers }) });
}

test("only complete selections with whole quantities within the remaining order quantity are accepted", async (t) => {
  const response = await submit(t, [["101:11", "3"]]);
  assert.equal(writes.length, 0);
  assert.equal(response.status, 400);
});

for (const [label, selected] of [
  ["empty selection", []],
  ["repeated line", [["101:11", "1"], ["101:11", null]]],
  ["unknown line in a batch", [["101:11", "1"], ["101:12", "1"]]],
  ["unknown order in a batch", [["101:11", "1"], ["102:11", "1"]]],
  ...[null, "", "0", "-1", "1.5", "1e2", "1abc", "9007199254740993"].map((q) => [`invalid quantity ${q}`, [["101:11", q]]]),
]) {
  test(`reject ${label} with no partial writes`, async (t) => {
    const response = await submit(t, selected);
    assert.equal(response.status, 400);
    assert.equal(writes.length, 0);
  });
}

test("validate the order contact and do not echo order details on mismatch", async (t) => {
  const response = await submit(t, [["101:11", "1"]], [{ ...order, email: "other@example.invalid" }]);
  assert.equal(response.status, 400);
  assert.equal(writes.length, 0);
  assert.doesNotMatch(await response.text(), /#101|Sample|@/);
});

test("valid input uses Shopify metadata and a partial quantity", async (t) => {
  const response = await submit(t, [["101:11", "2"]]);
  assert.equal(response.status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].orderName, "#101");
  assert.deepEqual(usage.map(r => [r.shop, r.units]), [[shop, 1]]);
  assert.deepEqual(writes[0].items, [{
    id: "11", variantId: "gid://shopify/ProductVariant/21", title: "Sample", quantity: 2, price: "7.25", sku: "",
  }]);
});

test("failed order lookup cannot be treated as a successful response", async (t) => {
  const response = await submit(t, [["101:11", "1"]], [order], 503);
  assert.equal(response.status, 503);
  assert.equal(writes.length, 0);
});

test("an active return cancels the entire batch in a serializable transaction", async (t) => {
  let isolation;
  t.mock.method(globalThis.__prisma, "$transaction", async (run, options) => {
    isolation = options.isolationLevel;
    return run({ returnRequest: { ...tx.returnRequest, findFirst: async () => ({ id: "existing" }) } });
  });
  const response = await submit(t, [["101:11", "1"], ["102:11", "1"]], [order, { ...order, id: 102 }]);
  assert.equal(isolation, "Serializable");
  assert.equal(response.status, 409);
  assert.equal(writes.length, 0);
});

for (const [label, change] of [
  ["ambiguous shop", (body) => body.append("shop", "other.myshopify.com")],
  ["non-Shopify domain", (body) => body.set("shop", "example.invalid")],
  ["ambiguous email", (body) => body.append("email", email)],
  ["invalid reason", (body) => body.set("reason", "unknown")],
  ["ambiguous quantity", (body) => body.append("returnQty:101:11", "1")],
]) {
  test(`reject ${label} before order lookup`, async (t) => {
    const response = await submit(t, [["101:11", "1"]], [order], 200, change);
    assert.equal(response.status, 400);
    assert.equal(globalThis.fetch.mock.calls.length, 0);
    assert.equal(writes.length, 0);
  });
}

function conflict() {
  return new Prisma.PrismaClientKnownRequestError("serialization conflict", {
    code: "P2034", clientVersion: Prisma.prismaVersion.client,
  });
}

test("retry re-checks active requests without repeating the Shopify lookup", async (t) => {
  let attempts = 0;
  let checks = 0;
  t.mock.method(globalThis.__prisma, "$transaction", async (run) => {
    attempts++;
    return run({ returnRequest: { findFirst: async ({ where }) => {
      checks++;
      assert.equal(where.shop, "example.myshopify.com");
      assert.deepEqual(where.orderId.in, ["101", "gid://shopify/Order/101"]);
      if (attempts === 1) throw conflict();
      return { id: "winner" };
    } } });
  });
  const response = await submit(t, [["101:11", "1"]]);
  assert.equal(response.status, 409);
  assert.equal(checks, 2);
  assert.equal(globalThis.fetch.mock.calls.length, 1);
  assert.equal(writes.length, 0);
});

test("retry budget stops repeated serialization conflicts", async (t) => {
  const transaction = t.mock.method(globalThis.__prisma, "$transaction", async () => { throw conflict(); });
  t.mock.method(console, "error", () => {});
  const response = await submit(t, [["101:11", "1"]]);
  assert.equal(response.status, 503);
  assert.equal(transaction.mock.calls.length, 3);
  assert.equal(writes.length, 0);
});

test("the displayed order and submission use the same capped quantities", async () => {
  const { portalOrders } = await import("../../app/lib/portal-orders.server.ts");
  const [visible, ...other] = portalOrders([
    { ...order, email: email.toUpperCase(), total_price_set: { shop_money: { amount: "21.75" } } },
    { ...order, id: 102, email: "different@example.invalid" },
    { ...order, id: 103, line_items: [{ ...order.line_items[0], current_quantity: 0 }] },
  ], email);
  assert.equal(visible.total, "21.75");
  assert.equal(visible.items[0].quantity, 2);
  assert.equal(other.length, 0);
  assert.ok(!("email" in visible));
});

test("a batch of two different orders keeps the right items and prices", async (t) => {
  const second = { ...order, id: 102, name: "#102", line_items: [{ ...order.line_items[0], id: 12, price: "2.50" }] };
  const response = await submit(t, [["101:11", "1"], ["102:12", "2"]], [order, second]);
  assert.equal(response.status, 200);
  assert.deepEqual(usage.map(r => [r.shop, r.units]), [[shop, 2]]);
  assert.deepEqual(writes.map((row) => [row.orderId, row.items[0].id, row.items[0].price]), [
    ["101", "11", "7.25"], ["102", "12", "2.50"],
  ]);
});
