import "@shopify/shopify-api/adapters/web-api";
import { ApiVersion, shopifyApi, WebhookValidationErrorReason, WebhookType } from "@shopify/shopify-api";
import type { ActionFunctionArgs } from "@remix-run/node";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { applyEvent } from "../lib/webhook-events.server";
import prisma from "../lib/db.server";

// Validate with Shopify directly: privacy deliveries must work after session removal.
const sdk = shopifyApi({
  apiKey: process.env.SHOPIFY_API_KEY || "",
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  hostName: new URL(process.env.SHOPIFY_APP_URL || "").host,
  apiVersion: ApiVersion.July26,
  isEmbeddedApp: true,
});

const ack = (status: number) => new Response(null, { status });

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return ack(405);
  if (!request.headers.get("X-Shopify-Hmac-Sha256")) return ack(401);
  try {
    const rawBody = await request.text();
    const check = await sdk.webhooks.validate({ rawBody, rawRequest: request });
    if (!check.valid) return ack(check.reason === WebhookValidationErrorReason.InvalidHmac ? 401 : 400);
    if (check.webhookType !== WebhookType.Webhooks) return ack(400);
    const { domain: shop, topic } = check;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop)) return ack(400);
    const eventId = check.eventId || check.webhookId;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(eventId)) return ack(400);
    // Keep 64-bit Shopify identifiers exact on the supported Node runtimes.
    const payload: unknown = JSON.parse(rawBody, (_key, value, context?: { source: string }) =>
      typeof value === "number" && !Number.isSafeInteger(value) && context && /^\d+$/.test(context.source)
        ? context.source : value);
    const triggeredAt = check.triggeredAt ? new Date(check.triggeredAt) : null;
    if (triggeredAt && !Number.isFinite(triggeredAt.getTime())) return ack(400);
    if (topic === "ORDERS_FULFILLED") return ack(200); // Not a customer return.

    // Reserve delivery and commit all side effects together. On failure Shopify can retry.
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.webhookReceipt.createMany({
        data: [{ shop, topic, eventId }], skipDuplicates: true,
      });
      if (!claimed.count) return;
      await applyEvent(tx, { shop, topic, triggeredAt }, payload);
      await tx.webhookReceipt.deleteMany({ where: { shop, createdAt: { lt: new Date(Date.now() - 7 * 86_400_000) } } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return ack(200);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return ack(400);
    console.error("[webhook] Processing failed; delivery can be retried");
    return ack(503);
  }
};
