import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type CSSProperties } from "react";
import { defaults, themeFor, type Theme } from "../lib/portal-branding";
import { Icon } from "@shopify/polaris";
import { ProductIcon } from "@shopify/polaris-icons";

export const PortalTheme = createContext<Theme>(defaults);
const radius = { square: "3px", soft: "10px", pill: "999px" };
const steps = ["Email", "Verify", "Items", "Review"];
export function PortalFrame({ store, step, title, error, children, branding, preview = false }: {
  store: string; step: number; title: string; error?: string; children: ReactNode; branding?: Theme; preview?: boolean;
}) {
  const current = useContext(PortalTheme);
  const theme = themeFor(branding ?? current);
  const [failed, setFailed] = useState("");
  const Frame = preview ? "div" : "main";
  const style = { "--brand": theme.primary, "--green": theme.accent, "--button-radius": radius[theme.shape] } as CSSProperties;
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!preview) (alert.current ?? heading.current)?.focus(); }, [title, error, preview]);
  return <div className="cp-host"><Frame className="cp" lang="en" style={style}>
    <header>{theme.logo && failed !== theme.logo ?
      <img className="cp-logo" src={theme.logo} alt="" referrerPolicy="no-referrer" onError={() => setFailed(theme.logo)} /> :
      <span className="cp-mark" aria-hidden="true">↩</span>}
      <div><strong>{store || "Shopigent Returns"}</strong>{store && <p>Returns portal</p>}</div>
    </header>
    <ol aria-label="Request progress">{steps.map((label, index) =>
      <li key={label} aria-current={index === step ? "step" : undefined} className={index < step ? "cp-done" : ""}>
        <span aria-hidden="true">{index < step ? "✓" : index + 1}</span>{label}
      </li>)}</ol>
    <section className="cp-body">
      {preview ? <p className="cp-heading">{title}</p> : <h1 ref={heading} tabIndex={-1}>{title}</h1>}
      {step === 0 && theme.welcome && <p className="cp-copy">{theme.welcome}</p>}
      {step >= 3 && theme.instructions && <div className="cp-copy cp-instructions">
        <strong>From the store</strong><p>{theme.instructions}</p>
      </div>}
      {error && <div className="cp-error" ref={alert} role="alert" tabIndex={-1}>{error}</div>}
      {children}
    </section>
    <footer>{theme.contact && <p>Need help? {preview ? theme.contact : <a href={`mailto:${theme.contact}`}>{theme.contact}</a>}</p>}
      Powered by <strong>Shopigent Returns</strong></footer>
  </Frame></div>;
}

export function ProductPhoto({ src }: { src?: string | null }) {
  const [failed, setFailed] = useState("");
  return <span className="cp-photo" aria-hidden="true">
    {src?.startsWith("https://cdn.shopify.com/") && src !== failed
      ? <img src={src} alt="" width="56" height="56" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(src)} />
      : <Icon source={ProductIcon} />}
  </span>;
}
