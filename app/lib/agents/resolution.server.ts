import type { PrismaClient, ReturnRequest } from "@prisma/client";
import { exchangeIntent, exchangeOptions, quoteExchange } from "../exchange-quote.server";
import { readReview, resolutionGate, reviewPolicy } from "../return-policy.server";
import { currentPlan } from "../subscription.server";
import { neighbors, optionalHistory } from "./neighbors.server";

export type Advice = {
  advisoryOnly: true;
  revision: string;
  kind: "review" | "offer" | "exchange" | "return";
  why: string;
  value: string | null;
  history: Awaited<ReturnType<typeof neighbors>>;
};

// Only the authenticated route supplies the case. No mutation, confirmation token or model-generated instructions.
export async function resolveCase(db: PrismaClient, row: ReturnRequest, access: string): Promise<Advice | null> {
  const { shop, id, updatedAt } = row;
  const plan = await currentPlan(shop, access);
  if (plan.tier !== "growth" && plan.tier !== "pro") return null;
  const review = (why: string): Advice => ({ advisoryOnly: true, revision: updatedAt.toISOString(),
    kind: "review", why, value: null, history: null });
  const flags = await db.fraudSignal.count({ where: { returnId: id, return: { shop } } });
  const gate = resolutionGate(row, flags > 0);
  if (gate.kind === "review") return review(gate.why);
  const snapshot = readReview(row.policyReview);
  const policies = await db.policy.findMany({ where: { shop, isActive: true }, orderBy: [{ priority: "asc" }, { id: "asc" }],
    select: { name: true, conditions: true } });
  // Replay today's rules against the original submission time, not time spent in the queue.
  const replay = reviewPolicy({ items: gate.lines, orderedAt: snapshot?.orderedAt ?? undefined,
    currency: gate.currency, fulfilled: true }, row.createdAt, policies, false);
  if (replay.recommendation !== "approve" || replay.policy !== snapshot?.policy || replay.deadline !== snapshot.deadline) {
    return review("Current rules differ from the submission. Check both policies before deciding.");
  }
  const result = async (kind: Advice["kind"], why: string, history: Advice["history"] = null): Promise<Advice> => {
    const current = await db.returnRequest.findFirst({ where: { id, shop, updatedAt, status: "PENDING", operationKey: null,
      fraudSignals: { none: {} } }, select: { id: true } });
    if (!current) return review("This case changed. Refresh and review it again.");
    return { ...review(why), kind, value: gate.value, history };
  };
  if (row.exchange === null && (!(gate.reason === "wrong_size" || gate.reason === "color_style") ||
    gate.lines.length !== 1 || gate.lines[0].quantity !== 1)) {
    return result("return", "The request meets the policy. Review the return first. Preview any refund separately in Shopify.");
  }
  const uncertain = () => review("The replacement or its cost could not be verified. Check stock, tax and fees in Shopify.");
  const saved = exchangeIntent.safeParse(row.exchange);
  if (row.exchange !== null && !saved.success) return uncertain();
  try {
    const options = await exchangeOptions(shop, access, row.orderId, gate.lines, gate.currency);
    const target = saved.data?.variantId ?? options?.choices[0]?.variantId;
    if (!target || !options?.choices.some(choice => choice.variantId === target)) return uncertain();
    const quote = await quoteExchange(shop, access, options, target);
    if (!quote || (saved.success && JSON.stringify(quote) !== JSON.stringify(saved.data))) return uncertain();
  } catch { return uncertain(); }
  // Explicit choices outrank any historical majority. Never convert a return on the customer's behalf.
  if (saved.success) return result("exchange", "The requested replacement matches the latest Shopify quote. Review it in Exchanges. Stock is not reserved.");
  const history = await optionalHistory(neighbors(db, shop, gate.reason, gate.currency, gate.lines[0], new Date()));
  if (history?.preference === "return") {
    return result("return", "Similar cases usually ended in a refund. Keep the requested return first. Preview the actual refund separately.", history);
  }
  return result("offer", "Shopify showed an equal-value option. Ask first and keep the original return available. Stock is not reserved.", history);
}
