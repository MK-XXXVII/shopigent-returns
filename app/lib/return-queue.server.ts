import { Prisma, ReturnStatus, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { currentPlan } from "./subscription.server";
import { catalog } from "./variant-catalog.server";
import { reasons } from "./portal-orders.server";
import { readReview } from "./return-policy.server";
import { refundLabel, refundStates } from "./refund-status";

const size = 10;
const filters = {
  all: {},
  ready: { status: "PENDING", operation: null, operationKey: null, shopifyReturnId: null, refundId: null, refundAmount: null },
  risk: { OR: [{ fraudSignals: { some: {} } }, { policyReview: { path: ["flagged"], equals: true } }] },
  exchange: { OR: [{ exchange: { not: Prisma.AnyNull } }, { status: "EXCHANGE" }] },
  payment: { operation: { in: refundStates }, refundId: null, refundAmount: null },
} satisfies Record<string, Prisma.ReturnRequestWhereInput>;
const focusKey = z.enum(["all", "ready", "risk", "payment", "exchange"]);
const flagged = z.object({ flagged: z.literal(true) });
const currency = z.string().regex(/^[A-Z]{3}$/);
const reason = z.enum(reasons);
const variant = z.object({ variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/) });
const price = z.string().regex(/^\d{1,11}(?:\.\d{1,3})?$/);
const lines = z.array(z.object({ id: z.string().regex(/^[1-9]\d{0,19}$/), price,
  quantity: z.number().int().positive().max(2147483647) })).min(1).max(100);

// A submission subtotal is not a payout. Withhold it if the saved lines disagree.
function itemValue(items: unknown, review: unknown) {
  const saved = readReview(review);
  const parsed = lines.safeParse(items);
  if (!parsed.success || !saved || !currency.safeParse(saved.currency).success || !price.safeParse(saved.amount).success) return null;
  if (new Set(parsed.data.map(line => line.id)).size !== parsed.data.length) return null;
  const sum = parsed.data.reduce((n, line) => n.plus(new Prisma.Decimal(line.price).times(line.quantity)), new Prisma.Decimal(0));
  return sum.eq(saved.amount) ? `${saved.currency} ${sum.toFixed(Math.max(2, sum.decimalPlaces()))}` : null;
}

type Filters = Pick<URLSearchParams | FormData, "get">;

export async function returnQueue(db: PrismaClient, shop: string, access: string | undefined, input: Filters, query = "") {
  const status = z.nativeEnum(ReturnStatus).safeParse(input.get("status")).data;
  const requested = z.string().regex(/^[1-9]\d{0,8}$/).safeParse(input.get("page")).data;
  const focus = focusKey.safeParse(input.get("focus")).data ?? "all";
  const where: Prisma.ReturnRequestWhereInput = { shop, status };
  const sort = input.get("sort") === "oldest" ? "oldest" : "newest";
  if (query) {
    // Prisma contains uses ILIKE. Search for literal characters, not patterns.
    const literal = { contains: query.replace(/[\\%_]/g, "\\$&"), mode: Prisma.QueryMode.insensitive };
    where.OR = [{ orderName: literal }, { customerName: literal }];
    // Short order numbers should not match unrelated UUID fragments.
    if (query.length >= 8) where.OR.push({ id: { startsWith: literal.contains, mode: literal.mode } });
  }
  // Count and read from one snapshot. The ID breaks ties on identical timestamps.
  const result = await db.$transaction(async tx => {
    const match = (key: keyof typeof filters) => ({ AND: [where, filters[key]] });
    const count = (key: keyof typeof filters) => tx.returnRequest.count({ where: match(key) });
    const counts = { all: await count("all"), ready: await count("ready"), risk: await count("risk"),
      payment: await count("payment"), exchange: await count("exchange") };
    const total = counts[focus];
    const pages = Math.max(1, Math.ceil(total / size));
    const page = Math.min(pages, Number(requested ?? 1));
    const records = await tx.returnRequest.findMany({ where: match(focus), skip: (page - 1) * size, take: size,
      orderBy: [{ createdAt: sort === "oldest" ? "asc" : "desc" }, { id: "asc" }], select: {
        id: true, orderName: true, status: true, reason: true, items: true, createdAt: true, updatedAt: true, decidedBy: true,
        operation: true, operationKey: true, shopifyReturnId: true, exchange: true, policyReview: true,
        refundId: true, refundAmount: true, refundCurrency: true, _count: { select: { fraudSignals: true } },
      } });
    const rows = records.map(row => {
      const unpaid = row.refundId === null && row.refundAmount === null;
      const ready = row.status === "PENDING" && row.operation === null && row.operationKey === null && row.shopifyReturnId === null && unpaid;
      const refunded = row.refundAmount && currency.safeParse(row.refundCurrency).success
        ? `${row.refundCurrency} ${row.refundAmount.toFixed(2)}` : null;
      const amount = row.status === "REFUNDED" ? refunded : itemValue(row.items, row.policyReview);
      const items = Array.isArray(row.items) ? row.items : [];
      return { id: row.id, orderName: row.orderName, status: row.status, ready, amount,
        variantId: variant.safeParse(items[0]).data?.variantId, more: Math.max(0, items.length - 1),
        reason: reason.safeParse(row.reason).data ?? null,
        auto: row.status === "APPROVED" && row.decidedBy === "auto",
        flagged: row._count.fraudSignals > 0 || flagged.safeParse(row.policyReview).success,
        exchange: row.exchange !== null || row.status === "EXCHANGE", payment: unpaid ? refundLabel(row.operation) : null,
        createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
    });
    return { shop, sort, status: status ?? "all", focus, counts, rows, total, page, pages };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  // Network calls happen after the transaction and only for this page.
  const ids = [...new Set(result.rows.flatMap(row => row.variantId ? [row.variantId] : []))];
  const [products, plan] = await Promise.all([
    access && ids.length ? catalog(shop, access, ids) : null,
    result.rows.some(row => row.ready) ? currentPlan(shop, access) : null,
  ]);
  const advisor = plan?.tier === "growth" || plan?.tier === "pro";
  const rows = result.rows.map(({ variantId, ...row }) => {
    const product = variantId ? products?.get(variantId) : null;
    return { ...row, title: product?.title ?? (variantId ? `Variant ${variantId.split("/").pop()}` : "Item details unavailable"),
      image: product?.image ?? null };
  });
  return { ...result, rows, advisor };
}

export type QueueData = Awaited<ReturnType<typeof returnQueue>>;
