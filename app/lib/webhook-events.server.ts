import type { Prisma, ReturnStatus } from "@prisma/client";
import { z } from "zod";
import { applyPrivacy, resourceId as id } from "./privacy.server";

type Tx = Prisma.TransactionClient;
export type Delivery = { shop: string; topic: string; triggeredAt: Date | null };

const orderId = z.union([id, z.string().regex(/^gid:\/\/shopify\/Order\/[1-9]\d*$/)]);
const refund = z.object({
  id: z.union([id, z.string().regex(/^gid:\/\/shopify\/Refund\/[1-9]\d*$/)]).optional(),
  transactions: z.array(z.object({ amount: z.coerce.string().regex(/^\d+(?:\.\d+)?$/).optional() })).optional(),
});
const update = z.object({
  id: z.union([id, z.string().regex(/^gid:\/\/shopify\/Return\/[1-9]\d*$/)]).optional(),
  admin_graphql_api_id: z.string().regex(/^gid:\/\/shopify\/Return\/[1-9]\d*$/).optional(),
  status: z.string().toUpperCase(),
  order: z.object({ id: orderId }).nullish(), order_id: orderId.nullish(),
  refunds: z.array(refund).nullish(), refund: refund.nullish(),
  refund_line_items: z.array(z.object({
    line_item: z.object({ title: z.string().optional() }).nullish(), title: z.string().optional(),
    quantity: z.number().int().positive().optional(), price: z.string().optional(),
  })).optional(),
});
const statuses = new Map<string, ReturnStatus>([
  ["OPEN", "APPROVED"], ["PARTIALLY_REFUNDED", "APPROVED"], ["REFUNDED", "REFUNDED"],
  ["CANCELLED", "DENIED"], ["CANCELED", "DENIED"],
  ["DECLINED", "DENIED"], ["REQUESTED", "PENDING"], ["REVIEWING", "PENDING"], ["CLOSED", "CLOSED"],
]);

async function syncReturn(tx: Tx, shop: string, raw: unknown) {
  // Shopify 2026-07 can send only a delta. Never infer a refund or status from that shape.
  const delta = z.object({
    admin_graphql_api_id: z.string().regex(/^gid:\/\/shopify\/Return\/\d+$/),
    status: z.never().optional(),
  }).safeParse(raw);
  if (delta.success) {
    const gid = delta.data.admin_graphql_api_id;
    const linked = await tx.returnRequest.findMany({
      where: { shop, shopifyReturnId: { in: [gid, gid.split("/").at(-1)!] } }, select: { id: true }, take: 2,
    });
    if (linked.length === 1) await tx.decisionLog.create({ data: {
      returnId: linked[0].id, actor: "shopify_webhook", action: "sync_required",
    } });
    return;
  }
  const body = update.parse(raw);
  const status = statuses.get(body.status);
  if (!status) return;
  const identity = body.id ?? body.admin_graphql_api_id;
  if (!identity) return;
  const numeric = identity.split("/").at(-1)!;
  const gid = `gid://shopify/Return/${numeric}`;
  if (body.admin_graphql_api_id && body.admin_graphql_api_id !== gid) return;
  const order = (body.order?.id ?? body.order_id)?.split("/").at(-1);
  const orders = order ? [order, `gid://shopify/Order/${order}`] : [];
  let candidates = await tx.returnRequest.findMany({ where: { shop, shopifyReturnId: { in: [numeric, gid] } }, take: 2 });
  if (!candidates.length && order) {
    // Never reassign an already linked or ambiguous return by its order number.
    candidates = await tx.returnRequest.findMany({
      where: { shop, orderId: { in: orders }, shopifyReturnId: null, status: { in: ["PENDING", "APPROVED", "EXCHANGE", "SHIPPED"] } }, take: 2,
    });
  }
  if (candidates.length !== 1) return;
  const [record] = candidates;
  if ((order && !orders.includes(record.orderId)) || (record.status === "REFUNDED" && status !== "REFUNDED")) return;
  const data: Prisma.ReturnRequestUpdateInput = { status, shopifyReturnId: gid };
  const paid = body.refunds?.[0] ?? body.refund;
  if (paid?.id) data.refundId = paid.id;
  const amount = paid?.transactions?.[0]?.amount;
  if (amount) data.refundAmount = amount;
  if (body.refund_line_items && Array.isArray(record.items) && !record.items.length) {
    data.items = body.refund_line_items.map((item) => ({
      title: item.line_item?.title || item.title || "Item", quantity: item.quantity ?? 1, price: item.price ?? "0",
    }));
  }
  await tx.returnRequest.update({ where: { id: record.id, shop }, data });
  await tx.decisionLog.create({ data: {
    returnId: record.id, actor: "shopify_webhook", action: "status_sync",
    details: { from: record.status, to: status, shopifyStatus: body.status, returnId: gid },
  } });
}

export async function applyEvent(tx: Tx, event: Delivery, raw: unknown) {
  const { shop, topic } = event;
  if (topic === "RETURNS_UPDATE") return syncReturn(tx, shop, raw);
  if (topic === "APP_SUBSCRIPTIONS_UPDATE") return syncSubscription(tx, shop, raw);
  return applyPrivacy(tx, event, raw);
}

const subscriptionStatus = new Map([
  ["ACTIVE", "active"], ["CANCELLED", "cancelled"], ["EXPIRED", "cancelled"],
  ["DECLINED", "cancelled"], ["FROZEN", "past_due"],
]);

// A pending charge is not a paid entitlement. Ignore unrelated cancellations and older updates.
async function syncSubscription(tx: Tx, shop: string, raw: unknown) {
  const { app_subscription: sub } = z.object({ app_subscription: z.object({
    name: z.string().trim().min(1), status: z.string(), updated_at: z.string().datetime({ offset: true }),
    admin_graphql_api_id: z.string().regex(/^gid:\/\/shopify\/AppSubscription\/\d+$/),
  }) }).parse(raw);
  const planStatus = subscriptionStatus.get(sub.status);
  if (!planStatus) return;
  const current = await tx.shop.findUnique({ where: { shop } });
  const subscriptionUpdatedAt = new Date(sub.updated_at);
  if (!current || current.uninstalledAt || subscriptionUpdatedAt < current.installedAt ||
    (current.subscriptionUpdatedAt && subscriptionUpdatedAt <= current.subscriptionUpdatedAt)) return;
  const subscriptionId = sub.admin_graphql_api_id;
  if (planStatus !== "active" && current.subscriptionId && current.subscriptionId !== subscriptionId) return;
  const planName = planStatus === "cancelled" ? "free" : sub.name.toLowerCase();
  await tx.shop.update({ where: { shop }, data: { subscriptionId, subscriptionUpdatedAt, planName, planStatus } });
}
