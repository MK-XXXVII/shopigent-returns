import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac, randomBytes } from "node:crypto";

// No live services. A denied request must stop before any merchant lookup.
process.env.NODE_ENV = "test";
const origin = "https://portal.example.invalid";
process.env.SHOPIFY_APP_URL = origin;
process.env.SHOPIFY_API_SECRET = randomBytes(32).toString("hex");
const shop = "one.myshopify.com";
const email = "buyer@example.invalid";
let reads = 0;
const value = randomBytes(32).toString("base64url");
const cookie = `__Host-returns-session=${value}`;
const digest = (...parts) => createHmac("sha256", process.env.SHOPIFY_API_SECRET)
  .update(JSON.stringify(["returns/v1", ...parts])).digest("hex");
const current = {
  tokenHash: digest("session", value), shop, contactHash: digest("contact", shop, email),
  expiresAt: new Date(Date.now() + 60_000),
};
globalThis.__prisma = {
  portalSession: { findUnique: async ({ where }) => current?.tokenHash === where.tokenHash ? current : null },
  session: { findFirst: async () => { reads++; return null; } },
};
const { action } = await import("../../app/routes/return.tsx");

function post(fields, headers = { origin }) {
  const body = new URLSearchParams({ shop, email, ...fields });
  const request = new Request(`${origin}/return?shop=${shop}`, { method: "POST", body, headers });
  return action({ request });
}

for (const name of ["request_otp", "verify_otp", "submit_return", "retry_orders"]) {
  test(`${name} requires the configured same-origin page`, async () => {
    reads = 0;
    for (const headers of [{}, { origin: "https://other.invalid" }, { origin, "sec-fetch-site": "cross-site" }]) {
      const response = await post({ _action: name }, headers);
      assert.equal(response.status, 403);
      assert.match(response.headers.get("cache-control"), /no-store/);
    }
    assert.equal(reads, 0);
  });
}

test("manual order references cannot enter the verification flow", async () => {
  reads = 0;
  const response = await post({ _action: "lookup_order" });
  assert.equal(response.status, 400);
  assert.equal(reads, 0);
});

test("an email alone cannot authorize an order lookup or a return", async () => {
  reads = 0;
  const response = await post({ _action: "submit_return" });
  assert.equal(response.status, 401);
  assert.equal(reads, 0);
});

test("unknown, duplicate, expired and wrong-contact cookies do not reach Shopify", async () => {
  reads = 0;
  for (const [sentCookie, address] of [
    [`__Host-returns-session=${randomBytes(32).toString("base64url")}`, email],
    [`${cookie}; ${cookie}`, email], [cookie, "someone@example.invalid"],
  ]) {
    const response = await post({ _action: "submit_return", email: address }, { origin, cookie: sentCookie });
    assert.equal(response.status, 401);
  }
  const expiry = current.expiresAt;
  current.expiresAt = new Date(0);
  assert.equal((await post({ _action: "submit_return" }, { origin, cookie })).status, 401);
  current.expiresAt = expiry;
  assert.equal(reads, 0);
});

test("a valid session cannot switch shops", async () => {
  reads = 0;
  const other = "two.myshopify.com";
  const body = new URLSearchParams({ shop: other, email, _action: "submit_return" });
  const request = new Request(`${origin}/return?shop=${other}`, { method: "POST", body, headers: { origin, cookie } });
  assert.equal((await action({ request })).status, 401);
  assert.equal(reads, 0);
});

test("no session is accepted without the server secret", async () => {
  const secret = process.env.SHOPIFY_API_SECRET;
  try {
    delete process.env.SHOPIFY_API_SECRET;
    assert.equal((await post({ _action: "submit_return" }, { origin, cookie })).status, 403);
  } finally {
    process.env.SHOPIFY_API_SECRET = secret;
  }
});
