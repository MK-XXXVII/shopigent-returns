import { useEffect, useState } from "react";
import { useFetcher } from "@remix-run/react";
import { Badge, Banner, BlockStack, Button, Card, InlineStack, Select, Text, TextField } from "@shopify/polaris";
import type { action } from "../routes/settings";
import { compose, copy, defaults, delivery, events, suggestion, titles, type Notice, type Notices } from "../lib/communications";

type Props = { notices: Notices; revision: number; store: string; configured: boolean };
export function Communications({ notices, revision, store, configured }: Props) {
  const fetcher = useFetcher<typeof action>();
  const [event, setEvent] = useState<Notice>("declined");
  const [message, setMessage] = useState(notices[event]);
  const [version, setVersion] = useState(revision);
  const [warm, setWarm] = useState(true);
  const [feedback, setFeedback] = useState("");
  const [saved, setSaved] = useState(false);
  const busy = fetcher.state !== "idle";
  const dirty = message !== notices[event];
  const stale = version !== revision;
  const valid = copy.safeParse(message);
  const automatic = event === "refund" || event === "declined";
  const draft = suggestion(event, warm ? "warm" : "short");
  const preview = compose(event === "refund" ? { event, amount: "42.35", currency: "EUR" } : { event },
    valid.success ? valid.data : "", store, "#1042");
  useEffect(() => {
    const result = fetcher.data;
    if (result && "noticeSaved" in result) {
      setVersion(result.revision);
      setMessage(value => value.trim());
      setSaved(true);
    } else if (result && "noticeError" in result) setFeedback(result.noticeError);
  }, [fetcher.data]);
  function update(value: string) {
    setMessage(value);
    setFeedback("");
    setSaved(false);
  }
  function save() {
    if (busy || !dirty || stale || !valid.success) return;
    fetcher.submit({ _action: "save_notice", event, message: valid.data, revision: String(version) }, { method: "post" });
  }
  return <Card><BlockStack gap="400">
    <InlineStack align="space-between" blockAlign="center" gap="200">
      <Text as="h2" variant="headingMd">Customer notifications</Text>
      <Badge tone={configured ? "info" : "warning"}>{configured ? "Email configured · delivery unverified" : "Email not configured"}</Badge>
    </InlineStack>
    <p>Edit the message below the fixed order update. Changes apply to future messages only. This editor never sends email.</p>
    <div className="ns-grid">
      <BlockStack gap="300">
        <Select label="Event" options={events.map(value => ({ value, label: titles[value] }))} value={event}
          disabled={busy || dirty || stale} onChange={value => { setEvent(value as Notice); update(notices[value as Notice]); }} />
        <p>{delivery[event]}</p>
        <TextField autoComplete="off" label="Message" value={message} onChange={update} multiline={4} maxLength={400} showCharacterCount disabled={busy}
          error={valid.success ? undefined : "Use 1–400 characters, plain text without links and only the supported variables."}
          helpText="Variables: {{order}} and {{store}}. Never ask for passwords, verification codes or payment details." />
        <div className="ns-helper"><BlockStack gap="200">
          <Text as="h3" variant="headingSm">Communication Assistant</Text>
          <p>Local suggestions for this event. No customer data is used.</p>
          <InlineStack gap="100">
            <Button pressed={warm} onClick={() => setWarm(true)}>Warm</Button>
            <Button pressed={!warm} onClick={() => setWarm(false)}>Concise</Button>
          </InlineStack>
          <p className="ns-copy">{draft}</p>
          <InlineStack><Button disabled={busy || stale || message === draft} onClick={() => update(draft)}>Use suggestion</Button></InlineStack>
        </BlockStack></div>
      </BlockStack>
      <div><BlockStack gap="300">
        <InlineStack align="space-between" gap="200" blockAlign="center">
          <Text as="h3" variant="headingSm">Preview · sample order</Text>
          <Badge tone={automatic ? "info" : "attention"}>{automatic ? "App email" : "Manual draft"}</Badge>
        </InlineStack>
        <div className="ns-paper">
          <h3>{preview.subject}</h3>
          <p>{preview.status}</p>
          <p className="ns-copy">{valid.success ? preview.text : "Fix your message to preview it."}</p>
        </div>
        <Text as="p" tone="subdued">{automatic ? "Order details are added after the recorded outcome. Preview shows message content, not the email layout." :
          "Staff can copy this draft on eligible return details. No customer email is sent automatically by this template."}</Text>
      </BlockStack></div>
    </div>
    {dirty && <p>Save or discard this message before switching events.</p>}
    {stale && !busy && <Banner tone="warning">Another editor changed these settings. Discard edits to load the latest version.</Banner>}
    {feedback && <Banner tone="warning">{feedback}</Banner>}
    {saved && !stale && !dirty && !busy && <Banner tone="success">Template saved. No email was sent.</Banner>}
    <InlineStack gap="300" align="space-between">
      <Button disabled={busy || stale || message === defaults[event]} onClick={() => update(defaults[event])}>Restore default</Button>
      <InlineStack gap="200">
        <Button disabled={busy || (!dirty && !stale)} onClick={() => { setVersion(revision); update(notices[event]); }}>Discard edits</Button>
        <Button variant="primary" loading={busy} disabled={busy || !dirty || stale || !valid.success} onClick={save}>Approve and save</Button>
      </InlineStack>
    </InlineStack>
  </BlockStack></Card>;
}
