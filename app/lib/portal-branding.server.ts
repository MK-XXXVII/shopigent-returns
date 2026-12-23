import { Prisma, type PrismaClient } from "@prisma/client";
import { json } from "@remix-run/node";
import { suggestPortalCopy } from "./agents/portal-copy.server";
import { themeSchema } from "./portal-branding";

const headers = { "Cache-Control": "private, no-store" };
const error = (brandingError: string, status = 400) => json({ brandingError }, { status, headers });
const stale = () => error("Settings changed or this store is unavailable. Reload before saving.", 409);

// Shop comes from authenticate.admin, never the form. Compare revisions even on reset.
export async function saveBranding(db: PrismaClient, shop: string, form: FormData) {
  const { _action, revision, source, ...input } = Object.fromEntries(form);
  const keys = [...form.keys()];
  if (new Set(keys).size !== keys.length) return error("Repeated field.");
  if (_action === "suggest_branding") {
    if (keys.length !== 2 || (input.tone !== "warm" && input.tone !== "short")) return error("Choose a tone.");
    try {
      return json({ suggestion: await suggestPortalCopy(db, shop, input.tone) }, { headers });
    } catch {
      return error("Suggestions are unavailable. You can still write your own text.", 503);
    }
  }
  const parsed = themeSchema.safeParse(input);
  if (!parsed.success || _action !== "save_branding" || typeof revision !== "string" || !/^(0|[1-9]\d{0,8})$/.test(revision)
    || (source !== undefined && (typeof source !== "string" || !source || source.length > 64))) return error("Check the portal fields and try again.");
  try {
    const saved = await db.$transaction(async tx => {
      if (source && (await suggestPortalCopy(tx, shop, "short")).source !== source) return "changed";
      const existing = await tx.shop.findUnique({ where: { shop }, select: { id: true } });
      if (!existing && revision === "0") {
        await tx.shop.create({ data: { id: shop, shop, portalBranding: parsed.data, portalRevision: 1 } });
        return true;
      }
      const result = await tx.shop.updateMany({ where: { shop, uninstalledAt: null, portalRevision: Number(revision) },
        data: { portalBranding: parsed.data, portalRevision: { increment: 1 } } });
      return result.count === 1;
    }, { isolationLevel: "Serializable" });
    if (saved === "changed") return error("The active rules changed. Request a new suggestion before saving.", 409);
    return saved ? json({ brandingSaved: true, revision: Number(revision) + 1 }, { headers }) : stale();
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(e.code)) return stale();
    return error("Could not confirm the save. Reload to check the portal settings.", 503);
  }
}
