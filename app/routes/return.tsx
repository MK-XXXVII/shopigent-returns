import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData, useFetcher, useLocation } from "@remix-run/react";
import { BlockStack, TextField, Button } from "@shopify/polaris";
import { useState } from "react";
import { PortalItems } from "../components/PortalItems";
import { PortalFrame, PortalTheme } from "../components/PortalFrame";
import { displayOrders } from "../lib/portal-display.server";
import { themeFor } from "../lib/portal-branding";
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
  const shops = url.searchParams.getAll("shop");
  const shop = shops.length === 1 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shops[0]) ? shops[0] : "";
  const rec = shop ? await prisma.shop.findUnique({ where: { shop, uninstalledAt: null },
    select: { name: true, portalBranding: true } }).catch(() => null) : null;
  return json({ shop, storeName: rec?.name ?? "", branding: themeFor(rec?.portalBranding) }, { headers: { "Cache-Control": "private, no-store" } });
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
      const allOrders = portalOrders(orderResult.orders, email, true);
      const [orders, plan, preferences] = await Promise.all([
        displayOrders(allOrders, shop, session.accessToken), currentPlan(shop, session.accessToken),
        prisma.shop.findUnique({ where: { shop }, select: { exchangeRequests: true } }),
      ]);

      return json({
        verified: true,
        canExchange: plan.tier !== "free" && preferences?.exchangeRequests !== false,
        email,
        orders,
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
      const preferences = await prisma.shop.findUnique({ where: { shop }, select: { exchangeRequests: true } });
      if (preferences?.exchangeRequests === false) return unavailable();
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

export const links = () => [{ rel: "stylesheet", href: "/customer-portal-v1.css" }];
export const meta = () => [{ title: "Returns | Shopigent" }, { name: "robots", content: "noindex, nofollow" }];

export default function ReturnPortal() {
  const { shop, storeName, branding } = useLoaderData<typeof loader>();
  const location = useLocation();
  return <PortalTheme.Provider value={branding}>
    <PortalSessionView key={`${shop}:${location.key}`} shop={shop} store={storeName} />
  </PortalTheme.Provider>;
}

// A failed protected lookup must discard both fetchers and the selection, not just hide a picker.
function PortalSessionView({ shop, store }: { shop: string; store: string }) {
  const [reset, setReset] = useState({ generation: 0, error: "" });
  return <RequestFlow key={reset.generation} shop={shop} store={store} initialError={reset.error}
    onReset={error => setReset(prev => ({ generation: prev.generation + 1, error }))} />;
}

function RequestFlow({ shop, store, onReset, initialError }: {
  shop: string; store: string; onReset: (error: string) => void; initialError: string;
}) {
  const fetcher = useFetcher<typeof action>();
  const data = fetcher.data;
  const isSubmitting = fetcher.state !== "idle";
  const error = data && "error" in data ? data.error : !data ? initialError : undefined;
  if (data && "success" in data && data.success) return <PortalFrame store={store} step={4}
    title={data.exchangeSubmitted ? "Exchange requested" : "Return submitted"}>
    <p className="cp-note" role="status">{data.message}</p>
    <h2>What happens next?</h2>
    <p>Wait for the store’s instructions before sending anything back. If you have questions, contact the store with your order number.</p>
    <button className="cp-primary" onClick={() => window.location.reload()}>Start another request</button>
  </PortalFrame>;
  if (data && "verified" in data && data.verified) return <PortalItems onReset={onReset} shop={shop} store={store} orders={data.orders}
    canExchange={data.canExchange} busy={isSubmitting} email={data.email}
    onRequest={fields => fetcher.submit(fields, { method: "post" })} />;
  return <Entry store={store} shop={shop} fetcher={fetcher} error={error} />;
}

// Keep input state in the entry step only; unmount it before rendering orders.
function Entry({ shop, store, fetcher, error }: { shop: string; store: string;
  fetcher: ReturnType<typeof useFetcher<typeof action>>; error?: string }) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const isSubmitting = fetcher.state !== "idle";
  const data = fetcher.data;
  const retryEmail = data && "retryOrders" in data && data.retryOrders === true &&
    "email" in data && typeof data.email === "string" ? data.email : undefined;
  const retryOrders = Boolean(retryEmail);
  const otpSent = data && "otpSent" in data && data.otpSent === true;
  const title = retryOrders ? "Find your orders" : otpSent ? "Check your email" : "Find your order";
  return <PortalFrame store={store} step={retryOrders ? 2 : otpSent ? 1 : 0} title={title} error={error}>
    {!retryOrders && <p>{otpSent ? `Enter the 6-digit code sent to ${data.email || email}.` :
      "Enter the email you used at checkout. We’ll send you a code to find your orders."}</p>}
    {retryOrders && (
      <fetcher.Form method="post">
        <input type="hidden" name="_action" value="retry_orders" />
        <input type="hidden" name="shop" value={shop} />
        <input type="hidden" name="email" value={retryEmail} />
        <Button submit variant="primary" loading={isSubmitting}>Try again</Button>
      </fetcher.Form>
    )}

    {/* Step 1: Request OTP */}
    {!otpSent && !retryOrders && (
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
    {otpSent && (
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
  </PortalFrame>;
}
