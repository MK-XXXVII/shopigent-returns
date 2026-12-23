import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { AppProvider } from "@shopify/polaris";
import { PortalItems } from "../../app/components/PortalItems.tsx";

const item = { id: "11", title: "Linen shirt", variant: "Sage / M", quantity: 2, price: "7.215",
  image: "https://cdn.shopify.com/s/files/item.jpg" };
const order = { id: "101", name: "#1041", createdAt: "invalid", currency: "KWD", fulfilled: true, items: [item] };
function render(props) {
  const data = { orders: [order], store: "Cedar & Finch", shop: "demo.myshopify.com", email: "buyer@example.invalid",
    canExchange: true, busy: false, onRequest: assert.fail, onReset: assert.fail, ...props };
  const router = createMemoryRouter([{ path: "/", element: h(PortalItems, data) }]);
  try { return renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(RouterProvider, { router }))); }
  finally { router.dispose(); }
}

test("verified step shows both options, not a submission or an estimated payout", () => {
  const html = render();
  assert.ok(html.indexOf("Exchange one item") >= 0 && html.indexOf("Exchange one item") < html.indexOf("Return for a refund"));
  for (const text of ["Cedar &amp; Finch", "Sage / M", "KWD 7.215", "Review return", "aria-current=\"step\"", item.image])
    assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /buyer@|Invalid Date|NaN|Submit return request|Submit exchange request/);
});

test("no exchange offer for unavailable plans or unshipped orders; no external tracking images", () => {
  for (const props of [{ canExchange: false }, { orders: [{ ...order, fulfilled: false }] }]) {
    const html = render(props);
    assert.match(html, /Review return/);
    assert.doesNotMatch(html, /Exchange one item|exchanges/i);
  }
  assert.doesNotMatch(render({ orders: [{ ...order, items: [{ ...item, image: "https://other.invalid/file" }] }] }), /other.invalid/);
});

test("empty results provide a way to start over without exposing customer details", () => {
  const html = render({ orders: [] });
  assert.match(html, /No items found/);
  assert.match(html, /Start over/);
  assert.doesNotMatch(html, /buyer@|Review return|Exchange one item/);
});
