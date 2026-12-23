import { useState } from "react";
import { Link, useSearchParams } from "@remix-run/react";
import { Badge, Banner, BlockStack, Button, Card, Divider, Icon, InlineStack, Text, Thumbnail } from "@shopify/polaris";
import { ChartVerticalIcon, ChevronRightIcon, ExchangeIcon, ProductIcon, ReceiptIcon } from "@shopify/polaris-icons";
import type { DashboardData } from "../lib/dashboard.server";
import { refundLabel } from "../lib/refund-status";
import { CommandCenter } from "./CommandCenter";

type Props = { data: DashboardData };
type Entry = DashboardData["recentReturns"][number];
const detail = (row: Entry) => `/returns/${encodeURIComponent(row.id)}`;
const label = (row: Entry) => row.orderName || `Request ${row.id.slice(0, 8)}`;
const date = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function Alerts({ data: { queue, usage, unverified } }: Props) {
  const [params, setParams] = useSearchParams();
  function showRefunds(page: number) {
    const next = new URLSearchParams(params);
    next.set("refundPage", String(page));
    setParams(next, { preventScrollReset: true });
  }
  return <>
    {queue.total > 0 && <Banner title={`Refunds to check (${queue.total})`} tone="warning">
      <BlockStack gap="300">
        <Text as="p">Open a return to check its payment in Shopify. Do not send a second refund.</Text>
        {queue.rows.map(r => <InlineStack key={r.id} gap="200" align="space-between" blockAlign="center">
          <Link to={`/returns/${encodeURIComponent(r.id)}`}>{r.orderName || "Return"} · {r.id.slice(0, 8)}</Link>
          <Text as="span">{refundLabel(r.operation)}</Text>
        </InlineStack>)}
        {queue.pages > 1 && <InlineStack gap="200" blockAlign="center">
          <Button disabled={queue.page === 1} onClick={() => showRefunds(queue.page - 1)}>Previous</Button>
          <Text as="span">Page {queue.page} of {queue.pages}</Text>
          <Button disabled={queue.page === queue.pages} onClick={() => showRefunds(queue.page + 1)}>Next</Button>
        </InlineStack>}
      </BlockStack>
    </Banner>}
    {(usage.warning || unverified) && <Banner tone="warning" title={unverified ? "Check your subscription" : "Portal usage"}>
      <BlockStack gap="200">
        {unverified && <Text as="p">We could not verify your subscription. Free limits apply temporarily.</Text>}
        <Text as="p">{usage.remaining === 0 ? "New portal requests are paused. Help customers directly." :
          `${usage.remaining} new requests left in this period.`} Existing returns can still be completed.</Text>
        <Link to="/app/billing">View plan and usage</Link>
      </BlockStack>
    </Banner>}
  </>;
}

function Setup({ data }: Props) {
  const steps = [
    ["/policies", "Check your return policy", data.activePolicies ? "Review your active rules and their priority." : "Choose the return window and item limit."],
    ["/settings", "Share the portal", "Copy the portal link in Settings. Add it to your store navigation and test the link."],
    ["/returns", "Review requests", "When a request arrives, check the items and decide what to do next."],
  ];
  return <Card><BlockStack gap="300">
    <Text as="h2" variant="headingLg">Set up returns</Text>
    <Text as="p" tone="subdued">No requests yet. Start with your policy, then make it easy for customers to find the portal.</Text>
    {steps.map(([path, title, copy], i) => <Link className="sg-row" key={path} to={path}>
      <span className="sg-step">{i + 1}</span><span><strong>{title}</strong><span className="sg-muted">{copy}</span></span>
      <Icon source={ChevronRightIcon} />
    </Link>)}
  </BlockStack></Card>;
}

function Product({ row }: { row: Entry }) {
  return <div className="sg-product">
    <Thumbnail source={row.image || ProductIcon} alt="" size="medium" />
    <div><Text as="p" fontWeight="semibold">{label(row)} · {row.title}{row.more > 0 ? ` + ${row.more} more` : ""}</Text>
      <Text as="p" tone="subdued">Submitted {date(row.createdAt)}</Text></div>
  </div>;
}

