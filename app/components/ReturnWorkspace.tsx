import { useState } from "react";
import type { SerializeFrom } from "@remix-run/node";
import { Link, useFetcher } from "@remix-run/react";
import { Badge, Checkbox, Banner, BlockStack, Button, Card, Divider, InlineStack, Text, TextField, Thumbnail } from "@shopify/polaris";
import { ProductIcon } from "@shopify/polaris-icons";
import type { loader, action } from "../routes/returns.$id";
import { refundLabel } from "../lib/refund-status";
import { DecisionCard } from "./DecisionCard";

type Data = SerializeFrom<typeof loader>;
type Props = { data: Data };
type RecordData = Data["record"];
const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
function stamp(iso: string) {
  const instant = Date.parse(iso);
  return Number.isFinite(instant) ? `${date.format(instant)} UTC` : "Date unavailable";
}
function label(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase().replaceAll("_", " ");
}

function Overview({ data: { record: r, orderUrl } }: Props) {
  return <Card><BlockStack gap="300">
    <InlineStack align="space-between" blockAlign="center" gap="200">
      <InlineStack gap="200" blockAlign="center">
        <Text as="h2" variant="headingMd">Return overview</Text>
        <Badge tone={r.status === "PENDING" ? "attention" : r.status === "REFUNDED" ? "success" : "info"}>{label(r.status)}</Badge>
      </InlineStack>
      {orderUrl && <Button external url={orderUrl}>Open order in Shopify</Button>}
    </InlineStack>
    <Text as="p" tone="subdued">{r.reason ? `${label(r.reason)} · ` : ""}Submitted {stamp(r.createdAt)}</Text>
    <Divider />
    {!r.items.length && <Text as="p">Item details unavailable. Check the original order in Shopify.</Text>}
    {r.items.map((item, i) => <div className="rw-line" key={i}>
      <Thumbnail source={item.image || ProductIcon} alt="" size="medium" />
      <div><Text as="p" fontWeight="semibold">{item.title}</Text>
        <Text as="p" tone="subdued">Quantity: {item.quantity ?? "Unknown"}{item.sku ? ` · SKU ${item.sku}` : ""}</Text></div>
      <Text as="p">{item.unit ? `${item.unit} each` : "Price unavailable"}</Text>
    </div>)}
    {(r.customerName || r.customerEmail || r.notes) && <details className="rw-contact">
      <summary>Customer and notes</summary>
      <BlockStack gap="100">
        {r.customerName && <Text as="p">{r.customerName}</Text>}
        {r.customerEmail && <Text as="p">{r.customerEmail}</Text>}
        {r.notes && <Text as="p">Notes: {r.notes}</Text>}
      </BlockStack>
    </details>}
  </BlockStack></Card>;
}

const risks = new Map([
  ["max_returns_per_customer", "Return frequency · Check earlier requests in the configured time window."],
  ["max_value_per_return", "Item value · Compare the request with your store’s value limit."],
  ["suspicious_email_domain", "Email domain · Review the order contact before deciding."],
  ["blocked_country", "Location · Check the order against your country rules."],
]);
function Evidence({ data: { record: r, review } }: Props) {
  const flagged = r.fraudSignals.length > 0 || review?.flagged;
  return <Card><BlockStack gap="300">
    <InlineStack align="space-between" gap="200" blockAlign="center">
      <Text as="h2" variant="headingMd">Policy at submission</Text>
      <Badge>{review?.recommendation === "approve" ? "Approval suggested then" : "Manual review"}</Badge>
    </InlineStack>
    {review ? <BlockStack gap="100">
      <Text as="p" fontWeight="semibold">{review.policy || "No matching rule recorded"}</Text>
      <Text as="p">{review.explanation}</Text>
      {review.deadline && <Text as="p">Return deadline: {stamp(review.deadline)}</Text>}
      {!!review.restockingFee && <Text as="p">Restocking fee: {review.restockingFee}%</Text>}
      <Text as="p" tone="subdued">This is the original assessment. Current rules may differ.</Text>
    </BlockStack> : <Text as="p">No verified policy snapshot. Check the original order in Shopify.</Text>}
    <Divider />
    <InlineStack gap="200" blockAlign="center"><Text as="h2" variant="headingMd">Risk assessment</Text>
      {flagged && <Badge tone="warning">Check before deciding</Badge>}</InlineStack>
    {flagged ? <BlockStack gap="200">
      {r.fraudSignals.map(flag => <Text key={flag.id} as="p">{risks.get(flag.signal) ?? "Additional risk signal · Review the original order."}</Text>)}
      {!r.fraudSignals.length && <Text as="p">The original policy check recorded a flag.</Text>}
      <Text as="p" tone="subdued">A signal is a reason to check, not proof of fraud.</Text>
    </BlockStack> : <Text as="p" tone="subdued">No risk signals recorded for this request.</Text>}
  </BlockStack></Card>;
}

