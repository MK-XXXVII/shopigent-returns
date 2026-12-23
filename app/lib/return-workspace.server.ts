import { Prisma, type ReturnRequest } from "@prisma/client";
import { z } from "zod";
import { refundLabel } from "./refund-status";
import { catalog } from "./variant-catalog.server";
import { currency, itemValue, price } from "./return-items.server";
import { readReview } from "./return-policy.server";

const line = z.object({
  variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/).catch(""),
  title: z.string().trim().min(1).max(512).catch(""), sku: z.string().trim().max(255).catch(""),
  quantity: z.number().int().positive().max(2147483647).nullable().catch(null), price: price.nullable().catch(null),
});
function money(amount: Prisma.Decimal | null, code: string | null) {
  if (!amount || amount.isNegative() || !currency.safeParse(code).success) return null;
  return `${code} ${amount.toFixed(Math.max(2, amount.decimalPlaces()))}`;
}

type Source = Pick<ReturnRequest, "shop" | "status" | "items" | "policyReview" | "refundCurrency" | "refundAmount" |
  "operation" | "exchangedValue" | "exchangedCurrency">;
export async function workspaceItems(row: Source, access?: string) {
  const review = readReview(row.policyReview);
  const itemTotal = itemValue(row.items, row.policyReview);
  const lines = Array.isArray(row.items) ? row.items.map(raw => line.safeParse(raw).data) : [];
  // One bounded catalog read. Never merge separate order lines for the same variant.
  const ids = [...new Set(lines.flatMap(item => item?.variantId ? [item.variantId] : []))].slice(0, 100);
  const products = access && ids.length ? await catalog(row.shop, access, ids) : null;
  const items = lines.map(item => {
    const product = item && products?.get(item.variantId);
    const unit = itemTotal && item?.price && review ? money(new Prisma.Decimal(item.price), review.currency) : null;
    return { title: product?.title || item?.title || "Item details unavailable", image: product?.image ?? null,
      quantity: item?.quantity ?? null, unit, sku: item?.sku || null };
  });
  const refund = row.status === "REFUNDED" ? money(row.refundAmount, row.refundCurrency) : null;
  const exchangeValue = row.status === "CLOSED" && row.operation === "exchange_complete" && row.exchangedValue?.gt(0)
    ? money(row.exchangedValue, row.exchangedCurrency) : null;
  return { items, itemValue: itemTotal, refund, exchangeValue };
}

type State = Pick<ReturnRequest, "status" | "operation" | "operationKey" | "refundId" | "refundAmount" | "policyReview">;
// Presentation only. Mutations still re-read and validate the merchant's exact case.
type Mode = "exchange" | "closed" | "locked" | "verify" | "stale" | "fee" | "refund" | "review";
export function workspaceMode(row: State, stale: boolean): Mode {
  const payable = row.status === "APPROVED" || row.status === "SHIPPED";
  if (row.status === "EXCHANGE") return "exchange";
  if (!payable && row.status !== "PENDING") return "closed";
  if (row.refundId !== null || row.refundAmount !== null) return "locked";
  if (payable && row.operationKey && refundLabel(row.operation)) return "verify";
  if (row.operation !== null || row.operationKey !== null) return "locked";
  if (stale) return "stale";
  if (payable && readReview(row.policyReview)?.restockingFee) return "fee";
  return payable ? "refund" : "review";
}
