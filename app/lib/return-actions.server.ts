import { z } from "zod";
import { issueConfirmationToken, verifyConfirmationToken } from "./confirmation.server";
import { createShopifyReturn, approveShopifyReturn, declineShopifyReturn } from "./shopify-return.server";
import { sendEmail, returnDeniedEmail } from "./email.server";
import { createHash, randomUUID } from "node:crypto";
import { Prisma, type PrismaClient, type ReturnRequest } from "@prisma/client";

// Only this public correlation label travels to the order note, never the retry key.
export function refundReference(key: string) {
  return "Shopigent Returns " + createHash("sha256").update("refund:v1:" + key).digest("hex");
}

// A single database compare-and-swap precedes each remote mutation. Never retry a payment here.
export async function claimOperation(db: PrismaClient, row: ReturnRequest, operation: string, details: Prisma.InputJsonObject = {}) {
  const operationKey = randomUUID();
  if (operation === "refund") details = { ...details, reference: refundReference(operationKey) };
  try {
    await db.returnRequest.update({
      where: { id: row.id, shop: row.shop, updatedAt: row.updatedAt, status: row.status,
        AND: [{ operationKey: null }], operation: null, refundId: null, refundAmount: null },
      data: { operationKey, operation, decisionLogs: { create: { actor: "admin", action: operation + "_started", details } } },
    });
    return operationKey;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return null;
    throw error;
  }
}

export async function markUncertain(db: PrismaClient, row: ReturnRequest, operationKey: string, operation: string) {
  await db.returnRequest.update({
    where: { id: row.id, shop: row.shop, operationKey, operation },
    data: { operation: "review_" + operation,
      decisionLogs: { create: { actor: "system", action: operation + "_unconfirmed" } } },
  });
  return { error: "Outcome unconfirmed. Check Shopify before taking any further action. Automatic retry is blocked." };
}

// Deterministic Shopify rejection: no mutation took effect, so release the claim
// (advancing updatedAt, which invalidates confirmation tokens for the old revision).
export async function releaseRejected(db: PrismaClient, row: ReturnRequest, operationKey: string, operation: string) {
  await db.returnRequest.update({
    where: { id: row.id, shop: row.shop, operationKey, operation },
    data: { operationKey: null, operation: null, updatedAt: new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)),
      decisionLogs: { create: { actor: "system", action: operation + "_rejected" } } },
  });
  return { error: "Shopify rejected this request. Review the order there and submit a new decision." };
}

// Only called with the authenticated merchant's shop-scoped record. Agent recommendations cannot commit.
export async function decide(db: PrismaClient, row: ReturnRequest, accessToken: string, target: "approve" | "deny", confirmation?: string, note = "") {
  const secret = process.env.CONFIRMATION_TOKEN_SECRET;
  if (!secret || !accessToken || row.status !== "PENDING" || row.operation || row.operationKey || note.length > 500) {
    return { error: "This decision is not available. Refresh the return." };
  }
  if (row.exchange && target === "approve") return { error: "Review this exchange from Exchanges." };
  const context = { revision: row.updatedAt.toISOString(), note };
  if (confirmation === undefined) return { target, token: issueConfirmationToken(secret, row.shop, target, row.id, context) };
  if (!verifyConfirmationToken(confirmation, secret, row.shop, target, row.id, context).valid) {
    return { error: "Decision changed or expired. Review it again." };
  }
  const selection = z.array(z.object({ id: z.string().regex(/^[1-9]\d{0,19}$/), quantity: z.number().int().positive() })).min(1).safeParse(row.items);
  if (target === "approve" && !row.shopifyReturnId && (!selection.success || new Set(selection.data.map((i) => i.id)).size !== selection.data.length)) {
    return { error: "Original line IDs unavailable. Review this order in Shopify." };
  }
  const key = await claimOperation(db, row, target);
  if (!key) return { error: "Another decision was already submitted." };
  let linked = row.shopifyReturnId;
  try {
    if (!linked && target === "approve" && selection.success) {
      const created = await createShopifyReturn(row.shop, accessToken, row.orderId, selection.data, row.reason ?? undefined);
      if (created.rejected) return releaseRejected(db, row, key, target);
      if (!created.returnId) throw new Error("Unconfirmed creation");
      linked = created.returnId;
      await db.returnRequest.update({ where: { id: row.id, shop: row.shop, operationKey: key }, data: { shopifyReturnId: linked } });
    }
    if (linked) {
      const send = target === "approve" ? approveShopifyReturn : declineShopifyReturn;
      const outcome = await send(row.shop, accessToken, linked);
      if (!outcome.success) {
        if (outcome.rejected) return releaseRejected(db, row, key, target);
        throw new Error("Unconfirmed decision");
      }
    } else if (target === "approve") throw new Error("Missing return");
  } catch {
    return markUncertain(db, row, key, target);
  }
  const status = target === "approve" ? "APPROVED" : "DENIED";
  await db.returnRequest.update({ where: { id: row.id, shop: row.shop, operationKey: key, operation: target }, data: {
    operationKey: null, operation: null, status, decidedBy: "admin", decidedAt: new Date(), ...(note ? { notes: note } : {}),
    decisionLogs: { create: { actor: "admin", action: target, details: { shopify: !!linked } } },
  } });
  // Shopify notifies for linked decisions. Only local denials need an app email.
  if (!linked && row.customerEmail) {
    const sent = await sendEmail({ ...returnDeniedEmail("Customer", (row.orderName || "").replace(/[<>&\r\n]/g, ""), "Store review"), to: row.customerEmail });
    await db.decisionLog.create({ data: { returnId: row.id, actor: "system", action: sent ? "denial_email_sent" : "denial_email_failed" } });
  }
  return { success: true, message: target === "approve" ? "Return approved. No refund was issued." : "Return declined." };
}
