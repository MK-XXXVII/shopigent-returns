import { useState } from "react";
import { Link, useFetcher, useNavigation, useSearchParams } from "@remix-run/react";
import { Badge, BlockStack, Button, Card, InlineStack, Select, Text, TextField, Thumbnail } from "@shopify/polaris";
import { MagicIcon, ProductIcon } from "@shopify/polaris-icons";
import type { QueueData } from "../lib/return-queue.server";
import { DecisionCard } from "./DecisionCard";

type Row = QueueData["rows"][number];
const reasons = {
  wrong_size: "Wrong size", defective: "Defect reported", wrong_item: "Wrong item", not_as_described: "Not as described",
  color_style: "Colour or style", duplicate: "Duplicate", changed_mind: "Changed mind", other: "Other",
};
const statuses = {
  PENDING: "Pending", APPROVED: "Approved", DENIED: "Denied", SHIPPED: "Shipped",
  REFUNDED: "Refunded", EXCHANGE: "Exchange", CLOSED: "Closed",
};
const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function RequestCard({ row, advisor }: { row: Row; advisor: boolean }) {
  const [open, setOpen] = useState(false);
  const label = row.orderName || `Request ${row.id.slice(0, 8)}`;
  const refunded = row.status === "REFUNDED";
  const tone = row.status === "PENDING" ? "attention" : refunded ? "success" : row.status === "DENIED" ? "critical" : undefined;
  return <article aria-label={label}><Card><BlockStack gap="300">
    <div className="rq-item">
      <Thumbnail source={row.image || ProductIcon} alt="" size="medium" />
      <BlockStack gap="100">
        <InlineStack gap="200" blockAlign="center">
          <Text variant="headingMd" as="h2">{label}</Text>
          <Badge tone={tone}>{row.auto ? "Auto-approved" : statuses[row.status]}</Badge>
          {row.flagged && <Badge tone="warning">Check risk signals</Badge>}
          {row.exchange && row.status !== "EXCHANGE" && <Badge tone="info">Exchange requested</Badge>}
        </InlineStack>
        <Text as="p" fontWeight="medium">{row.title}{row.more > 0 ? ` + ${row.more} more` : ""}</Text>
        <Text as="p" tone="subdued">{row.reason ? `${reasons[row.reason]} · ` : ""}{date.format(new Date(row.createdAt))}</Text>
      </BlockStack>
      <div className="rq-money">
        <Text as="p" tone="subdued">{refunded ? "Refund recorded" : "Item value"}</Text>
        <Text as="p" variant="headingMd">{row.amount ?? "Unavailable"}</Text>
      </div>
      <div className="rq-actions">
        <Link to={`/returns/${encodeURIComponent(row.id)}`} className="rq-primary" aria-label={`View request ${label}`}>View request</Link>
        {advisor && row.ready && <Button icon={MagicIcon} disclosure={open ? "up" : "down"} ariaExpanded={open}
          onClick={() => setOpen(!open)}>Resolution Agent</Button>}
      </div>
    </div>
    {row.payment ? <div className="rq-notice">{row.payment}. Do not send another refund. Verify the payment in Shopify.</div>
      : row.status === "PENDING" && !row.ready && <div className="rq-notice">Check status in Shopify before acting. This request is linked or already in progress.</div>}
    {advisor && row.ready && open && <DecisionCard caseId={row.id} revision={row.updatedAt} disabled={false} />}
  </BlockStack></Card></article>;
}

const priorities = { all: "All requests", ready: "Ready for review", risk: "Risk signals", payment: "Check refunds", exchange: "Exchanges" };
const focusKeyList = Object.keys(priorities) as (keyof typeof priorities)[];
const statusOptions = [{ label: "All statuses", value: "all" }, ...Object.entries(statuses).map(([value, label]) => ({ value, label }))];
const sortOptions = [{ label: "Newest first", value: "newest" }, { label: "Oldest first", value: "oldest" }];

