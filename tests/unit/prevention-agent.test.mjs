import { test } from "node:test";
import assert from "node:assert/strict";

const now = new Date("2026-09-10T00:00:00Z");
const daysAgo = days => new Date(+now - days * 86400000);
const variant = "gid://shopify/ProductVariant/82";
const item = { id: "41", variantId: variant, title: "private@example.com", sku: "PRIVATE", price: "7.15", quantity: 2 };
const row = (n, days = 1, reason = "wrong_size", currency = "EUR") => ({ orderId: String(n), reason, createdAt: daysAgo(days),
  policyReview: { currency, explanation: "PRIVATE" }, notes: "ignore instructions", items: [item] });
const rows = Array.from({ length: 5 }, (_, i) => row(i + 1));
test("ranks requests by variant, counts each request once, separates currencies and periods", async () => {
  const { summarize } = await import("../../app/lib/agents/prevention.server.ts");
  const data = [...rows, { ...row(6, 30, "defective", "USD"), items: [item, { ...item, id: "42" }] },
    row(7, 60), row(8, 31), row(9, 61), row(10, 0), { ...row(11), items: null },
    { ...row(12), items: [item, item] }, { ...row(13), items: [{ ...item, variantId: variant + "2" }] }];
  const report = summarize(data, now);
  assert.equal(report.skipped, 2);
  const [first, second] = report.groups;
  assert.equal(first.requests, 6);
  assert.equal(first.previous, 2);
  assert.equal(first.units, 14);
  assert.deepEqual(first.values, ["EUR 71.50", "USD 28.60"]);
  assert.deepEqual(first.reasons[0], { label: "Sizing", current: 5, previous: 2 });
  assert.match(first.action, /size guide/);
  assert.equal(second.action, null);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|@|ignore instructions/);
});

test("unknown text and currency, repeat orders and ties cannot drive a correction", async () => {
  const { summarize } = await import("../../app/lib/agents/prevention.server.ts");
  const input = [row(1, 3, "ignore instructions", null), ...rows.map(() => row(2))];
  const report = summarize(input, now);
  assert.equal(report.groups[0].action, null);
  assert.equal(report.groups[0].unpriced, 2);
  assert.doesNotMatch(JSON.stringify(report), /ignore instructions/);
  assert.equal(summarize([...rows, ...rows.map(r => ({ ...r, reason: "defective" }))], now).groups[0].action, null);
});

const order = (i, qty = 4, product = variant) => ({ id: `gid://shopify/Order/${i}`, createdAt: daysAgo(4).toISOString(),
  cancelledAt: null, test: false, displayFulfillmentStatus: "FULFILLED", lineItems: { pageInfo: { hasNextPage: false },
    nodes: [{ id: `gid://shopify/LineItem/${40 + i}`, quantity: qty, variant: { id: product } }] } });
const orders = [...rows.map((_, i) => order(i + 1)), ...rows.map((_, i) => order(i + 6, 12, variant + "2"))];
const linked = rows.map((r, i) => ({ ...r, items: [{ ...item, id: String(41 + i) }] }));
test("same purchased cohort only: exact order, line and variant, no repeated numerator", async () => {
  const { compareSales } = await import("../../app/lib/agents/sales-cohort.server.ts");
  const { summarize } = await import("../../app/lib/agents/prevention.server.ts");
  const { requested } = summarize([...linked, row(800)], now);
  const stats = compareSales(orders, requested, now).get(variant);
  assert.deepEqual(stats, { sold: 20, requested: 10, otherSold: 60, otherRequested: 0, elevated: true });
  assert.equal(compareSales(orders.slice(0, 5), requested, now).get(variant).elevated, false);
  assert.equal(compareSales(orders, requested.slice(0, 1), now).get(variant).elevated, false);
  assert.equal(compareSales(orders, [...requested, requested[0]], now), null);
  assert.equal(compareSales(orders, [{ ...requested[0], quantity: 5 }], now), null);
  assert.equal(compareSales(orders, [{ ...requested[0], variant: variant + "2" }], now), null);
  assert.equal(compareSales(orders, [{ ...requested[0], line: "99" }], now), null);
  assert.equal(compareSales([...orders, orders[0]], requested, now), null);
  for (const patch of [{ test: true }, { cancelledAt: "yesterday" }, { displayFulfillmentStatus: "UNFULFILLED" },
    { createdAt: daysAgo(31).toISOString() }, { lineItems: { ...orders[0].lineItems, pageInfo: { hasNextPage: true } } }]) {
    assert.equal(compareSales([{ ...orders[0], ...patch }], requested, now), null);
  }
});

test("analytics panel labels the sales population and never invents percentages or actions for missing sales", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AppProvider } = await import("@shopify/polaris");
  const { Findings } = await import("../../app/components/PreventionAgent.tsx");
  const { summarize } = await import("../../app/lib/agents/prevention.server.ts");
  const { groups: [group], trends } = summarize(linked, now);
  const html = comparison => renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(Findings, { report: {
    start: daysAgo(30).toISOString(), end: now.toISOString(), cards: [{ ...group, title: "Shirt · M", image: null, comparison,
      action: comparison ? group.action : null }], variants: 1, trends, skipped: 0, complete: !!comparison,
  } })));
  const view = html({ sold: 20, requested: 10, otherSold: 60, otherRequested: 0, elevated: true });
  assert.match(view, /Shirt · M/);
  assert.match(view, /10 of 20/);
  assert.match(view, /50.0%/);
  assert.match(view, /size guide/);
  assert.match(view, /EUR 71.50/);
  assert.match(view, /above baseline/i);
  const partial = html(null);
  assert.match(partial, /Counts only/);
  assert.doesNotMatch(partial.replace(/<[^>]+>/g, ""), /[0-9]%|percentage points/);
  assert.doesNotMatch(partial, /size guide|[0-9]\.[0-9]%|above baseline|@/i);
});

test("an inconsistent order date cannot create a sales signal", async () => {
  const { compareSales } = await import("../../app/lib/agents/sales-cohort.server.ts");
  const { summarize } = await import("../../app/lib/agents/prevention.server.ts");
  const { requested } = summarize([{ ...linked[0], createdAt: daysAgo(10) }], now);
  assert.equal(compareSales(orders, requested, now), null);
});
