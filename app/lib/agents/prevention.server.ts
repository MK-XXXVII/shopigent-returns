import { Prisma, type PrismaClient } from "@prisma/client";
import { salesCohort, type Requested } from "./sales-cohort.server";
import { request } from "../refund.server";
import { z } from "zod";
import { reasons } from "../portal-orders.server";

const windowMs = 30 * 86400000;
const id = z.string().regex(/^[1-9]\d{0,19}$/);
const line = z.object({ id, variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/),
  quantity: z.number().int().positive().max(2147483647), price: z.string().regex(/^\d{1,11}(?:\.\d{1,3})?$/) });
const lines = z.array(line).min(1).max(100).refine(items => new Set(items.map(i => i.id)).size === items.length);
const money = z.object({ currency: z.string().regex(/^[A-Z]{3}$/) });
const category = z.enum(reasons);
type Reason = typeof reasons[number];
const hints: Record<Reason, [string, string | null]> = {
  wrong_size: ["Sizing", "Compare a sample with the size guide and check the measurements shown for this variant."],
  defective: ["Defect reported", "Inspect a recent batch and the protective packaging before changing the listing."],
  wrong_item: ["Wrong item", "Check the barcode against the pick location and the variant label."],
  not_as_described: ["Not as described", "Compare the product description and photos with a physical sample."],
  color_style: ["Colour or style", "Check that the swatch and variant photos match the item in daylight."],
  duplicate: ["Duplicate", "Review the order confirmation flow for unclear feedback after checkout."],
  changed_mind: ["Changed mind", null], other: ["Other", null],
};
type Source = { createdAt: Date; reason: string | null; orderId: string; items: unknown; policyReview: unknown };
function bucket() {
  return { requests: 0, previous: 0, units: 0, unpriced: 0, values: new Map<string, Prisma.Decimal>(),
    reasons: new Map<Reason, { current: number; previous: number; orders: Set<string> }>() };
}
function record(group: ReturnType<typeof bucket>, reason: Reason, current: boolean, order: string) {
  const cell = group.reasons.get(reason) ?? { current: 0, previous: 0, orders: new Set<string>() };
  if (current) { group.requests++; cell.current++; cell.orders.add(order); }
  else { group.previous++; cell.previous++; }
  group.reasons.set(reason, cell);
}
function ranked(group: ReturnType<typeof bucket>) {
  return [...group.reasons].filter(([, counts]) => counts.current > 0)
    .sort(([a, x], [b, y]) => y.current - x.current || a.localeCompare(b));
}
function trends(group: ReturnType<typeof bucket>) {
  return ranked(group).map(([key, { current, previous }]) => ({ label: hints[key][0], current, previous }));
}

// Count requests separately from units. A reason belongs to a request, not each line.
export function summarize(rows: Source[], now: Date) {
  const groups = new Map<string, ReturnType<typeof bucket>>();
  const overall = bucket();
  const requested: Requested[] = [];
  let skipped = 0;
  for (const row of rows) {
    const age = +now - +row.createdAt;
    if (!(age > 0 && age <= 2 * windowMs)) continue;
    const items = lines.safeParse(row.items);
    if (!items.success || !id.safeParse(row.orderId).success) { skipped++; continue; }
    const current = age <= windowMs;
    const reason = category.safeParse(row.reason).data ?? "other";
    record(overall, reason, current, row.orderId);
    const currency = money.safeParse(row.policyReview).data?.currency;
    const seen = new Set<string>();
    for (const item of items.data) {
      const key = item.variantId;
      const group = groups.get(key) ?? bucket();
      groups.set(key, group);
      if (!seen.has(key)) record(group, reason, current, row.orderId);
      seen.add(key);
      if (!current) continue;
      requested.push({ submitted: +row.createdAt, order: row.orderId, line: item.id, variant: key, quantity: item.quantity });
      group.units += item.quantity;
      if (!currency) { group.unpriced += item.quantity; continue; }
      const value = new Prisma.Decimal(item.price).times(item.quantity);
      group.values.set(currency, value.plus(group.values.get(currency) ?? 0));
    }
  }
  const rankedGroups = [...groups].filter(([, g]) => g.requests > 0).map(([variant, g]) => {
    const [[key, top], next] = ranked(g);
    const action = top.orders.size >= 5 && top.current > (next?.[1].current ?? 0) ? hints[key][1] : null;
    return { variant, requests: g.requests, previous: g.previous, units: g.units, unpriced: g.unpriced,
      values: [...g.values].sort(([a], [b]) => a.localeCompare(b)).map(([code, total]) => `${code} ${total.toFixed(Math.max(2, total.dp()))}`),
      reasons: trends(g), action };
  }).sort((a, b) => b.requests - a.requests || b.units - a.units || a.variant.localeCompare(b.variant));
  return { groups: rankedGroups, trends: trends(overall), skipped, requested };
}

const catalogQuery = `query PreventionCatalog($ids: [ID!]!) {
  shop { myshopifyDomain }
  nodes(ids: $ids) { ... on ProductVariant { id displayName media(first:1) { nodes { preview { image { url } } } } } }
}`;
async function catalog(shop: string, access: string, ids: string[]) {
  const result = new Map<string, { title: string; image: string | null }>();
  if (!ids.length) return result;
  try {
    const data = await request(shop, access, catalogQuery, { ids });
    if (data.shop?.myshopifyDomain !== shop || !Array.isArray(data.nodes)) return result;
    for (const node of data.nodes) {
      if (!node || !ids.includes(node.id) || typeof node.displayName !== "string" || !node.displayName.trim()) continue;
      const url = node.media?.nodes?.[0]?.preview?.image?.url;
      result.set(node.id, { title: node.displayName.slice(0, 256),
        image: typeof url === "string" && url.startsWith("https://cdn.shopify.com/") ? url : null });
    }
  } catch { /* A deleted variant still has a safe numeric reference. */ }
  return result;
}

export async function preventionReport(db: PrismaClient, shop: string, access: string, now: Date) {
  const start = new Date(+now - windowMs);
  const rows = await db.returnRequest.findMany({
    where: { shop, createdAt: { gte: new Date(+now - 2 * windowMs), lt: now } }, take: 2001,
    select: { orderId: true, reason: true, items: true, policyReview: true, createdAt: true },
  });
  if (rows.length > 2000) return null;
  const { groups, trends, skipped, requested } = summarize(rows, now);
  const sales = requested.length && !skipped ? await salesCohort(shop, access, requested, now) : null;
  // Preserve the most frequent variants and surface high-rate exceptions separately.
  const top = groups.slice(0, 5);
  const exceptions = groups.slice(5).filter(g => sales?.get(g.variant)?.elevated).slice(0, 3);
  const selected = [...top, ...exceptions];
  const products = await catalog(shop, access, selected.map(g => g.variant));
  const cards = selected.map(({ variant, action, ...counts }) => {
    const product = products.get(variant);
    const comparison = sales?.get(variant) ?? null;
    return { ...counts, title: product?.title ?? `Variant ${variant.split("/").pop()}`, image: product?.image ?? null,
      action: comparison && comparison.requested >= 5 ? action : null, comparison };
  });
  return { start: start.toISOString(), end: now.toISOString(), cards, trends, skipped, variants: groups.length, complete: !!sales };
}
export type PreventionReport = NonNullable<Awaited<ReturnType<typeof preventionReport>>>;
