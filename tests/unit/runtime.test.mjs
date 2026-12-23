import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import semver from "semver";
import { ApiVersion } from "@shopify/shopify-api";
import { Prisma } from "@prisma/client";

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));

test("the Node baseline is supported and the Shopify API is a direct dependency", () => {
  const range = pkg.engines.node;
  assert.ok(semver.satisfies(process.version, range));
  assert.ok(!semver.intersects(range, "<22.13.0"));
  assert.ok(semver.satisfies(read(".nvmrc").trim(), range));
  assert.ok(pkg.dependencies["@shopify/shopify-api"]);
});

test("the SDK supports the configured API version and it matches webhooks", () => {
  const key = read("app/shopify.server.ts").match(/apiVersion:\s*ApiVersion\.(\w+)/)?.[1];
  const version = read("shopify.app.toml").match(/^api_version\s*=\s*"([^"\n]+)"/m)?.[1];
  assert.match(version, /^\d{4}-(01|04|07|10)$/);
  assert.equal(ApiVersion[key], version);
});

// Prerequisites only: live token renewal needs a separate store test.
test("offline expiry stays enabled with refresh fields in the generated Prisma client", () => {
  assert.match(read("app/shopify.server.ts"), /^\s*expiringOfflineAccessTokens:\s*true\b/m);
  const session = Prisma.dmmf.datamodel.models.find(({ name }) => name === "Session");
  for (const [name, type] of [["refreshToken", "String"], ["refreshTokenExpires", "DateTime"]]) {
    const field = session.fields.find((item) => item.name === name);
    assert.equal(field?.type, type);
    assert.equal(field.isRequired, false);
  }
});

test("Shopify hosted pricing is not shadowed by stale manual Billing API plans", () => {
  assert.equal(/billing:\s*\{|BillingInterval/.test(read("app/shopify.server.ts")), false);
});
