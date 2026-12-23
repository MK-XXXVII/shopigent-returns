import { z } from "zod";
import type { PrismaClient } from "@prisma/client";

const sample = z.object({
  items: z.array(z.object({ quantity: z.literal(1), variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d*$/),
    price: z.string().regex(/^\d{1,11}(?:\.\d{1,3})?$/) })).length(1),
  operation: z.enum(["confirmed", "exchange_complete"]),
});
type Item = { price: string; variantId: string };

// Local k-NN classifier. Currency and reason are matched in the query, price is a distance, not a payment.
export function rank(item: Item, history: unknown[]) {
  const price = Number(item.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const closest = history.flatMap(raw => {
    const parsed = sample.safeParse(raw);
    if (!parsed.success) return [];
    const [line] = parsed.data.items;
    const relative = Math.abs(Number(line.price) - price) / price;
    if (relative > 0.25) return [];
    const same = line.variantId === item.variantId;
    return [{ same, distance: relative + (same ? 0 : 1), exchange: parsed.data.operation === "exchange_complete" }];
  }).sort((a, b) => a.distance - b.distance).slice(0, 7);
  const sampleSize = closest.length;
  if (sampleSize < 5) return null;
  const exchanges = closest.filter(n => n.exchange).length;
  if (exchanges * 2 === sampleSize) return null;
  return { sample: sampleSize, exchanges, sameVariant: closest.filter(n => n.same).length,
    preference: exchanges * 2 > sampleSize ? "exchange" as const : "return" as const };
}

// No cross-shop training pool, names, email, notes or free-form reasons. Ignore open and unverified outcomes.
export async function neighbors(db: PrismaClient, shop: string, reason: string, currency: string, item: Item, now: Date) {
  const history = await db.returnRequest.findMany({
    where: { shop, reason, createdAt: { gte: new Date(+now - 180 * 86400000), lte: now },
      OR: [
        { status: "REFUNDED", operation: "confirmed", refundId: { not: null }, refundAmount: { gt: 0 }, refundCurrency: currency },
        { status: "CLOSED", operation: "exchange_complete", shopifyReturnId: { not: null }, exchangedValue: { gt: 0 }, exchangedCurrency: currency },
      ] },
    select: { items: true, operation: true }, take: 100, orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  return rank(item, history);
}



// A slow or unavailable classifier must not block rule-based guidance.
export async function optionalHistory(work: ReturnType<typeof neighbors>, ms = 750) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}
