import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { Page } from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import { DashboardView } from "../components/DashboardView";
import { revalidateDashboard } from "../components/CommandCenter";
import shopify from "../shopify.server";
import prisma from "../lib/db.server";
import { dashboard } from "../lib/dashboard.server";
import { recordReinstall } from "../lib/privacy.server";
import { ensureReturnsWebhook } from "../lib/returns-webhook.server";
import { updateSetup } from "../lib/onboarding.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  return updateSetup(prisma, session.shop, request, session.accessToken);
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  const shop = session.shop;
  await recordReinstall(prisma, shop, session.id);

  // Re-register webhooks — ensures returns/update is active (REST API, reliable)
  try {
    const wh = await ensureReturnsWebhook(shop);
    console.log(`[dashboard] returns/update webhook: ${wh.detail || "ok"}`);
  } catch (err: any) {
    console.error(`[dashboard] Webhook registration: ${err.message}`);
  }

  const data = await dashboard(prisma, shop, session.accessToken, new URL(request.url).searchParams.get("refundPage"));
  return json({ ...data, shop }, { headers: { "Cache-Control": "private, no-store" } });
};

export const links = () => [{ rel: "stylesheet", href: "/dashboard-v1.css" }];
export const shouldRevalidate = revalidateDashboard;

export default function Dashboard() {
  const data = useLoaderData<typeof loader>();
  return <Page title="Returns dashboard">
    <TitleBar title="Shopigent Returns" />
    <DashboardView key={data.shop} data={data} />
  </Page>;
}
