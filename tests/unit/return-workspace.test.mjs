import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { AppProvider } from "@shopify/polaris";

const now = "2026-03-05T11:00:00Z";
const record = { id: "case-a", orderName: "#1041", status: "PENDING", createdAt: now, updatedAt: now,
  mode: "review", advisor: true, reason: "wrong_size", exchangeRequested: false, operation: null,
  items: [{ title: "Linen shirt · Olive / M", quantity: 2, unit: "EUR 55.00", sku: "LI-OL-M", image: null }],
  itemValue: "EUR 110.00", refund: null, exchangeValue: null, customerName: "Example", notes: "Check packaging",
  fraudSignals: [{ id: "signal", signal: "max_returns_per_customer" }],
  decisionLogs: [{ id: "log", action: "policy_review", actor: "policy", createdAt: now }] };
const review = { policy: "Standard returns", explanation: "Check risk flags.", flagged: true, recommendation: "review",
  deadline: "2026-03-24T11:00:00Z", restockingFee: 0 };
const initial = { record, review, orderUrl: "https://admin.shopify.com/store/example/orders/1041", proposal: null };
async function render(overrides = {}, extra = {}) {
  const { ReturnWorkspace } = await import("../../app/components/ReturnWorkspace.tsx");
  const data = { ...initial, ...extra, record: { ...record, ...overrides } };
  const router = createMemoryRouter([{ path: "/returns/:id", element: h(ReturnWorkspace, { data }) }],
    { initialEntries: ["/returns/case-a"] });
  try { return renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(RouterProvider, { router }))); }
  finally { router.dispose(); }
}

test("return workspace shows submission evidence, not a risk probability or a refund quote", async () => {
  const html = await render();
  for (const text of ["Linen shirt · Olive / M", "LI-OL-M", "EUR 110.00", "EUR 55.00", "Wrong size", "Standard returns",
    "Policy at submission", "Return frequency", "not proof of fraud", "Activity timeline", "Policy evaluated", "UTC",
    "Resolution Agent", "Review approval", "Review denial", "Internal decision note", "Open order in Shopify"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /80%|max_returns_per_customer|policy_review|Confirm approval|Preview refund|<table/);
});

test("unresolved payments offer verification only; unverified cases never offer a second decision", async () => {
  const held = await render({ status: "APPROVED", mode: "verify", operation: "pending_refund" });
  for (const text of ["Payment pending", "Check refund in Shopify", "Do not issue another refund"]) assert.ok(held.includes(text), text);
  assert.doesNotMatch(held, /Confirm refund|Preview refund|Resolution Agent|Review approval/);
  for (const [mode, warning] of [["fee", "Review the restocking fee"], ["stale", "could not be verified"], ["locked", "Check Shopify before retrying"]]) {
    const html = await render({ mode });
    assert.ok(html.includes(warning));
    assert.doesNotMatch(html, /Review approval|Review denial|Resolution Agent|Preview refund|Check refund in Shopify/);
  }
  const approved = await render({ mode: "refund", status: "APPROVED" });
  assert.match(approved, /Preview refund/);
  assert.doesNotMatch(approved, /Confirm refund|Resolution Agent|Review approval/);
});

test("exchange requests cannot take ordinary approval and closed values are not refund offers", async () => {
  const html = await render({ exchangeRequested: true, advisor: false });
  assert.match(html, /app\/exchanges\?case=case-a/);
  assert.match(html, /Review denial/);
  assert.doesNotMatch(html, /Review approval|Suggest next step|Preview refund/);
  const closed = await render({ status: "CLOSED", mode: "closed", exchangeRequested: true, exchangeValue: "KWD 20.135", operation: "exchange_complete" });
  assert.match(closed, /KWD 20.135/);
  assert.match(closed, /last verification/);
  assert.doesNotMatch(closed, /Review denial|Preview refund|Resolution Agent/);
  const paid = await render({ status: "REFUNDED", mode: "closed", refund: "GBP 20.00" });
  assert.match(paid, /GBP 20.00/);
  assert.match(paid, /EUR 110.00/);
  assert.doesNotMatch(paid, /Preview refund|Check refund in Shopify/);
});

test("missing snapshots and archived flags are not hidden by an empty current signal list", async () => {
  assert.match(await render({ fraudSignals: [] }), /original policy check recorded a flag/);
  const missing = await render({ items: [], itemValue: null, fraudSignals: [], advisor: false }, { review: null });
  assert.match(missing, /No verified policy snapshot/);
  assert.match(missing, /Item details unavailable/);
  assert.doesNotMatch(missing, /Invalid Date|NaN|Suggest next step/);
  assert.match(missing, /Review approval/);
});
