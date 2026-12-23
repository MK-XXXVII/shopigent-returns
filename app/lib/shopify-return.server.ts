import { shopifyAdminQuery } from "./shopify-admin.server";

// Create a Shopify Return — uses GraphQL to find fulfillment line items
export async function createShopifyReturn(
  shop: string,
  accessToken: string,
  orderId: string,
  items: { id: string; quantity: number }[],
  reason?: string
): Promise<{ returnId?: string; rejected?: boolean; error?: string }> {
  const orderGid = orderId.startsWith("gid://") ? orderId : `gid://shopify/Order/${orderId}`;

  // Step 1: Get fulfillment line items via GraphQL
  const query = `query FulfilledLines($id: ID!) {
    order(id: $id) {
      id
      displayFulfillmentStatus
      fulfillments(first: 10) {
        id
        fulfillmentLineItems(first: 50) {
          edges { node { id lineItem { id variant { id } } quantity } }
        }
      }
    }
  }`;

  const result = await shopifyAdminQuery(shop, accessToken, query, { id: orderGid });
  // Deterministic preflight failure before any mutation — safe to release a claim.
  if (result.errors?.length || result.data?.order?.id !== orderGid) return { error: "Order not verified", rejected: true };
  type Fulfilled = { id: string; quantity: number; lineItem: { id: string } };
  const lines: Fulfilled[] = (result.data.order.fulfillments ?? []).flatMap(
    (f: { fulfillmentLineItems: { edges: { node: Fulfilled }[] } }) => f.fulfillmentLineItems.edges.map((edge) => edge.node),
  );
  const returnLineItems = [];
  for (const item of items) {
    const matches = lines.filter((line) => line.lineItem.id === `gid://shopify/LineItem/${item.id}`);
    if (matches.length !== 1 || !Number.isInteger(matches[0].quantity) || matches[0].quantity < item.quantity) {
      return { error: "Review split or unavailable quantities in Shopify", rejected: true };
    }
    returnLineItems.push({ fulfillmentLineItemId: matches[0].id, quantity: item.quantity });
  }

  // Step 3: Create the return request
  // Map a customer reason to a ReturnReason enum or default to OTHER
  const rawReason = (reason || "").toLowerCase();
  let returnReason = "OTHER";
  if (rawReason.includes("defect") || rawReason.includes("damag") || rawReason.includes("broken")) returnReason = "DEFECTIVE";
  else if (rawReason.includes("size") || rawReason.includes("fit")) returnReason = "SIZE_TOO_SMALL";
  else if (rawReason.includes("color")) returnReason = "COLOR";
  else if (rawReason.includes("wrong")) returnReason = "WRONG_ITEM";
  else if (rawReason.includes("not as described") || rawReason.includes("different")) returnReason = "NOT_AS_DESCRIBED";
  else if (rawReason.includes("unwanted") || rawReason.includes("changed") || rawReason.includes("want")) returnReason = "UNWANTED";
  else if (rawReason.includes("style")) returnReason = "STYLE";

  const mutation = `mutation returnRequest($input: ReturnRequestInput!) {
    returnRequest(input: $input) {
      return { id status }
      userErrors { field message }
    }
  }`;

  const createResult = await shopifyAdminQuery(shop, accessToken, mutation, {
    input: {
      orderId: orderGid,
      returnLineItems: returnLineItems.map((li) => ({
        ...li,
        returnReason,
        customerNote: reason ? reason.slice(0, 300) : undefined,
      })),
    },
  });


  if (createResult?.errors?.length) {
    return { error: createResult.errors.map((e: any) => e.message).join(", ") };
  }
  const errors = createResult?.data?.returnRequest?.userErrors;
  const created = createResult?.data?.returnRequest?.return;
  // Explicit userErrors with no return object: Shopify deterministically refused the mutation.
  if (Array.isArray(errors) && errors.length > 0 && created === null) {
    return { error: errors.map((e: any) => e.message).join(", "), rejected: true };
  }
  if (errors?.length > 0) {
    return { error: errors.map((e: any) => e.message).join(", ") };
  }
  return created?.id && created.status === "REQUESTED"
    ? { returnId: created.id }
    : { error: "Failed to create return" };
}

