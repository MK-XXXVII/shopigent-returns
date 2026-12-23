import { createHash } from "node:crypto";
import { reviewPolicy } from "./return-policy.server";
import { currentPlan } from "./subscription.server";
import { usageFor } from "./usage.server";
import { json } from "@remix-run/node";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { limits } from "./agents/policy-simulation.server";
import { mailConfigured } from "./email.server";
import { themeSchema } from "./portal-branding";

const headers = { "Cache-Control": "private, no-store" };
const error = (message: string, status = 409) => json({ error: message }, { status, headers });
const conflict = () => error("Setup changed. Reload the dashboard to continue.");
const base = { revision: z.string().regex(/^(0|[1-9]\d{0,9})$/).transform(Number) };
const submission = z.discriminatedUnion("_action", [
  z.object({ ...base, _action: z.enum(["setup_next", "setup_pause", "setup_resume", "setup_back", "setup_sample", "setup_finish", "setup_restart"]) }).strict(),
  z.object({ ...base, _action: z.literal("setup_review"), stamp: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ ...base, _action: z.literal("setup_create"),
    days: z.string().regex(/^[1-9]\d{0,3}$/).transform(Number).pipe(z.number().max(3650)),
    amount: z.string().regex(/^(0|[1-9]\d{0,7})(\.\d{1,2})?$/).transform(Number).pipe(z.number().positive()),
  }).strict(),
  z.object({ ...base, _action: z.literal("setup_preferences"), exchanges: z.enum(["on", "off"]) }).strict(),
]);

async function context(db: Prisma.TransactionClient, shop: string) {
  const [store, policies, inactive] = await Promise.all([
    db.shop.findUnique({ where: { shop }, select: { uninstalledAt: true, setupRevision: true, setupPaused: true,
      setupStep: true, setupSample: true, exchangeRequests: true, portalBranding: true } }),
    db.policy.findMany({ where: { shop, isActive: true }, orderBy: [{ priority: "asc" }, { id: "asc" }],
      select: { id: true, updatedAt: true, priority: true, conditions: true } }),
    db.policy.count({ where: { shop, isActive: false } }),
  ]);
  const theme = themeSchema.safeParse(store?.portalBranding).data;
  // Fingerprint only the inputs to the rehearsal. No customer data or policy names.
  const stamp = createHash("sha256").update(JSON.stringify([shop, policies])).digest("hex");
  const setup = {
    tested: store?.setupSample === stamp,
    revision: store?.setupRevision ?? 0, step: store?.setupStep ?? 0, paused: store?.setupPaused ?? false,
    exchanges: store?.exchangeRequests ?? true, branded: Boolean(theme), contact: Boolean(theme?.contact),
    active: policies.length, inactive, rulesReady: policies.length > 0 && policies.every(p => limits(p) !== null),
    mail: mailConfigured(),
  };
  return { store, setup, policies, stamp };
}

export async function readSetup(db: Prisma.TransactionClient, shop: string) {
  return (await context(db, shop)).setup;
}

// The same policy evaluator as the portal, without its submission or notification paths.
function rehearsal(policies: Awaited<ReturnType<typeof context>>["policies"]) {
  const orderedAt = "2026-01-01T00:00:00.000Z";
  const rules = policies.map(({ conditions }, i) => ({ conditions, name: `Rule ${i + 1}` }));
  return [5, 45].map(days => {
    const order = { orderedAt, fulfilled: true, currency: "XXX", items: [{ price: "50.00", quantity: 1 }] };
    const result = reviewPolicy(order, new Date(Date.parse(orderedAt) + days * 86400000), rules, false);
    return { days, matched: !!result.policy, recommendation: result.recommendation, explanation: result.explanation.replace("XXX ", "") };
  });
}

export async function updateSetup(db: PrismaClient, shop: string, request: Request, access?: string) {
  if (request.method !== "POST") return error("Use the setup form.", 405);
  const form = await request.formData().catch(() => null);
  if (!form || new Set(form.keys()).size !== [...form].length) return error("Invalid setup fields.", 400);
  const parsed = submission.safeParse(Object.fromEntries(form));
  if (!parsed.success) return error("Check the setup fields.", 400);
  const input = parsed.data;
  const { _action: intent, revision } = input;
  try {
    const plan = intent === "setup_finish" ? await currentPlan(shop, access) : null;
    return await db.$transaction(async tx => {
      const { store, setup, policies, stamp } = await context(tx, shop);
      if (store?.uninstalledAt || setup.revision !== revision) return conflict();
      const { step } = setup;
      let next = step;
      if (setup.paused && intent !== "setup_resume") return conflict();
      let exchangeRequests = setup.exchanges;
      switch (intent) {
        case "setup_restart":
          if (step !== 7) return conflict();
          next = 0;
          break;
        case "setup_sample":
        case "setup_review":
          if (step !== 5 || !setup.rulesReady) return error("Check your active policies before testing.");
          if (intent === "setup_sample") return json({ rows: rehearsal(policies), stamp }, { headers });
          if (!("stamp" in input) || input.stamp !== stamp) return error("Policies changed. Run the test again.");
          next++;
          break;
        case "setup_finish":
          if (step !== 6 || !setup.rulesReady || !setup.tested) return error("Check your policies and repeat the test.");
          if (!setup.mail) return error("Contact support to check email configuration.");
          if (!plan || plan.state === "unverified" || Date.now() >= Date.parse(plan.end) ||
            (await usageFor(tx, shop, plan)).remaining === 0) return error("Check the plan and available requests before finishing.");
          next++;
          break;
        case "setup_create":
          if (step !== 1 || await tx.policy.count({ where: { shop } })) return conflict();
          await tx.policy.create({ data: { shop, name: "Standard returns · manual review", isActive: true, priority: 0,
            conditions: [
              { field: "maxDays", operator: "lte", value: input.days },
              { field: "maxAmount", operator: "lte", value: input.amount },
              { field: "autoApprove", operator: "eq", value: false },
              { field: "restockingFee", operator: "eq", value: 0 },
              { field: "requiresReturnLabel", operator: "eq", value: false },
            ] } });
          next++;
          break;
        case "setup_preferences":
          if (step !== 2) return conflict();
          exchangeRequests = input.exchanges === "on";
          next++;
          break;
        case "setup_pause": break;
        case "setup_resume": break;
        case "setup_back":
          if (!step) return conflict();
          next--;
          break;
        case "setup_next":
          if (step === 1 && !setup.rulesReady) return error("Enable a complete policy first.");
          if (![0, 1, 3, 4].includes(step)) return conflict();
          next++;
          break;
      }
      const changes = { exchangeRequests, setupStep: next,
        setupSample: intent === "setup_review" ? stamp : next < 6 ? null : store?.setupSample, setupPaused: intent === "setup_pause", setupRevision: revision + 1 };
      if (!store) await tx.shop.create({ data: { id: shop, shop, ...changes } });
      else {
        const saved = await tx.shop.updateMany({ where: { shop, uninstalledAt: null, setupRevision: revision }, data: changes });
        if (saved.count !== 1) throw new Error("Setup conflict");
      }
      return json({ saved: true }, { headers });
    }, { isolationLevel: "Serializable" });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(e.code)) return conflict();
    return error("Save not confirmed. Reload to check your setup.", 503);
  }
}
