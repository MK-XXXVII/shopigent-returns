import { json } from "@remix-run/node";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";

const field = z.string().trim().min(1).max(160);
const optional = z.string().trim().max(160).default("");
const credential = z.string().trim().max(1024).optional();
const schema = z.object({
  _action: z.literal("save_labels"), provider: z.enum(["sendcloud", "shippo", "easypost"]),
  addrLine1: field, addrLine2: optional, addrCity: field, addrZip: field,
  addrState: optional, addrCountry: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/),
  sendcloudKey: credential, sendcloudSecret: credential, shippoKey: credential, easypostKey: credential,
}).strict();
const keys = { sendcloud: ["sendcloudKey", "sendcloudSecret"], shippo: ["shippoKey"], easypost: ["easypostKey"] } as const;

export async function saveShipping(db: PrismaClient, shop: string, form: FormData) {
  const parsed = schema.safeParse(Object.fromEntries(form));
  if (!parsed.success || [...form].length !== new Set(form.keys()).size)
    return json({ shippingError: "Check the provider, return address and two-letter country code." }, { status: 400 });
  const input = parsed.data;
  const shopAddress = { line1: input.addrLine1, line2: input.addrLine2, city: input.addrCity,
    postalCode: input.addrZip, state: input.addrState, country: input.addrCountry };
  try {
    await db.$transaction(async tx => {
      const current = await tx.shop.findUnique({ where: { shop }, select: { uninstalledAt: true, config: true } });
      if (current?.uninstalledAt) throw new Error("Unavailable");
      const raw = current?.config;
      const config: Prisma.JsonObject = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
      for (const key of keys[input.provider]) {
        const value = input[key];
        if (value && value !== "***") config[key] = value;
      }
      config.labelProvider = input.provider;
      config.shopAddress = shopAddress;
      if (current) await tx.shop.update({ where: { shop }, data: { config } });
      else await tx.shop.create({ data: { id: shop, shop, config } });
    }, { isolationLevel: "Serializable" });
    return json({ saved: true });
  } catch {
    return json({ shippingError: "Save not confirmed. Reload and check your provider settings." }, { status: 409 });
  }
}
