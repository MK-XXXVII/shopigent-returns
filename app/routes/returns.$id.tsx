import { json, type LoaderFunctionArgs, type ActionFunctionArgs } from "@remix-run/node";
import { useLoaderData, useNavigate } from "@remix-run/react";
import { Page } from "@shopify/polaris";
import { followUp } from "../lib/communications";
import { ReturnWorkspace } from "../components/ReturnWorkspace";
import shopify from "../shopify.server";
import prisma from "../lib/db.server";
import { currentPlan } from "../lib/subscription.server";
import { workspaceItems, workspaceMode } from "../lib/return-workspace.server";
import { resolveCase } from "../lib/agents/resolution.server";
import { decide } from "../lib/return-actions.server";
import { verifyRefund } from "../lib/refund-recovery.server";
import { refundStep } from "../lib/refund.server";
import { agentSuggestion, readReview } from "../lib/return-policy.server";
import { syncReturnFromShopify } from "../lib/shopify-sync.server";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session: { shop, accessToken } } = await shopify.authenticate.admin(request);
  if (!params.id) throw new Response("Not found", { status: 404 });
  const where = { id: params.id, shop };
  const current = await prisma.returnRequest.findFirst({ where, select: { shopifyReturnId: true } });
  if (!current) throw new Response("Not found", { status: 404 });
  const synced = await syncReturnFromShopify(shop, current.shopifyReturnId, params.id).catch(() => null);
  const row = await prisma.returnRequest.findFirst({ where, select: {
    shop: true, id: true, updatedAt: true, orderName: true, orderId: true, reason: true, notes: true, createdAt: true, customerName: true, customerEmail: true,
    status: true, items: true, exchange: true, operation: true, operationKey: true, shopifyReturnId: true,
    exchangedValue: true, exchangedCurrency: true, refundId: true, refundCurrency: true, refundAmount: true,
    policyReview: true, aiDecision: true,
    fraudSignals: { select: { id: true, signal: true } },
    decisionLogs: { orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: { id: true, actor: true, action: true, createdAt: true } },
  } });
  if (!row) throw new Response("Not found", { status: 404 });
  const stale = current.shopifyReturnId !== row.shopifyReturnId || (row.shopifyReturnId !== null && synced !== row.status);
  const mode = workspaceMode(row, stale);
  const [lines, plan, store] = await Promise.all([
    workspaceItems(row, accessToken), mode === "review" ? currentPlan(shop, accessToken) : null,
    row.shopifyReturnId ? prisma.shop.findUnique({ where: { shop }, select: { name: true, notices: true, uninstalledAt: true } }) : null,
  ]);
  const record = {
    mode, advisor: plan?.tier === "growth" || plan?.tier === "pro",
    id: row.id, orderName: row.orderName, reason: row.reason, status: row.status, operation: row.operation,
    customerName: row.customerName, customerEmail: row.customerEmail, notes: row.notes, exchangeRequested: row.exchange !== null,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    fraudSignals: row.fraudSignals, decisionLogs: row.decisionLogs, ...lines,
  };
  const proposal = agentSuggestion.safeParse(row.aiDecision);
  const orderNumber = row.orderId.split("/").at(-1);
  const orderUrl = orderNumber && /^\d+$/.test(orderNumber) ? `https://admin.shopify.com/store/${shop.split(".")[0]}/orders/${orderNumber}` : null;
  return json({ record, orderUrl, followUp: followUp(row, stale, store), review: readReview(row.policyReview), proposal: proposal.success ? proposal.data : null },
    { headers: { "Cache-Control": "private, no-store" } });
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

export const links = () => [{ rel: "stylesheet", href: "/return-workspace-v1.css" }];

export default function ReturnDetailPage() {
  const data = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  return <Page title={`Return ${data.record.orderName || data.record.id.slice(0, 8)}`}
    backAction={{ content: "Returns", onAction: () => navigate("/returns") }}>
    <ReturnWorkspace key={data.record.id} data={data} />
  </Page>;
}
