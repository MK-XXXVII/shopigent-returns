import type { PrismaClient, ReturnRequest } from "@prisma/client";
import { z } from "zod";
import { issueConfirmationToken, verifyConfirmationToken } from "./confirmation.server";
import { claimOperation, markUncertain, releaseRejected } from "./return-actions.server";
import { amount, request } from "./refund.server";
import { exchangeInput, exchangeIntent, exchangeOptions, quoteExchange, type Exchange } from "./exchange-quote.server";
import { readReview } from "./return-policy.server";

const identity = `id status order { id }
  returnLineItems(first: 2) { pageInfo { hasNextPage } nodes {
    ... on ReturnLineItem { quantity processedQuantity refundedQuantity fulfillmentLineItem { id lineItem { id } } }
  } }
  exchangeLineItems(first: 2, includeRemovedItems: true) { pageInfo { hasNextPage } nodes {
    quantity variantId processedQuantity
  } }`;
const create = `mutation ExchangeCreate($input: ReturnInput!) {
  returnCreate(returnInput: $input) { userErrors { message } return { ${identity} } }
}`;
const money = "{ presentmentMoney { amount currencyCode } }";
const verify = `query ExchangeReceipt($id: ID!) {
  return(id: $id) { ${identity}
    order { displayFinancialStatus displayFulfillmentStatus cancelledAt totalOutstandingSet ${money} totalRefundedSet ${money} }
    refunds(first: 1) { nodes { id } } transactions(first: 1) { nodes { id } } returnShippingFees { __typename }
    exchangeLineItems(first: 2, includeRemovedItems: true) { nodes { lineItems {
      variant { id } currentQuantity unfulfilledQuantity discountedUnitPriceAfterAllDiscountsSet ${money}
    } } }
  }
}`;
const page = z.object({ hasNextPage: z.literal(false) });
const native = z.object({ id: z.string().regex(/^gid:\/\/shopify\/Return\/[1-9]\d*$/), status: z.string(), order: z.object({ id: z.string() }),
  returnLineItems: z.object({ pageInfo: page, nodes: z.array(z.object({ quantity: z.literal(1),
    fulfillmentLineItem: z.object({ id: z.string(), lineItem: z.object({ id: z.string() }) }) })).length(1) }),
  exchangeLineItems: z.object({ pageInfo: page, nodes: z.array(z.object({ quantity: z.literal(1), variantId: z.string() })).length(1) }),
});
function matched(raw: unknown, intent: Exchange) {
  const r = native.parse(raw);
  const source = r.returnLineItems.nodes[0].fulfillmentLineItem;
  if (r.order.id !== intent.orderId || source.id !== intent.fulfillmentLineItemId || source.lineItem.id !== intent.lineId ||
    r.exchangeLineItems.nodes[0].variantId !== intent.variantId) throw new Error("Unverified exchange");
  return r;
}

// A fresh quote binds the customer's original choice, price, tax, line and revision to the merchant's click.
export async function exchangeStep(db: PrismaClient, row: ReturnRequest, access: string, confirmation?: string) {
  const secret = process.env.CONFIRMATION_TOKEN_SECRET;
  const saved = exchangeIntent.safeParse(row.exchange);
  if (!secret || !saved.success || row.status !== "PENDING" || row.operation || row.operationKey || row.shopifyReturnId ||
    row.refundId || row.refundAmount || readReview(row.policyReview)?.restockingFee) {
    return { error: "This case needs review in Shopify. No exchange was submitted." };
  }
  const options = await exchangeOptions(row.shop, access, row.orderId, row.items, saved.data.currency);
  const quote = await quoteExchange(row.shop, access, options, saved.data.variantId).catch(() => null);
  if (!quote || JSON.stringify(quote) !== JSON.stringify(saved.data)) {
    return { error: "Stock, price or item details changed. Review the order with the customer before continuing." };
  }
  const context = { quote, revision: row.updatedAt.toISOString() };
  if (confirmation === undefined) return { token: issueConfirmationToken(secret, row.shop, "exchange", row.id, context) };
  if (!verifyConfirmationToken(confirmation, secret, row.shop, "exchange", row.id, context).valid) {
    return { error: "Review the latest exchange before confirming." };
  }
  const key = await claimOperation(db, row, "exchange", { currency: quote.currency, amount: quote.price });
  if (!key) return { error: "Another decision is already in progress." };
  let shopifyReturnId: string;
  try {
    const { returnCreate: result } = await request(row.shop, access, create, { input: exchangeInput(quote) });
    const errors = z.array(z.object({ message: z.string().min(1) })).parse(result.userErrors);
    if (errors.length && result.return === null) return releaseRejected(db, row, key, "exchange");
    const created = matched(result.return, quote);
    if (errors.length || created.status !== "OPEN") throw new Error("Unverified creation");
    shopifyReturnId = created.id;
  } catch {
    return markUncertain(db, row, key, "exchange");
  }
  await db.returnRequest.update({ where: { id: row.id, shop: row.shop, operationKey: key, operation: "exchange", status: "PENDING" },
    data: { status: "EXCHANGE", shopifyReturnId, decidedAt: new Date(), decidedBy: "admin", operation: "exchange_open",
      decisionLogs: { create: { actor: "admin", action: "exchange_opened" } } } });
  return { ok: true, message: "Exchange opened. Process the return and fulfill the replacement in Shopify." };
}