function Priorities({ data }: Props) {
  const { stats, nextCase: row } = data;
  if (!stats.totalReturns) return <Setup data={data} />;
  return <Card><BlockStack gap="300">
    <InlineStack align="space-between" gap="200" blockAlign="center">
      <Text as="h2" variant="headingLg">{row ? "Next to review" : stats.pendingReturns ? "Check pending requests" : "No pending requests"}</Text>
      <Link to="/returns?status=PENDING">{stats.pendingReturns} pending</Link>
    </InlineStack>
    {row ? <div className="sg-next">
      <BlockStack gap="200">
        <Product row={row} />
        <InlineStack gap="200">
          {row.flagged && <Badge tone="warning">Check risk signals</Badge>}
          {row.exchange && <Badge tone="info">Exchange requested</Badge>}
        </InlineStack>
      </BlockStack>
      <Link className="sg-cta" to={detail(row)}>Review request</Link>
    </div> : <Text as="p" tone="subdued">{stats.pendingReturns ? "Some requests are linked to Shopify or already in progress. Check their status before acting." : "New requests will appear here, oldest first."}</Text>}
    <Divider />
    <InlineStack align="space-between" gap="200">
      <Link to="/app/exchanges">Exchanges · {stats.exchangeChecks} pending, {stats.openExchanges} open</Link>
      <Link to="/policies">{data.activePolicies ? "Review policies" : "No active policy · Set one up"}</Link>
    </InlineStack>
  </BlockStack></Card>;
}

function Metrics({ data: { stats, retained, trend } }: Props) {
  const max = Math.max(1, ...trend.map(d => d.count));
  return <div className="sg-metrics">
    <Card><BlockStack gap="200">
      <InlineStack gap="200" blockAlign="center"><span className="sg-mark"><Icon source={ExchangeIcon} /></span>
        <Text as="h2" variant="headingMd">Completed exchanges</Text></InlineStack>
      {retained.length ? retained.map(r => <InlineStack key={r.currency} align="space-between" gap="100" blockAlign="center">
        <Text as="p" variant="headingLg">{r.currency} {r.value}</Text><Text as="p" tone="subdued">{r.count} completed</Text>
      </InlineStack>) : <Text as="p">No completed exchanges verified yet.</Text>}
      <Text as="p" tone="subdued">Item value at last verification, not profit or additional revenue.</Text>
      <Link to="/app/exchanges">Check exchanges</Link>
    </BlockStack></Card>
    <Card><BlockStack gap="200">
      <InlineStack gap="200" blockAlign="center"><span className="sg-mark"><Icon source={ReceiptIcon} /></span>
        <Text as="h2" variant="headingMd">Refunds · all time</Text></InlineStack>
      <Text as="p" variant="headingLg">{stats.totalRefunded === "—" ? "No refunds recorded" : stats.totalRefunded}</Text>
      <Text as="p" tone="subdued">By currency. Unverified amounts are not added to totals.</Text>
      <Link to="/returns?status=REFUNDED">See refunded requests</Link>
    </BlockStack></Card>
    <Card><BlockStack gap="200">
      <InlineStack gap="200" blockAlign="center"><span className="sg-mark"><Icon source={ChartVerticalIcon} /></span>
        <Text as="h2" variant="headingMd">Requests · 7 days</Text></InlineStack>
      <div className="sg-trend">{trend.map(d => <div key={d.date} role="img" aria-label={`${date(d.date)} UTC: ${d.count} requests`} title={date(d.date)}>
        <span>{d.count}</span><span className="sg-bar" style={{ height: Math.max(2, 34 * d.count / max), opacity: d.count ? 1 : 0.2 }} />
        <span className="sg-muted">{d.date.slice(8)}</span>
      </div>)}</div>
      <Link to="/analytics">Open analytics</Link>
    </BlockStack></Card>
  </div>;
}

function Recent({ data: { stats, recentReturns } }: Props) {
  const [expanded, setExpanded] = useState(false);
  return <Card><BlockStack gap="300">
    <InlineStack align="space-between" gap="200" blockAlign="center">
      <Text as="h2" variant="headingMd">Recent requests</Text><Link to="/returns">View all ({stats.totalReturns})</Link>
    </InlineStack>
    <Text as="p" tone="subdued">Approved in the last 24 hours and still open: {stats.approvedToday}</Text>
    {recentReturns.slice(0, expanded ? 10 : 4).map(row => <div className="sg-feed" key={row.id}>
      <Product row={row} />
      <InlineStack gap="300" blockAlign="center"><Badge>{row.status.toLowerCase()}</Badge>
        <Link to={detail(row)} aria-label={`View ${label(row)}`}>View</Link></InlineStack>
    </div>)}
    {recentReturns.length > 4 && <Button variant="plain" onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show more"}</Button>}
  </BlockStack></Card>;
}

export function DashboardView({ data }: Props) {
  return <div className="sg-home"><BlockStack gap="500">
    <Alerts data={data} />
    <Priorities data={data} />
    <CommandCenter key={data.unverified ? "unverified" : data.tier} data={data} />
    <Metrics data={data} />
    {data.stats.totalReturns > 0 && <Recent data={data} />}
    <footer><InlineStack align="space-between" gap="200"><Link to="/settings">Portal setup</Link>
      <Link to="/app/billing">Plan and usage · {data.usage.used} used this period</Link></InlineStack></footer>
  </BlockStack></div>;
}
