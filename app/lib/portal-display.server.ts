import { catalog } from "./variant-catalog.server";
import type { portalOrders } from "./portal-orders.server";

// Only the already-filtered order lines may contribute to this optional lookup.
export async function displayOrders(orders: ReturnType<typeof portalOrders>, shop: string, access: string) {
  const ids = [...new Set(orders.flatMap(order => order.items.map(item => item.variantId)))].slice(0, 50);
  const products = await catalog(shop, access, ids);
  return orders.map(({ id, name, createdAt, currency, fulfilled, items }) => ({
    id, name, createdAt, currency, fulfilled,
    items: items.map(item => ({
      id: item.id, title: item.title, variant: item.variant, quantity: item.quantity, price: item.price,
      image: products.get(item.variantId)?.image ?? null,
    })),
  }));
}