// Never value an open case, a draft, a partial shipment or an order with a refund/balance.
const nothing = z.object({ nodes: z.array(z.unknown()).length(0) });
const fulfilled = z.object({
  order: z.object({ displayFinancialStatus: z.literal("PAID"), displayFulfillmentStatus: z.literal("FULFILLED"),
    cancelledAt: z.null(), totalOutstandingSet: z.unknown(), totalRefundedSet: z.unknown() }),
  refunds: nothing, transactions: nothing, returnShippingFees: z.array(z.unknown()).length(0),
  returnLineItems: z.object({ nodes: z.array(z.object({ processedQuantity: z.literal(1), refundedQuantity: z.literal(0) })).length(1) }),
  exchangeLineItems: z.object({ nodes: z.array(z.object({ processedQuantity: z.literal(1), lineItems: z.array(z.object({
    currentQuantity: z.literal(1), unfulfilledQuantity: z.literal(0), variant: z.object({ id: z.string() }),
    discountedUnitPriceAfterAllDiscountsSet: z.unknown(),
  })).length(1) })).length(1) }),
});
function complete(raw: unknown, intent: Exchange) {
  const valid = fulfilled.safeParse(raw);
  if (!valid.success) return false;
  const { order, exchangeLineItems } = valid.data;
  const [item] = exchangeLineItems.nodes[0].lineItems;
  return item.variant.id === intent.variantId && amount(order.totalOutstandingSet, intent.currency).isZero() &&
    amount(order.totalRefundedSet, intent.currency).isZero() && amount(item.discountedUnitPriceAfterAllDiscountsSet, intent.currency).eq(intent.price);
}

export async function checkExchange(db: PrismaClient, row: ReturnRequest, access: string) {
  if (!row.shopifyReturnId || !row.operationKey || !["exchange_open", "exchange_complete"].includes(row.operation ?? "")) {
    return { error: "No linked exchange to verify. Review the order in Shopify." };
  }
  const intent = exchangeIntent.parse(row.exchange);
  const { return: raw } = await request(row.shop, access, verify, { id: row.shopifyReturnId });
  const result = matched(raw, intent);
  if (result.id !== row.shopifyReturnId) throw new Error("Unverified receipt");
  const cancelled = ["CANCELED", "DECLINED"].includes(result.status);
  const done = result.status === "CLOSED" && complete(raw, intent);
  const operation = cancelled ? "exchange_cancelled" : done ? "exchange_complete" : "exchange_open";
  if (operation !== row.operation) {
    await db.returnRequest.update({ where: { id: row.id, shop: row.shop, operation: row.operation, operationKey: row.operationKey, updatedAt: row.updatedAt },
      data: { operation, status: done || cancelled ? "CLOSED" : "EXCHANGE", exchangedCurrency: done ? intent.currency : null,
        exchangedValue: done ? intent.price : null, decisionLogs: { create: { actor: "admin", action: operation } } } });
  }
  return { ok: true, message: cancelled ? "Cancelled. No value counted." : done ? "Completed and verified." : "Completion not verified. No value counted." };
}

export async function retainedByCurrency(db: PrismaClient, shop: string) {
  const rows = await db.returnRequest.groupBy({ by: ["exchangedCurrency"], orderBy: { exchangedCurrency: "asc" },
    where: { shop, status: "CLOSED", operation: "exchange_complete", exchangedCurrency: { not: null }, exchangedValue: { gt: 0 } },
    _sum: { exchangedValue: true }, _count: { _all: true } });
  return rows.map(r => ({ currency: r.exchangedCurrency, value: r._sum.exchangedValue?.toFixed(), count: r._count._all }));
}
