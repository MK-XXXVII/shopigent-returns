import { Prisma, type PrismaClient, type ReturnRequest } from "@prisma/client";
import { z } from "zod";
import { issueConfirmationToken, verifyConfirmationToken } from "./confirmation.server";
import { claimOperation, markUncertain, refundReference, releaseRejected } from "./return-actions.server";
import { readReview } from "./return-policy.server";
import { sendEmail, refundProcessedEmail } from "./email.server";

const preview = `query RefundPreview($id: ID!, $items: [RefundLineItemInput!]!) {
  order(id: $id) { id refundable presentmentCurrencyCode
    suggestedRefund(refundLineItems: $items, refundShipping: false, suggestFullRefund: false) {
      amountSet { presentmentMoney { amount currencyCode } }
      maximumRefundableSet { presentmentMoney { amount currencyCode } }
      discountedSubtotalSet { presentmentMoney { amount currencyCode } }
      totalTaxSet { presentmentMoney { amount currencyCode } }
      refundLineItems { quantity lineItem { id refundableQuantity } }
      suggestedTransactions { kind gateway amountSet { presentmentMoney { amount currencyCode } }
        parentTransaction { id kind status manualPaymentGateway } }
    }
  }
}`;
const create = `mutation Refund($input: RefundInput!, $key: String!) {
  refundCreate(input: $input) @idempotent(key: $key) {
    userErrors { field }
    refund { id order { id } totalRefundedSet { presentmentMoney { amount currencyCode } }
      transactions(first: 50) { pageInfo { hasNextPage } nodes {
        status kind parentTransaction { id } amountSet { presentmentMoney { amount currencyCode } }
      } }
    }
  }
}`;

