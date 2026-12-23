import { useEffect, useRef, useState } from "react";
import { useFetcher } from "@remix-run/react";
import { Badge, Banner, BlockStack, Button, Card, InlineStack, Select, Text, TextField } from "@shopify/polaris";
import { MagicIcon } from "@shopify/polaris-icons";
import type { action } from "../routes/settings";
import { contrast, defaults, themeSchema, type Theme } from "../lib/portal-branding";
import { PortalFrame } from "./PortalFrame";

type Props = { branding: Theme; revision: number; store: string };
const help = {
  logo: "Use a public Shopify Files link for a PNG, JPEG, WebP or AVIF image.",
  contact: "Enter one valid support email without links or extra recipients.",
  welcome: "Use plain text without links, email addresses or markup.",
  instructions: "Use plain text without links, email addresses or markup.",
};

// The preview uses the same component and CSS as the portal, but cannot collect or submit anything.
function Preview({ theme, store, desktop, setDesktop }: {
  theme: Theme; store: string; desktop: boolean; setDesktop: (value: boolean) => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    if (!frame.current) return;
    const observer = new ResizeObserver(([entry]) => setScale(Math.min(1, entry.contentRect.width / 680)));
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, []);
  const [review, setReview] = useState(false);
  return <div className="pb-stage"><BlockStack gap="300">
    <InlineStack align="space-between" blockAlign="center" gap="200">
      <Text as="h3" variant="headingSm">Live preview</Text>
      <InlineStack gap="100">
        <Button pressed={!review} onClick={() => setReview(false)}>Welcome</Button>
        <Button pressed={review} onClick={() => setReview(true)}>Review</Button>
      </InlineStack>
    </InlineStack>
    <InlineStack align="center">
        <InlineStack gap="100"><Button pressed={!desktop} onClick={() => setDesktop(false)}>Mobile</Button>
          <Button pressed={desktop} onClick={() => setDesktop(true)}>Desktop</Button></InlineStack>
    </InlineStack>
    <div className="pb-preview" ref={frame}>
      <div style={desktop ? { width: 680, zoom: scale } : undefined}>
        <PortalFrame preview branding={theme} store={store} step={review ? 3 : 0} title={review ? "Review your return" : "Find your order"}>
          {review ? <>
            <article><h2>Sample order</h2><div className="cp-row"><span><strong>Linen shirt</strong><small>Quantity: 1</small></span></div></article>
            <p className="cp-note">Prices are for reference. The store will review your request before any refund.</p>
            <span className="cp-primary">Submit return request</span>
          </> : <>
            <p>Enter the email you used at checkout. We’ll send you a code to find your orders.</p>
            <div className="cp-field">Email Address<span className="pb-example">your@email.com</span></div>
            <span className="cp-primary">Send Verification Code</span>
          </>}
        </PortalFrame>
      </div>
    </div>
  </BlockStack></div>;
}

