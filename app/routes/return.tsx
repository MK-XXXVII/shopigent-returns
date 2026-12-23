import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData, useFetcher } from "@remix-run/react";
import { Card, BlockStack, Text, TextField, Button, Banner, InlineStack, Select } from "@shopify/polaris";
import { useState } from "react";
import { ExchangeChoice } from "../components/ExchangeChoice";
import prisma from "../lib/db.server";
import { currentPlan } from "../lib/subscription.server";
import { exchangeOptions, quoteExchange } from "../lib/exchange-quote.server";
import { reservePortalReturns } from "../lib/portal-requests.server";
import {
  portalIdentity, portalOriginAllowed, requestCode, sessionCookie, verifyCode,
} from "../lib/portal-auth.server";
import { getOrdersByEmail } from "../lib/shopify-admin.server";
import { portalFields, portalOrders, readSelection, resolveSelection } from "../lib/portal-orders.server";


// Customer Portal — public-facing, no Shopify auth required
// Uses the store's stored offline access token to query the Admin API
// OTP verification: email → send code → verify → show orders

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const shop = url.searchParams.get("shop") || "";
  // Fetch store display name for branding
  let storeName = "";
  if (shop) {
    const rec = await prisma.shop.findUnique({ where: { shop } }).catch(() => null);
    storeName = rec?.name || "";
  }
  return json({ shop, storeName }, { headers: { "Cache-Control": "private, no-store" } });
};

