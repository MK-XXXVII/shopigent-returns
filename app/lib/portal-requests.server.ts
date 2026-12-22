import { Prisma, type PrismaClient } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import type { PortalOrder } from "./portal-orders.server";

type Details = { shop: string; customerEmail: string; customerName: string; reason: string };

// Keep Shopify, policy and notification side effects outside the retried transaction.
export async function reservePortalReturns(db: PrismaClient, details: Details, orders: PortalOrder[]) {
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
