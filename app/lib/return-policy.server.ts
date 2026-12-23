import { Prisma } from "@prisma/client";
import { z } from "zod";

const condition = z.discriminatedUnion("field", [
  z.object({ field: z.literal("maxDays"), operator: z.literal("lte"), value: z.number().int().min(0).max(3650) }),
  z.object({ field: z.literal("maxAmount"), operator: z.literal("lte"), value: z.number().finite().nonnegative() }),
  z.object({ field: z.literal("autoApprove"), operator: z.literal("eq"), value: z.boolean() }),
  z.object({ field: z.literal("restockingFee"), operator: z.literal("eq"), value: z.number().min(0).max(100) }),
  z.object({ field: z.literal("requiresReturnLabel"), operator: z.literal("eq"), value: z.boolean() }),
]);
export const agentSuggestion = z.object({
  recommendation: z.enum(["approve", "review", "deny", "exchange"]), reason: z.string().trim().min(1).max(500),
});
const snapshot = z.object({
  recommendation: z.enum(["approve", "review"]), explanation: z.string(), policy: z.string().nullable(),
  currency: z.string().nullable(), amount: z.string(), orderedAt: z.string().nullable(),
  deadline: z.string().nullable(), restockingFee: z.number().nullable(), flagged: z.boolean(),
});
export function readReview(raw: unknown) {
  const parsed = snapshot.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

type Source = { orderedAt?: string; fulfilled: boolean; currency: string | null; items: { price: string; quantity: number }[] };
// One snapshot at submission: delays in the review queue must not shorten a customer's window.
export function reviewPolicy(order: Source, submitted: Date, policies: { name: string; conditions: unknown }[], flagged: boolean) {
  const subtotal = order.items.reduce((n, item) => n.plus(new Prisma.Decimal(item.price).times(item.quantity)), new Prisma.Decimal(0));
  const date = z.string().datetime({ offset: true }).safeParse(order.orderedAt);
  const orderedAt = date.success ? date.data : null;
  const base = { orderedAt, amount: subtotal.toFixed(), currency: order.currency, flagged };
  const manual = (explanation: string) => ({ ...base, recommendation: "review" as const, policy: null, explanation, deadline: null, restockingFee: null });
  if (!orderedAt || Date.parse(orderedAt) > submitted.getTime() || !order.currency || !order.fulfilled) {
    return manual("Verify the order date, currency and fulfillment in Shopify.");
  }
  for (const policy of policies) {
    const parsed = z.array(condition).safeParse(policy.conditions);
    if (!parsed.success || new Set(parsed.data.map((c) => c.field)).size !== parsed.data.length) return manual("Check the policy settings.");
    const get = (field: string) => parsed.data.find((c) => c.field === field)?.value;
    const days = get("maxDays"), limit = get("maxAmount");
    if (typeof days !== "number" || typeof limit !== "number") return manual("Policy limits are missing.");
    const deadline = new Date(Date.parse(orderedAt) + days * 86_400_000);
    if (submitted > deadline || subtotal.gt(limit)) continue;
    const restockingFee = Number(get("restockingFee") ?? 0);
    const eligible = !flagged && !restockingFee && get("autoApprove") === true;
    return { ...base, policy: policy.name, deadline: deadline.toISOString(), restockingFee,
      recommendation: eligible ? "approve" as const : "review" as const,
      explanation: `Within ${days} days of purchase and the ${order.currency} ${limit} item limit.` +
        (flagged ? " Check risk flags." : "") + (restockingFee ? " Review the restocking fee in Shopify." : ""),
    };
  }
  return manual("No active policy matched the order date and item total. Check exceptions before deciding.");
}
