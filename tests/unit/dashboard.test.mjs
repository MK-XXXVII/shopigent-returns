import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { AppProvider } from "@shopify/polaris";

const setup = { revision: 0, step: 0, paused: false, exchanges: true, mail: true, branded: false,
  active: 0, inactive: 0, rulesReady: false, tested: false, contact: false };
const empty = {
  setup,
  tier: "free", unverified: false, activePolicies: 0, nextCase: null, recentReturns: [], retained: [], trend: [],
  stats: { totalReturns: 0, pendingReturns: 0, approvedToday: 0, totalRefunded: "—", openExchanges: 0, exchangeChecks: 0 },
  queue: { total: 0, rows: [], page: 1, pages: 1 }, usage: { used: 0, remaining: 10, warning: false },
};
const nextCase = { id: "pending", orderName: "#801", status: "PENDING", title: "Linen shirt · Olive", image: null, more: 1,
  createdAt: "2026-03-04T00:00:00Z", updatedAt: "2026-03-05T00:00:00Z", flagged: true, exchange: false };
async function render(data) {
  const { DashboardView } = await import("../../app/components/DashboardView.tsx");
  const router = createMemoryRouter([{ path: "/", element: h(DashboardView, { data }) }]);
  try { return renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(RouterProvider, { router }))); }
  finally { router.dispose(); }
}

test("first run offers policy, portal and request steps without claiming completion or paid features", async () => {
  const html = await render(empty);
  assert.match(html, /Set up returns/);
  for (const path of ["/policies", "/settings", "/returns", "/app/billing"]) assert.ok(html.includes(`href="${path}"`));
  assert.match(html, /No completed exchanges/);
  assert.doesNotMatch(html, /Suggest next step|Simulate policy|Analyse requests|<table|Auto-Approved/);
});

test("payment holds, plan warning and actual next case precede tools and retained value", async () => {
  const html = await render({ ...empty, tier: "pro", activePolicies: 1, nextCase, recentReturns: [nextCase],
    stats: { ...empty.stats, totalReturns: 4, pendingReturns: 1, totalRefunded: "GBP 51.00" },
    usage: { used: 300, remaining: 0, warning: true },
    queue: { total: 7, page: 1, pages: 2, rows: [{ id: "verify", orderName: "#901", operation: "review_refund" }] },
    retained: [{ currency: "EUR", value: "48.12", count: 2 }, { currency: "USD", value: "38.5", count: 1 }] });
  assert.match(html, /Do not send a second refund/);
  assert.match(html, /Page 1 of 2/);
  assert.match(html, /requests are paused/);
  assert.match(html, /Linen shirt · Olive/);
  assert.match(html, /Check risk signals/);
  assert.match(html, /href="\/returns\/verify"/);
  assert.match(html, /href="\/returns\/pending"/);
  for (const label of ["Resolution Agent", "Policy Agent", "Prevention Agent", "EUR 48.12", "USD 38.5", "GBP 51.00", "not profit"]) assert.ok(html.includes(label), label);
  assert.ok(html.indexOf("Refunds to check") < html.indexOf("AI Command Center"));
  assert.doesNotMatch(html, /<table|Set up returns|Confirm refund/);
});

test("same-page previews avoid a second dashboard read; writes and shop changes revalidate", async () => {
  const { revalidateDashboard } = await import("../../app/components/CommandCenter.tsx");
  const url = new URL("https://example.test/?shop=shop-a");
  for (const action of ["preview_resolution", "agent_preview", "prevention", "setup_sample", "agent_save", "other"]) {
    const formData = new FormData();
    formData.set("_action", action);
    const args = { formMethod: "POST", formData, currentUrl: url, nextUrl: url, defaultShouldRevalidate: true };
    assert.equal(revalidateDashboard(args), ["agent_save", "other"].includes(action));
    assert.equal(revalidateDashboard({ ...args, nextUrl: new URL("https://example.test/?shop=shop-b") }), true);
  }
});

test("a plan verification failure hides tools, and a pending lock never offers a decision", async () => {
  const data = { ...empty, tier: "pro", stats: { ...empty.stats, totalReturns: 1, pendingReturns: 1 } };
  const locked = await render(data);
  assert.match(locked, /already in progress/);
  assert.match(locked, /Simulate policy/);
  assert.doesNotMatch(locked, /Suggest next step|Review request</);
  const unverified = await render({ ...data, nextCase, unverified: true });
  assert.match(unverified, /Check your subscription/);
  assert.doesNotMatch(unverified, /Suggest next step|Simulate policy|Analyse requests/);
  const growth = await render({ ...data, nextCase, tier: "growth" });
  assert.match(growth, /Suggest next step/);
  assert.doesNotMatch(growth, /Simulate policy|Analyse requests/);
});

test("onboarding offers a manual path, explains limits and never claims delivery or publishing", async () => {
  const step = (step, overrides = {}) => render({ ...empty, setup: { ...setup, revision: 2, step, ...overrides } });
  assert.match(await step(0), /Step 1 of 7/);
  assert.match(await step(1), /Enable manual policy/);
  assert.doesNotMatch(await step(1, { inactive: 1 }), /Enable manual policy/);
  assert.match(await step(2), /Growth or Pro/);
  assert.match(await step(3), /Customize portal/);
  assert.match(await step(4), /Delivery is not verified/);
  assert.match(await step(5, { paused: true }), /Resume setup/);
  assert.match(await step(5), /Run sample returns/);
  assert.match(await step(6, { active: 1, rulesReady: true }), /1 active policy checked/);
  const blocked = await step(6, { mail: false });
  assert.match(blocked, /Email configuration missing/);
  assert.doesNotMatch(blocked, /Ready to publish/);
  assert.match(await step(7, { tested: true, rulesReady: true }), /Setup guide complete/);
  assert.match(await step(7), /Recheck setup/);
});
