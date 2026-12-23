export const refundStates = ["refund", "review_refund", "pending_refund", "failed_refund"];

export function refundLabel(operation: string | null) {
  switch (operation) {
    case "refund": return "Refund in progress";
    case "pending_refund": return "Payment pending";
    case "failed_refund": return "Payment failed · review in Shopify";
    case "review_refund": return "Refund needs verification";
    default: return null;
  }
}
