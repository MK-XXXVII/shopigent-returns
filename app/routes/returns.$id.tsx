import { json, type LoaderFunctionArgs, type ActionFunctionArgs } from "@remix-run/node";
import { useLoaderData, useFetcher, useNavigate } from "@remix-run/react";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  Text,
  Badge,
  InlineStack,
  Button,
  Tag,
  Banner,
  TextField,
} from "@shopify/polaris";
import { useState } from "react";
import shopify from "../shopify.server";
import prisma from "../lib/db.server";
import { DecisionCard } from "../components/DecisionCard";
import { resolveCase } from "../lib/agents/resolution.server";
import { decide } from "../lib/return-actions.server";
import { refundLabel } from "../lib/refund-status";
import { verifyRefund } from "../lib/refund-recovery.server";
import { refundStep } from "../lib/refund.server";
import { agentSuggestion, readReview } from "../lib/return-policy.server";
import { syncReturnFromShopify } from "../lib/shopify-sync.server";

const STATUS_COLORS: Record<string, "success" | "warning" | "critical" | "info" | "new"> = {
  PENDING: "warning",
  APPROVED: "info",
  DENIED: "critical",
  EXCHANGE: "info",
  SHIPPED: "new",
  REFUNDED: "success",
  CLOSED: "info",
};

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session: { shop } } = await shopify.authenticate.admin(request);
  if (!params.id) throw new Response("Not found", { status: 404 });
  const where = { id: params.id, shop };
  const current = await prisma.returnRequest.findFirst({ where, select: { shopifyReturnId: true } });
  if (!current) throw new Response("Not found", { status: 404 });
  let stale = false;
  try { await syncReturnFromShopify(shop, current.shopifyReturnId, params.id); }
  catch { stale = true; }
  const row = await prisma.returnRequest.findFirst({ where, select: {
    id: true, updatedAt: true, orderName: true, orderId: true, reason: true, notes: true, createdAt: true, customerName: true, customerEmail: true,
    status: true, items: true, exchange: true, operation: true, refundCurrency: true, refundAmount: true, policyReview: true, aiDecision: true,
    fraudSignals: { select: { id: true, score: true, signal: true } },
    decisionLogs: { orderBy: { createdAt: "desc" }, select: { id: true, actor: true, action: true, createdAt: true } },
  } });
  if (!row) throw new Response("Not found", { status: 404 });
  const { aiDecision, policyReview, exchange, ...fields } = row;
  const record = { ...fields, exchangeRequested: !!exchange };
  const proposal = agentSuggestion.safeParse(aiDecision);
  const orderNumber = row.orderId.split("/").at(-1);
  const orderUrl = orderNumber && /^\d+$/.test(orderNumber) ? `https://admin.shopify.com/store/${shop.split(".")[0]}/orders/${orderNumber}` : null;
  return json({ record, orderUrl, stale, review: readReview(policyReview), proposal: proposal.success ? proposal.data : null });
};

// Read-only advice must not trigger the loader’s Shopify synchronization.
export const shouldRevalidate: import("@remix-run/react").ShouldRevalidateFunction = ({ formData, defaultShouldRevalidate }) =>
  formData?.get("_action") === "preview_resolution" ? false : defaultShouldRevalidate;

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session: { shop, accessToken } } = await shopify.authenticate.admin(request);
  if (!params.id || !accessToken || request.method !== "POST") return json({ error: "Invalid request" }, { status: 400 });
  const row = await prisma.returnRequest.findFirst({ where: { shop, id: params.id } });
  if (!row) return json({ error: "Return not found" }, { status: 404 });
  const form = await request.formData();
  const target = form.get("_action");
  if (target === "preview_resolution") {
    const headers = { "Cache-Control": "private, no-store" };
    if ([...form.keys()].length !== 1) return json({ error: "Invalid preview" }, { status: 400, headers });
    try {
      const advice = await resolveCase(prisma, row, accessToken);
      if (!advice) return json({ error: "A verified Growth or Pro plan is required. Manual review remains available." }, { status: 403, headers });
      return json({ advice }, { headers });
    } catch {
      return json({ error: "Advice is unavailable. Review this case manually." }, { status: 503, headers });
    }
  }
  const token = form.get("confirmationToken");
  const note = form.get("note") ?? "";
  if (typeof target !== "string" || typeof note !== "string" || form.getAll("_action").length !== 1 ||
    (target !== "verify_refund" && !target.startsWith("preview_") && (typeof token !== "string" || !token))) {
    return json({ error: "Review and confirm this action first." }, { status: 400 });
  }
  const confirmation = typeof token === "string" ? token : undefined;
  try {
    switch (target) {
      case "verify_refund": return json(await verifyRefund(prisma, row, accessToken));
      case "preview_refund": return json(await refundStep(prisma, row, accessToken));
      case "process_refund": return json(await refundStep(prisma, row, accessToken, confirmation));
      case "preview_approve": return json(await decide(prisma, row, accessToken, "approve", undefined, note));
      case "preview_deny": return json(await decide(prisma, row, accessToken, "deny", undefined, note));
      case "approve": case "deny": return json(await decide(prisma, row, accessToken, target, confirmation, note));
      default: return json({ error: "Use Shopify for this action." }, { status: 400 });
    }
  } catch {
    return json({ error: "Could not verify the outcome. Refresh and check Shopify before continuing." }, { status: 503 });
  }
};

