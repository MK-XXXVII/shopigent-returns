import assert from "node:assert/strict";
import { test } from "node:test";
import * as access from "../../app/lib/plans.server.ts";

const now = new Date("2026-06-15T12:00:00Z");
const cycle = { startTime: "2026-06-02T00:00:00Z", endTime: "2026-07-02T00:00:00Z" };
const shop = { id: "gid://shopify/Shop/123", myshopifyDomain: "billing.myshopify.com" };
const handles = { growth: "growth-v2", pro: "pro-v2", legacyGrowth: "starter", legacyPro: "old-pro" };
const price = { active: true, __typename: "FlatRatePrice", currency: "USD", amount: "29.00" };
const contract = { shop, billingPeriod: "EVERY_30_DAYS", cancelAtEndOfCycle: false, trialEndsAt: null,
  currentBillingCycle: cycle, items: [{ handle: handles.growth, price }], pendingUpdate: null };
const parse = data => access.resolvePlan(data, shop, handles, now);

test("only Shopify's current verified item grants access, never a pending update or a local name", () => {
  assert.equal(typeof access.resolvePlan, "function");
  const active = parse({ ...contract, pendingUpdate: { items: [{ handle: handles.pro }] } });
  assert.equal(active.tier, "growth");
  assert.equal(active.state, "active");
  assert.equal(active.next, "pro");
  assert.equal(active.limit, 100);
  assert.equal(active.end, cycle.endTime);
  assert.equal(parse({ ...contract, cancelAtEndOfCycle: true }).cancelling, true);
  assert.equal(parse({ ...contract, items: [{ handle: handles.legacyPro, price }] }).limit, null);
  assert.equal(parse(null).state, "free");
  assert.equal(parse(null).limit, 10);
  assert.equal(parse({ ...contract, items: [{ handle: handles.pro, price: { ...price, amount: "79" } }] }).limit, 300);
});

test("Shopify trial ends precisely at expiry; invalid, ambiguous and unrelated contracts never grant paid features", () => {
  const trial = { ...contract, currentBillingCycle: null, trialEndsAt: cycle.endTime };
  assert.equal(parse(trial).state, "trial");
  assert.equal(parse(trial).tier, "growth");
  assert.equal(parse(trial).trialEnd, trial.trialEndsAt);
  for (const raw of [undefined, {}, { planName: "pro", planStatus: "active" },
    { ...trial, trialEndsAt: now.toISOString() }, { ...contract, trialEndsAt: cycle.endTime },
    { ...contract, currentBillingCycle: { ...cycle, endTime: now.toISOString() } },
    { ...contract, shop: { ...shop, myshopifyDomain: "another.myshopify.com" } },
    { ...contract, items: [...contract.items, ...contract.items] },
    { ...contract, items: [{ handle: "unknown", price }] },
    ...[{ active: false }, { amount: "0" }, { currency: "EUR" }, { __typename: "TieredPrice" }].map(p =>
      ({ ...contract, items: [{ handle: handles.growth, price: { ...price, ...p } }] }))]) {
    assert.equal(parse(raw).state, "unverified");
    assert.equal(parse(raw).tier, "free");
  }
  assert.equal(access.resolvePlan(contract, shop, { ...handles, pro: handles.growth }, now).state, "unverified");
  assert.equal(access.baseline(new Date("2026-12-31T23:59:59Z")).end, "2027-01-01T00:00:00.000Z");
});
