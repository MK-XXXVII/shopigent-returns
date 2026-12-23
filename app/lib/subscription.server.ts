import { z } from "zod";
import { offlineRead } from "./offline-read.server";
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

const offlineInstallation = Symbol("offline installation");

function send(url: string, credential: string, query: string, variables = {}) {
  return fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(4000), cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": credential },
    body: JSON.stringify({ query, variables }),
  });
}

async function parse(res: Response) {
  if (!res.ok) throw new Error("Subscription unavailable");
  return z.object({ errors: z.array(z.unknown()).length(0).optional(), data: z.record(z.unknown()) }).parse(await res.json()).data;
}

// Derive both IDs from the authenticated installation, not redirects or webhook plan names.
export function offlinePlan(shop: string) {
  return currentPlan(shop, offlineInstallation);
}

export async function currentPlan(shop: string, adminToken?: string | null | typeof offlineInstallation) {
  const org = process.env.SHOPIFY_PARTNER_ID;
  const credential = process.env.SHOPIFY_PARTNER_ACCESS_TOKEN;
  if (!adminToken || !domain.test(shop) || !credential || !org || !/^[1-9]\d*$/.test(org)) return baseline(new Date());
  try {
    const identify = (access: string) => send(`https://${shop}/admin/api/2026-07/graphql.json`, access, identityQuery);
    const response = adminToken === offlineInstallation ? (await offlineRead(shop, identify)).response : await identify(adminToken);
    const data = await parse(response);
    const identity = z.object({ id: z.string().regex(/^gid:\/\/shopify\/Shop\/[1-9]\d*$/), myshopifyDomain: z.literal(shop) }).parse(data.shop);
    const { app } = z.object({ app: z.object({ id: z.string().regex(/^gid:\/\/shopify\/App\/[1-9]\d*$/) }) }).parse(data.currentAppInstallation);
    const result = await parse(await send(`https://partners.shopify.com/${org}/api/2026-07/graphql.json`, credential, contractQuery,
      { appId: app.id, shopId: identity.id }));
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
