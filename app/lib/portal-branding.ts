import { z } from "zod";

// Both accent and primary carry white text or appear as text on white.
export function contrast(hex: string) {
  if (!/^#[a-f0-9]{6}$/i.test(hex)) return 0;
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}
const ink = z.string().refine(value => contrast(value) >= 4.5, "Use a darker six-digit hex color (4.5:1 or higher on white).");
const copy = (limit: number) => z.string().trim().max(limit).refine(value =>
  !/[<>\p{Cc}\p{Cf}]/u.test(value.replace(/\r?\n/g, "")) && !/(https?:|www\.|@)/i.test(value),
  "Use plain text without links, email addresses or markup.");
export const themeSchema = z.object({
  logo: z.union([z.literal(""), z.string().max(800).regex(/^https:\/\/cdn\.shopify\.com\/s\/files\/(?:[a-zA-Z0-9_./()-]|%20)+\.(png|jpe?g|webp|avif)(\?v=\d+)?$/i)
    .refine(url => url.startsWith("https://cdn.shopify.com/s/files/") && !url.includes(".."))]),
  primary: ink, accent: ink, shape: z.enum(["square", "soft", "pill"]),
  welcome: copy(160), instructions: copy(400),
  contact: z.union([z.literal(""), z.string().max(254).email().regex(/^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+$/)]),
}).strict();
export type Theme = z.infer<typeof themeSchema>;
export const defaults: Theme = { primary: "#452b60", accent: "#176957", shape: "soft", welcome: "", instructions: "", logo: "", contact: "" };
export const themeFor = (value: unknown) => themeSchema.safeParse(value).data ?? defaults;
