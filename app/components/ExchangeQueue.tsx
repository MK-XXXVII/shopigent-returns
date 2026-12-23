import { useState } from "react";
import type { SerializeFrom } from "@remix-run/node";
import { Link, useFetcher, useNavigation, useSearchParams } from "@remix-run/react";
import { Badge, Banner, BlockStack, Button, Card, InlineStack, Text, Thumbnail } from "@shopify/polaris";
import { MagicIcon, ProductIcon } from "@shopify/polaris-icons";
import type { action, loader } from "../routes/app.exchanges";
import { DecisionCard } from "./DecisionCard";

type Data = SerializeFrom<typeof loader>;
type Row = Data["rows"][number];
const filters = { all: "All", attention: "Needs attention", requests: "Requests", processing: "In Shopify", history: "History" };
const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function Comparison({ details }: { details: NonNullable<Row["details"]> }) {
  const d = details;
  return <BlockStack gap="200">
    <InlineStack align="space-between" gap="200">
      <Text as="h3" variant="headingMd">{d.product || "Product name unavailable"}</Text>
      <Text as="p" tone="subdued">1 item · {d.currency} {d.price} at request</Text>
    </InlineStack>
    <div className="xq-compare">
      <div><Thumbnail source={d.originalImage || ProductIcon} alt="" />
        <div><Text as="p" tone="subdued">Original item</Text><Text as="p" fontWeight="semibold">{d.from || "Variant unavailable"}</Text></div>
      </div>
      <span aria-hidden="true">→</span>
      <div><Thumbnail source={d.image || ProductIcon} alt="" />
        <div><Text as="p" tone="subdued">Requested replacement</Text><Text as="p" fontWeight="semibold">{d.to}</Text></div>
      </div>
    </div>
  </BlockStack>;
}

function NextStep({ row }: { row: Row }) {
  if (row.canPreview) return <BlockStack gap="100">
    {row.flagged && <Text as="p" fontWeight="semibold">Check risk signals in the return before deciding.</Text>}
    <Text as="p">{row.review || "Check your return policy before approval."} Stock is not reserved.</Text>
    {row.advice && <Text as="p" tone="subdued">Saved agent suggestion · {row.advice}</Text>}
  </BlockStack>;
  if (row.canVerify) return <Text as="p">{row.operation === "exchange_complete"
    ? "Verified at the last check. Check again after any refund or cancellation."
    : "Process the return and fulfill the replacement in Shopify. Then check completion here."}</Text>;
  if (row.operation === "exchange_cancelled") return <Text as="p">Cancelled. No exchange value counted.</Text>;
  if (row.status === "DENIED" || row.status === "REFUNDED") return <Text as="p">No further exchange action is available.</Text>;
  return <Banner tone="warning">{row.fee ? "Review the restocking fee in Shopify." :
    "Check the original order in Shopify. Do not create a second exchange."}</Banner>;
}

function status(row: Row) {
  if (row.canVerify) return row.operation === "exchange_complete" ? "Verified complete" : "In Shopify";
  if (row.operation === "exchange_cancelled") return "Cancelled";
  if (row.canPreview) return row.flagged ? "Check risk signals" : "Awaiting review";
  if (row.status === "DENIED") return "Declined";
  if (row.status === "REFUNDED") return "Refunded";
  return "Check Shopify";
}

function revision(r: Row) {
  return JSON.stringify([r.id, r.revision, r.flagged, r.canPreview, r.details?.from, r.details?.to]);
}

