import { test } from "node:test";
import assert from "node:assert/strict";
import { copy, defaults, noticesFor, compose, events, suggestion, followUp } from "../../app/lib/communications.ts";

test("communication assistant stays within the event, never promises a payment or shipping date", () => {
  for (const event of events) for (const tone of ["warm", "short"]) {
    const draft = suggestion(event, tone);
    assert.ok(copy.safeParse(draft).success);
    assert.doesNotMatch(draft, /\d|https:|shipped|refunded/);
  }
  assert.deepEqual(noticesFor({ declined: "{{email}}" }), defaults);
  assert.deepEqual(noticesFor({ declined: "<div>Hi" }), defaults);
  const preview = compose({ event: "refund", amount: "50", currency: "EUR" }, "{{store}} · {{order}}", "{{order}}", "#101\r\nBcc: other");
  assert.match(preview.status, /EUR 50/);
  assert.doesNotMatch(preview.subject, /[\r\n]/);
  assert.match(preview.text, /^{{order}}/);
});

test("manual follow-up requires a confirmed state and never assumes shipment or label availability", () => {
  const row = { status: "APPROVED", orderName: "#501", shopifyReturnId: "linked", operation: null, operationKey: null, exchange: null };
  const store = { name: "Tea", notices: { approved: "Check {{order}} with {{store}}." }, uninstalledAt: null };
  assert.equal(followUp(row, false, store).draft.text, "Check #501 with Tea.");
  assert.equal(followUp(row, true, store), null);
  assert.equal(followUp({ ...row, status: "PENDING" }, false, store), null);
  assert.equal(followUp({ ...row, operation: "review_refund" }, false, store), null);
  assert.equal(followUp(row, false, { ...store, uninstalledAt: new Date() }), null);
  const exchange = { ...row, status: "EXCHANGE", operation: "exchange_open", exchange: {} };
  assert.equal(followUp(exchange, true, store).draft.status, "Your exchange request was opened.");
  assert.equal(followUp({ ...exchange, operation: "exchange_complete" }, false, store), null);
});
