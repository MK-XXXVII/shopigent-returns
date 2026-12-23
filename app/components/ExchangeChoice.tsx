import { useFetcher } from "@remix-run/react";
import { useState } from "react";
import { Banner, BlockStack, Button, InlineStack, Select, Text, Thumbnail } from "@shopify/polaris";
import { ProductIcon } from "@shopify/polaris-icons";

type Options = { choices: { variantId: string; title: string; image: string | null; price: string }[]; currency: string; from: string };
type Props = { items: { id: string; label: string }[]; shop: string; email: string; busy: boolean;
  onRequest: (fields: Record<string, string>) => void };

export function ExchangeChoice(props: Props) {
  const [item, setItem] = useState(props.items[0]?.id ?? "");
  return <BlockStack gap="300">
    <Select label="Item to exchange" options={props.items.map(i => ({ label: i.label, value: i.id }))}
      value={item} onChange={setItem} disabled={props.busy} />
    <VariantPicker key={item} {...props} item={item} />
  </BlockStack>;
}

// Remount per line so results and selection never carry over to another order.
function VariantPicker({ item, shop, email, busy, onRequest }: Props & { item: string }) {
  const fetcher = useFetcher<Options | { error: string }>();
  const [chosen, choose] = useState("");
  const [reason, setReason] = useState("wrong_size");
  const fields = { shop, email, selectedItemIds: item, [`returnQty:${item}`]: "1", reason };
  const result = fetcher.data;
  const loading = fetcher.state !== "idle";
  return <BlockStack gap="300">
    <Select label="Why would you like a change?" value={reason} onChange={setReason} options={[
      { value: "wrong_size", label: "I need a different size" }, { value: "color_style", label: "I prefer a different color or style" },
    ]} />
    <Text as="p">Choose one replacement of the same value. Stock is checked again before approval.</Text>
    <Button loading={loading} disabled={busy} onClick={() => {
      choose(""); fetcher.submit({ ...fields, _action: "exchange_options" }, { method: "post" });
    }}>Check available options</Button>
    {result && !loading && ("error" in result ? <Banner tone="warning">{result.error}</Banner> : <>
      <Text as="p">Original: {result.from}</Text>
      {result.choices.map(v => <label key={v.variantId} style={{ display: "flex", alignItems: "center", gap: 10, padding: 12,
        cursor: "pointer", borderRadius: 12, border: `2px solid ${chosen === v.variantId ? "#269982" : "#e3e3e3"}` }}>
        <input type="radio" name="replacement" checked={chosen === v.variantId} onChange={() => choose(v.variantId)} disabled={busy} />
        <Thumbnail source={v.image || ProductIcon} alt="" size="small" />
        <span style={{ overflowWrap: "anywhere" }}>{v.title}<br />{result.currency} {v.price}</span>
      </label>)}
      <InlineStack><Button variant="primary" loading={busy} disabled={!chosen} onClick={() =>
        onRequest({ ...fields, _action: "submit_return", exchangeVariant: chosen })}>Request exchange</Button></InlineStack>
    </>)}
  </BlockStack>;
}
