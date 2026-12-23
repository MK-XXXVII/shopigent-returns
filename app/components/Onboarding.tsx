import { useState } from "react";
import { Link, useFetcher } from "@remix-run/react";
import { Badge, Banner, BlockStack, Button, Card, Checkbox, Divider, InlineStack, Text, TextField } from "@shopify/polaris";
import type { DashboardData } from "../lib/dashboard.server";
import type { action } from "../routes/_index";
import { useSetupPath } from "./SetupLink";

const steps = ["Welcome", "Return policy", "Refunds & exchanges", "Customer portal", "Notifications", "Test returns", "Final checks"];
const guides = ["getting-started", "policies", "workflows", "return-portal", "faq", "policies", "return-portal"];
type Props = { data: DashboardData };

function Checklist({ data }: Props) {
  const { setup, tier, unverified, usage } = data;
  const exchange = setup.exchanges && tier !== "free" && !unverified;
  const checks = [
    setup.rulesReady ? `${setup.active} active ${setup.active === 1 ? "policy" : "policies"} checked` : "Review active policies",
    exchange ? "Refunds and eligible exchanges" : "Refund requests only",
    setup.branded ? "Saved portal settings" : "Default portal design",
    setup.mail ? "Email configured · delivery not verified" : "Email configuration missing",
    setup.tested ? "Sample reviewed against current rules" : "Repeat the sample with current rules",
    unverified ? "Plan not verified" : usage.remaining === 0 ? "No requests remaining" : "Request capacity available",
  ];
  return <ul className="sg-checks">{checks.map(line => <li key={line}>{line}</li>)}</ul>;
}

