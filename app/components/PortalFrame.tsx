import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "@shopify/polaris";
import { ProductIcon } from "@shopify/polaris-icons";

const steps = ["Email", "Verify", "Items", "Review"];
export function PortalFrame({ store, step, title, error, children }: {
  store: string; step: number; title: string; error?: string; children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => { (alert.current ?? heading.current)?.focus(); }, [title, error]);
  return <main className="cp" lang="en">
    <header><span className="cp-mark" aria-hidden="true">↩</span>
      <div><strong>{store || "Shopigent Returns"}</strong>{store && <p>Returns portal</p>}</div>
    </header>
    <ol aria-label="Request progress">{steps.map((label, index) =>
      <li key={label} aria-current={index === step ? "step" : undefined} className={index < step ? "cp-done" : ""}>
        <span aria-hidden="true">{index < step ? "✓" : index + 1}</span>{label}
      </li>)}</ol>
    <section className="cp-body">
      <h1 ref={heading} tabIndex={-1}>{title}</h1>
      {error && <div className="cp-error" ref={alert} role="alert" tabIndex={-1}>{error}</div>}
      {children}
    </section>
    <footer>Powered by <strong>Shopigent Returns</strong></footer>
  </main>;
}

export function ProductPhoto({ src }: { src?: string | null }) {
  const [failed, setFailed] = useState("");
  return <span className="cp-photo" aria-hidden="true">
    {src?.startsWith("https://cdn.shopify.com/") && src !== failed
      ? <img src={src} alt="" width="56" height="56" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(src)} />
      : <Icon source={ProductIcon} />}
  </span>;
}
