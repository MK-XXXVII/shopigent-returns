import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// No real credentials or network. All transports are intercepted before import.
const relay = "https://relay.example.invalid/send";
const payload = { to: "test@example.invalid", subject: "Test", html: "<p>Test</p>" };
process.env.MAIL_RELAY_URL = relay;
process.env.MAIL_RELAY_KEY = randomUUID();
const { sendEmail, mailConfigured } = await import("../../app/lib/email.server.ts");

test("email posts once to the configured endpoint without following redirects", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, init });
    return new Response(null, { status: 202 });
  });
  assert.equal(mailConfigured(), true);
  assert.equal(await sendEmail(payload), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, relay);
  assert.equal(requests[0].init.redirect, "error");
  assert.equal(requests[0].init.method, "POST");
  assert.ok(requests[0].init.signal instanceof AbortSignal);
});

test("health and actual delivery reject unsafe or incomplete endpoints before any request", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => new Response(null));
  const previous = process.env;
  process.env = { ...previous };
  t.after(() => { process.env = previous; });
  process.env.NODE_ENV = "production";
  for (const address of ["http://outside.invalid/send", "https://user@relay.invalid/send", "file:///send",
    "https://relay.invalid/send#fragment", "http://localhost:8787/send", "bad url", ""]) {
    process.env.MAIL_RELAY_URL = address;
    assert.equal(mailConfigured(), false);
    assert.equal(await sendEmail(payload), false);
  }
  process.env.MAIL_RELAY_URL = relay;
  process.env.MAIL_RELAY_KEY = "   ";
  assert.equal(mailConfigured(), false);
  assert.equal(await sendEmail(payload), false);
  assert.equal(request.mock.callCount(), 0);
  process.env.NODE_ENV = "development";
  process.env.MAIL_RELAY_KEY = randomUUID();
  process.env.MAIL_RELAY_URL = "http://localhost:8787/send";
  assert.equal(mailConfigured(), true);
  assert.equal(await sendEmail(payload), true);
});

test("rejection, timeout and transport errors are private and never retried", async t => {
  const logs = [];
  for (const level of ["error", "warn", "log"]) t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  const failures = [new Response(payload.to, { status: 503 }), new DOMException(payload.to, "TimeoutError"), new Error(relay)];
  const request = t.mock.method(globalThis, "fetch", async () => {
    const next = failures.shift();
    if (next instanceof Response) return next;
    throw next;
  });
  for (let i = 1; i <= 3; i++) {
    assert.equal(await sendEmail(payload), false);
    assert.equal(request.mock.callCount(), i);
  }
  assert.ok(logs.some(line => line.includes("503")));
  assert.ok(logs.some(line => line.includes("unavailable")));
  for (const value of [payload.to, relay, process.env.MAIL_RELAY_KEY]) assert.ok(!logs.join().includes(value));
});

test("email-to-SMS uses the same relay safeguards without logging contact details", async t => {
  const previous = process.env;
  process.env = { ...previous };
  t.after(() => { process.env = previous; });
  for (const key of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE"]) delete process.env[key];
  const logs = [];
  for (const level of ["error", "log"]) t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  const request = t.mock.method(globalThis, "fetch", async () => new Response(null));
  const { sendSms } = await import("../../app/lib/sms.server.ts");
  const phone = "15550100000";
  assert.equal(await sendSms(phone, "Hello <there>"), true);
  const [url, init] = request.mock.calls[0].arguments;
  assert.equal(url, relay);
  assert.equal(init.redirect, "error");
  assert.equal(JSON.parse(init.body).html, "<p>Hello &lt;there&gt;</p>");
  assert.ok(!logs.join().includes(phone));
});

test("SMS validation and provider failures never log phone numbers, bodies or input values", async t => {
  const logs = [];
  for (const level of ["error", "log"]) t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  const previous = process.env;
  process.env = { ...previous };
  t.after(() => { process.env = previous; });
  process.env.TWILIO_ACCOUNT_SID = randomUUID();
  process.env.TWILIO_AUTH_TOKEN = randomUUID();
  process.env.TWILIO_PHONE = "15550100000";
  const { sendSms } = await import("../../app/lib/sms.server.ts?test-provider");
  const phone = "15550100001";
  const request = t.mock.method(globalThis, "fetch", async () => new Response(phone, { status: 503 }));
  assert.equal(await sendSms("invalid-private", "Test"), false);
  assert.equal(await sendSms(phone, "Test"), false);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(request.mock.calls[0].arguments[1].redirect, "error");
  assert.doesNotMatch(logs.join(), /invalid-private|15550100001/);
});
