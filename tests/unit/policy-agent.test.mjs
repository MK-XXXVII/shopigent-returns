import assert from "node:assert/strict";
import { test } from "node:test";

const prompt = "Allow returns within 30 days, up to EUR 150. Review larger returns manually.";
test("extracts purchase window, cap and intent without dropping exclusions or guessing currency", async () => {
  const { parseRule } = await import("../../app/lib/agents/policy-simulation.server.ts");
  const expected = { days: 30, limit: 150, suggest: true };
  assert.deepEqual(parseRule("Returns within 30 days up to €150", "EUR"), expected);
  assert.deepEqual(parseRule("Retouren binnen 30 dagen tot en met EUR 150", "EUR"), expected);
  for (const text of [prompt, "Θέλω να επιτρέπω επιστροφές εντός 30 ημερών, μέχρι €150, αλλά να ελέγχω χειροκίνητα τις μεγαλύτερες επιστροφές."]) {
    assert.deepEqual(parseRule(text, "EUR"), { ...expected, reviewLarger: true });
  }
  assert.deepEqual(parseRule("Review returns within 14 days up to USD 100.50 manually", "USD"), { days: 14, limit: 100.5, suggest: false });
  for (const text of [prompt + " Exclude sale items", "Never allow returns within 30 days up to EUR 150", "14 days €50 or 21 days €70",
    "Returns within 0 days up to €12", "Returns within 4000 days up to €12", "Returns within 14 days up to €1,000",
    "Returns within 14 days up to €0", "Returns within 14 days up to 100", "Returns within 14 days up to GBP 50", "a".repeat(500)]) {
    assert.equal(parseRule(text, "EUR"), null);
  }
  assert.equal(parseRule("Returns within 30 days up to €150", "USD"), null);
});

const rule = { days: 30, limit: 150, suggest: true };
const policy = (days, amount, suggest, priority = 1) => ({ priority, conditions: [
  { field: "maxDays", operator: "lte", value: days }, { field: "maxAmount", operator: "lte", value: amount },
  { field: "autoApprove", operator: "eq", value: suggest },
] });

test("runs the actual first-match engine including cap, deadline, risk and prior exceptions", async () => {
  const { simulate } = await import("../../app/lib/agents/policy-simulation.server.ts");
  const result = simulate(rule, "EUR", [policy(7, 100, false, 4)]);
  assert.equal(result.blocked, false);
  assert.equal(result.priority, 5);
  assert.deepEqual(result.examples.map(row => [row.before, row.after]), [
    ["review", "approve"], ["review", "review"], ["review", "review"], ["review", "review"],
  ]);
  assert.match(result.warnings[0], /manual/i);
  const partial = simulate(rule, "EUR", [policy(45, 80, true)]);
  assert.equal(partial.blocked, false);
  assert.match(partial.warnings[0], /outside/i);
  const strict = { ...rule, reviewLarger: true };
  assert.equal(simulate(strict, "EUR", [policy(45, 80, true)]).blocked, false);
  assert.equal(simulate(strict, "EUR", [policy(7, 180, true)]).blocked, true);
  assert.equal(simulate(rule, "EUR", [policy(7, 180, true)]).blocked, false);
  assert.equal(simulate({ ...rule, suggest: false }, "EUR", [policy(7, 150, false), policy(7, 180, true)]).blocked, false);
  assert.equal(simulate(rule, "EUR", [policy(30, 150, false)]).blocked, true);
  assert.equal(simulate(rule, "EUR", [policy(40, 200, false), policy(60, 300, true)]).blocked, true);
  assert.equal(simulate({ ...rule, suggest: false }, "EUR", [policy(5, 50, true)]).blocked, true);
  assert.equal(simulate(rule, "EUR", [{ priority: 1, conditions: [] }]).blocked, true);
  assert.equal(simulate(rule, "EUR", [policy(1, 1, true, 2147483647)]).blocked, true);
  assert.equal(simulate(rule, "EUR", [policy(7, 150, false), policy(5, 120, true)]).blocked, false);
});

test("replay compares recommendations, not payouts, and suppresses small or uncertain groups", async () => {
  const { replay } = await import("../../app/lib/agents/policy-simulation.server.ts");
  const createdAt = new Date("2026-03-10T00:00:00Z");
  const sample = (n, changes = {}) => Array.from({ length: n }, () => ({ createdAt,
    policyReview: { recommendation: "review", policy: "Private policy", explanation: "secret", flagged: false, restockingFee: 0,
      orderedAt: "2026-03-01T00:00:00Z", deadline: "2026-03-31T00:00:00Z", currency: "EUR", amount: "75", ...changes },
    _count: { fraudSignals: 0 } }));
  const rows = [...sample(5), ...sample(5, { flagged: true }), ...sample(5, { amount: "700" }), ...sample(5, { currency: "USD" }),
    ...sample(5, { policy: null }), ...sample(5, { orderedAt: "bad" }), ...sample(5, { deadline: null }), ...sample(5, { amount: "NaN" })];
  assert.deepEqual(replay(rule, "EUR", [], rows), { comparable: 15, toApproval: 5, unchanged: 10 });
  assert.equal(replay(rule, "EUR", [], sample(4)), null);
  assert.equal(replay(rule, "EUR", [], [...sample(2), ...sample(8, { flagged: true })]), null);
  assert.deepEqual(replay(rule, "EUR", [policy(20, 200, false)], sample(6)), { comparable: 6, toApproval: 0, unchanged: 6 });
});

test("preview card distinguishes rule examples from history and never offers to publish", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AppProvider } = await import("@shopify/polaris");
  const { DraftPreview } = await import("../../app/components/PolicyAgent.tsx");
  const { simulate } = await import("../../app/lib/agents/policy-simulation.server.ts");
  const html = (active, history) => renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(DraftPreview, {
    preview: { ...simulate(rule, "EUR", active), token: "sensitive", id: "hidden-id", history },
    requested: true, onSave() {}, saving: false,
  })));
  const view = html([], { comparable: 20, toApproval: 7, unchanged: 13 });
  assert.match(view, /EUR 150/);
  assert.match(view, /Exactly at both limits/);
  assert.match(view, /7 would move/);
  assert.match(view, /Save inactive draft/);
  assert.doesNotMatch(view, /sensitive|hidden-id|Publish|Activate/);
  assert.match(html([], null), /Not enough/);
  const blocked = html([policy(45, 180, true)], null);
  assert.match(blocked, /never match/);
  assert.doesNotMatch(blocked, /Save inactive draft/);
});