export function ExchangeQueue({ data }: { data: Data }) {
  const { rows, counts, focus, page, pages, retained, single } = data;
  const [params, setParams] = useSearchParams();
  const navigation = useNavigation();
  // One active quote for the entire queue. Keep the outcome visible if a row moves to another filter.
  const fetcher = useFetcher<typeof action>();
  const [active, setActive] = useState<{ id: string; label: string; version: string }>();
  const [panel, setPanel] = useState("");
  const busy = fetcher.state !== "idle" || navigation.state !== "idle";
  const result = !busy && active ? fetcher.data : undefined;
  const target = rows.find(row => row.id === active?.id);
  const token = result && "token" in result ? result.token : undefined;
  const fresh = target?.canPreview && active?.version === revision(target);
  const feedback = result && ("error" in result && result.error ? <Banner tone="critical">{result.error}</Banner> :
    "message" in result && result.message ? <Banner tone="info">{result.message}</Banner> :
    token && !fresh ? <Banner tone="warning">Request changed. Check stock and price again.</Banner> : null);
  const go = (key: keyof typeof filters, next = 1) => {
    const search = new URLSearchParams(params);
    search.delete("case");
    if (key === "all") search.delete("focus"); else search.set("focus", key);
    search.set("page", String(next));
    setParams(search);
  };
  function send(row: Row, intent: "preview" | "confirm" | "verify") {
    if (busy || (intent === "verify" ? !row.canVerify : !row.canPreview)) return;
    if (intent === "confirm" && (!token || !fresh || target !== row)) return;
    setActive({ id: row.id, label: row.orderName || "Exchange", version: revision(row) });
    fetcher.submit({ intent, returnId: row.id, ...(intent === "confirm" && token ? { token } : {}) }, { method: "post" });
  }
  return <div className="xq"><BlockStack gap="400">
    <Card><BlockStack gap="300">
      <Text as="h2" variant="headingMd">Verified exchange value</Text>
      {retained.length ? <div className="xq-values">{retained.map(r => <div key={r.currency}>
        <Text as="p" variant="headingLg">{r.currency} {r.value}</Text><Text as="p" tone="subdued">{r.count} completed</Text>
      </div>)}</div> : <Text as="p">No verified completions yet.</Text>}
      <Text as="p" tone="subdued">Store total at the last Shopify checks, not profit. Open requests are excluded.</Text>
    </BlockStack></Card>
    {single ? <InlineStack><Button disabled={busy} onClick={() => go("all")}>All exchanges</Button></InlineStack> :
      <div role="group" aria-label="Filter exchanges" className="xq-filters">
        {(Object.keys(filters) as (keyof typeof filters)[]).map(key => <button key={key} type="button" disabled={busy}
          aria-pressed={key === focus} onClick={() => go(key)}>{filters[key]} <span>{counts[key]}</span></button>)}
      </div>}
    {!target && feedback && <div role="status">{active?.label}{feedback}</div>}
    {!rows.length && <Card><BlockStack gap="200">
      <Text as="h2" variant="headingMd">{single ? "Exchange not found" : counts.all ? "No exchanges in this view" : "No exchange requests yet"}</Text>
      {!single && (counts.all ? <InlineStack><Button onClick={() => go("all")}>All exchanges</Button></InlineStack> : <>
        <Text as="p">On Growth and Pro, customers can request another size or color for one eligible item. Review the request here before opening it in Shopify.</Text>
        <Link to="/app/billing">View plan and usage</Link>
      </>)}
    </BlockStack></Card>}
    {rows.map(row => {
      const d = row.details;
      const label = row.orderName || `Return ${row.id.slice(0, 8)}`;
      const quote = target === row && fresh && token;
      const waiting = fetcher.state !== "idle" && target === row;
      return <article key={row.id} aria-label={label}><Card><BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center" gap="200">
          <InlineStack blockAlign="center" gap="200">
            <Text as="h2" variant="headingMd"><Link to={`/returns/${encodeURIComponent(row.id)}`}>{label}</Link></Text>
            <Badge tone={row.canVerify ? row.operation === "exchange_complete" ? "success" : "info" : row.canPreview ? "attention" : undefined}>{status(row)}</Badge>
          </InlineStack>
          <Text as="p" tone="subdued">Requested {date.format(new Date(row.createdAt))}</Text>
        </InlineStack>
        {d ? <Comparison details={d} /> : <Text as="p">Replacement details unavailable.</Text>}
        <NextStep row={row} />
        {quote && d && <Banner title="Confirm exchange" tone="warning"><BlockStack gap="200">
          <Text as="p">Stock checked. Price and tax match. Confirm within 5 minutes or refresh. Tax: {d.currency} {d.tax} · Difference: {d.currency} 0.</Text>
          <Text as="p">Open the exchange for {d.to}? This does not ship an item or issue a refund.</Text>
          <InlineStack gap="200">
            <Button variant="primary" onClick={() => send(row, "confirm")}>Open exchange in Shopify</Button>
            <Button onClick={() => send(row, "preview")}>Refresh quote</Button>
            <Button onClick={() => setActive(undefined)}>Discard quote</Button>
          </InlineStack>
        </BlockStack></Banner>}
        <InlineStack gap="200" blockAlign="center">
          {row.canPreview && !quote && <Button variant="primary" disabled={busy} onClick={() => send(row, "preview")}>Check stock and price</Button>}
          {row.canPreview && data.advisor && <Button disabled={busy} icon={MagicIcon}
            disclosure={panel === row.id ? "up" : "down"} ariaExpanded={panel === row.id}
            onClick={() => setPanel(panel === row.id ? "" : row.id)}>Resolution Agent</Button>}
          {row.canVerify && <Button disabled={busy} onClick={() => send(row, "verify")}>Check completion</Button>}
          {row.orderUrl && <Button url={row.orderUrl} external>View Shopify order</Button>}
        </InlineStack>
        {panel === row.id && row.canPreview && data.advisor && <DecisionCard key={revision(row)} caseId={row.id} revision={row.revision} disabled={busy || !!quote} />}
        {target === row && <div role="status">{waiting ? "Checking exchange…" : feedback}</div>}
      </BlockStack></Card></article>;
    })}
    {pages > 1 && <InlineStack blockAlign="center" align="center" gap="300">
      <Button disabled={busy || page === 1} onClick={() => go(focus, page - 1)}>Previous</Button>
      <Text as="span">{page} of {pages}</Text>
      <Button disabled={busy || page === pages} onClick={() => go(focus, page + 1)}>Next</Button>
    </InlineStack>}
  </BlockStack></div>;
}