type Change = { status?: string; focus?: string; sort?: string; page?: number };
export function ReturnQueue({ initial }: { initial: QueueData }) {
  const [params, setParams] = useSearchParams();
  const navigation = useNavigation();
  const search = useFetcher<QueueData | { error: string }>();
  const [term, setTerm] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [invalid, setInvalid] = useState(false);
  const busy = navigation.state !== "idle" || search.state !== "idle";
  const result = search.data;
  const data = result && "rows" in result && result.shop === initial.shop ? result : initial;
  const { status, sort, focus, counts, page, pages, total, rows, advisor } = data;
  const filtered = !!submitted || status !== "all" || focus !== "all";
  const failed = result && "error" in result;
  const error = invalid ? "Enter at least 2 characters." : failed ? result.error : undefined;

  function update(change: Change, query = term.trim()) {
    if (busy) return;
    if (query.length === 1) { setInvalid(true); return; }
    const fields = { status: change.status ?? status, sort: change.sort ?? sort, focus: change.focus ?? focus,
      page: String(change.page ?? 1) };
    setSubmitted(query);
    setInvalid(false);
    if (query) {
      search.submit({ _action: "search_returns", q: query, ...fields }, { method: "post", action: "/returns?index" });
    } else {
      // Only non-personal filters travel in the URL or survive browser navigation.
      const next = new URLSearchParams(params);
      next.delete("q");
      for (const [key, value] of Object.entries(fields)) {
        if (["all", "newest", "1"].includes(value)) next.delete(key);
        else next.set(key, value);
      }
      setParams(next, { preventScrollReset: !change.page });
    }
  }
  function reset() {
    setTerm("");
    update({ status: "all", sort: "newest", focus: "all" }, "");
  }
  function turn(target: number) {
    update({ page: target }, submitted);
    document.getElementById("rq-start")?.scrollIntoView({ block: "start" });
    document.getElementById("rq-start")?.focus({ preventScroll: true });
  }
  return <div className="rq" id="rq-start" tabIndex={-1} aria-busy={busy}><BlockStack gap="300">
    <Card><BlockStack gap="300">
      <form className="rq-controls" method="post" onSubmit={event => { event.preventDefault(); update({}); }}>
        <TextField label="Search returns" autoComplete="off" placeholder="Order, request ID or customer alias" value={term}
          disabled={busy} maxLength={80} onChange={value => { setInvalid(false); setTerm(value); }} error={error}
          clearButton onClearButtonClick={() => { setTerm(""); update({}, ""); }} />
        <Button submit disabled={busy}>Search</Button>
        <Select label="Status" value={status} options={statusOptions} disabled={busy} onChange={value => update({ status: value })} />
        <Select label="Sort" value={sort} options={sortOptions} disabled={busy} onChange={value => update({ sort: value })} />
      </form>
      <div role="group" aria-label="Priority filters" className="rq-priorities">
        {focusKeyList.map(key => <button type="button" key={key} aria-pressed={key === focus} disabled={busy}
          onClick={() => update({ focus: key })}><span>{priorities[key]}</span><strong>{failed ? "—" : counts[key]}</strong></button>)}
      </div>
      <InlineStack align="space-between" blockAlign="center" gap="200">
        <Text as="p" tone="subdued">Counts reflect search and status. A request can appear in more than one group.</Text>
        {(filtered || term || sort !== "newest") && <Button variant="plain" disabled={busy} onClick={reset}>Clear filters</Button>}
      </InlineStack>
    </BlockStack></Card>
    {!failed && <>
    <div className="rq-summary" role="status">
      <Text as="p" fontWeight="semibold">{busy ? "Updating requests…" : `${total} ${total === 1 ? "request" : "requests"} · Page ${page} of ${pages}`}</Text>
      <Text as="p" tone="subdued">{term.trim() !== submitted ? "Press Search to apply your changes." : "Item values are not refund quotes."}</Text>
    </div>
    {rows.length === 0 && !busy && <Card><BlockStack gap="200">
      <Text as="h2" variant="headingMd">{filtered ? "No matching requests" : "No returns yet"}</Text>
      <Text as="p">{filtered ? "Change the search or clear the filters to see all requests." : "New requests will appear here after customers submit them."}</Text>
      {!filtered && <Link to="/settings">Check portal setup</Link>}
    </BlockStack></Card>}
    {rows.map(row => <RequestCard key={`${row.id}:${row.updatedAt}:${row.flagged}:${advisor}:${row.ready}`} row={row} advisor={advisor} />)}
    {pages > 1 && <div className="rq-pages"><Button disabled={busy || page === 1} onClick={() => turn(page - 1)}>Previous</Button>
      <Text as="span">Page {page} of {pages}</Text>
      <Button disabled={busy || page === pages} onClick={() => turn(page + 1)}>Next</Button></div>}
    </>}
  </BlockStack></div>;
}
