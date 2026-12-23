import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewPolicy } from "../../app/lib/return-policy.server.ts";

const policy = { name: "Standard", conditions: [
  { field: "maxDays", operator: "lte", value: 30 }, { field: "maxAmount", operator: "lte", value: 0.3 },
  { field: "autoApprove", operator: "eq", value: true },
] };
const order = { orderedAt: "2026-03-01T10:00:00Z", fulfilled: true, currency: "EUR", items: [{ price: "0.10", quantity: 3 }] };
const deadline = new Date("2026-03-31T10:00:00Z");
test("policy uses exact quantity value and the order date at submission, including the last millisecond", () => {
  const review = reviewPolicy(order, deadline, [policy], false);
  assert.equal(review.recommendation, "approve");
  assert.equal(review.amount, "0.3");
  assert.equal(reviewPolicy(order, new Date(+deadline + 1), [policy], false).recommendation, "review");
  assert.equal(reviewPolicy({ ...order, items: [{ price: "0.11", quantity: 3 }] }, deadline, [policy], false).recommendation, "review");
});

test("unknown dates, missing fulfillment, flags and ambiguous rules require human review", () => {
  for (const change of [{ orderedAt: undefined }, { orderedAt: "bad" }, { orderedAt: "2027-01-01T00:00:00Z" }, { fulfilled: false }, { currency: null }]) {
    assert.equal(reviewPolicy({ ...order, ...change }, deadline, [policy], false).recommendation, "review");
  }
  assert.equal(reviewPolicy(order, deadline, [policy], true).recommendation, "review");
  for (const conditions of [[], [...policy.conditions, policy.conditions[0]], [...policy.conditions, { field: "unknown" }]]) {
    assert.equal(reviewPolicy(order, deadline, [{ ...policy, conditions }], false).recommendation, "review");
  }
});