export default function ReturnDetailPage() {
  const result = useLoaderData<typeof loader>();
  return <ReturnReview key={result.record.id} />;
}

function ReturnReview() {
  const { record: r, review, proposal, orderUrl, stale } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [note, setNote] = useState("");
  const data = fetcher.data;
  const busy = fetcher.state !== "idle";
  const [discarded, setDiscarded] = useState<typeof data>();
  const preview = data !== discarded && data && "token" in data && data.token ? data : null;
  const items = Array.isArray(r.items) ? r.items : [];
  const logs = r.decisionLogs;
  const navigate = useNavigate();
  const submit = (_action: string, confirmationToken = "") => fetcher.submit({ _action, confirmationToken, note }, { method: "post" });
  const payment = refundLabel(r.operation);
  const pending = r.status === "PENDING";
  const payable = r.status === "APPROVED" || r.status === "SHIPPED";
  return (
    <Page title={`Return ${r.orderName || r.id.slice(0, 8)}`} backAction={{ onAction: () => navigate("/") }}>
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            <Card>
              <BlockStack gap="300">
                <InlineStack align="space-between" gap="200">
                  <Text as="h2" variant="headingMd">Return status</Text>
                  <Badge tone={STATUS_COLORS[r.status]}>{r.status}</Badge>
                </InlineStack>
                {stale && <Banner tone="warning">Shopify status could not be refreshed.</Banner>}
                {r.exchangeRequested && <Banner title="Customer requested an exchange">
                  <Button onClick={() => navigate(`/app/exchanges?case=${r.id}`)}>View requested replacement</Button>
                </Banner>}
                {payment ? <Banner title={payment} tone={r.operation === "failed_refund" ? "critical" : "warning"}>
                  <BlockStack gap="200">
                    <Text as="p">This check never issues a refund. If Shopify confirms payment, we update this return and notify the customer if an email is available.</Text>
                    <Text as="p">Do not issue another refund while this is unresolved.</Text>
                    <InlineStack><Button loading={busy} disabled={busy} onClick={() => submit("verify_refund")}>Check refund in Shopify</Button></InlineStack>
                  </BlockStack>
                </Banner> : !r.exchangeRequested && r.operation && r.operation !== "confirmed" && <Banner tone="warning">Action in progress or awaiting verification. Check Shopify before retrying.</Banner>}
                {r.status === "REFUNDED" && r.refundCurrency && <Text as="p">Refunded: {r.refundCurrency} {String(r.refundAmount)}</Text>}
                {orderUrl && <Button external url={orderUrl}>Manage shipping and return in Shopify</Button>}
                {pending && <>
                  <Text as="h3" variant="headingSm">Policy at submission</Text>
                  <Text as="p">{review?.policy || "Manual review"} · {review?.recommendation === "approve" ? "Approval suggested" : "Check before deciding"}</Text>
                  <Text as="p">{review?.explanation || "No verified policy snapshot. Check the original order in Shopify."}</Text>
                  {review?.deadline && <Text as="p">Return deadline: {new Date(review.deadline).toLocaleString()}.</Text>}
                  {proposal && <Banner title="AI agent suggestion · not a decision">
                    <BlockStack gap="200">
                      <Text as="p">{proposal.recommendation}: {proposal.reason}</Text>
                      <Button disabled={busy || !!preview} onClick={() => setNote(proposal.reason)}>Use as internal draft</Button>
                    </BlockStack>
                  </Banner>}
                  <TextField autoComplete="off" label="Internal decision note" value={note} onChange={setNote} multiline={2} maxLength={500} disabled={busy || !!preview} />
                </>}
                {!r.operation && !stale && (pending || payable) && <>
                  <InlineStack gap="200">
                    {pending ? <>
                      {!r.exchangeRequested && <Button disabled={busy} onClick={() => submit("preview_approve")}>Review approval</Button>}
                      <Button disabled={busy} tone="critical" onClick={() => submit("preview_deny")}>Review denial</Button>
                    </> : <Button disabled={busy} onClick={() => submit("preview_refund")}>Preview refund</Button>}
                  </InlineStack>
                  {preview && <Banner tone="warning" title="Confirm your decision">
                    <BlockStack gap="200">
                      {"amount" in preview ? <>
                        <Text as="p">After discounts: {preview.currency} {preview.subtotal} · Tax: {preview.currency} {preview.tax}</Text>
                        <Text as="p">Refund {preview.currency} {preview.amount} to the original payment method? Shipping is excluded. No inventory will be restocked.</Text>
                      </> : <Text as="p">{preview.target === "approve" ? "Approve this return" : "Decline this return"}? No money will be refunded.</Text>}
                      <Button variant="primary" disabled={busy} onClick={() => submit(preview.target!, preview.token)}>
                        {preview.target === "process_refund" ? "Confirm refund" : preview.target === "approve" ? "Confirm approval" : "Confirm denial"}
                      </Button>
                      <Button disabled={busy} onClick={() => setDiscarded(data)}>Discard preview</Button>
                    </BlockStack>
                  </Banner>}
                </>}
                {data && "notice" in data && data.notice && <Banner tone="info">{data.notice}</Banner>}
                {data && "error" in data && data.error && <Banner tone="critical">{data.error}</Banner>}
                {data && "success" in data && data.success && <Banner tone="success">{data.message}</Banner>}
                {r.customerName && (
                  <Text variant="bodyMd" as="p">
                    <strong>Customer:</strong> {r.customerName} {r.customerEmail && `(${r.customerEmail})`}
                  </Text>
                )}
                {r.reason && (
                  <Text variant="bodyMd" as="p">
                    <strong>Reason:</strong> {r.reason}
                  </Text>
                )}
                {r.notes && (
                  <Text variant="bodyMd" as="p">
                    <strong>Notes:</strong> {r.notes}
                  </Text>
                )}
                <Text variant="bodySm" as="p" tone="subdued">
                  Created: {new Date(r.createdAt).toLocaleString()}
                </Text>
              </BlockStack>
            </Card>

            {pending && !stale && !r.operation && <DecisionCard
              key={`${r.id}:${r.updatedAt}:${r.fraudSignals.map(flag => flag.id).join(",")}`}
              revision={r.updatedAt} disabled={busy || !!preview} />}

            {/* Items */}
            <Card>
              <BlockStack gap="200">
                <Text variant="headingMd" as="h2" fontWeight="bold">
                  Items ({items.length})
                </Text>
                {items.map((item: any, i: number) => (
                  <BlockStack key={i} gap="200">
                    <InlineStack align="space-between" wrap={true} gap="200" blockAlign="center">
                      <Text variant="bodyMd" as="span" fontWeight="bold">
                        {item.title}
                      </Text>
                      <Text variant="bodyMd" as="span">
                        <span style={{ whiteSpace: "nowrap" }}>x{item.quantity} {item.price && `${review?.currency ?? ""} ${item.price}`}</span>
                      </Text>
                    </InlineStack>
                    {item.sku && <Tag>{item.sku}</Tag>}
                    {item.reason && (
                      <Text variant="bodySm" as="p" tone="subdued">
                        Reason: {item.reason}
                      </Text>
                    )}
                  </BlockStack>
                ))}
              </BlockStack>
            </Card>

            {/* Fraud Signals */}
            {r.fraudSignals.length > 0 && (
              <Card>
                <BlockStack gap="200">
                  <Text variant="headingMd" as="h2" fontWeight="bold">
                    Fraud Signals
                  </Text>
                  {r.fraudSignals.map((s) => (
                    <InlineStack key={s.id} gap="200">
                      <Badge tone={s.score > 0.5 ? "critical" : "warning"}>
                        {`${(s.score * 100).toFixed(0)}%`}
                      </Badge>
                      <Text variant="bodyMd" as="span">{s.signal}</Text>
                    </InlineStack>
                  ))}
                </BlockStack>
              </Card>
            )}

            {/* Decision Log */}
            {logs.length > 0 && (
              <Card>
                <BlockStack gap="200">
                  <Text variant="headingMd" as="h2" fontWeight="bold">
                    Activity Log
                  </Text>
                  {logs.map((log) => (
                    <BlockStack key={log.id} gap="200">
                      <InlineStack gap="200" wrap={true} blockAlign="start">
                        <Text variant="bodySm" as="span" fontWeight="bold">
                          {log.actor}
                        </Text>
                        <Tag>{log.action}</Tag>
                        <span style={{ marginLeft: "auto" }}>
                          <Text variant="bodySm" as="span" tone="subdued">{new Date(log.createdAt).toLocaleString()}</Text>
                        </span>
                      </InlineStack>
                    </BlockStack>
                  ))}
                </BlockStack>
              </Card>
            )}
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
  );
}