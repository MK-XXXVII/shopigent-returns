import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData, useLocation, useNavigate, type ShouldRevalidateFunction } from "@remix-run/react";
import { Page } from "@shopify/polaris";
import { ReturnQueue } from "../components/ReturnQueue";
import shopify from "../shopify.server";
import prisma from "../lib/db.server";
import { returnQueue } from "../lib/return-queue.server";

// Customer searches stay out of URLs, history and response payloads.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  const invalid = () => json({ error: "Enter 2 to 80 characters or clear the search." }, { status: 400, headers });
  if (request.method !== "POST" || !request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return invalid();
  const form = await request.formData().catch(() => null);
  if (!form || form.get("_action") !== "search_returns" || form.getAll("_action").length !== 1 || form.getAll("q").length > 1) return invalid();
  const query = String(form.get("q") ?? "").trim();
  if (query.length === 1 || query.length > 80 || query.includes("\0")) return invalid();
  try {
    return json(await returnQueue(prisma, session.shop, session.accessToken, form, query), { headers });
  } catch {
    return json({ error: "Search is unavailable. Try again or clear the filters." }, { status: 503, headers });
  }
};

const headers = { "Cache-Control": "private, no-store" };
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  return json(await returnQueue(prisma, session.shop, session.accessToken, new URL(request.url).searchParams), { headers });
};

export const links = () => [{ rel: "stylesheet", href: "/return-queue-v1.css" }];

// Both POST intents are read-only and already return their own results.
export const shouldRevalidate: ShouldRevalidateFunction = ({ currentUrl, nextUrl, formMethod, formData, defaultShouldRevalidate }) => {
  const intent = formData?.get("_action");
  if (currentUrl.href === nextUrl.href && formMethod?.toUpperCase() === "POST" &&
    (intent === "search_returns" || intent === "preview_resolution")) return false;
  return defaultShouldRevalidate;
};

export default function ReturnsPage() {
  const data = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const location = useLocation();
  return <Page title="Returns" secondaryActions={[{ content: "Exchanges", onAction: () => navigate("/app/exchanges") }]}>
    <ReturnQueue initial={data} key={`${data.shop}:${location.key}`} />
  </Page>;
}