const events = new Map([
  ["policy_review", "Policy evaluated"], ["suggest_resolution", "Resolution proposed"], ["status_sync", "Status updated"],
  ["sync_required", "Status check requested"], ["approve", "Return approved"], ["deny", "Return declined"],
  ["refund_confirmed", "Refund confirmed"], ["refund_reconciled", "Refund verified against Shopify"],
  ["refund_checked", "Payment status checked"], ["exchange_opened", "Exchange opened"], ["exchange_complete", "Exchange completed"],
  ["exchange_cancelled", "Exchange cancelled"], ["exchange_open", "Exchange reopened"],
  ["denial_email_sent", "Decline email sent"], ["denial_email_failed", "Decline email failed"],
  ["refund_email_sent", "Refund email sent"], ["refund_email_failed", "Refund email failed"],
]);
const actors = new Map([["admin", "Merchant"], ["policy", "Policy rules"], ["agent", "Agent"], ["shopify", "Shopify"],
  ["shopify_sync", "Shopify sync"], ["shopify_webhook", "Shopify update"], ["system", "System"]]);
function Timeline({ record }: { record: RecordData }) {
  return <Card><BlockStack gap="300">
    <Text as="h2" variant="headingMd">Activity timeline</Text>
    <ol className="rw-history">
      {record.decisionLogs.map(log => <li key={log.id}>
        <Text as="p" fontWeight="semibold">{events.get(log.action) ?? label(log.action)}</Text>
        <Text as="p" tone="subdued">{actors.get(log.actor) ?? "System"} · {stamp(log.createdAt)}</Text>
      </li>)}
      <li><Text as="p" fontWeight="semibold">Request submitted</Text><Text as="p" tone="subdued">{stamp(record.createdAt)}</Text></li>
    </ol>
  </BlockStack></Card>;
}

function FinancialSummary({ record: r }: { record: RecordData }) {
  return <Card><BlockStack gap="300">
    <Text as="h2" variant="headingMd">Financial summary</Text>
    <div className="rw-total">
      <Text as="p" tone="subdued">Item value at submission</Text>
      <Text as="p" variant="headingLg">{r.itemValue ?? "Unavailable"}</Text>
    </div>
    {r.status === "REFUNDED" ? <BlockStack gap="100">
      <Text as="p">Refund recorded</Text>
      <Text as="p" variant="headingMd">{r.refund ?? "Check amount in Shopify"}</Text>
    </BlockStack> : r.exchangeValue ? <BlockStack gap="100">
      <Text as="p">Completed exchange · last verification</Text>
      <Text as="p" variant="headingMd">{r.exchangeValue}</Text>
      <Text as="p" tone="subdued">Item value, not additional revenue.</Text>
    </BlockStack> : <Text as="p" tone="subdued">Item value is not a refund quote. Check discounts and tax in Shopify.</Text>}
    {r.exchangeRequested && <>
      <Divider />
      <Text as="p" fontWeight="semibold">{r.operation === "exchange_cancelled" ? "Exchange cancelled" :
        r.operation === "exchange_complete" ? "Exchange completed" : r.mode === "exchange" ? "Exchange in progress" : "Exchange requested"}</Text>
      <Link to={`/app/exchanges?case=${encodeURIComponent(r.id)}`}>View requested replacement</Link>
    </>}
  </BlockStack></Card>;
}

const guidance = {
  locked: "An action is in progress or requires verification. Check Shopify before retrying.",
  stale: "The latest return status could not be verified. Check Shopify and refresh this page.",
  fee: "Review the restocking fee in Shopify before issuing any refund.",
  exchange: "Review processing and fulfillment in Exchanges. No refund can be issued here.",
  closed: "No further decision is available here. Check the order in Shopify for the latest details.",
};

function ManualReply({ followUp }: { followUp: NonNullable<Data["followUp"]> }) {
  const [label, setLabel] = useState(false);
  const message = label ? followUp.label : followUp.draft;
  return <Card><BlockStack gap="300">
    <Text as="h2" variant="headingMd">Manual follow-up</Text>
    <p>Check Shopify for updates and prior notifications before using this draft. Nothing is sent here.</p>
    <Checkbox label="I have a verified return label to attach" checked={label} onChange={setLabel} />
    <TextField readOnly autoComplete="off" label="Select and copy" multiline={5}
      value={`${message.subject}\n\n${message.status}\n\n${message.text}`} />
    {label && <p>Attach the correct label separately before sending.</p>}
  </BlockStack></Card>;
}

