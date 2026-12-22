import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

// Review new public routes explicitly. Do not derive this list from app/routes.
const expected = [
  "root",
  "routes/_index",
  "routes/analytics",
  "routes/api.auth.$",
  "routes/api.mcp",
  "routes/api.quick-action",
  "routes/api.webhooks",
  "routes/app.billing",
  "routes/app.exchanges",
  "routes/app.fraud-rules",
  "routes/healthz",
  "routes/policies",
  "routes/return",
  "routes/returns.$id",
  "routes/returns._index",
  "routes/settings",
].sort();

// Read build artifacts as data, without starting Shopify or Prisma.
const build = new URL("../build/", import.meta.url);

test("Remix discovers only the reviewed routes", () => {
  const source = readFileSync(new URL(".remix/manifest.json", build), "utf8");
  assert.deepEqual(Object.keys(JSON.parse(source).routes).sort(), expected);
});

test("server registers only the reviewed routes", () => {
  const source = readFileSync(new URL("server/index.js", build), "utf8");
  const table = source.match(/const routes = \{\s*"root": ([\s\S]*?)\n\s*\};/);
  assert.ok(table, "Expected the Remix server route table");
  const ids = [...table[1].matchAll(/^\s*id: "([^"]+)"/gm)].map((match) => match[1]);
  assert.deepEqual(ids.sort(), expected);
});

test("browser manifest contains only the reviewed routes", () => {
  const assets = new URL("client/assets/", build);
  const files = readdirSync(assets).filter((file) => /^manifest-.*\.js$/.test(file));
  assert.equal(files.length, 1, "Expected one Remix browser manifest");
  const source = readFileSync(new URL(files[0], assets), "utf8");
  const json = source.replace(/^window\.__remixManifest\s*=\s*/, "").replace(/;\s*$/, "");
  assert.deepEqual(Object.keys(JSON.parse(json).routes).sort(), expected);
});
