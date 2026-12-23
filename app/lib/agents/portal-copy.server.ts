import type { Prisma } from "@prisma/client";
import { limits } from "./policy-simulation.server";

// A local, constrained copy assistant. Never use free-form policy names, notes or customer data.
export async function suggestPortalCopy(db: Pick<Prisma.TransactionClient, "policy">, shop: string, tone: "warm" | "short") {
  const active = await db.policy.findMany({ where: { shop, isActive: true },
    select: { conditions: true, priority: true }, orderBy: [{ priority: "asc" }, { id: "asc" }], take: 101 });
  const rules = active.map(limits);
  const complete = active.length > 0 && active.length <= 100 && rules.every(Boolean);
  const windows = new Set(rules.map(rule => rule?.days));
  const days = complete && windows.size === 1 ? rules[0]?.days : undefined;
  // A zero-day rule can still lead to manual review; never announce a closed portal.
  const zeroWindow = complete && windows.has(0);
  const fee = complete && !zeroWindow && active.some(p => Array.isArray(p.conditions) && p.conditions.some(c =>
    c && typeof c === "object" && !Array.isArray(c) && c.field === "restockingFee" && Number(c.value) > 0));
  const warm = tone === "warm";
  const welcome = warm ? "We’re here to help. Have your order email ready and we’ll guide you through your request." :
    "Use your checkout email to find your items and send a request.";
  const window = days !== undefined && days > 0 ? `We check whether your request falls within ${days} ${days === 1 ? "day" : "days"} of purchase.` : "";
  const instructions = [window, fee ? "A restocking fee may apply." : "",
    warm ? "We’ll review your items and let you know what to do next. Please wait for our instructions before shipping." :
      "Wait for the store’s instructions before sending items back."].filter(Boolean).join(" ");
  const evidence = !active.length ? "No active policies. Only general guidance is included." : !complete ?
    "Complex or incomplete rules. No deadlines or fees included." :
    zeroWindow ? "A rule has a 0-day window. Check the policy before publishing. No deadlines or fees included." :
    (days !== undefined ? `All active rules check a ${days}-day window from purchase.` : windows.size > 1 ?
      "Active rules have different windows. No deadline included." : "No general deadline included.") +
    (fee ? " At least one rule includes a fee." : "");
  // Match only the facts used in the draft; do not disclose internal thresholds.
  const source = [active.length, complete, days ?? "general", fee, windows.size, zeroWindow].join(":");
  return { welcome, instructions, evidence, count: active.length, source };
}
