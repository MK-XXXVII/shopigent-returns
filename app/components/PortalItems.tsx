import { useState } from "react";
import type { SerializeFrom } from "@remix-run/node";
import type { displayOrders } from "../lib/portal-display.server";
import { PortalFrame, ProductPhoto } from "./PortalFrame";
import { ExchangeChoice } from "./ExchangeChoice";

type Orders = SerializeFrom<typeof displayOrders>;
type Props = { orders: Orders; shop: string; email: string; store: string; busy: boolean; canExchange: boolean;
  onRequest: (fields: FormData) => void; onReset: (message: string) => void };
const reasons = {
  wrong_size: "Wrong size or fit", defective: "Damaged or defective", wrong_item: "Received the wrong item",
  not_as_described: "Not as described", color_style: "Color or style", changed_mind: "Changed my mind",
  duplicate: "Duplicate order", other: "Other",
};
const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function validQuantity(value: string, limit: number) {
  return /^[1-9]\d*$/.test(value) && Number(value) <= limit;
}

export function PortalItems({ orders, shop, email, store, busy, canExchange, onRequest, onReset }: Props) {
  const [mode, change] = useState<"return" | "exchange" | null>(null);
  const [review, setReview] = useState(false);
  const [reason, setReason] = useState("");
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const lines = orders.flatMap(o => o.items.map(i => ({ ...i, key: `${o.id}:${i.id}`, order: o.name,
    currency: o.currency, fulfilled: o.fulfilled })));
  const eligible = canExchange ? lines.filter(line => line.fulfilled) : [];
  const exchange = mode === "exchange" && eligible.length > 0;
  const selected = lines.filter(i => quantities[i.key] !== undefined);
  const valid = selected.length > 0 && selected.length <= 100 && !!reason && selected.every(i =>
    validQuantity(quantities[i.key], i.quantity));
  function update(key: string, value?: string) {
    setQuantities(prev => {
      const next = { ...prev };
      if (value === undefined) delete next[key]; else next[key] = value;
      return next;
    });
  }
  function submit() {
    if (!review || busy || !valid || exchange) return;
    const fields = new FormData();
    fields.set("_action", "submit_return");
    fields.set("shop", shop);
    fields.set("email", email);
    fields.set("reason", reason);
    selected.forEach(i => {
      fields.append("selectedItemIds", i.key);
      fields.set(`returnQty:${i.key}`, quantities[i.key]);
    });
    onRequest(fields);
  }
  if (!lines.length) return <PortalFrame store={store} step={2} title="No items found">
    <p>Check that you used the email from your order, or contact the store with your order number.</p>
    <button className="cp-primary" onClick={() => window.location.reload()}>Start over</button>
  </PortalFrame>;
  const title = review ? exchange ? "Review your exchange" : "Review your return" :
    eligible.length ? "What would you like to do?" : "Choose items to return";
  return <PortalFrame store={store} step={review ? 3 : 2} title={title}>
    {!review && eligible.length > 0 && <div className="cp-modes" role="group" aria-label="Choose a request type">
      <button disabled={busy} aria-pressed={exchange} onClick={() => change("exchange")}>
        <strong>Exchange one item</strong><span>Check other sizes or colors of the same value.</span>
      </button>
      <button disabled={busy} aria-pressed={mode === "return"} onClick={() => change("return")}>
        <strong>Return for a refund</strong><span>Choose one or more items for the store to review.</span>
      </button>
    </div>}
    {exchange ? <ExchangeChoice shop={shop} email={email} busy={busy}
      items={eligible} review={review} setReview={setReview} onRequest={onRequest} onReset={onReset} /> :
    <>
      {!review && <p>{eligible.length && !mode ? "Select an item below to start a return, or choose exchange above." : "Choose the items and quantities you want to send back."}</p>}
      {orders.map(order => {
        const items = (review ? selected : lines).filter(i => i.key.startsWith(`${order.id}:`));
        if (!items.length) return null;
        return <article key={order.id}>
          <h2>Order {order.name} {order.createdAt && Number.isFinite(Date.parse(order.createdAt)) &&
            <small>{date.format(new Date(order.createdAt))}</small>}</h2>
          {items.map(i => {
            const qty = quantities[i.key];
            const invalid = qty !== undefined && !validQuantity(qty, i.quantity);
            return <div key={i.key} className="cp-line">
              <label className="cp-row">
                {!review && <input type="checkbox" disabled={busy || (qty === undefined && selected.length >= 100)} checked={qty !== undefined}
                  onChange={event => { change("return"); update(i.key, event.target.checked ? "1" : undefined); }} />}
                <ProductPhoto src={i.image} />
                <span><strong>{i.title}</strong>{i.variant && <span>{i.variant}</span>}
                  <small>{review ? `Quantity: ${qty}` : `Up to ${i.quantity}`}{i.currency && ` · ${i.currency} ${i.price} each`}</small>
                </span>
              </label>
              {!review && qty !== undefined && i.quantity > 1 && <div className="cp-quantity">
                <label>Quantity <input type="number" aria-label={`Quantity for ${i.title} in ${order.name}`} min={1} max={i.quantity}
                  inputMode="numeric" aria-invalid={invalid} value={qty} disabled={busy} onChange={event => update(i.key, event.target.value)} /></label>
                {invalid && <span role="alert">Enter a whole number from 1 to {i.quantity}.</span>}
              </div>}
            </div>;
          })}
        </article>;
      })}
      {review ? <>
        <p><strong>Reason: </strong>{reasons[reason as keyof typeof reasons]}</p>
        <p className="cp-note">Prices are for reference. The store will review your request before any refund.</p>
        <button disabled={busy || !valid} className="cp-primary" onClick={submit}>{busy ? "Submitting…" : "Submit return request"}</button>
        <button disabled={busy} className="cp-back" onClick={() => setReview(false)}>Edit selection</button>
      </> : <>
        {selected.length >= 100 && <p role="status">You can select up to 100 different items at once.</p>}
        <label className="cp-field">Reason for return
          <select value={reason} onChange={event => setReason(event.target.value)} disabled={busy}>
            <option value="">Choose a reason</option>
            {Object.entries(reasons).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
          </select>
        </label>
        <button className="cp-primary" disabled={busy || !valid} onClick={() => setReview(true)}>Review return</button>
      </>}
    </>}
  </PortalFrame>;
}
