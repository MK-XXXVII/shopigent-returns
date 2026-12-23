import { Prisma, type PrismaClient, type ReturnRequest } from "@prisma/client";
import { z } from "zod";
import { refundReference } from "./return-actions.server";
import { amount, request, settleRefund, transactionId } from "./refund.server";
import { refundStates } from "./refund-status";

// Fetch the untruncated list first. Never choose by date, amount or a browser-supplied ID.
const indexQuery = `query RecoveryIndex($id: ID!) {
  order(id: $id) { id refunds { id note } }
}`;
const receiptQuery = `query RecoveryReceipt($id: ID!) {
  refund(id: $id) {
    id note order { id } totalRefundedSet { presentmentMoney { amount currencyCode } }
    refundLineItems(first: 100) { pageInfo { hasNextPage } nodes { quantity lineItem { id } } }
    transactions(first: 50) { pageInfo { hasNextPage } nodes {
      id status kind parentTransaction { id } amountSet { presentmentMoney { amount currencyCode } }
    } }
  }
}`;
const refundId = z.string().regex(/^gid:\/\/shopify\/Refund\/[1-9]\d*$/);
const lineId = z.string().regex(/^gid:\/\/shopify\/LineItem\/[1-9]\d*$/);
const positive = z.string().regex(/^\d+(?:\.\d+)?$/).refine(v => new Prisma.Decimal(v).gt(0));
const intent = z.object({
  reference: z.string(), orderId: z.string().regex(/^gid:\/\/shopify\/Order\/[1-9]\d*$/),
  amount: positive, currency: z.string().regex(/^[A-Z]{3}$/),
  items: z.array(z.object({ lineItemId: lineId, quantity: z.number().int().positive() })).min(1).max(100),
  payments: z.array(z.object({ parentId: transactionId, amount: positive })).min(1).max(50),
});
const complete = z.object({ hasNextPage: z.literal(false) });
const receipt = z.object({
  id: refundId, note: z.string(), order: z.object({ id: z.string() }), totalRefundedSet: z.unknown(),
  refundLineItems: z.object({ pageInfo: complete, nodes: z.array(z.object({
    quantity: z.number().int().positive(), lineItem: z.object({ id: lineId }),
  })) }),
  transactions: z.object({ pageInfo: complete, nodes: z.array(z.object({
    id: transactionId, kind: z.literal("REFUND"), status: z.string(),
    parentTransaction: z.object({ id: transactionId }), amountSet: z.unknown(),
  })) }),
});

async function lookup(shop: string, token: string, expected: z.infer<typeof intent>) {
  const { orderId, reference, items, payments, currency } = expected;
  const index = await request(shop, token, indexQuery, { id: orderId });
  const order = z.object({ id: z.literal(orderId), refunds: z.array(z.object({ id: refundId, note: z.string().nullable() })) }).parse(index.order);
  const matches = order.refunds.filter(r => r.note === reference);
  if (matches.length !== 1) return null;
  const id = matches[0].id;
  const data = await request(shop, token, receiptQuery, { id });
  const result = receipt.parse(data.refund);
  if (result.id !== id || result.order.id !== orderId || result.note !== reference) return null;
  const lines = result.refundLineItems.nodes;
  const tx = result.transactions.nodes;
  if (lines.length !== items.length || new Set(items.map(i => i.lineItemId)).size !== items.length ||
    !items.every(i => lines.some(l => l.lineItem.id === i.lineItemId && l.quantity === i.quantity))) return null;
  if (tx.length !== payments.length || new Set(tx.map(t => t.id)).size !== tx.length ||
    new Set(payments.map(p => p.parentId)).size !== payments.length ||
    !payments.every(p => tx.some(t => t.parentTransaction.id === p.parentId && amount(t.amountSet, currency).eq(p.amount))) ||
    !payments.reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0)).eq(expected.amount)) return null;

  const total = amount(result.totalRefundedSet, currency);
  if (tx.every(t => t.status === "SUCCESS") && total.eq(expected.amount)) return { state: "confirmed", id };
  if (!total.isZero() && !total.eq(expected.amount)) return null;
  if (tx.every(t => ["PENDING", "AWAITING_RESPONSE"].includes(t.status))) return { state: "pending_refund", id };
  if (tx.every(t => t.status === "FAILURE")) return { state: "failed_refund", id };
  return null; // Partial, unknown and conflicting results always require review.
}

export async function verifyRefund(db: PrismaClient, row: ReturnRequest, token: string) {
  const { operationKey, operation, shop, id, status, updatedAt } = row;
  if (!token || !operationKey || !operation || !refundStates.includes(operation) || row.refundId || row.refundAmount ||
    !["APPROVED", "SHIPPED"].includes(status)) return { error: "No open refund to verify. Refresh the return." };
  if (operation === "refund" && Date.now() - updatedAt.getTime() < 60_000) {
    return { error: "The original request is still in progress. Check again in one minute." };
  }
  const reference = refundReference(operationKey);
  const logs = await db.decisionLog.findMany({ where: {
    returnId: id, return: { shop }, actor: "admin", action: "refund_started", details: { path: ["reference"], equals: reference },
  }, select: { details: true }, take: 2 });
  const proof = intent.safeParse(logs.length === 1 ? logs[0].details : null);
  const orderId = row.orderId.startsWith("gid://") ? row.orderId : `gid://shopify/Order/${row.orderId}`;
  if (!proof.success || proof.data.reference !== reference || proof.data.orderId !== orderId) {
    return { error: "Manual review required in Shopify. No matching payment record was saved. Do not retry the refund." };
  }
  const result = await lookup(shop, token, proof.data).catch(() => null);
  if (result?.state === "confirmed") return settleRefund(db, row, operationKey, result.id, proof.data, true);

  // An absent receipt is not a rejection. Even a failed payment can have consumed order lines.
  const state = result?.state ?? "review_refund";
  await db.returnRequest.update({
    where: { id, shop, operationKey, operation, updatedAt, status, refundId: null, refundAmount: null },
    data: { operation: state, decisionLogs: { create: { actor: "admin", action: "refund_checked", details: { state } } } },
  });
  if (state === "pending_refund") return { notice: "Shopify is processing the payment. Check again later." };
  if (state === "failed_refund") return { error: "Payment failed. Review the transaction in Shopify before taking any action." };
  return { error: "No conclusive payment result. Check the order in Shopify. Do not issue another refund." };
}

// Independent of the latest-returns feed, so an old interrupted payment stays visible.
export async function refundQueue(db: PrismaClient, shop: string, requested: string | null) {
  const where = { shop, operation: { in: refundStates }, refundId: null, refundAmount: null };
  const total = await db.returnRequest.count({ where });
  const take = 5;
  const pages = Math.max(1, Math.ceil(total / take));
  const page = Math.min(pages, requested && /^[1-9]\d{0,8}$/.test(requested) ? Number(requested) : 1);
  const rows = total ? await db.returnRequest.findMany({
    where, take, skip: (page - 1) * take, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, orderName: true, operation: true },
  }) : [];
  return { rows, total, page, pages };
}
