import { useFetcher } from "@remix-run/react";
import { Badge, Banner, BlockStack, Box, Button, Card, Divider, InlineStack, Text, Thumbnail } from "@shopify/polaris";
import { ProductIcon } from "@shopify/polaris-icons";
import type { PreventionReport } from "../lib/agents/prevention.server";

function ratio(requested: number, sold: number) {
  return `${requested} of ${sold} units (${(100 * requested / sold).toFixed(1)}%)`;
}

function Variant({ data }: { data: PreventionReport["cards"][number] }) {
  const { comparison, reasons, action } = data;
  return <Card><BlockStack gap="300">
    <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", alignItems: "center", gap: 12, overflowWrap: "anywhere" }}>
      <Thumbnail source={data.image || ProductIcon} size="medium" alt="" />
      <BlockStack gap="100">
        <Text as="h3" variant="headingMd">{data.title}</Text>
        <Text as="p">{data.requests} {data.requests === 1 ? "request" : "requests"} · {data.previous} previously</Text>
      </BlockStack>
    </div>
    <Text as="p">{data.units} {data.units === 1 ? "unit" : "units"} requested{data.values.length ? ` · ${data.values.join(" · ")}` : ""}</Text>
    {!!data.unpriced && <Text as="p" tone="subdued">Value unavailable for {data.unpriced} units.</Text>}
    <Divider />
    <BlockStack gap="100">
      <Text as="h4" variant="headingSm">Reasons · now vs previous</Text>
      {reasons.map(r => <InlineStack key={r.label} align="space-between" gap="100">
        <Text as="span">{r.label}</Text><Text as="span">{`${r.current} vs ${r.previous}`}</Text>
      </InlineStack>)}
    </BlockStack>
    {comparison && <BlockStack gap="100">
      <InlineStack gap="200"><Text as="h4" variant="headingSm">Purchased in this period</Text>
        {comparison.elevated && <Badge tone="attention">Above baseline</Badge>}
      </InlineStack>
      <Text as="p">{ratio(comparison.requested, comparison.sold)} requested</Text>
      <Text as="p" tone="subdued">{comparison.otherSold ? `Other variants: ${ratio(comparison.otherRequested, comparison.otherSold)}` : "No other variants to compare."}</Text>
    </BlockStack>}
    {action ? <Box background="bg-surface-secondary" borderRadius="200" padding="300">
      <BlockStack gap="100"><Text as="h4" variant="headingSm">What to check · {reasons[0].label}</Text><Text as="p">{action}</Text></BlockStack>
    </Box> : <Text as="p" tone="subdued">Observation only. No clear next step from these data.</Text>}
  </BlockStack></Card>;
}

export function Findings({ report }: { report: PreventionReport }) {
  const { cards, start, end, trends, skipped, complete } = report;
  return <BlockStack gap="300">
    {!!skipped && <Banner tone="warning">{skipped} requests with missing or inconsistent lines were excluded.</Banner>}
    {!cards.length ? <Banner>No usable variant requests in the past 30 days.</Banner> : <>
      <Card><BlockStack gap="200">
        <Text as="h3" variant="headingMd">Request reasons · last 30 days vs previous 30</Text>
        <Text as="p" tone="subdued">{start.slice(0, 10)} to {end.slice(0, 10)} UTC · All request statuses, not completed returns.</Text>
        {trends.map(r => <InlineStack key={r.label} align="space-between" gap="100">
          <Text as="span">{r.label}</Text>
          <InlineStack gap="200"><Text as="span">{`${r.current} vs ${r.previous}`}</Text>
            {r.current > r.previous && <Badge>{`+${r.current - r.previous}`}</Badge>}
          </InlineStack>
        </InlineStack>)}
        <Text as="p" tone="subdued">Each request counts once overall and once per included variant. Item values are before discounts, not losses or savings.</Text>
      </BlockStack></Card>
      {!complete ? <Banner>Counts only for trends. Sales could not be fully verified, so rates and suggestions are hidden.</Banner> :
        <details><summary style={{ cursor: "pointer" }}>How comparisons work</summary>
          <Box paddingBlockStart="200"><BlockStack gap="200">
            <Text as="p">Only requests matched to fulfilled, non-cancelled, non-test Shopify orders placed in the same 30 days count towards the rate. Ordered units include later refunds and removals. Recent purchases have had less time to come back.</Text>
            <Text as="p">Above baseline means at least twice the rate for other variants and five percentage points higher, with five requesting orders, 20 units ordered and 50 other units. This is a signal, not proof of a cause.</Text>
            <Text as="p">Suggestions use local rules. A leading reason must appear across at least five orders. No sales match means no comparison. Checks cover up to 200 orders with 12 lines each.</Text>
          </BlockStack></Box>
        </details>}
      <Text as="h3" variant="headingMd">Variants to review · {cards.length} of {report.variants}</Text>
      <Text as="p" tone="subdued">Up to five by request count{complete ? ", then up to three more above the sales baseline." : "."}</Text>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 300px),1fr))", gap: 12, overflowWrap: "anywhere" }}>
        {cards.map((data, i) => <Variant key={i} data={data} />)}
      </div>
    </>}
  </BlockStack>;
}

export function PreventionAgent() {
  const fetcher = useFetcher<{ report?: PreventionReport; error?: string }>();
  const loading = fetcher.state !== "idle";
  const result = loading ? undefined : fetcher.data;
  return <BlockStack gap="300">
    <Card><BlockStack gap="200">
      <InlineStack align="space-between" gap="200" blockAlign="center">
        <InlineStack gap="200" blockAlign="center"><Text as="h2" variant="headingMd">Prevention Agent</Text><Badge>Pro</Badge></InlineStack>
        <Button loading={loading} onClick={() => fetcher.submit({ _action: "prevention" }, { method: "post", action: "/analytics" })}>
          {result?.report ? "Refresh analysis" : "Analyse requests"}
        </Button>
      </InlineStack>
      <Text as="p">Find recurring issues by variant and compare requests with Shopify orders. This check never changes products or orders.</Text>
      {result?.error && <Banner tone="warning">{result.error}</Banner>}
    </BlockStack></Card>
    {result?.report && <Findings report={result.report} />}
  </BlockStack>;
}
