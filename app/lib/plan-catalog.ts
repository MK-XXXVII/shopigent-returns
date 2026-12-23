// Draft terms only. Shopify hosts plan selection and owns every charge.
export const catalog = {
  free: { tier: "free", cents: 0, limit: 10 },
  growth: { tier: "growth", cents: 2900, limit: 100 },
  pro: { tier: "pro", cents: 7900, limit: 300 },
  legacyGrowth: { tier: "growth", cents: 999, limit: null },
  legacyPro: { tier: "pro", cents: 2900, limit: null },
} as const;
export type PlanKey = keyof typeof catalog;
export type PlanTier = typeof catalog[PlanKey]["tier"];
export const labels = { free: "Free", growth: "Growth", pro: "Pro" };