// Never retry a mutation on an ambiguous transport failure, or fall back to a cash gateway.
export async function request(shop: string, accessToken: string, query: string, variables: unknown) {
  const version = process.env.SHOPIFY_API_VERSION || "2026-07";
  const response = await fetch(`https://${shop}/admin/api/${version}/graphql.json`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error("Shopify unavailable");
  const body = await response.json();
  if (!body?.data || body.errors?.length) throw new Error("No verified result");
  return body.data;
}
const line = z.object({ id: z.string().regex(/^[1-9]\d{0,19}$/), quantity: z.number().int().positive().max(2147483647) });
const money = z.object({ presentmentMoney: z.object({ amount: z.string().regex(/^\d+(?:\.\d+)?$/), currencyCode: z.string() }) });
export function amount(raw: unknown, currency: string) {
  const value = money.parse(raw).presentmentMoney;
  if (value.currencyCode !== currency) throw new Error("Inconsistent currency");
  return new Prisma.Decimal(value.amount);
}
export const transactionId = z.string().regex(/^gid:\/\/shopify\/OrderTransaction\/\d+$/);
const suggested = z.object({
  kind: z.literal("SUGGESTED_REFUND"), gateway: z.string().min(1), amountSet: money,
  parentTransaction: z.object({ id: transactionId, status: z.literal("SUCCESS"), kind: z.enum(["SALE", "CAPTURE"]), manualPaymentGateway: z.literal(false) }),
});
async function calculate(row: ReturnRequest, accessToken: string) {
  const orderId = row.orderId.startsWith("gid://") ? row.orderId : `gid://shopify/Order/${row.orderId}`;
  if (!/^gid:\/\/shopify\/Order\/[1-9]\d*$/.test(orderId)) return null;
  const items = z.array(line).min(1).max(100).parse(row.items).map(({ id, quantity }) => ({
    lineItemId: `gid://shopify/LineItem/${id}`, quantity, restockType: "NO_RESTOCK",
  }));
  if (new Set(items.map((i) => i.lineItemId)).size !== items.length) return null;
  const { order } = await request(row.shop, accessToken, preview, { id: orderId, items });
  if (order?.id !== orderId || order.refundable !== true) return null;
  const currency = z.string().regex(/^[A-Z]{3}$/).parse(order.presentmentCurrencyCode);
  const result = order.suggestedRefund;
  const lines = z.array(z.object({ lineItem: z.object({ id: z.string(), refundableQuantity: z.number().int() }), quantity: z.number().int() })).parse(result.refundLineItems);
  if (lines.length !== items.length || !items.every((i) => lines.some((l) => l.lineItem.id === i.lineItemId &&
    l.quantity === i.quantity && l.lineItem.refundableQuantity >= i.quantity))) return null;
  const total = amount(result.amountSet, currency);
  if (total.lte(0) || total.gte(100000000) || total.dp() > 2 || total.gt(amount(result.maximumRefundableSet, currency))) return null;
  const payments = z.array(suggested).min(1).max(50).parse(result.suggestedTransactions);
  const transactions = payments.map((payment) => {
    const value = amount(payment.amountSet, currency);
    if (value.lte(0)) throw new Error("Invalid allocation");
    return { orderId, kind: "REFUND", gateway: payment.gateway, parentId: payment.parentTransaction.id, amount: value.toFixed() };
  });
  if (new Set(transactions.map((t) => t.parentId)).size !== transactions.length ||
    !transactions.reduce((sum, t) => sum.plus(t.amount), new Prisma.Decimal(0)).eq(total)) return null;
  const input = { orderId, currency, refundLineItems: items, transactions, notify: false, allowOverRefunding: false };
  return { input, currency, amount: total.toFixed(), tax: amount(result.totalTaxSet, currency).toFixed(),
    subtotal: amount(result.discountedSubtotalSet, currency).toFixed(), revision: row.updatedAt.toISOString() };
}

type Quote = NonNullable<Awaited<ReturnType<typeof calculate>>>;
function confirmed(raw: unknown, quote: Quote) {
  const { refund } = z.object({ userErrors: z.array(z.unknown()).length(0), refund: z.object({
    id: z.string().regex(/^gid:\/\/shopify\/Refund\/\d+$/), order: z.object({ id: z.literal(quote.input.orderId) }), totalRefundedSet: money,
    transactions: z.object({ pageInfo: z.object({ hasNextPage: z.literal(false) }), nodes: z.array(z.object({
      status: z.literal("SUCCESS"), kind: z.literal("REFUND"), parentTransaction: z.object({ id: transactionId }), amountSet: money,
    })) }),
  }) }).parse(raw);
  const nodes = refund.transactions.nodes;
  if (!amount(refund.totalRefundedSet, quote.currency).eq(quote.amount) || nodes.length !== quote.input.transactions.length ||
    !quote.input.transactions.every((t) => nodes.some((n) => n.parentTransaction.id === t.parentId && amount(n.amountSet, quote.currency).eq(t.amount)))) {
    throw new Error("Payment mismatch");
  }
  return refund.id;
}

export async function refundStep(db: PrismaClient, row: ReturnRequest, accessToken: string, confirmation?: string) {
  const secret = process.env.CONFIRMATION_TOKEN_SECRET;
  if (!secret || !accessToken || !["APPROVED", "SHIPPED"].includes(row.status) || row.refundId || row.refundAmount || row.operationKey || row.operation) {
    return { error: "This return cannot be refunded here." };
  }
  if (readReview(row.policyReview)?.restockingFee) return { error: "Review the restocking fee in Shopify." };
  const quote = await calculate(row, accessToken).catch(() => null);
  if (!quote) return { error: "Shopify could not verify the exact refund. Review the order in Shopify." };
  const { amount, currency, tax, subtotal } = quote;
  if (confirmation === undefined) return { amount, currency, tax, subtotal,
    token: issueConfirmationToken(secret, row.shop, "process_refund", row.id, quote), target: "process_refund" as const };
  if (!verifyConfirmationToken(confirmation, secret, row.shop, "process_refund", row.id, quote).valid) {
    return { error: "The preview changed or expired. Review it again." };
  }
  const key = await claimOperation(db, row, "refund", {
    amount, currency, orderId: quote.input.orderId,
    items: quote.input.refundLineItems.map(({ lineItemId, quantity }) => ({ lineItemId, quantity })),
    payments: quote.input.transactions.map(({ parentId, amount }) => ({ parentId, amount })),
  });
  if (!key) return { error: "Return changed or already processing. Refresh the page." };
  let refundId: string;
  try {
    const data = await request(row.shop, accessToken, create, { input: { ...quote.input, note: refundReference(key) }, key });
    // No refund object with an explicit, nonempty userErrors array: Shopify refused
    // the mutation deterministically, so release the claim instead of locking it.
    if (data?.refundCreate?.refund === null && z.array(z.object({ field: z.array(z.string()).nullable() })).min(1).safeParse(data.refundCreate.userErrors).success) {
      return releaseRejected(db, row, key, "refund");
    }
    refundId = confirmed(data.refundCreate, quote);
  } catch {
    return markUncertain(db, row, key, "refund");
  }
  return settleRefund(db, row, key, refundId, quote, false);
}

// Only the winning transition records a settlement and attempts a notification.
export async function settleRefund(db: PrismaClient, row: ReturnRequest, key: string, refundId: string,
  { amount, currency }: { amount: string; currency: string }, recovered: boolean) {
  await db.returnRequest.update({ where: {
    id: row.id, shop: row.shop, operationKey: key, status: row.status, refundId: null, refundAmount: null,
    operation: recovered ? row.operation : "refund", updatedAt: recovered ? row.updatedAt : undefined,
  },
    data: { status: "REFUNDED", refundAmount: amount, refundCurrency: currency, refundId, operation: "confirmed",
      decisionLogs: { create: { actor: "shopify", action: recovered ? "refund_reconciled" : "refund_confirmed", details: { refundId, amount, currency } } } },
  });
  if (row.customerEmail) {
    const sent = await sendEmail({ ...refundProcessedEmail("Customer", row.orderName || "your order", amount, currency), to: row.customerEmail });
    await db.decisionLog.create({ data: { returnId: row.id, actor: "system", action: sent ? "refund_email_sent" : "refund_email_failed" } });
  }
  return { success: true, message: `Shopify confirmed ${currency} ${amount} refunded.` };
}

// Verified amounts are grouped per currency; rows without a verified currency or
// amount are never summed — they are disclosed once, separately.
export async function refundTotals(db: PrismaClient, shop: string) {
  const [groups, unverified] = await Promise.all([
    db.returnRequest.groupBy({ by: ["refundCurrency"],
      where: { shop, status: "REFUNDED", refundCurrency: { not: null }, refundAmount: { not: null } },
      _sum: { refundAmount: true }, _count: { _all: true }, orderBy: { refundCurrency: "asc" },
    }),
    db.returnRequest.count({ where: { shop, status: "REFUNDED",
      OR: [{ refundCurrency: null }, { refundAmount: null }] } }),
  ]);
  const parts = groups.map((group) => `${group.refundCurrency} ${group._sum.refundAmount?.toFixed(2)}`);
  if (unverified > 0) parts.push(`${unverified} unverified`);
  return parts.join(" · ") || "—";
}
