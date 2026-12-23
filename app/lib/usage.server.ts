import type { Prisma } from "@prisma/client";
import type { Plan } from "./plans.server";

export async function usageFor(db: Prisma.TransactionClient, shop: string, plan: Plan) {
  const result = await db.portalUsage.aggregate({
    where: { shop, submittedAt: { gte: new Date(plan.start), lt: new Date(plan.end) } }, _sum: { units: true },
  });
  const used = result._sum.units ?? 0;
  const remaining = plan.limit === null ? null : Math.max(0, plan.limit - used);
  return { used, remaining, warning: plan.limit !== null && used >= plan.limit * 0.8 };
}
