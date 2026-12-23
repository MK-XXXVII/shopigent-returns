import { z } from "zod";
import { baseline, resolvePlan } from "./plans.server";

const domain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const identityQuery = `query BillingIdentity {
  shop { id myshopifyDomain }
  currentAppInstallation { app { id } }
}`;
const contractQuery = `query Contract($appId: ID!, $shopId: ID!) {
  activeSubscription(appId: $appId, shopId: $shopId) {
    shop { id myshopifyDomain }
    billingPeriod cancelAtEndOfCycle trialEndsAt
    currentBillingCycle { startTime endTime }
    items { handle price { __typename active currency ... on FlatRatePrice { amount } } }
    pendingUpdate { items { handle } }
  }
}`;

async function query(url: string, credential: string, query: string, variables = {}) {
  const res = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(4000), cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": credential },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error("Subscription unavailable");
  return z.object({ errors: z.array(z.unknown()).length(0).optional(), data: z.record(z.unknown()) }).parse(await res.json()).data;
}

// Derive both IDs from the authenticated installation, not redirects or webhook plan names.
export async function currentPlan(shop: string, adminToken?: string | null) {
  const org = process.env.SHOPIFY_PARTNER_ID;
  const credential = process.env.SHOPIFY_PARTNER_ACCESS_TOKEN;
  if (!adminToken || !domain.test(shop) || !credential || !org || !/^[1-9]\d*$/.test(org)) return baseline(new Date());
  try {
    const data = await query(`https://${shop}/admin/api/2026-07/graphql.json`, adminToken, identityQuery);
    const identity = z.object({ id: z.string().regex(/^gid:\/\/shopify\/Shop\/[1-9]\d*$/), myshopifyDomain: z.literal(shop) }).parse(data.shop);
    const { app } = z.object({ app: z.object({ id: z.string().regex(/^gid:\/\/shopify\/App\/[1-9]\d*$/) }) }).parse(data.currentAppInstallation);
    const result = await query(`https://partners.shopify.com/${org}/api/2026-07/graphql.json`, credential, contractQuery,
      { appId: app.id, shopId: identity.id });
    return resolvePlan(result.activeSubscription, identity, {
      free: process.env.SHOPIFY_FREE_HANDLE, growth: process.env.SHOPIFY_GROWTH_HANDLE, pro: process.env.SHOPIFY_PRO_HANDLE,
      legacyGrowth: process.env.SHOPIFY_LEGACY_GROWTH_HANDLE, legacyPro: process.env.SHOPIFY_LEGACY_PRO_HANDLE,
    }, new Date());
  } catch {
    return baseline(new Date()); // Never expose partner errors or credentials to a caller.
  }
}

export function hostedPricing(shop: string) {
  const handle = process.env.SHOPIFY_APP_HANDLE || "shopigent-returns";
  if (!domain.test(shop) || !/^[a-z0-9-]+$/.test(handle)) return null;
  return `https://admin.shopify.com/store/${shop.split(".")[0]}/charges/${handle}/pricing_plans`;
}
