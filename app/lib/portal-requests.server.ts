import { Prisma, type PrismaClient } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import type { PortalOrder } from "./portal-orders.server";
import type { portalIdentity } from "./portal-auth.server";

type Identity = NonNullable<Awaited<ReturnType<typeof portalIdentity>>>;

// Keep Shopify, policy and notification side effects outside the retried transaction.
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
            orderId: { in: orderIds },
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
        const created = [];
        for (const order of orders) {
          const record = await tx.returnRequest.create({
            data: { ...details, ...order, status: "PENDING" },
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