// Approve a return request in Shopify → sets status to OPEN
export async function approveShopifyReturn(
  shop: string,
  accessToken: string,
  returnId: string
): Promise<{ success?: boolean; rejected?: boolean; error?: string }> {
  const mutation = `mutation returnApproveRequest($input: ReturnApproveRequestInput!) {
    returnApproveRequest(input: $input) {
      return { id status }
      userErrors { field message }
    }
  }`;

  const result = await shopifyAdminQuery(shop, accessToken, mutation, {
    input: { id: returnId, notifyCustomer: true },
  });

  if (result?.errors?.length) {
    return { error: result.errors.map((e: any) => e.message).join(", ") };
  }
  const errors = result?.data?.returnApproveRequest?.userErrors;
  const returnObj = result?.data?.returnApproveRequest?.return;
  // Explicit userErrors with no return object: Shopify deterministically refused the mutation.
  if (Array.isArray(errors) && errors.length > 0 && returnObj === null) {
    return { error: errors.map((e: any) => e.message).join(", "), rejected: true };
  }
  if (errors?.length > 0) {
    return { error: errors.map((e: any) => e.message).join(", ") };
  }
  return returnObj?.id === returnId && returnObj.status === "OPEN"
    ? { success: true }
    : { error: "Failed to approve return" };
}

// Decline a return request in Shopify
export async function declineShopifyReturn(
  shop: string,
  accessToken: string,
  returnId: string,
  declineReason?: string
): Promise<{ success?: boolean; rejected?: boolean; error?: string }> {
  const mutation = `mutation returnDeclineRequest($input: ReturnDeclineRequestInput!) {
    returnDeclineRequest(input: $input) {
      return { id status }
      userErrors { field message }
    }
  }`;

  const result = await shopifyAdminQuery(shop, accessToken, mutation, {
    input: {
      id: returnId,
      declineReason: declineReason || "OTHER",
      notifyCustomer: true,
    },
  });

  if (result?.errors?.length) {
    return { error: result.errors.map((e: any) => e.message).join(", ") };
  }
  const errors = result?.data?.returnDeclineRequest?.userErrors;
  const returnObj = result?.data?.returnDeclineRequest?.return;
  // Explicit userErrors with no return object: Shopify deterministically refused the mutation.
  if (Array.isArray(errors) && errors.length > 0 && returnObj === null) {
    return { error: errors.map((e: any) => e.message).join(", "), rejected: true };
  }
  if (errors?.length > 0) {
    return { error: errors.map((e: any) => e.message).join(", ") };
  }
  return returnObj?.id === returnId && returnObj.status === "DECLINED"
    ? { success: true }
    : { error: "Failed to decline return" };
}

// Close a return in Shopify — indicates the return is complete (refunded/restocked)
export async function closeShopifyReturn(
  shop: string,
  accessToken: string,
  returnId: string
): Promise<{ success?: boolean; error?: string }> {
  const mutation = `mutation returnClose($id: ID!) {
    returnClose(id: $id) {
      return { id status }
      userErrors { field message }
    }
  }`;

  const result = await shopifyAdminQuery(shop, accessToken, mutation, { id: returnId });

  if (result?.errors?.length) {
    return { error: result.errors.map((e: any) => e.message).join(", ") };
  }
  const errors = result?.data?.returnClose?.userErrors;
  if (errors?.length > 0) {
    return { error: errors.map((e: any) => e.message).join(", ") };
  }
  const returnObj = result?.data?.returnClose?.return;
  return returnObj?.id === returnId && returnObj.status === "CLOSED"
    ? { success: true }
    : { error: "Failed to close return" };
}