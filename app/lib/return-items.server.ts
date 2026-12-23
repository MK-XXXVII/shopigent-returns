import { Prisma } from "@prisma/client";
import { z } from "zod";
import { readReview } from "./return-policy.server";

export const currency = z.string().regex(/^[A-Z]{3}$/);
export const price = z.string().regex(/^\d{1,11}(?:\.\d{1,3})?$/);
const lines = z.array(z.object({ id: z.string().regex(/^[1-9]\d{0,19}$/), price,
  quantity: z.number().int().positive().max(2147483647) })).min(1).max(100);

// A submission subtotal is not a payout. Withhold it if the saved lines disagree.
export function itemValue(items: unknown, review: unknown) {
  const saved = readReview(review);
  const parsed = lines.safeParse(items);
  if (!parsed.success || !saved || !currency.safeParse(saved.currency).success || !price.safeParse(saved.amount).success) return null;
  if (new Set(parsed.data.map(line => line.id)).size !== parsed.data.length) return null;
  const sum = parsed.data.reduce((n, line) => n.plus(new Prisma.Decimal(line.price).times(line.quantity)), new Prisma.Decimal(0));
  return sum.eq(saved.amount) ? `${saved.currency} ${sum.toFixed(Math.max(2, sum.decimalPlaces()))}` : null;
}