export function ReturnWorkspace({ data }: Props) {
  const { record: r, proposal } = data;
  const [note, setNote] = useState("");
  const fetcher = useFetcher<typeof action>();
  const result = fetcher.data;
  const busy = fetcher.state !== "idle";
  const reviewing = r.mode === "review";
  const payable = r.mode === "refund";
  // The server binds confirmations to the revision. Hide outdated prompts after revalidation too.
  const revision = JSON.stringify([r.id, r.updatedAt, r.mode, r.exchangeRequested, r.fraudSignals]);
  const [started, setStarted] = useState("");
  const candidate = result && "token" in result && result.token && result.target ? result : null;
  const preview = candidate && started === revision && !busy && (candidate.target === "process_refund" ? payable :
    reviewing && (candidate.target === "deny" || (candidate.target === "approve" && !r.exchangeRequested))) ? candidate : null;
  function submit(intent: string, confirmationToken = "") {
    if (busy) return;
    setStarted(intent.startsWith("preview_") ? revision : "");
    fetcher.submit({ _action: intent, confirmationToken, note: reviewing ? note : "" }, { method: "post" });
  }
  return <div className="rw"><div className={`rw-layout${r.mode === "verify" || r.mode === "locked" || r.mode === "stale" ? " rw-urgent" : ""}`}>
    <div className="rw-main">
      <div className="rw-overview"><Overview data={data} /></div>
      <Evidence data={data} />
      {reviewing && r.advisor && <DecisionCard key={revision} revision={r.updatedAt} disabled={busy || !!preview} />}
    </div>
    <div className="rw-side">
      <div className="rw-finance"><FinancialSummary record={r} /></div>
      <div className="rw-decision"><Card><BlockStack gap="300">
        <Text as="h2" variant="headingMd">{r.mode === "verify" ? "Payment verification" : "Your decision"}</Text>
        {r.mode === "verify" ? <Banner title={refundLabel(r.operation) ?? "Verify payment"} tone={r.operation === "failed_refund" ? "critical" : "warning"}>
          <BlockStack gap="200">
            <Text as="p">Do not issue another refund. This check never sends money. If Shopify confirms payment, we update this return and notify the customer if an email is available.</Text>
            <Button disabled={busy} loading={busy} onClick={() => submit("verify_refund")}>Check refund in Shopify</Button>
          </BlockStack>
        </Banner> : r.mode !== "review" && r.mode !== "refund" && <Banner tone={r.mode === "closed" || r.mode === "exchange" ? "info" : "warning"}>{guidance[r.mode]}</Banner>}
        {reviewing && <>
          {proposal && <Banner title="Saved agent suggestion · not a decision">
            <BlockStack gap="200">
              <Text as="p">{label(proposal.recommendation)}: {proposal.reason}</Text>
              <Button disabled={busy || !!preview} onClick={() => setNote(proposal.reason)}>Use as internal draft</Button>
            </BlockStack>
          </Banner>}
          {r.exchangeRequested && <Text as="p">Use Exchanges to review the replacement before deciding.</Text>}
          <TextField autoComplete="off" label="Internal decision note" value={note} onChange={setNote}
            multiline={2} maxLength={500} disabled={busy || !!preview} helpText="Optional. This note is not a customer reply." />
        </>}
        {preview ? <Banner tone="warning" title="Confirm your decision">
          <BlockStack gap="300">
            {"amount" in preview ? <>
              <Text as="p">After discounts: {preview.currency} {preview.subtotal} · Tax: {preview.currency} {preview.tax}</Text>
              <Text as="p">Refund {preview.currency} {preview.amount} to the original payment method? Shipping is excluded. No inventory will be restocked.</Text>
            </> : <Text as="p">{preview.target === "approve" ? "Approve this return" : "Decline this return"}? No money will be refunded.</Text>}
            <Button variant="primary" disabled={busy} onClick={() => { if (preview.target && preview.token) submit(preview.target, preview.token); }}>
              {preview.target === "process_refund" ? "Confirm refund" : preview.target === "approve" ? "Confirm approval" : "Confirm denial"}
            </Button>
            <Button disabled={busy} onClick={() => setStarted("")}>Discard preview</Button>
          </BlockStack>
        </Banner> : reviewing ? <InlineStack gap="200">
          {!r.exchangeRequested && <Button disabled={busy} onClick={() => submit("preview_approve")}>Review approval</Button>}
          <Button tone="critical" disabled={busy} onClick={() => submit("preview_deny")}>Review denial</Button>
        </InlineStack> : payable && <Button disabled={busy} onClick={() => submit("preview_refund")}>Preview refund</Button>}
        <div aria-live="polite">
          {busy ? <Text as="p" tone="subdued">Checking the request…</Text> : <>
            {started && candidate && !preview && <Banner tone="warning">This request changed. Review it again before confirming.</Banner>}
            {result && "notice" in result && result.notice && <Banner tone="info">{result.notice}</Banner>}
            {result && "error" in result && result.error && <Banner tone="critical">{result.error}</Banner>}
            {result && "success" in result && result.success && <Banner tone="success">{result.message}</Banner>}
          </>}
        </div>
      </BlockStack></Card></div>
      {data.followUp && <ManualReply key={revision} followUp={data.followUp} />}
      <Timeline record={r} />
    </div>
  </div></div>;
}
