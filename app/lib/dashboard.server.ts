import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { catalog } from "./variant-catalog.server";
import { retainedByCurrency } from "./exchange.server";
import { refundQueue } from "./refund-recovery.server";
import { refundTotals } from "./refund.server";
import { currentPlan } from "./subscription.server";
import { usageFor } from "./usage.server";
import { readSetup } from "./onboarding.server";

const summary = { id: true, orderName: true, createdAt: true, updatedAt: true, status: true, items: true } as const;
const product = z.object({ variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/) });
function variant(items: Prisma.JsonValue) {
  return Array.isArray(items) ? product.safeParse(items[0]).data?.variantId : undefined;
}

// The next review must not disappear behind ten newer, already settled cases.
export async function dashboard(db: PrismaClient, shop: string, access: string | undefined, page: string | null) {
  const now = new Date();
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6);
  const [plan, queue, retained, totalRefunded, totals, approvedToday, setup, recent, next, weekly, exchangeChecks] = await Promise.all([
    currentPlan(shop, access), refundQueue(db, shop, page), retainedByCurrency(db, shop), refundTotals(db, shop),
    db.returnRequest.groupBy({ by: ["status"], where: { shop }, _count: true }),
    db.returnRequest.count({ where: { shop, status: "APPROVED", decidedAt: { gte: new Date(+now - 86400000), lte: now } } }),
    readSetup(db, shop),
    db.returnRequest.findMany({ where: { shop }, select: summary, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 10 }),
    db.returnRequest.findFirst({ where: { shop, status: "PENDING", operation: null, operationKey: null,
      shopifyReturnId: null, refundId: null, refundAmount: null }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { ...summary, exchange: true, _count: { select: { fraudSignals: true } } } }),
    db.returnRequest.findMany({ where: { shop, createdAt: { gte: new Date(start), lte: now } }, select: { createdAt: true } }),
    db.returnRequest.count({ where: { shop, status: "PENDING", exchange: { not: Prisma.AnyNull } } }),
  ]);
  const days = new Map<string, number>();
  for (let i = 0; i < 7; i++) days.set(new Date(start + i * 86400000).toISOString().slice(0, 10), 0);
  for (const { createdAt } of weekly) {
    const date = createdAt.toISOString().slice(0, 10);
    days.set(date, (days.get(date) ?? 0) + 1);
  }
  // One bounded catalog read. Never forward raw line items, customer details or notes.
  const ids = new Set<string>();
  for (const row of next ? [next, ...recent] : recent) {
    const id = variant(row.items);
    if (id) ids.add(id);
  }
  const [usage, products] = await Promise.all([
    usageFor(db, shop, plan), access ? catalog(shop, access, [...ids]) : null,
  ]);
  function describe(row: typeof recent[number]) {
    const id = variant(row.items);
    const info = id && products ? products.get(id) : null;
    return { id: row.id, orderName: row.orderName, status: row.status, createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(), title: info?.title ?? (id ? `Variant ${id.split("/").pop()}` : "Item details unavailable"),
      image: info?.image ?? null, more: Array.isArray(row.items) ? Math.max(0, row.items.length - 1) : 0 };
  }
  return {
    stats: { totalReturns: totals.reduce((sum, group) => sum + group._count, 0),
      pendingReturns: totals.find(g => g.status === "PENDING")?._count ?? 0,
      openExchanges: totals.find(g => g.status === "EXCHANGE")?._count ?? 0, approvedToday, totalRefunded, exchangeChecks },
    nextCase: next ? { ...describe(next), flagged: next._count.fraudSignals > 0, exchange: next.exchange !== null } : null,
    recentReturns: recent.map(describe), trend: [...days].map(([date, count]) => ({ date, count })),
    tier: plan.tier, unverified: plan.state === "unverified", usage, queue, setup, activePolicies: setup.active,
    retained: retained.flatMap(r => r.currency && r.value ? [{ currency: r.currency, value: r.value, count: r.count }] : []),
  };
}
export type DashboardData = Awaited<ReturnType<typeof dashboard>>;
