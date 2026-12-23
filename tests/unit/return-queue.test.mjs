import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { AppProvider } from "@shopify/polaris";

const row = { id: "case-a", orderName: "#1041", status: "PENDING", createdAt: "2026-03-05T10:00:00Z",
  updatedAt: "2026-03-05T11:00:00Z", title: "Linen shirt · Olive / M", image: null, more: 1,
  reason: "wrong_size", amount: "EUR 55.00", flagged: true, ready: true, exchange: true, auto: false, payment: null };
const initial = { shop: "example.myshopify.com", advisor: true, status: "all", focus: "all", sort: "newest", page: 1,
  total: 1, pages: 1, counts: { all: 1, payment: 0, ready: 1, exchange: 1, risk: 1 }, rows: [row] };
async function render(overrides = {}) {
  const { ReturnQueue } = await import("../../app/components/ReturnQueue.tsx");
  const router = createMemoryRouter([{ path: "/returns", element: h(ReturnQueue, { initial: { ...initial, ...overrides } }) }],
    { initialEntries: ["/returns"] });
  try { return renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(RouterProvider, { router }))); }
  finally { router.dispose(); }
}

test("queue cards give scoped context, not payment controls or automatic advice", async () => {
  const html = await render();
  for (const text of ["Linen shirt · Olive / M", "Wrong size", "Check risk signals", "EUR 55.00", "Item value", "Resolution Agent",
    "href=\"/returns/case-a\"", "Search returns", "View request"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /<table|Confirm refund|Suggest next step/);
  assert.doesNotMatch(await render({ advisor: false }), /Resolution Agent/);
});

test("payment holds, locked requests and incomplete amounts never offer a fresh resolution", async () => {
  const html = await render({ page: 2, pages: 6, total: 53, rows: [
    { ...row, ready: false, amount: null, payment: "Payment pending" },
    { ...row, id: "b", status: "REFUNDED", ready: false, amount: "USD 15.00" },
    { ...row, id: "c", ready: false },
  ] });
  for (const text of ["Payment pending", "Do not send another refund", "Check status in Shopify", "Unavailable", "Refund recorded",
    "USD 15.00", "Page 2 of 6", "Previous", "Next", "Ready for review", "Risk signals", "Check refunds", "Exchanges"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /Resolution Agent/);
});

test("no matches can be reset and are not first-use guidance", async () => {
  const blank = { counts: { all: 0, risk: 0, ready: 0, payment: 0, exchange: 0 }, rows: [], total: 0 };
  assert.match(await render(blank), /No returns yet/);
  const filtered = await render({ ...blank, status: "SHIPPED" });
  assert.match(filtered, /No matching requests/);
  assert.match(filtered, /Clear filters/);
  assert.doesNotMatch(filtered, /No returns yet/);
});
