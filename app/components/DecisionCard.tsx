import { useState } from "react";
import { useFetcher } from "@remix-run/react";
import { Badge, Banner, BlockStack, Button, Card, InlineStack, Select, Text, TextField } from "@shopify/polaris";
import type { Advice } from "../lib/agents/resolution.server";
import { drafts } from "../lib/reply-draft";

const headings = { review: "Review manually", return: "Review the return", exchange: "Review the requested exchange",
  offer: "Ask about an exchange" };
const languages = [{ value: "en", label: "English" }, { value: "el", label: "Ελληνικά" }, { value: "nl", label: "Nederlands" }];

// Keep edits in this component only. Changing language should not discard a merchant's work.
export function AdviceBody({ advice }: { advice: Advice }) {
  const { kind, history } = advice;
  const [language, setLanguage] = useState<keyof typeof drafts>("en");
  const [edits, setEdits] = useState<Partial<Record<keyof typeof drafts, string>>>({});
  const [message, setMessage] = useState("");
  const text = edits[language] ?? drafts[language][kind];
  async function copy() {
    try { await navigator.clipboard.writeText(text); setMessage("Draft copied. Nothing was sent."); }
    catch { setMessage("Select the draft and copy it manually."); }
  }
  return <BlockStack gap="300">
    <InlineStack gap="200" blockAlign="center">
      <Text as="h3" variant="headingSm">{headings[kind]}</Text>
      <Badge tone={history ? "info" : undefined}>{history ? "Local model + rules" : "Rules only"}</Badge>
    </InlineStack>
    <Text as="p">{advice.why}</Text>
    {advice.value && <Text as="p">Policy matched at submission and on recheck. Item value: {advice.value}. Not a refund estimate or profit.</Text>}
    {history && <Text as="p" tone="subdued">
      {`Of ${history.sample} comparable cases in this store: ${history.exchanges} exchanges and ${history.sample - history.exchanges} refunds. ${history.sameVariant} involved the same variant. `}
      Same reason and currency, similar price, last 180 days. Past outcomes do not predict customer preference.
    </Text>}
    <Select label="Reply language" options={languages} value={language} onChange={value => {
      if (value === "en" || value === "el" || value === "nl") { setLanguage(value); setMessage(""); }
    }} />
    <TextField label="Reply draft" autoComplete="off" multiline={4} value={text} onChange={value => {
      setEdits({ ...edits, [language]: value }); setMessage("");
    }} helpText="Editable template. Check the wording before sharing. Edits are not saved." />
    <InlineStack gap="200"><Button disabled={!text.trim()} onClick={copy}>Copy draft</Button></InlineStack>
    <div role="status">{message}</div>
  </BlockStack>;
}

export function DecisionCard({ revision, disabled, caseId }: { revision: string; disabled: boolean; caseId?: string }) {
  const fetcher = useFetcher<{ advice?: Advice; error?: string }>();
  const loading = fetcher.state !== "idle";
  const result = loading ? undefined : fetcher.data;
  const advice = result?.advice;
  return <Card><BlockStack gap="300">
    <InlineStack align="space-between" blockAlign="center" gap="200">
      <Text as="h2" variant="headingMd">Resolution Agent</Text>
      <Badge>Growth and Pro</Badge>
    </InlineStack>
    <Text as="p">Check policy and exchange options. Only you can approve a request, issue a refund or send a reply.</Text>
    {result?.error && <Banner tone="warning">{result.error}</Banner>}
    {advice && (advice.revision === revision ? <AdviceBody advice={advice} /> : <Banner tone="warning">Refresh this case before reviewing.</Banner>)}
    <InlineStack><Button disabled={disabled || loading} loading={loading} onClick={() =>
      fetcher.submit({ _action: "preview_resolution" }, { method: "post", action: caseId ? `/returns/${encodeURIComponent(caseId)}` : undefined })}>
      {advice ? "Recheck and reset drafts" : "Suggest next step"}
    </Button></InlineStack>
  </BlockStack></Card>;
}
