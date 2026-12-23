import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { scope as portalScope } from "./portal-auth.server";
import type { Delivery } from "./webhook-events.server";

type Tx = Prisma.TransactionClient;
export const resourceId = z.union([z.number().int().safe().positive(), z.string().regex(/^[1-9]\d{0,19}$/)]).transform(String);
const customer = z.object({
  id: resourceId.nullish(), email: z.string().trim().email().toLowerCase().nullish(), phone: z.string().trim().min(1).nullish(),
});

// Source lists come from the signed body, never from query parameters or request headers.
async function processCustomer(tx: Tx, shop: string, raw: unknown, access: boolean) {
  const common = z.object({ shop_domain: z.literal(shop), shop_id: resourceId, customer });
  const body = access ? common.extend({
    orders_requested: z.array(resourceId).default([]), data_request: z.object({ id: resourceId }),
    orders_to_redact: z.never().optional(),
  }).parse(raw) : common.extend({
    orders_to_redact: z.array(resourceId).default([]), data_request: z.never().optional(),
    orders_requested: z.never().optional(),
  }).parse(raw);
  const { email, id, phone } = body.customer;
  const orders = (body.orders_requested ?? body.orders_to_redact ?? []).flatMap((n) => [n, `gid://shopify/Order/${n}`]);
  // The app does not index phone or customer IDs. An empty selector must never match all rows.
  z.boolean().refine(Boolean).parse(Boolean(email || id || phone || orders.length));
  // Insensitive equals generates ILIKE: use IN so underscores and percent signs are literal.
  const where: Prisma.ReturnRequestWhereInput = { shop, OR: [
    { orderId: { in: orders } }, ...(email ? [{ customerEmail: { in: [email], mode: "insensitive" as const } }] : []),
  ] };
  const rows = await tx.returnRequest.findMany({ where, select: { id: true, customerEmail: true } });
  const returnIds = rows.map((row) => row.id);
  const emails = [...new Set([email, ...rows.map((row) => row.customerEmail?.trim().toLowerCase())]
    .filter((address): address is string => !!address))];
  const contactHashes = emails.map((address) => portalScope({ shop, email: address }).contactHash);
  if (body.data_request) {
    await tx.privacyRequest.createMany({
      data: [{ shop, requestId: body.data_request.id, contactHashes, returnIds }], skipDuplicates: true,
    });
    return;
  }
  await tx.privacyRequest.deleteMany({ where: { shop, OR: [
    { contactHashes: { hasSome: contactHashes } }, { returnIds: { hasSome: returnIds } },
  ] } });
  const portal = { shop, contactHash: { in: contactHashes } };
  await tx.portalChallenge.deleteMany({ where: portal });
  await tx.portalSession.deleteMany({ where: portal });
  if (emails.length) await tx.otpCode.deleteMany({ where: { shop, email: { in: emails, mode: "insensitive" } } });
  // Foreign keys cascade to decision logs and fraud signals.
  await tx.returnRequest.deleteMany({ where });
}

async function revokeAccess(tx: Tx, shop: string) {
  await tx.session.deleteMany({ where: { shop } });
  await tx.portalSession.deleteMany({ where: { shop } });
  await tx.portalChallenge.deleteMany({ where: { shop } });
  await tx.otpCode.deleteMany({ where: { shop } });
}

// Only the authenticated dashboard can confirm a new installation after revocation.
export async function recordReinstall(db: PrismaClient, shop: string, sessionId: string) {
  const removed = await db.shop.findFirst({ where: { shop, uninstalledAt: { not: null } }, select: { id: true } });
  if (!removed) return;
  await db.$transaction(async (tx) => {
    if (!await tx.session.count({ where: { shop, id: sessionId } })) return;
    await tx.shop.updateMany({ where: { shop, uninstalledAt: { not: null } }, data: { installedAt: new Date(), uninstalledAt: null } });
  }, { isolationLevel: "Serializable" });
}

export async function applyPrivacy(tx: Tx, { shop, topic, triggeredAt }: Delivery, raw: unknown) {
  if (topic === "CUSTOMERS_DATA_REQUEST" || topic === "CUSTOMERS_REDACT") {
    return processCustomer(tx, shop, raw, topic === "CUSTOMERS_DATA_REQUEST");
  }
  if (topic === "APP_UNINSTALLED") {
    z.object({ myshopify_domain: z.literal(shop), id: resourceId }).parse(raw);
  } else if (topic === "SHOP_REDACT") {
    z.object({ shop_domain: z.literal(shop), shop_id: resourceId }).strict().parse(raw);
  } else return;

  const current = await tx.shop.findUnique({ where: { shop }, select: { installedAt: true, uninstalledAt: true } });
  if (current && triggeredAt && triggeredAt < current.installedAt) return;
  if (topic === "APP_UNINSTALLED") {
    await revokeAccess(tx, shop);
    const uninstalledAt = triggeredAt ?? new Date();
    await tx.shop.upsert({
      where: { shop }, create: { shop, id: shop, installedAt: uninstalledAt, uninstalledAt },
      update: { uninstalledAt, mcpApiKeyHash: null, planName: "free", planStatus: "cancelled", subscriptionId: null, subscriptionUpdatedAt: null },
    });
    return;
  }
  // A session persisted after uninstall means the merchant has installed again.
  // A live session without any uninstall evidence needs investigation, not silent data loss.
  if (await tx.session.count({ where: { shop } })) {
    if (current?.uninstalledAt) return;
    throw new Error("Unconfirmed uninstall");
  }
  await revokeAccess(tx, shop);
  await tx.portalUsage.deleteMany({ where: { shop } });
  await tx.policy.deleteMany({ where: { shop } });
  await tx.returnRequest.deleteMany({ where: { shop } });
  await tx.privacyRequest.deleteMany({ where: { shop } });
  await tx.webhookReceipt.deleteMany({ where: { shop } });
  await tx.shop.deleteMany({ where: { shop } });
}
