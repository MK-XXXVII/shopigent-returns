import { request } from "./refund.server";

const catalogQuery = `query PreventionCatalog($ids: [ID!]!) {
  shop { myshopifyDomain }
  nodes(ids: $ids) { ... on ProductVariant { id displayName media(first:1) { nodes { preview { image { url } } } } } }
}`;
export async function catalog(shop: string, access: string, ids: string[]) {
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
  } catch { /* Use a numeric fallback when the catalog is unavailable. */ }
  return result;
}
