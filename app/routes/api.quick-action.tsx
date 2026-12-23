import { json, type ActionFunctionArgs } from "@remix-run/node";
import * as crypto from "node:crypto";
import prisma from "../lib/db.server";

// An agent key is not a merchant decision. Keep the old URL fail-closed.
export const action = async ({ request }: ActionFunctionArgs) => {
  const authHeader = request.headers.get("authorization");

  // Preserve the existing 401 for unsupported credentials. No session fallback.
  if (!authHeader?.startsWith("Bearer ")) {
    return json({ error: "Unauthorized" }, { status: 401 });
  }
  const key = authHeader.slice(7);
  const hash = crypto.createHash("sha256").update(key).digest("hex");
  const shopRec = await prisma.shop.findFirst({ where: { mcpApiKeyHash: hash } });
  if (!shopRec) return json({ error: "Unauthorized" }, { status: 401 });

  return json({ error: "Review this return in Shopify Admin." }, { status: 403 });
};
