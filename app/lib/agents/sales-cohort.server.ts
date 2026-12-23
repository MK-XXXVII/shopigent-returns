import { z } from "zod";
import { request } from "../refund.server";

const orderSchema = z.object({
  id: z.string().regex(/^gid:\/\/shopify\/Order\/[1-9]\d{0,19}$/),
  createdAt: z.string().datetime({ offset: true }), test: z.literal(false), cancelledAt: z.null(),
  displayFulfillmentStatus: z.literal("FULFILLED"),
  lineItems: z.object({ pageInfo: z.object({ hasNextPage: z.literal(false) }), nodes: z.array(z.object({
    id: z.string().regex(/^gid:\/\/shopify\/LineItem\/[1-9]\d{0,19}$/), quantity: z.number().int().positive().max(2147483647),
    variant: z.object({ id: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/) }),
  })).min(1) }),
});
export type Requested = { submitted: number; order: string; line: string; variant: string; quantity: number };
export type Comparison = { sold: number; requested: number; otherSold: number; otherRequested: number; elevated: boolean };

// Compare ordered units only within the same purchase window. Never divide every
// request made this month by sales this month: some purchases predate the window.
export function compareSales(raw: unknown[], requests: Requested[], now: Date) {
  const parsed = z.array(orderSchema).safeParse(raw);
  if (!parsed.success) return null;
  const counts = new Map<string, { sold: number; requested: number; orders: Set<string> }>();
  const orders = new Map<string, { placed: number; items: Map<string, { quantity: number; variant: string }> }>();
  const lineIds = new Set<string>();
  let total = 0, matched = 0;
  for (const order of parsed.data) {
    const age = +now - Date.parse(order.createdAt);
    if (!(age > 0 && age <= 30 * 86400000) || orders.has(order.id)) return null;
    const items = new Map<string, { quantity: number; variant: string }>();
    orders.set(order.id, { placed: Date.parse(order.createdAt), items });
    for (const { id, variant, quantity } of order.lineItems.nodes) {
      if (lineIds.has(id)) return null;
      lineIds.add(id);
      items.set(id, { quantity, variant: variant.id });
      const count = counts.get(variant.id) ?? { sold: 0, requested: 0, orders: new Set<string>() };
      count.sold += quantity;
      counts.set(variant.id, count);
      total += quantity;
    }
  }
  const seen = new Set<string>();
  for (const r of requests) {
    const order = orders.get(`gid://shopify/Order/${r.order}`);
    if (!order) continue;
    if (!(r.submitted >= order.placed && r.submitted < +now)) return null;
    const item = order.items.get(`gid://shopify/LineItem/${r.line}`);
    if (!item || item.variant !== r.variant || r.quantity > item.quantity || seen.has(r.line)) return null;
    seen.add(r.line);
    const count = counts.get(r.variant)!;
    count.requested += r.quantity;
    count.orders.add(r.order);
    matched += r.quantity;
  }
  const result = new Map<string, Comparison>();
  for (const [variant, { sold, requested, orders }] of counts) {
    const otherSold = total - sold, otherRequested = matched - requested;
    // Screening heuristic, not a significance test or an expected saving.
    const rate = requested / sold, rest = otherSold ? otherRequested / otherSold : 0;
    const elevated = orders.size >= 5 && sold >= 20 && otherSold >= 50 && rate >= 2 * rest && rate >= rest + 0.05;
    result.set(variant, { sold, requested, otherSold, otherRequested, elevated });
  }
  return result;
}

const salesQuery = `query PreventionSales($filter: String!, $after: String) {
  shop { myshopifyDomain }
  orders(first:25, after:$after, sortKey:CREATED_AT, query:$filter) {
    pageInfo { hasNextPage endCursor }
    nodes { id createdAt test cancelledAt displayFulfillmentStatus
      lineItems(first:12) { pageInfo { hasNextPage } nodes { id quantity variant { id } } }
    }
  }
}`;
const page = z.object({ nodes: z.array(z.unknown()).max(25),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().min(1).nullable() }) });

// A partial page, missing line or throttled response invalidates the denominator.
export async function salesCohort(shop: string, access: string, requests: Requested[], now: Date) {
  const start = new Date(+now - 30 * 86400000);
  const filter = `created_at:>='${start.toISOString()}' created_at:<'${now.toISOString()}' fulfillment_status:fulfilled test:false -status:cancelled`;
  const cursors = new Set<string>();
  const orders: unknown[] = [];
  let after: string | null = null;
  const deadline = Date.now() + 10000;
  try {
    for (let i = 0; i < 8 && Date.now() < deadline; i++) {
      const data = await request(shop, access, salesQuery, { filter, after });
      if (data.shop?.myshopifyDomain !== shop) return null;
      const { nodes, pageInfo } = page.parse(data.orders);
      orders.push(...nodes);
      if (!pageInfo.hasNextPage) return compareSales(orders, requests, now);
      after = pageInfo.endCursor;
      if (!after || !nodes.length || cursors.has(after)) return null;
      cursors.add(after);
    }
  } catch { return null; }
  return null;
}