export function Onboarding({ data }: Props) {
  const { setup, tier, unverified, usage } = data;
  const { step, revision, rulesReady, tested } = setup;
  const path = useSetupPath();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const reply = fetcher.data;
  const sample = reply && "rows" in reply ? reply : null;
  const [days, setDays] = useState("30");
  const [amount, setAmount] = useState("100");
  const [offer, setOffer] = useState(setup.exchanges);
  const newRule = !setup.active && !setup.inactive;
  const ready = rulesReady && tested && setup.mail && !unverified && usage.remaining !== 0;
  const compact = setup.paused || (!revision && data.stats.totalReturns > 0) || step === 7;
  const submit = (intent: string, fields: Record<string, string> = {}) => {
    if (!busy) fetcher.submit({ _action: `setup_${intent}`, revision: String(revision), ...fields },
      { method: "post", action: path("/?index"), preventScrollReset: true });
  };
  const warning = reply && "error" in reply && <Banner tone="warning">{reply.error}</Banner>;
  if (compact) return <Card><BlockStack gap="300">
    <InlineStack align="space-between" blockAlign="center" gap="300">
      <Text as="h2" variant="headingMd">{step === 7 ? ready ? "Setup guide complete" : "Recheck setup" :
        setup.paused ? `Setup paused · Step ${step + 1} of 7` : "Return settings"}</Text>
      <Button loading={busy} onClick={() => submit(step === 7 ? "restart" : "resume")}>
        {step === 7 ? "Review setup" : setup.paused ? "Resume setup" : "Open setup guide"}
      </Button>
    </InlineStack>
    {step === 7 && (ready ? <Text as="p">Test email delivery and the customer flow before sharing the link in <Link to={path("/settings")}>Settings</Link>. Nothing was published.</Text> : <Checklist data={data} />)}
    {warning}
  </BlockStack></Card>;

  const valid = /^[1-9]\d{0,3}$/.test(days) && Number(days) <= 3650 && /^(0|[1-9]\d{0,7})(\.\d{1,2})?$/.test(amount) && Number(amount) > 0;
  const disabled = [false, newRule ? !valid : !rulesReady, false, false, false, !rulesReady, !ready][step];
  const primary = ["Start setup", newRule ? "Enable manual policy" : "Use active policies", "Save preferences",
    setup.branded ? "Use saved design" : "Use default design", "Continue", sample ? "Review setup" : "Run sample returns", "Finish setup"];
  function advance() {
    if (step === 1 && newRule) return submit("create", { days, amount });
    if (step === 2) return submit("preferences", { exchanges: offer ? "on" : "off" });
    if (step === 5) return sample ? submit("review", { stamp: sample.stamp }) : submit("sample");
    submit(step === 6 ? "finish" : "next");
  }
  return <Card><BlockStack gap="400">
    <InlineStack align="space-between" blockAlign="center" gap="200">
      <Text as="h2" variant="headingLg">Set up returns</Text><Badge tone="info">{`Step ${step + 1} of 7`}</Badge>
    </InlineStack>
    <div className="sg-guide">
      <ol aria-label="Setup progress">{steps.map((label, i) => <li key={label} aria-label={label} aria-current={i === step ? "step" : undefined}>
        <span>{i < step ? "✓" : i + 1}</span><span>{label}</span></li>)}</ol>
      <BlockStack gap="300">
        <Text as="h3" variant="headingMd"><span role="status">{step ? steps[step] : "Welcome to Shopigent Returns"}</span></Text>
        {step === 0 && <>
          <p>Set the rules for returns, choose what customers can request and try two sample orders before sharing your portal.</p>
          <p>We save completed steps for your store. Pausing discards unsaved edits.</p>
          <InlineStack gap="300"><Link to="/policies">Policies</Link><Link to="/settings">Portal settings</Link><Link to="/returns">Requests</Link></InlineStack>
        </>}
        {step === 1 && <>
          {newRule ? <>
            <p>Start with manual review. Adjust the examples to match your published policy.</p>
            <div className="sg-limits">
              <TextField autoComplete="off" label="Days from purchase" type="number" min={1} max={3650} value={days} disabled={busy} onChange={setDays} />
              <TextField autoComplete="off" label="Item limit (shop currency)" type="number" min={0.01} step={0.01} value={amount} disabled={busy} onChange={setAmount} />
            </div>
            {!valid && <Text as="p" tone="critical">Use 1–3650 days and a positive amount up to 99999999.99.</Text>}
            <p>Enabling saves an active rule. No fee or label required. Outside these limits you still review exceptions. No automatic refunds.</p>
          </> : <p>{rulesReady ? `${setup.active} active. We’ll use your existing rules in priority order.` : "Enable a policy with a purchase window and item limit. Check incomplete rules before continuing."}</p>}
          <Link to={path("/policies")}>{tier === "pro" && !unverified ? "Try Policy Agent or edit policies" : "Manage policies"}</Link>
        </>}
        {step === 2 && <>
          <p>Customers can request a refund. You review it before money moves. An exchange may keep the sale, but shipping can add costs.</p>
          <Checkbox checked={offer} disabled={busy} label="Offer exchanges when my plan allows" onChange={setOffer} />
          <p>{unverified ? "Plan not verified. Exchanges stay unavailable until eligibility is confirmed." : tier === "free" ? "Exchanges require Growth or Pro. This preference also applies after an upgrade." : "Only eligible replacements appear. Requests do not reserve stock."}</p>
          <p>Saving affects new requests immediately. It does not change your plan or existing cases.</p>
        </>}
        {step === 3 && <>
          <p>{setup.branded ? "Your saved design is applied." : "The default design works without a logo."} Preview your logo, colors and instructions, or ask Portal Assistant for a draft based on active policies.</p>
          <p>Saving in Settings updates your portal. Use “Return to setup” to come back here.</p>
          <Link to={path("/settings")}>Customize portal</Link>
        </>}
        {step === 4 && <>
          <p>{setup.mail ? "Email configured. Delivery is not verified." : "Email configuration missing. Contact support before sharing the portal."}</p>
          <p>Check that verification codes and return updates arrive in a test inbox before launch. This guide sends no email.</p>
          <Link to={path("/settings")}>{setup.contact ? "Review public support email" : "Add a support email (optional)"}</Link>
        </>}
        {step === 5 && <>
          <p>Two fulfilled sample orders, one item worth 50 in shop currency each, no risk flags. This tests policy logic only, not stock, currency conversion or payments.</p>
          <p>No customer data, emails, refunds or request usage.</p>
          {!rulesReady && <Link to={path("/policies")}>Check your active policies</Link>}
          {sample && <div role="status" className="sg-results">{sample.rows.map(row => <div key={row.days} data-match={row.matched}>
            <strong>Day {row.days} · {row.recommendation === "approve" ? "Suggest approval" : "Manual review"}</strong>
            <p>{row.explanation}</p>
          </div>)}</div>}
        </>}
        {step === 6 && <>
          <Checklist data={data} />
          {(!rulesReady || !tested) && <p>Review your policies, then go back and rerun the samples.</p>}
          {(!rulesReady || !tested) && <Link to={path("/policies")}>Review policies</Link>}
          {(unverified || usage.remaining === 0) && <Link to="/app/billing">Check plan and usage</Link>}
          <p>Finishing only marks the guide complete. Test your store before adding the portal link to your navigation.</p>
        </>}
        {warning}
        <Divider />
        <InlineStack align="space-between" blockAlign="center" gap="200">
          <InlineStack gap="200">
            {step > 0 && <Button disabled={busy} onClick={() => submit("back")}>Back</Button>}
            <Button disabled={busy} variant="tertiary" onClick={() => submit("pause")}>Finish later</Button>
          </InlineStack>
          <Button size="large" variant="primary" disabled={disabled || busy} loading={busy} onClick={advance}>{primary[step]}</Button>
        </InlineStack>
        <a href={`https://returns-docs-production.up.railway.app/guides/${guides[step]}`} target="_blank" rel="noreferrer">Read the guide ↗</a>
      </BlockStack>
    </div>
  </BlockStack></Card>;
}
