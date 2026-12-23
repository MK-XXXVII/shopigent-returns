import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { Link, useFetcher, useLoaderData, useSearchParams } from "@remix-run/react";
import { Prisma } from "@prisma/client";
import { Page, Card, Text, BlockStack, InlineStack, Button, Banner, Badge, Thumbnail } from "@shopify/polaris";
import { ProductIcon } from "@shopify/polaris-icons";
import { TitleBar } from "@shopify/app-bridge-react";
import shopify from "../shopify.server";
import prisma from "../lib/db.server";
import { exchangeIntent } from "../lib/exchange-quote.server";
import { checkExchange, exchangeStep, retainedByCurrency } from "../lib/exchange.server";
import { agentSuggestion, readReview } from "../lib/return-policy.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session: { shop } } = await shopify.authenticate.admin(request);
  const params = new URL(request.url).searchParams;
  const selected = params.get("case");
  const where = { shop, exchange: { not: Prisma.AnyNull }, ...(selected ? { id: selected } : {}) };
  const total = await prisma.returnRequest.count({ where });
  const pages = Math.max(1, Math.ceil(total / 10));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(params.get("page"))) || 1));
  const [records, retained] = await Promise.all([
    prisma.returnRequest.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: (page - 1) * 10, take: 10,
      select: { id: true, orderName: true, orderId: true, exchange: true, aiDecision: true, policyReview: true, status: true, operation: true } }),
    retainedByCurrency(prisma, shop),
  ]);
  const rows = records.map(({ exchange, aiDecision, policyReview, orderId, ...row }) => {
    const parsed = exchangeIntent.safeParse(exchange);
    const agent = agentSuggestion.safeParse(aiDecision);
    const review = readReview(policyReview);
    const details = parsed.success ? { product: parsed.data.product, from: parsed.data.from, to: parsed.data.title,
      image: parsed.data.image, price: parsed.data.price, currency: parsed.data.currency, tax: parsed.data.tax } : null;
    return { ...row, details, advice: agent.success ? agent.data.reason : null, review: review?.explanation,
      orderUrl: /^[1-9]\d*$/.test(orderId) ? `https://admin.shopify.com/store/${shop.split(".")[0]}/orders/${orderId}` : null };
  });
  return json({ rows, retained, page, pages }, { headers: { "Cache-Control": "private, no-store" } });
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

function ExchangeCard({ row }: { row: ReturnType<typeof useLoaderData<typeof loader>>["rows"][number] }) {
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const data = fetcher.data;
  const send = (intent: string, token?: string) => fetcher.submit({ intent, returnId: row.id, ...(token ? { token } : {}) }, { method: "post" });
  const d = row.details;
  const open = row.operation === "exchange_open";
  const done = row.operation === "exchange_complete";
  const uncertain = row.operation === "review_exchange" || row.operation === "exchange";
  const label = done ? "Verified complete" : open ? "In Shopify" : uncertain ? "Check Shopify" : row.operation === "exchange_cancelled" ? "Cancelled" : row.status;
  return <Card><BlockStack gap="300">
    <InlineStack align="space-between" gap="200"><Link to={`/returns/${row.id}`}>{row.orderName || "View return"}</Link><Badge>{label}</Badge></InlineStack>
    {d && <InlineStack gap="300" blockAlign="center">
      <Thumbnail source={d.image || ProductIcon} alt={d.product} size="medium" />
      <BlockStack gap="100"><Text as="h2" variant="headingMd">{d.product}</Text>
        <Text as="p">{d.from} → {d.to} · 1 item · {d.currency} {d.price}</Text>
      </BlockStack>
    </InlineStack>}
    {uncertain && <Banner tone="warning">Do not create a second exchange. Check the original order in Shopify.</Banner>}
    {open && <Text as="p">Process the return and fulfill the replacement in Shopify. Then check completion here.</Text>}
    {row.status === "PENDING" && !row.operation && d && <>
      <Text as="p">{row.review || "Check your store policy before approval."}</Text>
      {row.advice && <Banner title="Agent recommendation · review required">{row.advice}</Banner>}
      {data && "token" in data && data.token ? <Banner title="Confirm exchange" tone="warning"><BlockStack gap="200">
        <Text as="p">Shopify matched the item price and tax ({d.currency} {d.tax}). Difference: {d.currency} 0. Open the exchange for {d.to}? This does not ship an item or issue a refund.</Text>
        <InlineStack gap="200"><Button loading={busy} variant="primary" onClick={() => send("confirm", data.token)}>Open exchange in Shopify</Button>
          <Button disabled={busy} onClick={() => send("preview")}>Refresh quote</Button></InlineStack>
      </BlockStack></Banner> : <InlineStack><Button loading={busy} onClick={() => send("preview")}>Check stock and price</Button></InlineStack>}
    </>}
    <InlineStack gap="200">
      {(open || done) && <Button loading={busy} onClick={() => send("verify")}>Check completion</Button>}
      {row.orderUrl && <Button url={row.orderUrl} external>View Shopify order</Button>}
    </InlineStack>
    {data && "error" in data && data.error && <Banner tone="critical">{data.error}</Banner>}
    {data && "message" in data && data.message && <Banner>{data.message}</Banner>}
  </BlockStack></Card>;
}

export default function Exchanges() {
  const { rows, retained, page, pages } = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const go = (page: number) => {
    const search = new URLSearchParams(params);
    search.delete("case"); search.set("page", String(page)); setParams(search);
  };
  return <Page title="Exchanges" narrowWidth><TitleBar title="Exchanges" />
    <BlockStack gap="400">
      <Card><BlockStack gap="200">
        <Text as="h2" variant="headingMd">Verified exchange value</Text>
        {retained.length ? retained.map(r => <Text key={r.currency} as="p" variant="headingLg">{r.currency} {r.value} · {r.count} completed</Text>) : <Text as="p">No verified completions yet.</Text>}
        <Text as="p" tone="subdued">Item value at the last Shopify check, not profit. Open requests and drafts are excluded. Check again after refunds.</Text>
      </BlockStack></Card>
      {params.has("case") && <InlineStack><Button onClick={() => go(1)}>All exchanges</Button></InlineStack>}
      {!rows.length && <Card><BlockStack gap="200"><Text as="h2" variant="headingMd">No exchange requests here</Text>
        <Text as="p">On Growth and Pro, customers can request a different size or color for one eligible item. Review the request here before opening it in Shopify.</Text>
        <Link to="/app/billing">View plan and usage</Link></BlockStack></Card>}
      {rows.map(row => <ExchangeCard key={row.id} row={row} />)}
      {pages > 1 && <InlineStack blockAlign="center" gap="200"><Button disabled={page === 1} onClick={() => go(page - 1)}>Previous</Button>
        <Text as="span">{page} of {pages}</Text><Button disabled={page === pages} onClick={() => go(page + 1)}>Next</Button></InlineStack>}
    </BlockStack>
  </Page>;
}
