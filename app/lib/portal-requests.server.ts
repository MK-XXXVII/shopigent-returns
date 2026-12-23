import { Prisma, type PrismaClient } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import type { PortalOrder } from "./portal-orders.server";
import { reviewPolicy } from "./return-policy.server";
import { loadFraudRules, evaluateFraudRules } from "./fraud-rules.server";
import type { portalIdentity } from "./portal-auth.server";

type Identity = NonNullable<Awaited<ReturnType<typeof portalIdentity>>>;

// Only local reads and writes in the retried transaction. Never call Shopify here.
export async function reservePortalReturns(db: PrismaClient, identity: Identity, reason: string, orders: PortalOrder[]) {
  const { shop, email, tokenHash, contactHash } = identity;
  const details = { shop, customerEmail: email, customerName: email.split("@")[0], reason };
  const orderIds = orders.map(({ orderId }) => orderId);
  if (!orders.length || new Set(orderIds).size !== orders.length) throw new Error("Invalid order batch");

  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        const existing = await tx.returnRequest.findFirst({
          where: {
            shop: details.shop,
            orderId: { in: orderIds.flatMap((id) => [id, `gid://shopify/Order/${id}`]) },
            status: { in: ["PENDING", "APPROVED", "SHIPPED", "EXCHANGE"] },
          },
          select: { id: true },
        });
        if (existing) return null;

        // Consume once with the writes. Rollback restores the session on failure.
        const claim = await tx.portalSession.deleteMany({
          where: { tokenHash, shop, contactHash, expiresAt: { gt: new Date() } },
        });
        if (claim.count !== 1) return "expired" as const;
        const submitted = new Date();
        const policies = await tx.policy.findMany({ where: { shop, isActive: true }, orderBy: [{ priority: "asc" }, { id: "asc" }] });
        const merchant = await tx.shop.findUnique({ where: { shop }, select: { config: true } });
        const rules = loadFraudRules((merchant?.config ?? {}) as Record<string, unknown>);
        const recent = await tx.returnRequest.count({ where: {
          shop, customerEmail: email, createdAt: { gte: new Date(+submitted - rules.maxReturnsWindowDays * 86400000) },
        } });
        const created = [];
        for (const order of orders) {
          const { orderId, orderName, items } = order;
          const totalAmount = items.reduce((sum, item) => sum + Number(item.price) * item.quantity, 0);
          const risk = evaluateFraudRules({ totalAmount, customerEmail: email }, rules, recent + orders.length);
          const flags = risk.triggeredRules.map((rule) => rule.rule);
          const review = reviewPolicy(order, submitted, policies, flags.length > 0);
          const record = await tx.returnRequest.create({
            data: { ...details, orderId, orderName, items, status: "PENDING", createdAt: submitted, policyReview: review,
              decisionLogs: { create: { action: "policy_review", actor: "policy", details: { recommendation: review.recommendation, flags } } },
              fraudSignals: { create: risk.triggeredRules.map(({ rule, score }) => ({ signal: rule, score })) },
            },
          });
          created.push({ record, items: order.items });
        }
        return created;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2034" || attempt >= 2) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}
