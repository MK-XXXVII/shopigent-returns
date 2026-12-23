import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { AppProvider } from "@shopify/polaris";

const now = "2026-03-05T11:00:00Z";
const row = { id: "case-a", orderName: "#1041", status: "PENDING", operation: null, createdAt: now, revision: now,
  canPreview: true, canVerify: false, flagged: false, review: "Within the 30-day return window.",
  orderUrl: "https://admin.shopify.com/store/example/orders/1041",
  details: { product: "Linen shirt", from: "Olive / M", to: "Olive / L", currency: "EUR", price: "55.00", tax: "9.55",
    image: null, originalImage: null } };
const initial = { rows: [row], advisor: true, retained: [{ currency: "EUR", value: "165", count: 3 },
  { currency: "KWD", value: "29.135", count: 1 }], page: 1, pages: 1, single: false,
  focus: "all", counts: { all: 5, attention: 0, requests: 1, processing: 0, history: 4 } };
async function render(overrides = {}, extra = {}) {
  const { ExchangeQueue } = await import("../../app/components/ExchangeQueue.tsx");
  const data = { ...initial, rows: [{ ...row, ...overrides }], ...extra };
  const router = createMemoryRouter([{ path: "/app/exchanges", element: h(ExchangeQueue, { data }) }],
    { initialEntries: ["/app/exchanges"] });
  try { return renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(RouterProvider, { router }))); }
  finally { router.dispose(); }
}

test("merchant can compare the saved choices without implying live inventory or a completed sale", async () => {
  const html = await render();
  for (const text of ["Original item", "Requested replacement", "Olive / M", "Olive / L", "Linen shirt", "Stock is not reserved",
    "Check stock and price", "Resolution Agent", "EUR 165", "KWD 29.135", "not profit", "Needs attention", "In Shopify", "History"])
    assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /Open exchange in Shopify|Check completion|<table|Confirm exchange/);
  assert.match(html, /aria-expanded="false".*?Resolution Agent/);
});

test("held exchanges and unavailable details leave no second creation or agent path", async () => {
  for (const operation of ["review_exchange", "exchange", null]) {
    const html = await render({ operation, canPreview: false, details: null });
    assert.match(html, /Do not create a second exchange/);
    assert.match(html, /Replacement details unavailable/);
    assert.doesNotMatch(html, /Check stock and price|Resolution Agent|Check completion|Open exchange in Shopify/);
  }
  const manual = await render({ flagged: true }, { advisor: false });
  assert.match(manual, /Check risk signals/);
  assert.match(manual, /Check stock and price/);
  assert.doesNotMatch(manual, /Resolution Agent/);
});

test("linked exchanges explain processing, rechecks and cancellations without another creation", async () => {
  const open = await render({ status: "EXCHANGE", operation: "exchange_open", canPreview: false, canVerify: true });
  assert.match(open, /fulfill the replacement/);
  assert.match(open, /Check completion/);
  assert.doesNotMatch(open, /Check stock and price|Resolution Agent/);
  const done = await render({ status: "CLOSED", operation: "exchange_complete", canPreview: false, canVerify: true });
  assert.match(done, /Check again after any refund/);
  assert.match(done, /Check completion/);
  const cancelled = await render({ status: "CLOSED", operation: "exchange_cancelled", canPreview: false });
  assert.match(cancelled, /No exchange value counted/);
  assert.doesNotMatch(cancelled, /Check completion|Check stock and price/);
});

test("empty filters and a missing deep link do not imply that the store has no exchanges", async () => {
  const filtered = await render({}, { rows: [], focus: "attention" });
  assert.match(filtered, /No exchanges in this view/);
  const single = await render({}, { single: true, rows: [] });
  assert.match(single, /Exchange not found/);
  assert.match(single, /All exchanges/);
  assert.doesNotMatch(single, /View plan and usage/);
  const empty = await render({}, { rows: [], retained: [], counts: { all: 0, requests: 0, attention: 0, history: 0, processing: 0 } });
  assert.match(empty, /No exchange requests yet/);
});
