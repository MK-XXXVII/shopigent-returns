import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma, type PrismaClient } from "@prisma/client";
import { sendEmail } from "./email.server";

const minute = 60_000;
const maxAttempts = 5;
const lifetime = 15 * minute;
const cookieName = "__Host-returns-session";
type Contact = { shop: string; email: string };

// Keep the low-entropy code and the contact address out of the database.
function digest(purpose: string, ...parts: string[]) {
  const key = process.env.SHOPIFY_API_SECRET;
  if (!key) throw new Error("Portal not configured");
  return createHmac("sha256", key).update(JSON.stringify(["returns/v1", purpose, ...parts])).digest("hex");
}

export function scope({ shop, email }: Contact) {
  return { shop, contactHash: digest("contact", shop, email) };
}

export function portalOriginAllowed(request: Request) {
  const configured = process.env.SHOPIFY_APP_URL || process.env.APP_URL;
  if (!configured || !process.env.SHOPIFY_API_SECRET || request.method !== "POST") return false;
  try {
    const expected = new URL(configured);
    const site = request.headers.get("Sec-Fetch-Site");
    return expected.protocol === "https:" && new URL(request.url).host === expected.host &&
      request.headers.get("Origin") === expected.origin && (!site || site === "same-origin");
  } catch {
    return false;
  }
}

export function sessionCookie(token = "") {
  return `${cookieName}=${token}; Path=/; Max-Age=${token ? lifetime / 1000 : 0}; HttpOnly; Secure; SameSite=Strict`;
}

function cookieHash(request: Request) {
  const parts = (request.headers.get("Cookie") ?? "").split(";")
    .map((part) => part.trim()).filter((part) => part.startsWith(`${cookieName}=`));
  if (parts.length !== 1) return null;
  const value = parts[0].slice(cookieName.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? digest("session", value) : null;
}

// Retry only database work. Mail and Shopify calls must never be replayed here.
async function atomic<T>(db: PrismaClient, run: (tx: Prisma.TransactionClient) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2034" || attempt >= 2) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}

export async function requestCode(db: PrismaClient, contact: Contact) {
  const who = scope(contact);
  const id = randomUUID();
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  const codeHash = digest("otp", id, who.contactHash, code);
  // Expiry is enforced separately from opportunistic cleanup.
  await db.portalSession.deleteMany({ where: { expiresAt: { lte: new Date() } } });
  await db.portalChallenge.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 60 * minute) } } });
  const allowed = await atomic(db, async (tx) => {
    const now = Date.now();
    const since = (minutes: number) => ({ gte: new Date(now - minutes * minute) });
    const recent = await tx.portalChallenge.findMany({
      where: { ...who, createdAt: since(60) }, select: { createdAt: true },
    });
    if (recent.length >= 5 || recent.some((row) => row.createdAt >= since(1).gte) ||
        recent.filter((row) => row.createdAt >= since(10).gte).length >= 3) return false;
    const volume = await tx.portalChallenge.count({ where: { shop: who.shop, createdAt: since(1) } });
    if (volume >= 60) return false;
    await tx.portalChallenge.updateMany({ where: { ...who, codeHash: { not: null } }, data: { codeHash: null } });
    await tx.portalChallenge.create({ data: {
      id, ...who, codeHash, createdAt: new Date(now), expiresAt: new Date(now + 10 * minute),
    } });
    return true;
  });
  if (!allowed) return { status: "limited" } as const;

  const sent = await sendEmail({
    to: contact.email,
    subject: "Your verification code — Shopigent Returns",
    html: `<h2>Shopigent Returns</h2><p>Your verification code is <strong>${code}</strong>.</p>
      <p>It expires in 10 minutes. Never share it. If you did not request it, ignore this email.</p>`,
  });
  // Pending deliveries are unusable. A late relay response cannot revive an old code.
  const activated = await db.portalChallenge.updateMany({
    where: { id, codeHash, expiresAt: { gt: new Date() } },
    data: sent ? { delivered: true } : { codeHash: null },
  });
  if (!sent || !activated.count) return { status: "failed" } as const;
  return { status: "sent", id } as const;
}

export async function verifyCode(db: PrismaClient, contact: Contact, request: Request, id: string, code: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) || !/^\d{6}$/.test(code)) return null;
  const who = scope(contact);
  const previous = cookieHash(request);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = digest("session", token);
  const expected = Buffer.from(digest("otp", id, who.contactHash, code), "hex");
  return atomic(db, async (tx) => {
    const row = await tx.portalChallenge.findUnique({ where: { id } });
    if (!row?.delivered || !row.codeHash || row.shop !== who.shop || row.contactHash !== who.contactHash ||
        row.attempts >= maxAttempts || row.expiresAt <= new Date()) return null;
    const stored = Buffer.from(row.codeHash, "hex");
    const valid = stored.length === expected.length && timingSafeEqual(stored, expected);
    const claimed = await tx.portalChallenge.updateMany({
      where: { id, ...who, delivered: true, codeHash: row.codeHash, attempts: row.attempts, expiresAt: { gt: new Date() } },
      data: valid ? { codeHash: null } : {
        attempts: { increment: 1 }, ...(row.attempts + 1 >= maxAttempts ? { codeHash: null } : {}),
      },
    });
    if (!valid || claimed.count !== 1) return null;
    if (previous) await tx.portalSession.deleteMany({ where: { tokenHash: previous } });
    await tx.portalSession.create({ data: { tokenHash, ...who, expiresAt: new Date(Date.now() + lifetime) } });
    return token;
  });
}

// Form fields are untrusted: the cookie must resolve to this exact verified contact.
export async function portalIdentity(db: PrismaClient, request: Request, contact: Contact) {
  const tokenHash = cookieHash(request);
  if (tokenHash === null) return null;
  const row = await db.portalSession.findUnique({ where: { tokenHash } });
  if (!row || row.expiresAt <= new Date() || row.shop !== contact.shop || row.contactHash !== scope(contact).contactHash) return null;
  return { tokenHash, shop: row.shop, contactHash: row.contactHash, email: contact.email };
}
