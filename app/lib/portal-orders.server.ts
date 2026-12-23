import { z } from "zod";

// Enforce a single store and contact before loading any store data.
const shopDomain = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/);
const contact = z.string().trim().max(254).email().toLowerCase();

export function portalFields(form: FormData) {
  const shop = shopDomain.safeParse(form.get("shop"));
  const email = contact.safeParse(form.get("email"));
  if (!shop.success || !email.success || form.getAll("shop").length !== 1 || form.getAll("email").length !== 1) return null;
  return { shop: shop.data, email: email.data };
}

// Order IDs are compared as decimal strings, never rounded JS numbers.
const id = z.union([z.number().int().safe().positive(), z.string().regex(/^[1-9]\d{0,19}$/)]).transform(String);
const line = z.object({
  id,
  variant_id: id,
  title: z.string().min(1),
  price: z.string().regex(/^\d+(?:\.\d+)?$/).refine((value) => Number.isFinite(Number(value))),
  sku: z.string().nullish(),
  variant_title: z.unknown(),
  quantity: z.number().int().safe().positive(),
  current_quantity: z.number().int().safe().nonnegative().optional(),
});
const orderHeader = z.object({
  id,
  name: z.string().min(1),
  email: z.string(),
  line_items: z.array(z.unknown()),
  created_at: z.string().optional(),
  total_price: z.string().nullish(),
  total_price_set: z.object({ shop_money: z.object({ amount: z.string() }).nullish() }).nullish(),
  currency: z.string().nullish(),
  fulfillment_status: z.string().nullish(),
});

// Only expose the small set of fields the portal needs.
export function portalOrders(orders: unknown[], email: string, display = false) {
  return orders.flatMap((raw) => {
    const parsed = orderHeader.safeParse(raw);
    if (!parsed.success || parsed.data.email.trim().toLowerCase() !== email) return [];
    const order = parsed.data;
    const items = order.line_items.flatMap((rawLine) => {
      const parsedLine = line.safeParse(rawLine);
      if (!parsedLine.success) return [];
      const item = parsedLine.data;
      const quantity = Math.min(item.quantity, item.current_quantity ?? item.quantity);
      if (quantity === 0) return [];
      return [{
        id: item.id, variantId: `gid://shopify/ProductVariant/${item.variant_id}`,
        title: item.title, quantity, price: item.price, sku: item.sku ?? "",
        ...(display && typeof item.variant_title === "string" && item.variant_title !== "Default Title"
          ? { variant: item.variant_title } : {}),
      }];
    });
    if (!items.length) return [];
    return [{
      id: order.id, name: order.name, items, createdAt: order.created_at,
      total: order.total_price ?? order.total_price_set?.shop_money?.amount ?? "0",
      currency: order.currency ?? null,
      fulfilled: order.fulfillment_status === "fulfilled",
    }];
  });
}

export const reasons = [
  "wrong_size", "defective", "wrong_item", "not_as_described",
  "color_style", "changed_mind", "duplicate", "other",
] as const;

export function readSelection(form: FormData) {
  const reason = form.getAll("reason");
  const parsed = z.enum(reasons).safeParse(reason[0]);
  const keys = form.getAll("selectedItemIds");
  if (!parsed.success || reason.length !== 1 || !keys.length || keys.length > 100) return null;

  const groups = new Map<string, Map<string, number>>();
  for (const key of keys) {
    if (typeof key !== "string" || !/^[1-9]\d{0,19}:[1-9]\d{0,19}$/.test(key)) return null;
    const [orderId, lineId] = key.split(":");
    const quantities = form.getAll(`returnQty:${key}`);
    const qty = quantities[0];
    if (quantities.length !== 1 || typeof qty !== "string" || !/^[1-9]\d*$/.test(qty) || !Number.isSafeInteger(Number(qty))) return null;
    const items = groups.get(orderId) ?? new Map<string, number>();
    if (items.has(lineId)) return null;
    items.set(lineId, Number(qty));
    groups.set(orderId, items);
  }
  return { reason: parsed.data, groups };
}

type Selection = NonNullable<ReturnType<typeof readSelection>>;
type Order = ReturnType<typeof portalOrders>[number];
export type PortalOrder = { exchange?: import("./exchange-quote.server").Exchange; orderedAt?: string; fulfilled: boolean; currency: string | null; orderId: string; orderName: string; items: Order["items"] };

// Selection is all-or-nothing. The email filter is not authentication.
export function resolveSelection(selection: Selection, orders: Order[]) {
  const result: PortalOrder[] = [];
  for (const [orderId, selected] of selection.groups) {
    const matches = orders.filter((row) => row.id === orderId);
    if (matches.length !== 1) return null;
    const [order] = matches;
    const items: Order["items"] = [];
    for (const [lineId, quantity] of selected) {
      const found = order.items.filter((item) => item.id === lineId);
      if (found.length !== 1 || quantity > found[0].quantity) return null;
      items.push({ ...found[0], quantity });
    }
    result.push({ orderId, orderName: order.name, items, orderedAt: order.createdAt, fulfilled: order.fulfilled, currency: order.currency });
  }
  return result;
}
