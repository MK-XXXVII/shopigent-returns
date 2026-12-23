import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData, useLocation, type ShouldRevalidateFunction } from "@remix-run/react";
import { exchangeQueue } from "../lib/exchange-queue.server";
import { Page } from "@shopify/polaris";
import { ExchangeQueue } from "../components/ExchangeQueue";
import { TitleBar } from "@shopify/app-bridge-react";
import shopify from "../shopify.server";
import prisma from "../lib/db.server";
import { checkExchange, exchangeStep, retainedByCurrency } from "../lib/exchange.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session: { shop, accessToken } } = await shopify.authenticate.admin(request);
  const [queue, retained] = await Promise.all([
    exchangeQueue(prisma, shop, accessToken, new URL(request.url).searchParams), retainedByCurrency(prisma, shop),
  ]);
  return json({ ...queue, retained }, { headers: { "Cache-Control": "private, no-store" } });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session: { shop, accessToken } } = await shopify.authenticate.admin(request);
  const invalid = () => json({ error: "Review the exchange before continuing." }, { status: 400 });
  if (request.method !== "POST" || !accessToken) return invalid();
  const form = await request.formData().catch(() => null);
  const id = form?.get("returnId"), intent = form?.get("intent"), token = form?.get("token");
  if (!form || typeof id !== "string" || !id || typeof intent !== "string" || !["preview", "confirm", "verify"].includes(intent) ||
    [...form.keys()].length !== (intent === "confirm" ? 3 : 2) || (intent === "confirm" && (typeof token !== "string" || !token))) return invalid();
  const row = await prisma.returnRequest.findFirst({ where: { shop, id } });
  if (!row) return json({ error: "Exchange not found." }, { status: 404 });
  try {
    if (intent === "verify") return json(await checkExchange(prisma, row, accessToken));
    return json(await exchangeStep(prisma, row, accessToken, intent === "confirm" ? String(token) : undefined));
  } catch {
    return json({ error: "Could not verify the exchange. Check Shopify before taking further action." }, { status: 503 });
  }
};

export const links = () => [{ rel: "stylesheet", href: "/exchange-queue-v1.css" }];

export const shouldRevalidate: ShouldRevalidateFunction = ({ currentUrl, nextUrl, formData, formMethod, defaultShouldRevalidate }) =>
  currentUrl.href === nextUrl.href && formMethod?.toUpperCase() === "POST" && formData?.get("_action") === "preview_resolution"
    ? false : defaultShouldRevalidate;

export default function Exchanges() {
  const data = useLoaderData<typeof loader>();
  const location = useLocation();
  return <Page title="Exchanges"><TitleBar title="Exchanges" />
    <ExchangeQueue key={location.key} data={data} />
  </Page>;
}
