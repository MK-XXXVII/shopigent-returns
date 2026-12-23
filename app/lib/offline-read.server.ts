import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import prisma from "./db.server";

const domain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const credential = z.string().regex(/^[!-~]{1,4096}$/);
const seconds = z.number().int().positive().max(31_536_000);
const rotation = z.object({
  access_token: credential, refresh_token: credential,
  expires_in: seconds, refresh_token_expires_in: seconds,
});
const unavailable = () => new Error("Offline access unavailable");

async function installed(shop: string) {
  const merchant = await prisma.shop.findUnique({ where: { shop }, select: { uninstalledAt: true } });
  if (merchant?.uninstalledAt) throw unavailable();
}

async function snapshot(shop: string) {
  if (!domain.test(shop)) throw unavailable();
  await installed(shop);
  const row = await prisma.session.findFirst({ where: { shop, isOnline: false }, select: {
    id: true, state: true, refreshClaim: true, accessToken: true, expires: true, refreshToken: true, refreshTokenExpires: true,
  } });
  if (!row?.accessToken) throw unavailable();
  return { ...row, shop, accessToken: row.accessToken };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

async function renew(row: Snapshot): Promise<string> {
  const { shop, id, accessToken, refreshToken, refreshTokenExpires } = row;
  const client = process.env.SHOPIFY_API_KEY, secret = process.env.SHOPIFY_API_SECRET;
  if (!client || !secret || !refreshToken || id !== `offline_${shop}` ||
      (refreshTokenExpires && +refreshTokenExpires <= Date.now())) throw unavailable();

  // Compare both credentials: the Shopify adapter can reuse the same id on reinstall.
  const original = { id, shop, state: row.state, isOnline: false, accessToken, refreshToken, refreshTokenExpires };
  const owner = randomUUID();
  const start = Date.now();
  const claim = await prisma.session.updateMany({
    where: { ...original, OR: [{ refreshClaimUntil: null }, { refreshClaimUntil: { lte: new Date(start) } }] },
    data: { refreshClaim: owner, refreshClaimUntil: new Date(start + 12_000) },
  });
  if (!claim.count) {
    // Never submit a second refresh on contention. Follow only a committed winner.
    while (Date.now() - start < 5_000) {
      await delay(100);
      const current = await snapshot(shop);
      if (current.id !== id || current.state !== row.state) throw unavailable();
      if (current.accessToken !== accessToken) {
        if (current.refreshClaim || !current.expires || +current.expires <= Date.now()) throw unavailable();
        return current.accessToken;
      }
    }
    throw unavailable();
  }

  // No transaction spans the network call. An ambiguous failure cools down until lease expiry.
  await installed(shop);
  if (Date.now() - start >= 5_000 || (refreshTokenExpires && +refreshTokenExpires <= Date.now())) throw unavailable();
  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(4000),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: client, client_secret: secret,
      grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  if (!response.ok) throw unavailable();
  const next = rotation.parse(await response.json());
  const expires = new Date(start + next.expires_in * 1000);
  const refreshExpires = new Date(start + next.refresh_token_expires_in * 1000);
  await installed(shop);
  if (+expires <= Date.now() || +refreshExpires <= Date.now()) throw unavailable();
  const saved = await prisma.session.updateMany({
    where: { ...original, refreshClaim: owner, refreshClaimUntil: { gt: new Date() } },
    data: { accessToken: next.access_token, refreshToken: next.refresh_token, expires,
      refreshTokenExpires: refreshExpires, refreshClaim: null, refreshClaimUntil: null },
  });
  if (saved.count !== 1) throw unavailable();
  return next.access_token;
}

// Only for explicit, repeatable Admin reads. Never retry a mutation or a Partner request.
export async function offlineRead(shop: string, send: (access: string) => Promise<Response>) {
  try {
    const row = await snapshot(shop);
    const expired = row.expires && +row.expires <= Date.now() + 15_000;
    const accessToken = expired ? await renew(row) : row.accessToken;
    const response = await send(accessToken);
    if (response.status !== 401 || expired) return { response, accessToken };
    const fresh = await renew(row);
    return { response: await send(fresh), accessToken: fresh };
  } catch {
    // Neither provider bodies nor ORM errors (which can include arguments) reach callers.
    throw unavailable();
  }
}
