import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "@shopify/polaris";
import { PortalFrame } from "../../app/components/PortalFrame.tsx";
import { defaults, contrast, themeFor } from "../../app/lib/portal-branding.ts";

const theme = { ...defaults, primary: "#203b51", accent: "#265430", shape: "pill",
  logo: "https://cdn.shopify.com/s/files/1/logo.png?v=123", contact: "help@example.invalid",
  welcome: "Welcome to Cedar & Finch.", instructions: "Keep the original packaging." };
function frame(step, branding = theme, preview = false) {
  return renderToStaticMarkup(h(AppProvider, { i18n: {} }, h(PortalFrame,
    { step, title: "Customer view", store: "Cedar", branding, preview }, "Portal content")));
}
test("public frame applies logo, contact and accessible colors without overriding verification or review text", () => {
  const entry = frame(0);
  for (const text of [theme.logo, theme.contact, "Welcome to Cedar &amp; Finch.", "--brand:#203b51", "--green:#265430", "--button-radius:999px"])
    assert.ok(entry.includes(text), text);
  assert.doesNotMatch(entry, /Keep the original/);
  assert.doesNotMatch(frame(1), /Welcome to|Keep the original/);
  assert.match(frame(3), /Keep the original packaging/);
  assert.match(frame(4), /Keep the original packaging/);
  assert.match(frame(4), /Portal content/);
  assert.doesNotMatch(frame(0, theme, true), /<main|<h1|mailto:/);
});
test("invalid saved JSON never becomes portal CSS, hyperlinks or arbitrary fields", () => {
  assert.equal(contrast("#000000"), 21);
  assert.equal(contrast("#ffffff"), 1);
  assert.equal(contrast("bad"), 0);
  assert.ok(contrast("#777777") < 4.5 && contrast("#767676") >= 4.5);
  for (const extra of [{ primary: "#fff" }, { welcome: "<script>" }, { contact: "mail@example.invalid?cc=bad" },
    { logo: "https://third-party.invalid/file.png" }, { config: { secret: true } }]) {
    assert.deepEqual(themeFor({ ...theme, ...extra }), defaults);
    assert.doesNotMatch(frame(0, { ...theme, ...extra }), /third-party|script>|mail@example|#203b51/);
  }
});
