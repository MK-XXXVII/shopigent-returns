import { z } from "zod";

export const events = ["declined", "refund", "approved", "exchange", "label"] as const;
export type Notice = typeof events[number];
export const titles = { declined: "Return declined", refund: "Refund processed", approved: "Return approved",
  exchange: "Exchange opened", label: "Return label available" };
export const delivery = {
  declined: "App email for local declines only. Shopify handles linked decisions.",
  refund: "App email after a confirmed refund. The verified amount cannot be edited.",
  approved: "Shopify handles approval emails. This is a separate manual follow-up.",
  exchange: "Manual draft for an open exchange. This does not confirm shipment.",
  label: "Manual draft. Confirm the label and attach it yourself before sending.",
};
export const copy = z.string().trim().min(1).max(400).refine(text =>
  !/(?:https?:|www\.|mailto:)/i.test(text) && !/[<>{}\p{Cc}\p{Cf}]/u.test(text.replace(/{{(?:store|order)}}|\n/g, "")),
  "Use plain text with {{store}} and {{order}} only.");
export const defaults = {
  declined: "Contact {{store}} if you have more information for us to review.",
  refund: "Your payment provider determines when the credit appears.",
  approved: "Check the return instructions before shipping your item.",
  exchange: "Please wait for confirmation before sending your item back.",
  label: "Use the attached label for {{order}} and keep your shipping receipt.",
};
export type Notices = typeof defaults;
export function noticesFor(raw: unknown): Notices {
  const parsed = z.record(z.enum(events), copy).safeParse(raw);
  return parsed.success ? { ...defaults, ...parsed.data } : { ...defaults };
}

// Suggestions are local. Never pass customer fields, merchant notes or generated HTML.
export function suggestion(event: Notice, tone: "warm" | "short") {
  const tips = {
    declined: "Please include {{order}} if you contact us about this decision.",
    refund: "Check with your payment provider for posting times.",
    approved: "Please follow the return instructions for {{order}}.",
    exchange: "Please wait for further instructions about {{order}}. Shipment is not yet confirmed.",
    label: "Attach the enclosed label to the parcel for {{order}}. Keep your receipt.",
  };
  return tone === "warm" ? `Thanks for your patience. ${tips[event]}\nThe team at {{store}}` : tips[event];
}

type Facts = { event: "refund"; amount: string; currency: string } | { event: Exclude<Notice, "refund"> };
export function compose(facts: Facts, message: string, name: string | null, order: string | null) {
  const clean = (value: string | null) => value?.replace(/[\p{Cc}\p{Cf}<>]/gu, "").trim().slice(0, 100);
  const reference = clean(order) || "your order";
  const store = clean(name) || "our store";
  const text = message.replace(/{{(store|order)}}/g, (_, field) => field === "store" ? store : reference);
  const status = facts.event === "refund" ? `Your refund of ${facts.currency} ${facts.amount} has been processed.` : {
    approved: "Your return request was approved. This is not a refund confirmation.",
    declined: "Your return request was declined.", exchange: "Your exchange request was opened.",
    label: "Your return label is ready.",
  }[facts.event];
  return { subject: `${titles[facts.event]} — ${reference}`, status, text };
}

// Linked approvals need a fresh Shopify sync. An exchange draft describes only the
// recorded opening event, never current fulfillment or replacement availability.
type Case = { status: string; orderName: string | null; shopifyReturnId: string | null;
  operation: string | null; operationKey: string | null; exchange: unknown };
export function followUp(row: Case, stale: boolean, store: { name: string | null; notices: unknown; uninstalledAt: Date | null } | null) {
  if (!row.shopifyReturnId || store?.uninstalledAt) return null;
  const approved = !stale && row.status === "APPROVED" && !row.operation && !row.operationKey && !row.exchange;
  const opened = row.status === "EXCHANGE" && row.operation === "exchange_open" && row.exchange;
  if (!approved && !opened) return null;
  const messages = noticesFor(store?.notices);
  const draft = (event: "approved" | "exchange" | "label") => compose({ event }, messages[event], store?.name ?? null, row.orderName);
  return { draft: draft(approved ? "approved" : "exchange"), label: draft("label") };
}
