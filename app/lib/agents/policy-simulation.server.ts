import { z } from "zod";
import { condition, readReview, reviewPolicy } from "../return-policy.server";

// Controlled language: consume the whole instruction or ask the merchant to rephrase.
const forms = [
  { suggest: true, pattern: /^(?:allow |suggest approval for )?returns within (\d{1,4}) days(?: of purchase)?,? up to ([a-z]{3}|€) ?([1-9]\d{0,7}(?:[.,]\d{1,2})?|0[.,]\d{1,2})([.,] review larger returns manually)?$/u },
  { suggest: false, pattern: /^review returns within (\d{1,4}) days,? up to ([a-z]{3}|€) ?(\d{1,8}(?:[.,]\d{1,2})?) manually$/u },
  { suggest: true, pattern: /^(?:θελω να επιτρεπω )?επιστροφες εντος (\d{1,4}) ημερων,? (?:μεχρι|εως) ([a-z]{3}|€) ?(\d{1,8}(?:[.,]\d{1,2})?)(, αλλα να ελεγχω χειροκινητα τις μεγαλυτερες επιστροφες)?$/u },
  { suggest: true, pattern: /^retouren binnen (\d{1,4}) dagen tot en met ([a-z]{3}|€) ?(\d{1,8}(?:[.,]\d{1,2})?)$/u },
];

export type Rule = { days: number; limit: number; suggest: boolean; reviewLarger?: true };
export function parseRule(text: string, currency: string): Rule | null {
  if (text.length > 300 || !/^[A-Z]{3}$/.test(currency)) return null;
  const normalized = text.trim().toLowerCase().normalize("NFD").replace(/\u0301/g, "").replace(/\s+/g, " ").replace(/\.$/, "");
  for (const { pattern, suggest } of forms) {
    const match = pattern.exec(normalized);
    if (!match) continue;
    const days = Number(match[1]);
    const code = match[2] === "€" ? "EUR" : match[2].toUpperCase();
    const limit = Number(match[3].replace(",", "."));
    if (days >= 1 && days <= 3650 && limit > 0 && code === currency)
      return match[4] ? { days, limit, suggest, reviewLarger: true } : { days, limit, suggest };
  }
  return null;
}

type Existing = { priority: number; conditions: unknown };
export function materialize(rule: Rule, currency: string) {
  return {
    name: `${rule.suggest ? "Suggest approval" : "Manual review"} · ${rule.days} days · ${currency} ${rule.limit}`,
    conditions: [
      { field: "maxDays", operator: "lte", value: rule.days },
      { field: "maxAmount", operator: "lte", value: rule.limit },
      { field: "autoApprove", operator: "eq", value: rule.suggest },
      { field: "restockingFee", operator: "eq", value: 0 },
      { field: "requiresReturnLabel", operator: "eq", value: false },
    ],
  };
}

export function limits(policy: Existing): Rule | null {
  const parsed = z.array(condition).safeParse(policy.conditions);
  if (!parsed.success || new Set(parsed.data.map(c => c.field)).size !== parsed.data.length) return null;
  const get = (field: string) => parsed.data.find(c => c.field === field)?.value;
  const days = get("maxDays"), limit = get("maxAmount");
  if (typeof days !== "number" || typeof limit !== "number") return null;
  return { days, limit, suggest: get("autoApprove") === true && !get("restockingFee") };
}

function compare(rule: Rule, currency: string, active: Existing[]) {
  const before = active.map(({ conditions }, i) => ({ name: `Rule ${i + 1}`, conditions }));
  const after = [...before, materialize(rule, currency)];
  return (orderedAt: string, submitted: Date, price: string, flagged: boolean) => {
    const order = { orderedAt, fulfilled: true, currency, items: [{ price, quantity: 1 }] };
    return { before: reviewPolicy(order, submitted, before, flagged).recommendation,
      after: reviewPolicy(order, submitted, after, flagged).recommendation };
  };
}