// Do not cache order data, authentication errors or the Set-Cookie response.
export const action = async ({ request }: ActionFunctionArgs) => {
  const response = await handlePortal(request).catch(() => {
    console.error("[portal] Request could not be completed");
    return json({ error: "The returns portal is temporarily unavailable. Please try again later." }, { status: 503 });
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
};

async function handlePortal(request: Request) {
  if (!portalOriginAllowed(request)) return json({ error: "Please reopen the store's returns link." }, { status: 403 });
  const formData = await request.formData().catch(() => null);
  if (!formData || formData.getAll("_action").length !== 1) return json({ error: "Invalid request." }, { status: 400 });
  const _action = formData.get("_action");
  const browsing = _action === "exchange_options";
  if (!browsing && _action !== "request_otp" && _action !== "verify_otp" && _action !== "submit_return" && _action !== "retry_orders") {
    return json({ error: "Invalid action." }, { status: 400 });
  }
  const fields = portalFields(formData);
  const shops = new URL(request.url).searchParams.getAll("shop");
  if (!fields || shops.length > 1 || (shops.length && shops[0] !== fields.shop) || formData.has("customerEmail")) {
    return json({ error: "Please check your email address and use the link provided by the store." }, { status: 400 });
  }
  const { shop, email } = fields;
  const protectedAction = browsing || _action === "submit_return" || _action === "retry_orders";
  const identity = protectedAction ? await portalIdentity(prisma, request, fields) : null;
  if (protectedAction && !identity) return signInAgain();

  // Get the store's offline session
  const session = await prisma.session.findFirst({
    where: { shop, isOnline: false },
  });

  if (!session?.accessToken) {
    return json({ error: "Store is not connected. Please try again later." }, { status: 400 });
  }

  if (_action === "request_otp") {
    const result = await requestCode(prisma, fields);
    if (result.status === "limited") {
      return json({ error: "Please wait before requesting another code." }, { status: 429 });
    }
    if (result.status === "failed") {
      return json({ error: "We couldn't send your code. Please try again later." }, { status: 503 });
    }
    return json({ otpSent: true, email, challengeId: result.id });
  }

  let token: string | null = null;
  if (_action === "verify_otp") {
    const id = formData.get("challengeId");
    const code = formData.get("code");
    if (typeof id !== "string" || typeof code !== "string" || formData.getAll("challengeId").length !== 1 ||
        formData.getAll("code").length !== 1) return signInAgain();
    token = await verifyCode(prisma, fields, request, id, code.trim());
    if (!token) {
      return json({ otpSent: true, email, challengeId: id.slice(0, 36), error: "Check the code or request a new one." }, { status: 401 });
    }
  }

  // A transient Shopify error must not force another email or extend the session.
  if (token || (_action === "retry_orders" && identity)) {
    const headers = new Headers();
    if (token) headers.set("Set-Cookie", sessionCookie(token));
    try {
      const orderResult = await getOrdersByEmail(shop, session.accessToken, email);
      const allOrders = portalOrders(orderResult.orders, email);
      const customerName = email.split("@")[0];

      return json({
        verified: true,
        canExchange: (await currentPlan(shop, session.accessToken)).tier !== "free",
        customer: { name: customerName },
        email,
        orders: allOrders,
        message: `Found ${allOrders.length} order(s). Select the items you want to return.`,
      }, { headers });
    } catch {
      console.error("[portal] Order lookup failed");
      return json({ retryOrders: true, email, error: "We couldn't load your orders. Please try again." }, { status: 503, headers });
    }
  }

  if ((browsing || _action === "submit_return") && identity) {
    const selection = readSelection(formData);
    if (!selection) {
      return json({ error: "Select items, whole quantities and a reason for your return." }, { status: 400 });
    }
    const customerEmail = identity.email;
    const { reason } = selection;
    const lookup = await getOrdersByEmail(shop, session.accessToken, customerEmail).catch(() => null);
    if (!lookup) {
      return json({ error: "Unable to check your orders right now. Please try again later." }, { status: 503 });
    }
    const resolved = resolveSelection(selection, portalOrders(lookup.orders, customerEmail));
    if (!resolved) {
      return json({ error: "These items or quantities are no longer available. Please check your selection." }, { status: 400 });
    }
    const variants = formData.getAll("exchangeVariant");
    const unavailable = () => json({ retryOrders: true, email, error: "This exchange isn’t available. Choose another option or request a return." }, { status: 409 });
    if (browsing || variants.length) {
      const [order] = resolved;
      if (resolved.length !== 1 || !order.fulfilled || order.items.length !== 1 || order.items[0].quantity !== 1 ||
        (!browsing && (variants.length !== 1 || typeof variants[0] !== "string"))) return unavailable();
      if (browsing && (await currentPlan(shop, session.accessToken)).tier === "free") return unavailable();
      const options = await exchangeOptions(shop, session.accessToken, order.orderId, order.items, order.currency).catch(() => null);
      if (!options?.choices.length) return unavailable();
      if (browsing) return json({ choices: options.choices, currency: options.currency, from: options.from });
      const quote = await quoteExchange(shop, session.accessToken, options, String(variants[0])).catch(() => null);
      if (!quote) return unavailable();
      order.exchange = quote;
    }
    let created;
    try {
      created = await reservePortalReturns(prisma, identity, reason, resolved, session.accessToken);
    } catch {
      console.error("[portal] Unable to reserve return batch");
      return json({ error: "Unable to save your request right now. Please try again later." }, { status: 503 });
    }
    if (created === "unavailable") return unavailable();
    if (created === "limit") {
      return json({ error: "We couldn’t submit your request online. Please contact the store directly with your order number." }, { status: 409 });
    }
    if (created === "expired") return signInAgain();
    if (!created) {
      return json({ error: "An order you selected already has an active return." }, { status: 409 });
    }

    const createdCount = created.length;
    return json({
      success: true, exchangeSubmitted: !!variants.length,
      message: variants.length ? "Your exchange request is with the store for review. Stock is not reserved yet." : `${createdCount} return request${createdCount > 1 ? "s" : ""} submitted for review. No refund has been issued.`,
    }, { headers: { "Set-Cookie": sessionCookie() } });
  }

  return signInAgain();
}

function signInAgain() {
  return json({ error: "Please verify your email again." }, { status: 401 });
}

export default function ReturnPortal() {
  const { shop, storeName } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [reason, setReason] = useState("");
  const [exchange, setExchange] = useState(false);
  // Live quantity state per item: key = `${orderId}:${itemId}`, value = qty
  const [quantities, setQuantities] = useState<Record<string, number>>({});

  const data = fetcher.data;
  const isSubmitting = fetcher.state !== "idle";

  // Determine current step
  const retryEmail = data && "retryOrders" in data && data.retryOrders === true &&
    "email" in data && typeof data.email === "string" ? data.email : undefined;
  const retryOrders = Boolean(retryEmail);
  const otpSent = data && "otpSent" in data && data.otpSent === true;
  const verified = data && "verified" in data && data.verified === true;
  const success = data && "success" in data && data.success === true;
  const error = data && "error" in data ? data.error : undefined;
  const orders = verified ? data.orders : [];
  const customer = verified ? data.customer : undefined;

  // Step indicator state
  const step = success ? 4 : verified || retryOrders ? 3 : otpSent ? 2 : 1;

  if (success) {
    return (
      <div style={{ maxWidth: 560, margin: "48px auto", padding: "0 20px" }}>
        <div style={{ textAlign: "center", marginBottom: 24 }}>
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 8 }}>
            <img src="/logo-icon.svg" alt="" style={{ width: 100, height: 100 }} />
          </div>
          <div style={{ fontSize: 18, fontWeight: 700, color: "#452b60", fontFamily: "'Inter',Arial,sans-serif" }}>
            Shopigent <span style={{ color: "#269982", fontWeight: 600 }}>Returns</span>
          </div>
        </div>
        <Card>
          <BlockStack gap="500" align="center">
            <div style={{
              width: 72, height: 72, borderRadius: "50%",
              background: "linear-gradient(135deg, #10B981, #0d9668)",
              display: "flex", alignItems: "center", justifyContent: "center",
              boxShadow: "0 8px 24px rgba(16,185,129,.35)",
              margin: "0 auto"
            }}>
              <svg viewBox="0 0 24 24" width="36" height="36" fill="none">
                <path d="M5 13l4 4L19 7" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </div>
            <BlockStack gap="200" align="center">
              <Text variant="headingXl" as="h1" alignment="center">{data.exchangeSubmitted ? "Exchange requested" : "Return submitted"}</Text>
              <Text variant="bodyMd" as="p" alignment="center" tone="subdued">{data.message}</Text>
            </BlockStack>
            <Button variant="primary" onClick={() => window.location.reload()}>Submit Another Return</Button>
          </BlockStack>
        </Card>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 720, margin: "40px auto", padding: "0 20px" }}>
      {/* Branded header */}
      <div style={{ textAlign: "center", marginBottom: 28 }}>
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 12 }}>
          <img src="/logo-icon.svg" alt="" style={{ width: 120, height: 120 }} />
        </div>
        <div style={{ fontFamily: "'Inter',Arial,sans-serif" }}>
          <div style={{ fontSize: 30, fontWeight: 800, letterSpacing: "-0.5px", color: "#452b60", lineHeight: 1.15 }}>
            Shopigent
          </div>
          <div style={{ fontSize: 20, fontWeight: 600, color: "#269982", letterSpacing: "-0.3px", lineHeight: 1.2, marginTop: 8 }}>
            Returns
          </div>
        </div>
        {storeName && (
          <Text variant="bodyMd" as="p" tone="subdued" alignment="center" fontWeight="bold">for {storeName}</Text>
        )}
      </div>

      {/* Step indicator */}
      <div style={{ display: "flex", justifyContent: "center", gap: 8, marginBottom: 24, alignItems: "center" }}>
        {["Email", "Verify", "Items"].map((label, i) => {
          const num = i + 1;
          const active = step === num;
          const done = step > num;
          return (
            <div key={label} style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div style={{
                width: 28, height: 28, borderRadius: "50%",
                display: "flex", alignItems: "center", justifyContent: "center",
                fontWeight: 700, fontSize: 13,
                background: done || active ? "linear-gradient(135deg,#7C3AED,#10B981)" : "transparent",
                color: done || active ? "#fff" : "#999",
                border: done || active ? "none" : "1px solid #ccc",
              }}>
                {done ? "✓" : num}
              </div>
              <Text variant="bodySm" as="span" fontWeight={active ? "semibold" : "regular"} tone={active ? undefined : "subdued"}>
                {label}
              </Text>
              {num < 3 && <div style={{ width: 32, height: 2, background: step > num ? "#10B981" : "#e3e3e3" }} />}
            </div>
          );
        })}
      </div>

      <Card>
        <BlockStack gap="400">
          <BlockStack gap="200">
            <Text variant="headingLg" as="h1" fontWeight="bold" alignment="center">
              {!otpSent && !verified && !retryOrders && "Start a Return"}
              {retryOrders && "Find Your Orders"}
              {otpSent && !verified && "Verify Your Email"}
              {verified && (exchange && data.canExchange ? "Choose a replacement" : "Select items to return")}
            </Text>
            <Text variant="bodyMd" as="p" tone="subdued" alignment="center">
              {!otpSent && !verified && !retryOrders && "Enter your email to receive a verification code."}
              {otpSent && !verified && `Enter the 6-digit code we sent to ${data.email || email}.`}
              {verified && `Welcome${customer?.name ? `, ${customer.name}` : ""}! Select your order below.`}
            </Text>
          </BlockStack>

          {error && (
            <Banner tone="critical">{error}</Banner>
          )}

          {retryOrders && (
            <fetcher.Form method="post">
              <input type="hidden" name="_action" value="retry_orders" />
              <input type="hidden" name="shop" value={shop} />
              <input type="hidden" name="email" value={retryEmail} />
              <Button submit variant="primary" loading={isSubmitting}>Try again</Button>
            </fetcher.Form>
          )}

          {/* Step 1: Request OTP */}
          {!otpSent && !verified && !retryOrders && (
            <fetcher.Form method="post">
              <input type="hidden" name="_action" value="request_otp" />
              <input type="hidden" name="shop" value={shop} />
              <BlockStack gap="300">
                <TextField
                  label="Email Address"
                  type="email"
                  name="email"
                  value={email}
                  onChange={setEmail}
                  placeholder="your@email.com"
                  autoComplete="email"
                  requiredIndicator
                />
                <Button submit variant="primary" loading={isSubmitting && fetcher.formData?.get("_action") === "request_otp"} disabled={!email}>
                  Send Verification Code
                </Button>
              </BlockStack>
            </fetcher.Form>
          )}

          {/* Step 2: Verify OTP */}
          {otpSent && !verified && (
            <fetcher.Form method="post">
              <input type="hidden" name="_action" value="verify_otp" />
              <input type="hidden" name="shop" value={shop} />
              <input type="hidden" name="email" value={data.email || email} />
              <input type="hidden" name="challengeId" value={data.challengeId} />
              <BlockStack gap="300">
                <TextField
                  label="Verification Code"
                  type="text"
                  name="code"
                  value={code}
                  onChange={setCode}
                  placeholder="000000"
                  maxLength={6}
                  autoComplete="one-time-code"
                  requiredIndicator
                />
                <Button submit variant="primary" loading={isSubmitting && fetcher.formData?.get("_action") === "verify_otp"} disabled={code.length !== 6}>
                  Verify & Look Up Orders
                </Button>
                <Button variant="plain" onClick={() => window.location.reload()}>Start over</Button>
              </BlockStack>
            </fetcher.Form>
          )}

          {/* Step 3: Orders with items (after OTP verification) */}
          {verified && data.canExchange && orders.some(o => o.fulfilled) && <>
            <InlineStack gap="200">
              <Button pressed={!exchange} onClick={() => setExchange(false)}>Return items</Button>
              <Button pressed={exchange} onClick={() => setExchange(true)}>Exchange one item</Button>
            </InlineStack>
            {exchange && <ExchangeChoice shop={shop} email={data.email} busy={isSubmitting}
              items={orders.filter(o => o.fulfilled).flatMap(o => o.items.map(i => ({
                id: `${o.id}:${i.id}`, label: `${o.name} · ${i.title}`,
              })))}
              onRequest={fields => fetcher.submit(fields, { method: "post" })} />}
          </>}
          {verified && orders.length > 0 && !(exchange && data.canExchange && orders.some(o => o.fulfilled)) && (
            <fetcher.Form method="post">
              <input type="hidden" name="_action" value="submit_return" />
              <input type="hidden" name="shop" value={shop} />
              <input type="hidden" name="email" value={data.email || ""} />
              <BlockStack gap="300">
                <Text variant="bodyMd" as="p">{data.message}</Text>
                {orders.map((order: any) => {
                  const orderTotal = parseFloat(order.total);
                  return (
                    <Card key={order.id}>
                      <BlockStack gap="200">
                        <InlineStack align="space-between">
                          <Text variant="headingSm" as="h3" fontWeight="bold">{order.name}</Text>
                          <Text variant="bodySm" as="span" tone="subdued">
                            {new Date(order.createdAt).toLocaleDateString()} · {order.currency} {orderTotal.toFixed(2)}
                          </Text>
                        </InlineStack>
                        <Text variant="bodySm" as="p" fontWeight="bold">Select items to return:</Text>
                        {order.items.map((item: any) => (
                          <InlineStack key={item.id} gap="200" align="space-between" blockAlign="center" wrap={false}>
                            <InlineStack gap="100" blockAlign="center">
                              <input
                                type="checkbox"
                                name="selectedItemIds"
                                value={`${order.id}:${item.id}`}
                                defaultChecked={false}
                                style={{ width: 16, height: 16, accentColor: "#5c6ac4" }}
                              />
                              <Text variant="bodyMd" as="span" fontWeight="medium">{item.title}</Text>
                            </InlineStack>
                            <InlineStack gap="100" blockAlign="center">
                              <Text variant="bodySm" as="span" tone="subdued">Qty: {item.quantity}</Text>
                              <input
                                type="number"
                                name={`returnQty:${order.id}:${item.id}`}
                                defaultValue={item.quantity}
                                min="1"
                                max={item.quantity}
                                data-price={item.price}
                                data-item-id={item.id}
                                onChange={(e) => {
                                  const q = Math.min(parseInt(e.target.value) || 1, item.quantity);
                                  setQuantities(prev => ({ ...prev, [`${order.id}:${item.id}`]: q }));
                                }}
                                style={{ width: 50, padding: "4px 8px", borderRadius: 4, border: "1px solid #c1c7cd", fontSize: 13, textAlign: "center" }}
                              />
                              <Text variant="bodySm" as="span" tone="subdued">× {parseFloat(item.price).toFixed(2)}</Text>
                              <Text variant="bodySm" as="span" tone="subdued">= </Text>
                              <Text variant="bodySm" as="span" fontWeight="bold">
                                {order.currency} {((quantities[`${order.id}:${item.id}`] ?? item.quantity) * parseFloat(item.price)).toFixed(2)}
                              </Text>
                            </InlineStack>
                          </InlineStack>
                        ))}
                      </BlockStack>
                    </Card>
                  );
                })}
                <Select
                  label="Reason for return"
                  name="reason"
                  value={reason}
                  onChange={setReason}
                  options={[
                    { label: "Select a reason...", value: "" },
                    { label: "Wrong size / Doesn't fit", value: "wrong_size" },
                    { label: "Damaged or defective", value: "defective" },
                    { label: "Received the wrong item", value: "wrong_item" },
                    { label: "Not as described", value: "not_as_described" },
                    { label: "Color / style not what I expected", value: "color_style" },
                    { label: "Changed my mind / No longer wanted", value: "changed_mind" },
                    { label: "Duplicate order", value: "duplicate" },
                    { label: "Other", value: "other" },
                  ]}
                />
                <Button submit variant="primary" disabled={!reason} loading={isSubmitting}>
                  Submit Return Request
                </Button>
              </BlockStack>
            </fetcher.Form>
          )}

          {verified && orders.length === 0 && (
            <Banner tone="info">
              <p>{data?.message || "No orders found for this email address."}</p>
            </Banner>
          )}
        </BlockStack>
      </Card>
    </div>
  );
}