export function PortalBranding({ branding, revision, store }: Props) {
  // Loader revalidation (e.g. another settings form) must not advance a draft's revision.
  const [version, setVersion] = useState(revision);
  const stale = version !== revision;
  const [draft, setDraft] = useState(branding);
  const [desktop, setDesktop] = useState(false);
  const [tone, setTone] = useState("warm");
  const [source, setSource] = useState("");
  const [showSuggestion, show] = useState(false);
  const [notice, setNotice] = useState(false);
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const response = !busy ? fetcher.data : undefined;
  useEffect(() => {
    if (response && "brandingSaved" in response) {
      setVersion(response.revision);
      setSource("");
    }
  }, [response]);
  const suggestion = showSuggestion && response && "suggestion" in response ? response.suggestion : null;
  const error = notice && response && "brandingError" in response ? response.brandingError : null;
  const saved = notice && response && "brandingSaved" in response && response.revision === revision;
  const parsed = themeSchema.safeParse(draft);
  const fields = Object.keys(defaults) as (keyof Theme)[];
  const dirty = fields.some(k => (parsed.data ?? draft)[k] !== branding[k]);
  const invalid = (key: keyof Theme) => parsed.error?.issues.some(i => i.path[0] === key);
  // Invalid controls never become image requests or inline style values.
  const preview = { ...draft };
  for (const key of fields) if (invalid(key)) Object.assign(preview, { [key]: defaults[key] });
  function update(patch: Partial<Theme>) {
    setDraft({ ...draft, ...patch });
    setNotice(false);
  }
  function replace(next: Theme) {
    update(next);
    show(false);
    setSource("");
  }
  function save() {
    if (!parsed.success || !dirty || busy || stale) return;
    show(false);
    setNotice(true);
    fetcher.submit({ _action: "save_branding", revision: String(version), ...parsed.data,
      ...(source ? { source } : {}) }, { method: "post" });
  }
  return <Card><section className="pb" aria-label="Portal branding" data-device={desktop ? "desktop" : "mobile"}>
    <BlockStack gap="400">
      <InlineStack align="space-between" blockAlign="center" gap="200">
        <InlineStack blockAlign="center" gap="200"><Text as="h2" variant="headingMd">Portal branding</Text>
          {dirty && <Badge tone="attention">Unsaved edits</Badge>}
        </InlineStack>
      </InlineStack>
      <Text as="p" tone="subdued">Preview changes with sample data. Saving makes your text and support address public.</Text>
      <div className="pb-panel">
        <BlockStack gap="400">
          <TextField autoComplete="off" label="Logo URL" value={draft.logo} disabled={busy}
            onChange={logo => update({ logo })} error={invalid("logo") && help.logo}
            helpText="Optional. Paste an image link from Shopify → Content → Files." />
          <div className="pb-colors">{(["primary", "accent"] as const).map(key => {
            const label = key === "primary" ? "Button color" : "Accent color";
            const ratio = contrast(draft[key]);
            return <TextField key={key} label={label} autoComplete="off" value={draft[key]} disabled={busy}
              prefix={<input type="color" aria-label={`Pick ${label.toLowerCase()}`} disabled={busy}
                value={ratio ? draft[key] : defaults[key]} onChange={e => update({ [key]: e.target.value })} />}
              onChange={value => update({ [key]: value })} maxLength={7}
              error={invalid(key) && "Use a darker hex color. Minimum 4.5:1."}
              helpText={ratio ? `${(Math.floor(ratio * 100) / 100).toFixed(2)}:1 on white` : "Use #RRGGBB"} />;
          })}</div>
          <Select label="Button shape" value={draft.shape} disabled={busy} onChange={value => update({ shape: value as Theme["shape"] })}
            options={[{ label: "Square", value: "square" }, { label: "Soft corners", value: "soft" }, { label: "Pill", value: "pill" }]} />
          <div className="pb-assistant"><BlockStack gap="200">
            <Text as="h3" variant="headingSm">Portal Assistant</Text>
            <Text as="p">Draft English copy from active rules locally. No customer data or external AI service.</Text>
            <Select label="Tone" options={[{ label: "Warm", value: "warm" }, { label: "Concise", value: "short" }]}
              value={tone} disabled={busy} onChange={value => { setTone(value); show(false); }} />
            <InlineStack><Button icon={MagicIcon} disabled={busy} loading={busy && showSuggestion} onClick={() => {
              show(true); setNotice(true); fetcher.submit({ _action: "suggest_branding", tone }, { method: "post" });
            }}>Suggest text</Button></InlineStack>
            {suggestion && <div role="status"><BlockStack gap="200">
              <Text as="p" fontWeight="semibold">{suggestion.evidence}</Text>
              <p>{suggestion.welcome}</p><p>{suggestion.instructions}</p>
              <Text as="p" tone="subdued">Replaces both text fields in this draft only. Check the wording before saving.</Text>
              <InlineStack gap="200"><Button onClick={() => {
                update({ welcome: suggestion.welcome, instructions: suggestion.instructions });
                setSource(suggestion.source); show(false);
              }}>Use suggestion</Button><Button variant="plain" onClick={() => show(false)}>Dismiss</Button></InlineStack>
            </BlockStack></div>}
          </BlockStack></div>
          <TextField label="Welcome message" value={draft.welcome} autoComplete="off" multiline={2} maxLength={160} showCharacterCount
            onChange={welcome => update({ welcome })} disabled={busy} error={invalid("welcome") && help.welcome} />
          <TextField label="Return instructions" value={draft.instructions} autoComplete="off" multiline={3} maxLength={400} showCharacterCount
            helpText="Shown at review and after submission. Do not promise approval or ask for verification codes."
            onChange={instructions => update({ instructions })} disabled={busy} error={invalid("instructions") && help.instructions} />
          <TextField label="Support email" type="email" autoComplete="off" value={draft.contact} disabled={busy}
            onChange={contact => update({ contact })} error={invalid("contact") && help.contact} />
        </BlockStack>
        <Preview theme={preview} store={store} desktop={desktop} setDesktop={setDesktop} />
      </div>
      {!parsed.success && <Banner tone="warning">Invalid fields use defaults in the preview. Fix them to save.</Banner>}
      {stale && <Banner tone="warning">Portal settings changed. Discard edits to load the latest version.</Banner>}
      {error && <Banner tone="critical">{error}</Banner>}
      {saved && !dirty && <div role="status"><Banner tone="success">Portal saved.</Banner></div>}
      <InlineStack gap="200" align="space-between" blockAlign="center">
        <Button variant="plain" disabled={busy} onClick={() => replace(defaults)}>Restore defaults</Button>
        <InlineStack gap="200">
          <Button disabled={busy || (!dirty && !source && !stale)} onClick={() => { setVersion(revision); replace(branding); }}>Discard edits</Button>
          <Button variant="primary" loading={busy && !showSuggestion} disabled={busy || stale || !parsed.success || !dirty} onClick={save}>Save portal</Button>
        </InlineStack>
      </InlineStack>
    </BlockStack>
  </section></Card>;
}