// Each match is a rectangle from the origin. A prior rule covering its far corner
// covers every point in it. Never move a draft ahead of an existing exception.
const covers = (a: Rule, b: Pick<Rule, "days" | "limit">) => a.days >= b.days && a.limit >= b.limit;
export function simulate(rule: Rule, currency: string, active: Existing[]) {
  const warnings: string[] = [];
  const prior: Rule[] = [];
  let blocked = false;
  const priority = active.length ? active[active.length - 1].priority + 1 : 0;
  if (priority > 2147483647) { blocked = true; warnings.push("Renumber your priorities first."); }
  for (const [i, policy] of active.entries()) {
    const earlier = limits(policy);
    const prefix = `Active rule ${i + 1} (priority ${policy.priority})`;
    if (!earlier) { blocked = true; warnings.push(`${prefix} has invalid settings. Fix it before saving.`); break; }
    if (prior.some(p => covers(p, earlier))) continue;
    if (covers(earlier, rule)) {
      blocked = true;
      warnings.push(`${prefix} already covers this entire range. The draft would never match.`);
    }
    if (earlier.suggest && rule.reviewLarger && earlier.limit > rule.limit) {
      blocked = true;
      warnings.push(`${prefix} can suggest approval above your strict ${currency} ${rule.limit} limit. Revise it first.`);
    } else if (earlier.suggest && rule.suggest) {
      if (!covers(rule, earlier)) {
        warnings.push(`${prefix} also suggests approval outside this draft, up to ${earlier.days} days and ${currency} ${earlier.limit}.`);
      }
    } else if (earlier.suggest) {
      // Manual-only draft: an earlier approval conflicts wherever it intersects the
      // draft, unless a prior rule already covers that intersection rectangle.
      const overlap = { days: Math.min(earlier.days, rule.days), limit: Math.min(earlier.limit, rule.limit) };
      if (!prior.some(p => covers(p, overlap))) {
        blocked = true;
        warnings.push(`${prefix} can suggest approval where you requested manual review. Revise it first.`);
      }
    } else if (rule.suggest && !covers(earlier, rule)) {
      warnings.push(`${prefix} still requires manual review within ${earlier.days} days up to ${currency} ${earlier.limit}.`);
    }
    prior.push(earlier);
  }
  const evaluate = compare(rule, currency, active);
  const example = (label: string, days: number, price: number, flagged = false) => ({ label,
    ...evaluate(new Date(0).toISOString(), new Date(days * 86400000), String(price), flagged) });
  const examples = [example("Exactly at both limits", rule.days, rule.limit),
    example("One day late", rule.days + 1, rule.limit),
    example(`One ${currency} above the limit`, rule.days, rule.limit + 1),
    example("At both limits with a risk flag", rule.days, rule.limit, true)];
  return { priority, rule, currency, warnings, blocked, examples };
}

type Case = { createdAt: Date; policyReview: unknown; _count: { fraudSignals: number } };
const instant = z.string().datetime({ offset: true });
// A prior match establishes fulfillment at submission. Do not infer it from today's status.
export function replay(rule: Rule, currency: string, active: Existing[], rows: Case[]) {
  const evaluate = compare(rule, currency, active);
  let comparable = 0, toApproval = 0;
  for (const row of rows) {
    const saved = readReview(row.policyReview);
    if (!saved?.policy || saved.currency !== currency || !saved.orderedAt || !saved.deadline ||
      !instant.safeParse(saved.orderedAt).success || !instant.safeParse(saved.deadline).success ||
      !(Date.parse(saved.orderedAt) <= +row.createdAt && +row.createdAt <= Date.parse(saved.deadline)) ||
      !/^\d{1,11}(?:\.\d{1,3})?$/.test(saved.amount) || Number(saved.amount) <= 0) continue;
    const { before, after } = evaluate(saved.orderedAt, row.createdAt, saved.amount, saved.flagged || row._count.fraudSignals > 0);
    comparable++;
    if (before === "review" && after === "approve") toApproval++;
  }
  const unchanged = comparable - toApproval;
  if (comparable < 5 || [toApproval, unchanged].some(count => count > 0 && count < 5)) return null;
  return { comparable, toApproval, unchanged };
}
