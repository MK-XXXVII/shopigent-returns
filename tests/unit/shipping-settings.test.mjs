import { test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { saveShipping } from "../../app/lib/shipping-settings.server.ts";

const form = new FormData();
for (const [key, value] of Object.entries({ _action: "save_labels", provider: "shippo", addrLine1: "Private road",
  addrCity: "Test", addrZip: "1234", addrCountry: "NL" })) form.set(key, value);
const shop = "fixture.myshopify.com";
const failure = code => new Prisma.PrismaClientKnownRequestError("Private road", { code, clientVersion: "test" });

test("shipping outages are not reported as conflicts and do not echo private details", async () => {
  for (const error of [new Error("Private road"), failure("P1001"), failure("P2034"), failure("P2002")]) {
    const response = await saveShipping({ $transaction: async () => { throw error; } }, shop, form);
    const conflict = ["P2034", "P2002"].includes(error.code);
    assert.equal(response.status, conflict ? 409 : 503);
    assert.match(response.headers.get("Cache-Control"), /no-store/);
    const { shippingError } = await response.json();
    assert.match(shippingError, conflict ? /changed/i : /not confirmed/i);
    assert.doesNotMatch(shippingError, /Private road|P\d{4}/);
  }
});

test("shipping changes stop for an uninstalled shop", async () => {
  const store = { findUnique: async () => ({ uninstalledAt: new Date() }) };
  const response = await saveShipping({ $transaction: fn => fn({ shop: store }) }, shop, form);
  assert.equal(response.status, 409);
  assert.match((await response.json()).shippingError, /unavailable/i);
});
