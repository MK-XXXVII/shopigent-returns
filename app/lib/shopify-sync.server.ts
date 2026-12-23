import prisma from "./db.server";
import { offlineRead } from "./offline-read.server";

// A return lifecycle is not a payment ledger. Only sync a previously linked return.
export async function syncReturnFromShopify(shop: string, shopifyReturnId: string | null, id: string) {
  if (!shopifyReturnId) return null;
  const row = await prisma.returnRequest.findFirst({ where: { shop, id, shopifyReturnId } });
  if (!row || row.operation || row.operationKey || !["PENDING", "APPROVED", "SHIPPED"].includes(row.status)) return null;
  const version = process.env.SHOPIFY_API_VERSION || "2026-07";
  const query = `query LinkedReturn($id: ID!) { return(id: $id) { id status order { id } } }`;
  const read = await offlineRead(shop, access => fetch(`https://${shop}/admin/api/${version}/graphql.json`, {
    method: "POST", redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": access },
    body: JSON.stringify({ query, variables: { id: shopifyReturnId } }),
  })).catch(() => null);
  if (!read?.response.ok) return null;
  const result = await read.response.json();
  const linked = result.data?.return;
  const orderId = row.orderId.startsWith("gid://") ? row.orderId : `gid://shopify/Order/${row.orderId}`;
  if (result.errors?.length || linked?.id !== shopifyReturnId || linked.order?.id !== orderId) return null;
  const status = linked.status === "CLOSED" ? "CLOSED" : ["DECLINED", "CANCELED", "CANCELLED"].includes(linked.status) ? "DENIED" :
    linked.status === "OPEN" && row.status === "PENDING" ? "APPROVED" : null;
  if (!status) return row.status;
  await prisma.returnRequest.update({ where: { id, shop, status: row.status, operation: null, updatedAt: row.updatedAt }, data: {
    status, decisionLogs: { create: { actor: "shopify_sync", action: "status_sync", details: { from: row.status, to: status } } },
  } });
  return status;
}
