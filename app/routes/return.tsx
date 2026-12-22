import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData, useFetcher } from "@remix-run/react";
import { Card, BlockStack, Text, TextField, Button, Banner, InlineStack, Select } from "@shopify/polaris";
import { useState } from "react";
import prisma from "../lib/db.server";
import { reservePortalReturns } from "../lib/portal-requests.server";
import {
  portalIdentity, portalOriginAllowed, requestCode, sessionCookie, verifyCode,
} from "../lib/portal-auth.server";
import { getOrdersByEmail } from "../lib/shopify-admin.server";
import { portalFields, portalOrders, readSelection, resolveSelection } from "../lib/portal-orders.server";
import { createShopifyReturn, approveShopifyReturn } from "../lib/shopify-return.server";
import { generateAndEmailReturnLabel } from "../lib/return-label-notify.server";
import { loadFraudRules, evaluateFraudRules } from "../lib/fraud-rules.server";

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
  if (_action !== "request_otp" && _action !== "verify_otp" && _action !== "submit_return" && _action !== "retry_orders") {
    return json({ error: "Invalid action." }, { status: 400 });
  }
  const fields = portalFields(formData);
  const shops = new URL(request.url).searchParams.getAll("shop");
  if (!fields || shops.length > 1 || (shops.length && shops[0] !== fields.shop) || formData.has("customerEmail")) {
    return json({ error: "Please check your email address and use the link provided by the store." }, { status: 400 });
  }
  const { shop, email } = fields;
  const protectedAction = _action === "submit_return" || _action === "retry_orders";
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

  if (_action === "submit_return" && identity) {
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
    let created;
    try {
      created = await reservePortalReturns(prisma, identity, reason, resolved);
    } catch {
      console.error("[portal] Unable to reserve return batch");
      return json({ error: "Unable to save your request right now. Please try again later." }, { status: 503 });
    }
    if (created === "expired") return signInAgain();
    if (!created) {
      return json({ error: "An order you selected already has an active return." }, { status: 409 });
    }

    const createdCount = created.length;
    let anyAutoApproved = false;
    for (const { record: returnRec, items: selectedItems } of created) {
      const { orderId } = returnRec;

      // Auto-approve if policy matches
      const policies = await prisma.policy.findMany({
        where: { shop, isActive: true },
        orderBy: { priority: "asc" },
      });
      const totalAmount = selectedItems.reduce((sum, item) => sum + Number(item.price) * item.quantity, 0);

      // ── Fraud rule evaluation (custom rules + signals) ──────
      const shopRec = await prisma.shop.findUnique({ where: { shop } });
      const rules = loadFraudRules((shopRec?.config as any) || {});
      const recentReturnCount = customerEmail
        ? await prisma.returnRequest.count({
            where: {
              shop,
              customerEmail,
              createdAt: { gte: new Date(Date.now() - (rules.maxReturnsWindowDays || 30) * 86400000) },
            },
          })
        : 0;
      const fraudEval = evaluateFraudRules(
        { totalAmount, customerEmail, customerCountry: undefined },
        rules,
        recentReturnCount
      );
      const fraudTriggered = fraudEval.triggeredRules.length > 0;
      if (fraudTriggered) {
        await prisma.fraudSignal.create({
          data: {
            returnId: returnRec.id,
            signal: fraudEval.triggeredRules.map((t) => t.rule).join(","),
            score: fraudEval.maxScore,
            details: { rules: fraudEval.triggeredRules } as any,
          },
        });
        await prisma.decisionLog.create({
          data: { returnId: returnRec.id, actor: "auto", action: "fraud_flag", details: { ruleNames: fraudEval.triggeredRules.map((t) => t.rule) } as any },
        });
        // Keep PENDING for manual merchant review — skip auto-approve
        await prisma.returnRequest.update({
          where: { id: returnRec.id },
          data: { status: "PENDING", decidedBy: null, decidedAt: null },
        });
      }

      for (const policy of policies) {
        const conditions = policy.conditions as any[];
        const matches = conditions.every((c: any) => {
          if (c.field === "maxDays") return true; // can't check days without order date
          if (c.field === "maxAmount") return totalAmount <= c.value;
          if (c.field === "minAmount") return totalAmount > c.value;
          if (c.field === "autoApprove") return c.value === true;
          if (c.field === "restockingFee") return true;
          return true;
        });
        if (matches && !fraudTriggered && conditions.some((c: any) => c.field === "autoApprove" && c.value === true)) {
          anyAutoApproved = true;
          // Auto-approve the return
          await prisma.returnRequest.update({
            where: { id: returnRec.id },
            data: { status: "APPROVED", decidedBy: "auto", decidedAt: new Date() },
          });
          await prisma.decisionLog.create({
            data: { returnId: returnRec.id, actor: "auto", action: "approve", details: { source: "auto_policy", policy: policy.name, amount: totalAmount } },
          });
          // Try to create Shopify Return on the order
          try {
            let sess = await prisma.session.findFirst({ where: { shop, isOnline: false } });
            if (!sess?.accessToken) {
              sess = await prisma.session.findFirst({ where: { shop } });
            }
            if (sess?.accessToken) {
              const variantItems = selectedItems.map((i) => ({
                variantId: i.variantId,
                quantity: i.quantity,
              }));
              const shopifyReturn = await createShopifyReturn(shop, sess.accessToken, orderId, variantItems, reason);
              if (shopifyReturn.returnId) {
                await prisma.returnRequest.update({
                  where: { id: returnRec.id },
                  data: { status: "APPROVED", shopifyReturnId: shopifyReturn.returnId },
                });
                await prisma.decisionLog.create({
                  data: { returnId: returnRec.id, actor: "auto", action: "shopify_return", details: { returnId: shopifyReturn.returnId } },
                });
                // Auto-accept the return in Shopify (matches our policy approval)
                const approved = await approveShopifyReturn(shop, sess.accessToken, shopifyReturn.returnId);
                if (approved.success) {
                  await prisma.decisionLog.create({
                    data: { returnId: returnRec.id, actor: "auto", action: "shopify_approve", details: { returnId: shopifyReturn.returnId } },
                  });
                } else {
                  console.error(`[portal] Shopify approve failed: ${approved.error}`);
                }
              }
              if (shopifyReturn.error) {
                console.error(`[portal] Shopify return failed: ${shopifyReturn.error}`);
              }
            }
          } catch (err: any) {
            console.error(`[portal] Shopify return error: ${err.message}`);
          }
          // Generate + email return label on auto-approve
          if (returnRec.customerEmail) {
            try {
              const labelInfo = await generateAndEmailReturnLabel(shop, returnRec, { allowTest: true });
              if (labelInfo.success && labelInfo.labelUrl) {
                const labels = (returnRec.labels as any[]) || [];
                labels.push({ type: "return_shipping", url: labelInfo.labelUrl, trackingNumber: labelInfo.trackingNumber || null, createdAt: new Date().toISOString() });
                await prisma.returnRequest.update({ where: { id: returnRec.id }, data: { labels } });
                await prisma.decisionLog.create({ data: { returnId: returnRec.id, actor: "auto", action: "label_sent", details: { url: labelInfo.labelUrl } } });
              } else if (labelInfo.error) {
                console.error(`[portal] Label failed: ${labelInfo.error}`);
              }
            } catch (e: any) {
              console.error(`[portal] Label error: ${e.message}`);
            }
          }
          break;
        }
      }
    }

    return json({
      success: true,
      message: `${createdCount} return request${createdCount > 1 ? "s" : ""} submitted${anyAutoApproved ? " and auto-approved!" : "!"} We'll review ${createdCount > 1 ? "them" : "it"} shortly.`,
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
  // Live quantity state per item: key = `${orderId}:${itemId}`, value = qty
  const [quantities, setQuantities] = useState<Record<string, number>>({});

  const data = fetcher.data;
  const isSubmitting = fetcher.state === "submitting";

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
              <Text variant="headingXl" as="h1" alignment="center">Return Submitted</Text>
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
              {verified && "Select Items to Return"}
            </Text>
            <Text variant="bodyMd" as="p" tone="subdued" alignment="center">
              {!otpSent && !verified && !retryOrders && "Enter your email to receive a verification code."}
              {otpSent && !verified && `Enter the 6-digit code we sent to ${data.email || email}.`}
              {verified && `Welcome${customer?.name ? `, ${customer.name}` : ""}! Choose the items you'd like to return.`}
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
          {verified && orders.length > 0 && (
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
                            {new Date(order.createdAt).toLocaleDateString()} · {order.currency} ${orderTotal.toFixed(2)}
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
                                ${((quantities[`${order.id}:${item.id}`] ?? item.quantity) * parseFloat(item.price)).toFixed(2)}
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
