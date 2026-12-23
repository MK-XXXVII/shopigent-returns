import { json } from "@remix-run/node";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { compose, copy, events, noticesFor } from "./communications";
import { emailBody, sendEmail } from "./email.server";

const headers = { "Cache-Control": "private, no-store" };
const error = (noticeError: string, status = 400) => json({ noticeError }, { status, headers });
const conflict = () => error("Settings changed or are unavailable. Reload before saving.", 409);
const fields = z.object({ _action: z.literal("save_notice"), event: z.enum(events), message: copy,
  revision: z.string().regex(/^(0|[1-9]\d{0,9})$/).transform(Number) }).strict();

export async function saveNotice(db: PrismaClient, shop: string, form: FormData) {
  const parsed = fields.safeParse(Object.fromEntries(form));
  if (!parsed.success || new Set(form.keys()).size !== [...form].length) return error("Check the template and variables.");
  const { event, message, revision } = parsed.data;
  try {
    const current = await db.shop.findUnique({ where: { shop }, select: { notices: true } });
    const notices = { ...noticesFor(current?.notices), [event]: message };
    if (!current && revision === 0) {
      await db.shop.create({ data: { id: shop, shop, notices, noticesRevision: 1 } });
    } else {
      const saved = await db.shop.updateMany({ where: { shop, noticesRevision: revision, uninstalledAt: null },
        data: { notices, noticesRevision: { increment: 1 } } });
      if (!saved.count) return conflict();
    }
    return json({ noticeSaved: event, revision: revision + 1 }, { headers });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return conflict();
    return error("Save not confirmed. Reload to check your settings.", 503);
  }
}

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
type Outcome = { event: "declined" } | { event: "refund"; amount: string; currency: string };
// Only invoked after a committed decision. A delivery problem must never retry the operation.
export async function notify(db: PrismaClient, row: { shop: string; customerEmail: string | null; orderName: string | null }, facts: Outcome) {
  if (!row.customerEmail) return false;
  try {
    const store = await db.shop.findUnique({ where: { shop: row.shop }, select: { name: true, notices: true, uninstalledAt: true } });
    if (store?.uninstalledAt) return false;
    const { subject, status, text } = compose(facts, noticesFor(store?.notices)[facts.event], store?.name ?? null, row.orderName);
    const html = emailBody(`<h2>${escape(subject)}</h2><p>${escape(status)}</p><p>${escape(text).replaceAll("\n", "<br>")}</p>`);
    return await sendEmail({ to: row.customerEmail, subject, html, text: `${subject}\n\n${status}\n\n${text}` });
  } catch { return false; }
}
