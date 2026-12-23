import { z } from "zod";
import { catalog, type PlanKey, type PlanTier } from "./plan-catalog";

export type Handles = Partial<Record<PlanKey, string>>;
export type Plan = {
  tier: PlanTier; state: "free" | "trial" | "active" | "unverified";
  start: string; end: string; limit: number | null; cents: number;
  next: PlanTier | null; cancelling: boolean; trialEnd: string | null;
};

export function baseline(now: Date, state: "unverified" | "free" = "unverified"): Plan {
  const month = (delta: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + delta, 1)).toISOString();
  return { ...catalog.free, state, start: month(0), end: month(1), next: null, cancelling: false, trialEnd: null };
}

const date = z.string().datetime({ offset: true });
const item = z.object({ handle: z.string().min(1) });
const subscription = z.object({
  shop: z.object({ id: z.string(), myshopifyDomain: z.string() }),
  billingPeriod: z.literal("EVERY_30_DAYS"), cancelAtEndOfCycle: z.boolean(), trialEndsAt: date.nullable(),
  currentBillingCycle: z.object({ startTime: date, endTime: date }).nullable(),
  items: z.array(item.extend({ price: z.object({ __typename: z.literal("FlatRatePrice"), active: z.literal(true),
    amount: z.string().regex(/^\d{1,6}(?:\.\d{1,2})?$/), currency: z.literal("USD") }) })).length(1),
  pendingUpdate: z.object({ items: z.array(item) }).nullable(),
});

// A webhook or checkout redirect never establishes a paid right. Match the current contract only.
export function resolvePlan(raw: unknown, shop: { id: string; myshopifyDomain: string }, handles: Handles, now: Date): Plan {
  if (raw === null) return baseline(now, "free");
  const fallback = baseline(now);
  const result = subscription.safeParse(raw);
  if (!result.success) return fallback;
  const sub = result.data;
  if (sub.shop.id !== shop.id || sub.shop.myshopifyDomain !== shop.myshopifyDomain) return fallback;
  const match = (handle: string) => {
    const keys = (Object.keys(catalog) as PlanKey[]).filter(key => handles[key] === handle);
    return keys.length === 1 ? catalog[keys[0]] : null;
  };
  const current = match(sub.items[0].handle);
  const [whole, fraction = ""] = sub.items[0].price.amount.split(".");
  if (!current || current.cents !== Number(whole) * 100 + Number(fraction.padEnd(2, "0"))) return fallback;
  const pending = sub.pendingUpdate?.items;
  const next = pending?.length === 1 ? match(pending[0].handle)?.tier ?? null : null;
  const common = { ...fallback, ...current, next, cancelling: sub.cancelAtEndOfCycle };
  const cycle = sub.currentBillingCycle;
  // Trials have no billing cycle. Count this UTC month only up to the trial boundary.
  if (!cycle && sub.trialEndsAt && Date.parse(sub.trialEndsAt) > +now) {
    const end = new Date(Math.min(Date.parse(fallback.end), Date.parse(sub.trialEndsAt))).toISOString();
    return { ...common, state: "trial", end, trialEnd: sub.trialEndsAt };
  }
  if (!cycle || sub.trialEndsAt || Date.parse(cycle.startTime) > +now || Date.parse(cycle.endTime) <= +now) return fallback;
  return { ...common, state: "active", start: cycle.startTime, end: cycle.endTime };
}

// Unknown tools require an explicit policy before exposure.
export function isToolAllowed(name: string, tier: PlanTier) {
  switch (name) {
    case "list_returns": case "list_policies": case "analyze_return":
    case "check_fraud": case "get_policy_recommendation": return true;
    case "suggest_resolution": return tier === "growth" || tier === "pro";
    case "prevention_signals": return tier === "pro";
    default: return false;
  }
}
