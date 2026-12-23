import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { Page, Card, Banner, Text, BlockStack, InlineStack, Badge, ProgressBar } from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import shopify from "../shopify.server";
import prisma from "../lib/db.server";
import { currentPlan, hostedPricing } from "../lib/subscription.server";
import { usageFor } from "../lib/usage.server";
import { labels } from "../lib/plan-catalog";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  const plan = await currentPlan(session.shop, session.accessToken);
  const usage = await usageFor(prisma, session.shop, plan);
  return json({ plan, usage, pricingUrl: hostedPricing(session.shop) }, { headers: { "Cache-Control": "private, no-store" } });
};

// A stale client can no longer self-assign a trial. Shopify owns all plan changes.
export const action = async ({ request }: ActionFunctionArgs) => {
  await shopify.authenticate.admin(request);
  return json({ error: "Manage your plan in Shopify." }, { status: 405, headers: { Allow: "GET" } });
};

const utc = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC";
export default function BillingPage() {
  const { plan, usage, pricingUrl } = useLoaderData<typeof loader>();
  const unknown = plan.state === "unverified";
  return <Page title="Plan and usage" narrowWidth>
    <TitleBar title="Billing" />
    <BlockStack gap="400">
      {unknown && <Banner tone="warning" title="Subscription not verified">
        We could not verify your plan with Shopify. Free limits apply temporarily. Your subscription has not been changed.
      </Banner>}
      <Card><BlockStack gap="300">
        <InlineStack align="space-between" gap="200">
          <Text as="h2" variant="headingMd">{unknown ? "Current access" : labels[plan.tier]}</Text>
          <Badge>{unknown ? "Limited" : plan.state === "trial" ? "Trial" : "Active"}</Badge>
        </InlineStack>
        {!unknown && <Text as="p">{plan.cents ? `Base price: US$${(plan.cents / 100).toFixed(2)} every 30 days, before discounts and taxes.` : "No subscription fee."}</Text>}
        {plan.trialEnd && <Text as="p">Trial ends {utc(plan.trialEnd)}.</Text>}
        {plan.cancelling ? <Text as="p">Cancellation scheduled for {utc(plan.trialEnd ?? plan.end)}.</Text> :
          plan.next && <Text as="p">Next plan: {labels[plan.next]} at the end of this period.</Text>}
        {pricingUrl && <a target="_top" href={pricingUrl}>Compare prices or change your plan in Shopify</a>}
        <Text as="p" tone="subdued">Shopify shows the final terms before you confirm. Opening the page does not change your plan.</Text>
      </BlockStack></Card>
      <Card><BlockStack gap="300">
        <Text as="h2" variant="headingMd">New portal requests</Text>
        <Text as="p" variant="headingLg">{usage.used} {plan.limit === null ? "submitted · no request limit" : `of ${plan.limit} used`}</Text>
        {plan.limit !== null && <ProgressBar progress={Math.min(100, 100 * usage.used / plan.limit)} tone={usage.warning ? "critical" : "primary"} />}
        <Text as="p">{utc(plan.start)} – {utc(plan.end)}</Text>
        {usage.warning && <Banner tone="warning">{usage.remaining === 0 ? "New portal requests are paused. Help customers directly until the limit resets or your plan changes." : `${usage.remaining} requests left in this period.`}</Banner>}
        <Text as="p">One request per submitted order, regardless of item count. Edits and agent advice do not count again. No automatic upgrades or extra usage charges.</Text>
        <Text as="p">You can always finish existing returns, including refunds and payment checks.</Text>
      </BlockStack></Card>
      <Card><BlockStack gap="200">
        <Text as="h2" variant="headingMd">AI agent access</Text>
        <Text as="p">All plans include read-only policy and return analysis through MCP.</Text>
        <Text as="p">Pro includes Policy Agent simulations and inactive drafts on the Policies page. Prevention Agent in Analytics compares 30-day request trends by variant with Shopify orders when sales data is complete.</Text>
        <Text as="p">Growth and Pro include customer requests for an equal-value size or color change, subject to stock and store approval.</Text>
        <Text as="p">On Growth and Pro, the Resolution Agent in Return details checks policy and offers editable reply templates without MCP. It uses local comparisons when enough similar cases exist and otherwise relies on rules.</Text>
        <Text as="p">Growth and Pro agents can save recommendations for review. Only you can approve a return or issue a refund.</Text>
      </BlockStack></Card>
    </BlockStack>
  </Page>;
}
