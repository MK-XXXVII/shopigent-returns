import { offlineRead } from "./offline-read.server";

const API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-07";

interface ShopifyResponse {
  data?: any;
  errors?: any;
}

export async function shopifyAdminQuery(
  shop: string,
  accessToken: string,
  query: string,
  variables?: Record<string, any>,
  idempotencyKey?: string
): Promise<ShopifyResponse> {
  const url = `https://${shop}/admin/api/${API_VERSION}/graphql.json`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Shopify-Access-Token": accessToken,
  };
  if (idempotencyKey) {
    headers["X-Shopify-Idempotency-Key"] = idempotencyKey;
  }

  const response = await fetch(url, {
    method: "POST", redirect: "error",
    headers,
    body: JSON.stringify({ query, variables }),
  });

  // Embedded Admin operations must not silently switch identity or replay writes.
  if (!response.ok) throw new Error("Shopify request failed");
  return response.json();
}

// Do not treat upstream failures as an empty order history, including after a retry.
async function readOrderResponse(response: Response) {
  if (!response.ok) throw new Error("Order lookup unavailable");
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || "errors" in body || "error" in body ||
      !("orders" in body) || !Array.isArray(body.orders)) {
    throw new Error("Invalid order response");
  }
  return { orders: body.orders as unknown[] };
}

// Look up a customer's orders by email using REST orders endpoint
export async function getOrdersByEmail(shop: string, email: string) {
  const url = `https://${shop}/admin/api/${API_VERSION}/orders.json?email=${encodeURIComponent(email)}&status=any&limit=50`;
  const { response, accessToken } = await offlineRead(shop, access => fetch(url, {
    redirect: "error", cache: "no-store", headers: { "X-Shopify-Access-Token": access },
  }));
  const { orders } = await readOrderResponse(response);
  // Server-only: downstream reads in this action must use the credential that actually worked.
  return { orders, accessToken };
}

// Create a store credit discount code for a customer
export async function createStoreCredit(
  shop: string,
  accessToken: string,
  amount: number,
  customerEmail: string,
  reason: string
): Promise<{ discountCode: string; discountId: string | null; error?: string }> {
  const code = `STORE-CREDIT-${Date.now().toString(36).toUpperCase()}`;

  const mutation = `mutation discountCodeBasicCreate($input: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $input) {
      codeDiscountNode {
        id
        codeDiscount {
          ... on DiscountCodeBasic {
            codes(first: 1) {
              edges {
                node { code }
              }
            }
          }
        }
      }
      userErrors { field message }
    }
  }`;

  const variables = {
    input: {
      title: `Store Credit - ${reason || "Return"}`,
      code,
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      customerSelection: {
        customers: [{ email: customerEmail }],
      },
      appliesOncePerCustomer: true,
      usageLimit: 1,
      discountType: "FIXED_AMOUNT" as const,
      discountValue: { amount },
      appliesOn: { all: true },
    },
  };

  const result = await shopifyAdminQuery(shop, accessToken, mutation, variables);

  const errors = result?.data?.discountCodeBasicCreate?.userErrors;
  if (errors?.length > 0) {
    return { discountCode: "", discountId: null, error: errors.map((e: any) => e.message).join(", ") };
  }

  const discountNode = result?.data?.discountCodeBasicCreate?.codeDiscountNode;
  const discountCode = discountNode?.codeDiscount?.codes?.edges?.[0]?.node?.code || code;

  return { discountCode, discountId: discountNode?.id || null };
}