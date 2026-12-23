import { Prisma } from "@prisma/client";
import { z } from "zod";
import { amount, request } from "./refund.server";

// Narrow first slice: one fulfilled unit, same product, shop currency only.
const variant = z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d*$/);
const decimal = z.string().regex(/^\d{1,11}(?:\.\d{1,3})?$/);
const image = z.string().regex(/^https:\/\/cdn\.shopify\.com\//).nullable();
const source = z.object({ id: z.string().regex(/^[1-9]\d*$/), variantId: variant, quantity: z.literal(1), price: decimal });
const choice = z.object({ variantId: variant, title: z.string().min(1), image, price: decimal });
export const exchangeIntent = choice.extend({
  orderId: z.string().regex(/^gid:\/\/shopify\/Order\/[1-9]\d*$/), lineId: z.string(), original: variant,
  product: z.string(), from: z.string(), currency: z.string().regex(/^[A-Z]{3}$/), tax: decimal,
  fulfillmentLineItemId: z.string().regex(/^gid:\/\/shopify\/FulfillmentLineItem\/[1-9]\d*$/),
});
export type Exchange = z.infer<typeof exchangeIntent>;
const money = "{ presentmentMoney { amount currencyCode } }";
const orderQuery = `query ExchangeOrder($id: ID!) {
  order(id: $id) { id currencyCode presentmentCurrencyCode displayFinancialStatus cancelledAt totalOutstandingSet ${money}
    lineItems(first: 100) { pageInfo { hasNextPage } nodes {
      id isGiftCard sellingPlan { name } discountedUnitPriceAfterAllDiscountsSet ${money} variant { id }
    } }
  }
  returnableFulfillments(orderId: $id, first: 5) { pageInfo { hasNextPage } nodes {
    returnableFulfillmentLineItems(first: 30) { pageInfo { hasNextPage } nodes {
      quantity fulfillmentLineItem { id lineItem { id } }
    } }
  } }
}`;
const catalogQuery = `query ExchangeVariants($id: ID!) {
  productVariant(id: $id) { id title product { status title onlineStoreUrl variants(first: 60) { nodes {
    id title price availableForSale sellableOnlineQuantity inventoryItem { tracked }
    media(first: 1) { nodes { preview { image { url } } } }
  } } } }
}`;
const calculate = `query ExchangeCalculation($input: CalculateReturnInput!) {
  returnCalculate(input: $input) {
    returnShippingFee { __typename }
    returnLineItems { quantity subtotalSet ${money} totalTaxSet ${money} restockingFee { __typename } fulfillmentLineItem { id } }
    exchangeLineItems { quantity subtotalSet ${money} totalTaxSet ${money} variant { id } }
  }
}`;
const complete = z.object({ hasNextPage: z.literal(false) });
const available = z.object({ id: variant, title: z.string().min(1), price: decimal, availableForSale: z.literal(true),
  sellableOnlineQuantity: z.number().int().positive(), inventoryItem: z.object({ tracked: z.literal(true) }),
  media: z.object({ nodes: z.array(z.object({ preview: z.object({ image: z.object({ url: z.string() }).nullable() }).nullable() })) }),
});

export async function exchangeOptions(shop: string, token: string, order: string, items: unknown, currency: string | null) {
  const [item] = z.array(source).length(1).parse(items);
  if (!currency || !/^[A-Z]{3}$/.test(currency) || !/^[1-9]\d*$/.test(order)) return null;
  const orderId = `gid://shopify/Order/${order}`;
  const lineId = `gid://shopify/LineItem/${item.id}`;
  const data = await request(shop, token, orderQuery, { id: orderId });
  const current = data.order;
  if (current?.id !== orderId || current.currencyCode !== currency || current.presentmentCurrencyCode !== currency ||
    current.displayFinancialStatus !== "PAID" || current.cancelledAt !== null || !amount(current.totalOutstandingSet, currency).isZero()) return null;
  const lines = z.object({ pageInfo: complete, nodes: z.array(z.object({ id: z.string() }).passthrough()) }).parse(current.lineItems);
  const matches = lines.nodes.filter(l => l.id === lineId);
  if (matches.length !== 1) return null;
  const line = z.object({ isGiftCard: z.literal(false), sellingPlan: z.null(), variant: z.object({ id: z.literal(item.variantId) }) }).parse(matches[0]);
  const paid = amount(matches[0].discountedUnitPriceAfterAllDiscountsSet, currency);
  if (!paid.gt(0) || !paid.eq(item.price)) return null;
  const shipments = z.object({ pageInfo: complete, nodes: z.array(z.object({ returnableFulfillmentLineItems:
    z.object({ pageInfo: complete, nodes: z.array(z.object({ quantity: z.number().int(), fulfillmentLineItem:
      z.object({ id: exchangeIntent.shape.fulfillmentLineItemId, lineItem: z.object({ id: z.string() }) }) })) }) })) }).parse(data.returnableFulfillments);
  const eligible = shipments.nodes.flatMap(f => f.returnableFulfillmentLineItems.nodes)
    .filter(l => l.quantity > 0 && l.fulfillmentLineItem.lineItem.id === lineId);
  if (eligible.length !== 1) return null;
  const { productVariant } = await request(shop, token, catalogQuery, { id: line.variant.id });
  const product = productVariant?.product;
  if (productVariant?.id !== item.variantId || product?.status !== "ACTIVE" || !product.onlineStoreUrl) return null;
  const choices = z.array(z.unknown()).parse(product.variants.nodes).flatMap(raw => {
    const parsed = available.safeParse(raw);
    if (!parsed.success || parsed.data.id === item.variantId || !paid.eq(parsed.data.price)) return [];
    const v = parsed.data;
    const url = image.safeParse(v.media.nodes[0]?.preview?.image?.url);
    return [{ variantId: v.id, title: v.title, image: url.success ? url.data : null, price: v.price }];
  });
  return { orderId, lineId, currency, original: item.variantId, product: z.string().parse(product.title),
    from: z.string().parse(productVariant.title), fulfillmentLineItemId: eligible[0].fulfillmentLineItem.id, choices };
}

export function exchangeInput({ orderId, fulfillmentLineItemId, variantId }: Pick<Exchange, "orderId" | "fulfillmentLineItemId" | "variantId">) {
  return { orderId, returnLineItems: [{ fulfillmentLineItemId, quantity: 1 }], exchangeLineItems: [{ variantId, quantity: 1 }] };
}

// Equal catalogue prices are insufficient. Compare both discounted subtotals and tax.
export async function quoteExchange(shop: string, token: string, options: Awaited<ReturnType<typeof exchangeOptions>>, target: string) {
  if (!options) return null;
  const { choices, ...base } = options;
  const [next] = z.array(choice).length(1).parse(choices.filter(v => v.variantId === target));
  const input = exchangeInput({ ...base, variantId: next.variantId });
  const { returnCalculate: calc } = await request(shop, token, calculate, { input });
  if (calc?.returnShippingFee !== null || calc.returnLineItems?.length !== 1 || calc.exchangeLineItems?.length !== 1) return null;
  const [a] = calc.returnLineItems, [b] = calc.exchangeLineItems;
  if (a.quantity !== 1 || b.quantity !== 1 || a.fulfillmentLineItem?.id !== base.fulfillmentLineItemId ||
      b.variant?.id !== target || a.restockingFee !== null) return null;
  const tax = amount(a.totalTaxSet, base.currency);
  const price = new Prisma.Decimal(next.price);
  if (!amount(a.subtotalSet, base.currency).eq(price) || !amount(b.subtotalSet, base.currency).eq(price) ||
    !amount(b.totalTaxSet, base.currency).eq(tax)) return null;
  return exchangeIntent.parse({ ...base, ...next, tax: tax.toFixed() });
}
