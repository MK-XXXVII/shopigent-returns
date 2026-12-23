import { useFetcher } from "@remix-run/react";
import { useEffect, useRef, useState } from "react";
import { ProductPhoto } from "./PortalFrame";

type Options = { choices: { variantId: string; title: string; image: string | null; price: string }[]; currency: string; from: string };
type Line = { key: string; order: string; title: string; variant?: string; image: string | null };
type Props = { items: Line[]; shop: string; email: string; busy: boolean; review: boolean;
  setReview: (review: boolean) => void; onRequest: (fields: FormData) => void; onReset: (message: string) => void };
const reasons = { wrong_size: "I need a different size", color_style: "I prefer a different color or style" };

export function ExchangeChoice(props: Props) {
  const [key, setKey] = useState("");
  const item = props.items.find(i => i.key === key);
  return <>
    {!props.review && <fieldset><legend>Choose one item from a shipped order</legend>
      {props.items.map(i => <label key={i.key} className="cp-row">
        <input type="radio" name="original" checked={key === i.key} onChange={() => setKey(i.key)} disabled={props.busy} />
        <ProductPhoto src={i.image} />
        <span><strong>{i.title}</strong><small>{i.order}{i.variant && ` · ${i.variant}`}</small></span>
      </label>)}
    </fieldset>}
    {item && <VariantPicker key={key} {...props} item={item} />}
  </>;
}

// Remount per line so results and selection never carry over to another order.
function VariantPicker({ item, shop, email, busy, review, setReview, onRequest, onReset }: Props & { item: Line }) {
  const fetcher = useFetcher<Options | { error: string; retryOrders?: boolean }>();
  const [chosen, choose] = useState("");
  const [reason, setReason] = useState<keyof typeof reasons>("wrong_size");
  const alert = useRef<HTMLDivElement>(null);
  const loading = fetcher.state !== "idle";
  const result = loading ? undefined : fetcher.data;
  const error = result && "error" in result ? result : null;
  const options = result && "choices" in result ? result : null;
  const selected = options?.choices.find(v => v.variantId === chosen);
  useEffect(() => {
    if (!error) return;
    if (!error.retryOrders) onReset(error.error);
    else alert.current?.focus();
  }, [error, onReset]);
  function fields(intent: string) {
    const form = new FormData();
    form.set("_action", intent);
    form.set("shop", shop);
    form.set("email", email);
    form.set("selectedItemIds", item.key);
    form.set(`returnQty:${item.key}`, "1");
    form.set("reason", reason);
    return form;
  }
  if (review && options && selected) return <>
    <article><h2>Order {item.order}</h2>
      <div className="cp-row"><ProductPhoto src={item.image} />
        <span><small>Sending back · 1 item</small><strong>{item.title}</strong>{options.from}</span></div>
      <div className="cp-row cp-replacement"><ProductPhoto src={selected.image} />
        <span><small>Requested replacement · 1 item</small><strong>{selected.title}</strong>{options.currency} {selected.price}</span></div>
    </article>
    <p><strong>Reason: </strong>{reasons[reason]}</p>
    <p className="cp-note">Stock is not reserved. The store will check availability and price before approval.</p>
    <button className="cp-primary" disabled={busy} onClick={() => {
      const form = fields("submit_return");
      form.set("exchangeVariant", selected.variantId);
      onRequest(form);
    }}>{busy ? "Submitting…" : "Submit exchange request"}</button>
    <button className="cp-back" disabled={busy} onClick={() => setReview(false)}>Edit selection</button>
  </>;
  return <>
    <label className="cp-field">Reason for exchange
      <select value={reason} onChange={event => setReason(event.target.value as keyof typeof reasons)} disabled={busy || loading}>
        {Object.entries(reasons).map(([k, v]) => <option value={k} key={k}>{v}</option>)}
      </select>
    </label>
    <button className={options ? "cp-back" : "cp-primary"} disabled={busy || loading} onClick={() => {
      choose(""); fetcher.submit(fields("exchange_options"), { method: "post" });
    }}>{loading ? "Checking availability…" : options ? "Refresh options" : "Check available options"}</button>
    {error?.retryOrders && <div role="alert" className="cp-error" tabIndex={-1} ref={alert}>{error.error}</div>}
    {options && <>
      <fieldset><legend>Choose a replacement</legend>
        {options.choices.map(v => <label key={v.variantId} className="cp-row">
          <input type="radio" name="replacement" checked={chosen === v.variantId} onChange={() => choose(v.variantId)} disabled={busy} />
          <ProductPhoto src={v.image} /><span><strong>{v.title}</strong>{options.currency} {v.price}</span>
        </label>)}
      </fieldset>
      <button className="cp-primary" disabled={busy || !selected} onClick={() => setReview(true)}>Review exchange</button>
    </>}
  </>;
}
