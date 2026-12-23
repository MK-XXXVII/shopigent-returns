import { randomUUID } from "node:crypto";
import { json } from "@remix-run/node";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { issueConfirmationToken, verifyConfirmationToken } from "../confirmation.server";
import { request } from "../refund.server";
import { currentPlan } from "../subscription.server";
import { limits, materialize, parseRule, replay, simulate } from "./policy-simulation.server";

const headers = { "Cache-Control": "private, no-store" };
const error = (message: string, status = 400) => json({ ok: false, error: message }, { status, headers });
const refresh = () => error("The draft or policy settings changed. Run a fresh simulation.", 409);
const serial = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };
const context = { text: z.string().trim().min(1).max(300), history: z.enum(["true", "false"]) };
const fields = z.discriminatedUnion("_action", [
  z.object({ ...context, _action: z.literal("agent_preview") }).strict(),
  z.object({ ...context, _action: z.literal("agent_save"), id: z.string().max(64), token: z.string().min(1).max(2048) }).strict(),
]);

async function shopCurrency(shop: string, access: string) {
  const data = await request(shop, access, "query PolicyCurrency { shop { myshopifyDomain currencyCode } }", {});
  return z.object({ myshopifyDomain: z.literal(shop), currencyCode: z.string().regex(/^[A-Z]{3}$/) }).parse(data.shop).currencyCode;
}
function activeRules(tx: Prisma.TransactionClient, shop: string) {
  return tx.policy.findMany({ where: { shop, isActive: true }, orderBy: [{ priority: "asc" }, { id: "asc" }],
    select: { id: true, priority: true, conditions: true, updatedAt: true }, take: 101 });
}
export type PolicyPreview = ReturnType<typeof simulate> & { id: string; token: string | null; history: ReturnType<typeof replay> };

export async function policyAgent(db: PrismaClient, shop: string, access: string | undefined, form: FormData) {
  const input = fields.safeParse(Object.fromEntries(form));
  if (!input.success || new Set(form.keys()).size !== [...form.keys()].length) return error("Check the policy request.");
  const data = input.data;
  const secret = process.env.CONFIRMATION_TOKEN_SECRET;
  if (!access || (await currentPlan(shop, access)).tier !== "pro") return error("Policy Agent requires a verified Pro plan. Manual editing is still available.", 403);
  try {
    const currency = await shopCurrency(shop, access);
    const rule = parseRule(data.text, currency);
    if (!rule) return error(`Use the example format and ${currency}. Include one purchase window and one item limit. Other conditions require manual editing.`);
    return await db.$transaction(async tx => {
      const active = await activeRules(tx, shop);
      if (active.length > 100) return error("More than 100 active policies. Review manually.");
      const result = simulate(rule, currency, active);
      const history = data.history === "true" && !result.blocked ? replay(rule, currency, active,
        await tx.returnRequest.findMany({ where: { shop, createdAt: { gte: new Date(Date.now() - 180 * 86400000) } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100,
          select: { createdAt: true, policyReview: true, _count: { select: { fraudSignals: true } } } })) : null;
      const binding = { active, result, history, requested: data.history };
      if (data._action === "agent_preview") {
        // Preserve the explicit larger-amount constraint for the later activation check.
        const id = `pa-${currency}-${rule.reviewLarger ? "strict-" : ""}${randomUUID()}`;
        const token = secret && !result.blocked ? issueConfirmationToken(secret, shop, "agent_save", id, binding) : null;
        const preview: PolicyPreview = { ...result, id, token, history };
        return json({ ok: true, preview }, { headers });
      }
      if (!secret || result.blocked || !data.id.startsWith(`pa-${currency}-`) ||
        !verifyConfirmationToken(data.token, secret, shop, "agent_save", data.id, binding).valid) return refresh();
      // A repeated confirmation targets the same unique ID. Never edit or activate an existing policy.
      await tx.policy.create({ data: { id: data.id, shop, priority: result.priority, isActive: false, ...materialize(rule, currency) } });
      return json({ ok: true, saved: true }, { headers });
    }, serial);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(e.code)) return refresh();
    return error("Policy Agent unavailable. Check your policies before trying again.", 503);
  }
}

// Normal policy editing and deactivation remain available even after a downgrade.
export async function toggleDraft(db: PrismaClient, shop: string, access: string | undefined, id: string, form: FormData) {
  try {
    const row = await db.policy.findFirst({ where: { id, shop } });
    if (!row) return error("Policy not found.", 404);
    if (form.get("revision") !== row.updatedAt.toISOString() || form.get("enable") !== String(!row.isActive)) return refresh();
    const currency = !row.isActive && access ? await shopCurrency(shop, access) : null;
    return await db.$transaction(async tx => {
      if (!row.isActive) {
        const active = await activeRules(tx, shop);
        const rule = limits(row);
        if (rule && id.startsWith(`pa-${currency}-strict-`)) rule.reviewLarger = true;
        if (!currency || !id.startsWith(`pa-${currency}-`) || !rule || active.length > 100 ||
          active.some(p => p.priority >= row.priority) || simulate(rule, currency, active).blocked) {
          return error("Check currency, overlaps and priority. The draft must be checked last. Run a new simulation.", 409);
        }
      }
      const changed = await tx.policy.updateMany({ where: { id, shop, updatedAt: row.updatedAt, isActive: row.isActive }, data: { isActive: !row.isActive } });
      return changed.count === 1 ? json({ ok: true }, { headers }) : refresh();
    }, serial);
  } catch { return error("Refresh policies and verify the current state.", 503); }
}
