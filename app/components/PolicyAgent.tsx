import { useState } from "react";
import { Link, useFetcher } from "@remix-run/react";
import { Badge, Banner, BlockStack, Button, Card, Checkbox, Divider, InlineStack, Text, TextField } from "@shopify/polaris";
import type { PolicyPreview } from "../lib/agents/policy.server";

const outcome = { approve: "Suggest approval", review: "Manual review" };
const examples = [
  ["English", "Returns within 30 days up to EUR 150. Review larger returns manually."],
  ["Ελληνικά", "Επιστροφές εντός 30 ημερών, μέχρι €150, αλλά να ελέγχω χειροκίνητα τις μεγαλύτερες επιστροφές."],
  ["Nederlands", "Retouren binnen 30 dagen tot en met EUR 150"],
  ["Manual review", "Review returns within 14 days up to EUR 75 manually"],
];

type Props = { preview: PolicyPreview; requested: boolean; onSave: () => void; saving: boolean };
export function DraftPreview({ preview, requested, onSave, saving }: Props) {
  const { rule, currency, priority, warnings, history, blocked } = preview;
  return <BlockStack gap="300">
    <Divider />
    <Text as="h3" variant="headingSm">{rule.suggest ? outcome.approve : outcome.review} · {rule.days} days from purchase · {currency} {rule.limit}</Text>
    <Text as="p">Item total, not a refund. No fee or label requirement. Existing policies are checked first. Risk flags always require review.</Text>
    {rule.reviewLarger && <Text as="p">Larger amounts must stay under manual review. This is checked against active rules when enabling the draft.</Text>}
    {warnings.length > 0 && <Banner title={blocked ? "Resolve conflicts before saving" : "Existing exceptions take priority"} tone="warning">
      <ul>{warnings.map(message => <li key={message}>{message}</li>)}</ul>
    </Banner>}
    <Text as="h3" variant="headingSm">Examples · current → with draft</Text>
    {preview.examples.map(row => <InlineStack key={row.label} align="space-between" gap="200">
      <Text as="span">{row.label}</Text>
      <Badge tone={row.before === row.after ? undefined : "info"}>{`${outcome[row.before]} → ${outcome[row.after]}`}</Badge>
    </InlineStack>)}
    {requested && !blocked && <Text as="p">{history
      ? `Of ${history.comparable} comparable requests, ${history.toApproval} would move from manual review to suggested approval. ${history.unchanged} would keep the same recommendation. Includes risk flags at submission or now. These are not actual approvals or savings.`
      : "Not enough comparable requests to show a breakdown. Only prior policy matches in the store currency qualify. Small groups are hidden."}</Text>}
    {!blocked && (preview.token ? <>
      <Text as="p">Priority {priority}. Save within five minutes, then review and enable separately. No previous returns will change.</Text>
      <InlineStack><Button variant="primary" loading={saving} onClick={onSave}>Save inactive draft</Button></InlineStack>
    </> : <Banner tone="warning">Saving is unavailable. Use the manual editor.</Banner>)}
  </BlockStack>;
}

export function PolicyAgent() {
  const fetcher = useFetcher<{ error?: string; preview?: PolicyPreview; saved?: boolean }>();
  const [text, setText] = useState("");
  const [requested, setRequested] = useState(false);
  const [show, setShow] = useState(false);
  const busy = fetcher.state !== "idle";
  const saving = busy && fetcher.formData?.get("_action") === "agent_save";
  const result = show && (!busy || saving) ? fetcher.data : undefined;
  const preview = result?.preview;
  function update(value: string) { setShow(false); setText(value); }
  function submit(draft?: PolicyPreview) {
    setShow(true);
    const fields = { text, history: String(requested) };
    fetcher.submit(draft?.token ? { ...fields, _action: "agent_save", id: draft.id, token: draft.token }
      : { ...fields, _action: "agent_preview" }, { method: "post", action: "/policies" });
  }
  return <Card><BlockStack gap="300">
    <InlineStack gap="200" blockAlign="center"><Text as="h2" variant="headingMd">Policy Agent</Text><Badge>Pro</Badge></InlineStack>
    <Text as="p">Try a rule before changing your store. This local assistant uses specific sentence formats, not open-ended chat.</Text>
    <InlineStack gap="200">{examples.map(([label, sample]) =>
      <Button key={label} size="slim" disabled={busy} onClick={() => update(sample)}>{label}</Button>)}</InlineStack>
    <TextField label="Return rule" value={text} autoComplete="off" multiline={2} placeholder={examples[0][1]}
      helpText="Pick an example and edit the days, amount and store currency code. Leave out customer details."
      maxLength={300} disabled={busy} onChange={update} />
    <Checkbox label="Compare up to 100 recent requests from the last 180 days (counts only)" checked={requested} disabled={busy}
      onChange={value => { setShow(false); setRequested(value); }} />
    <InlineStack><Button disabled={!text.trim() || busy} loading={busy && !saving} onClick={() => submit()}>Simulate policy</Button></InlineStack>
    <div aria-live="polite">
      {result?.error && <Banner tone="warning">{result.error}</Banner>}
      {result?.saved && <Banner tone="success">Draft saved and disabled. <Link to="/policies">Review in Policies before enabling.</Link></Banner>}
      {preview && <DraftPreview preview={preview} requested={requested} saving={saving} onSave={() => submit(preview)} />}
    </div>
  </BlockStack></Card>;
}
