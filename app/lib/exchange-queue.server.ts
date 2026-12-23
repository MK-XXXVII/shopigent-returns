import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { exchangeIntent } from "./exchange-quote.server";
import { agentSuggestion, readReview } from "./return-policy.server";
import { catalog } from "./variant-catalog.server";
import { currentPlan } from "./subscription.server";

// Classify before pagination. SQL CASE keeps missing JSON keys and null operations in exactly one group.
function classified(shop: string) {
  return Prisma.sql`
    SELECT r.id, r."createdAt", CASE
      WHEN r.status = 'EXCHANGE' THEN CASE WHEN r.operation = 'exchange_open'
        AND r."operationKey" IS NOT NULL AND r."shopifyReturnId" IS NOT NULL THEN 'processing' ELSE 'attention' END
      WHEN r.status <> 'PENDING' THEN 'history'
      WHEN r.operation IS NOT NULL OR r."operationKey" IS NOT NULL OR r."shopifyReturnId" IS NOT NULL
        OR r."refundId" IS NOT NULL OR r."refundAmount" IS NOT NULL
        OR r."policyReview"->>'flagged' = 'true' OR COALESCE(r."policyReview"->>'restockingFee', '0') <> '0'
        OR r.exchange->>'variantId' IS NULL OR r.exchange->>'original' IS NULL
        OR EXISTS (SELECT 1 FROM "FraudSignal" f WHERE f."returnId" = r.id)
        THEN 'attention' ELSE 'requests' END AS bucket
    FROM "ReturnRequest" r WHERE r.shop = ${shop} AND r.exchange IS NOT NULL AND r.exchange <> 'null'::jsonb`;
}
const groups = ["attention", "requests", "processing", "history"] as const;
const size = 10;
const fields = { id: true, orderName: true, orderId: true, exchange: true, aiDecision: true, policyReview: true,
  status: true, operation: true, operationKey: true, shopifyReturnId: true, refundId: true, refundAmount: true,
  updatedAt: true, createdAt: true, _count: { select: { fraudSignals: true } } } satisfies Prisma.ReturnRequestSelect;

function exchangePage(db: PrismaClient, shop: string, params: URLSearchParams) {
  const selected = params.get("case");
  const focus = selected ? "all" : z.enum(groups).safeParse(params.get("focus")).data ?? "all";
  const requested = Number(z.string().regex(/^[1-9]\d{0,8}$/).safeParse(params.get("page")).data ?? 1);
  return db.$transaction(async tx => {
    const source = classified(shop);
    const totals = await tx.$queryRaw<{ bucket: typeof groups[number]; total: number }[]>`
      SELECT bucket, count(*)::int AS total FROM (${source}) cases GROUP BY bucket`;
    const counts = { attention: 0, requests: 0, processing: 0, history: 0, all: 0 };
    for (const { bucket, total } of totals) {
      counts[bucket] = total;
      counts.all += total;
    }
    const pages = selected ? 1 : Math.max(1, Math.ceil(counts[focus] / size));
    const page = Math.min(requested, pages);
    const ids = selected ? [{ id: selected }] : await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM (${source}) cases WHERE ${focus} = 'all' OR bucket = ${focus}
      ORDER BY CASE bucket WHEN 'attention' THEN 1 WHEN 'requests' THEN 2 WHEN 'processing' THEN 3 ELSE 4 END,
        CASE WHEN bucket = 'history' THEN "createdAt" END DESC, "createdAt", id
      LIMIT ${size} OFFSET ${(page - 1) * size}`;
    const found = await tx.returnRequest.findMany({ where: { shop, exchange: { not: Prisma.AnyNull },
      id: { in: ids.map(row => row.id) } }, select: fields });
    const byId = new Map(found.map(row => [row.id, row]));
    const records = ids.flatMap(({ id }) => byId.get(id) ?? []);
    return { records, counts, focus, page, pages, single: !!selected } as const;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function exchangeQueue(db: PrismaClient, shop: string, access: string | undefined, params: URLSearchParams) {
  const { records, ...page } = await exchangePage(db, shop, params);
  const requests = records.map(r => {
    const choice = exchangeIntent.safeParse(r.exchange).data;
    const review = readReview(r.policyReview);
    const flagged = r._count.fraudSignals > 0 || !!review?.flagged;
    const canPreview = !!choice && r.status === "PENDING" && r.operation === null && r.operationKey === null &&
      r.shopifyReturnId === null && r.refundId === null && r.refundAmount === null && !review?.restockingFee;
    const canVerify = !!choice && !!r.shopifyReturnId && !!r.operationKey &&
      ((r.operation === "exchange_open" && r.status === "EXCHANGE") || (r.operation === "exchange_complete" && r.status === "CLOSED"));
    const number = /^(?:gid:\/\/shopify\/Order\/)?([1-9]\d*)$/.exec(r.orderId)?.[1];
    return { id: r.id, orderName: r.orderName, status: r.status, operation: r.operation, createdAt: r.createdAt.toISOString(),
      revision: r.updatedAt.toISOString(), flagged, canPreview, canVerify, choice, fee: !!review?.restockingFee,
      review: review?.explanation, advice: canPreview ? agentSuggestion.safeParse(r.aiDecision).data?.reason : undefined,
      orderUrl: number ? `https://admin.shopify.com/store/${shop.split(".")[0]}/orders/${number}` : null };
  });
  // Enrich only visible rows. Names and the requested replacement remain the submission snapshot.
  const ids = [...new Set(requests.flatMap(r => r.choice ? [r.choice.original] : []))];
  const [products, plan] = await Promise.all([
    access && ids.length ? catalog(shop, access, ids) : null,
    requests.some(r => r.canPreview) ? currentPlan(shop, access) : null,
  ]);
  const rows = requests.map(({ choice, ...row }) => ({ ...row, details: choice ? {
    product: choice.product, from: choice.from, to: choice.title, image: choice.image,
    originalImage: products?.get(choice.original)?.image ?? null, price: choice.price, currency: choice.currency, tax: choice.tax,
  } : null }));
  return { ...page, rows, advisor: plan?.tier === "growth" || plan?.tier === "pro" };
}
