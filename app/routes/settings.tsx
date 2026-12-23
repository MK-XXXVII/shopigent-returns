import { json, type LoaderFunctionArgs, type ActionFunctionArgs } from "@remix-run/node";
import { useLoaderData, useFetcher, useSearchParams, Link } from "@remix-run/react";
import {
  Page, InlineStack, Card, Badge, BlockStack, Text, Banner, Button, Select, TextField,
} from "@shopify/polaris";
import * as crypto from "node:crypto";
import { useEffect, useRef, useState } from "react";
import { saveShipping } from "../lib/shipping-settings.server";
import { Communications } from "../components/Communications";
import { SetupLink } from "../components/SetupLink";
import shopify from "../shopify.server";
import { PortalBranding } from "../components/PortalBranding";
import { themeFor } from "../lib/portal-branding";
import { saveBranding } from "../lib/portal-branding.server";
import prisma from "../lib/db.server";
import { mailConfigured } from "../lib/email.server";
import { noticesFor } from "../lib/communications";
import { saveNotice } from "../lib/communications.server";

export const links = () => [
  { rel: "stylesheet", href: "/customer-portal-v1.css" },
  { rel: "stylesheet", href: "/portal-branding-v1.css" },
  { rel: "stylesheet", href: "/merchant-settings-v1.css" },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  const shop = await prisma.shop.findUnique({ where: { shop: session.shop } });
  const config: any = shop?.config || {};
  return json({
    shopDomain: session.shop,
    notices: noticesFor(shop?.notices), noticesRevision: shop?.noticesRevision ?? 0,
    relayConfigured: mailConfigured(), exchanges: shop?.exchangeRequests ?? true,
    active: await prisma.policy.count({ where: { shop: session.shop, isActive: true } }),
    store: shop?.name ?? "",
    branding: themeFor(shop?.portalBranding),
    revision: shop?.portalRevision ?? 0,
    hasMcpKey: !!shop?.mcpApiKeyHash,
    labelConfig: {
      provider: config.labelProvider || "", // Store-specific configuration only.
      sendcloudKey: config.sendcloudKey ? "***" : "",
      sendcloudSecret: config.sendcloudSecret ? "***" : "",
      shippoKey: config.shippoKey ? "***" : "",
      easypostKey: config.easypostKey ? "***" : "",
    },
    shopAddress: config.shopAddress || {
      line1: process.env.SHOP_ADDRESS_LINE1 || "",
      city: process.env.SHOP_ADDRESS_CITY || "",
      postalCode: process.env.SHOP_ADDRESS_ZIP || "",
      country: process.env.SHOP_ADDRESS_COUNTRY || "NL",
      state: process.env.SHOP_ADDRESS_STATE || "",
    },
  }, { headers: { "Cache-Control": "private, no-store" } });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  if (request.method !== "POST") return json({ error: "Use the settings form." }, { status: 405 });
  const formData = await request.formData();
  const _action = formData.get("_action");

  if (formData.getAll("_action").length !== 1) return json({ error: "Invalid action." }, { status: 400 });
  if (_action === "save_notice") return saveNotice(prisma, session.shop, formData);
  if (_action === "save_branding" || _action === "suggest_branding") {
    return saveBranding(prisma, session.shop, formData);
  }

  if (_action === "generate_key") {
    const key = "shpg_returns_" + [...Array(32)].map(() => Math.random().toString(36)[2]).join("");
    const hash = crypto.createHash("sha256").update(key).digest("hex");
    await prisma.shop.upsert({
      where: { shop: session.shop },
      create: { id: session.shop, shop: session.shop, mcpApiKeyHash: hash },
      update: { mcpApiKeyHash: hash },
    });
    return json({ newKey: key });
  }

  if (_action === "save_labels") return saveShipping(prisma, session.shop, formData);
  return json({ error: "Unknown settings action." }, { status: 400 });
};

export default function SettingsPage() {
  const info = useLoaderData<typeof loader>();
  return <SettingsEditor key={info.shopDomain} info={info} />;
}

const areas = ["General", "Customer portal", "Notifications", "Shipping & labels", "AI & integrations"];
function SettingsEditor({ info }: { info: ReturnType<typeof useLoaderData<typeof loader>> }) {
  const { shopDomain, store, branding, revision, hasMcpKey, labelConfig, shopAddress } = info;
  const [params] = useSearchParams();
  const [area, setArea] = useState(params.get("setup") === "1" ? 1 : 0);
  const shipping = useFetcher<typeof action>();
  const fetcher = useFetcher<typeof action>();
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [copiedPortal, setCopiedPortal] = useState(false);
  const data = fetcher.data;
  const newKey = data && "newKey" in data ? data.newKey : undefined;
  const saved = shipping.data && "saved" in shipping.data;
  const providerSet = labelConfig.provider === "sendcloud" ? labelConfig.sendcloudKey && labelConfig.sendcloudSecret :
    labelConfig.provider === "shippo" ? labelConfig.shippoKey : labelConfig.provider === "easypost" ? labelConfig.easypostKey : "";
  const addressSet = shopAddress.line1 && shopAddress.city && shopAddress.postalCode && shopAddress.country;

  const [provider, setProvider] = useState(labelConfig.provider || "sendcloud");
  const [scKey, setScKey] = useState(labelConfig.sendcloudKey);
  const [scSecret, setScSecret] = useState(labelConfig.sendcloudSecret);
  const [shKey, setShKey] = useState(labelConfig.shippoKey);
  const [epKey, setEpKey] = useState(labelConfig.easypostKey);
  const [addrLine1, setAddrLine1] = useState(shopAddress.line1);
  const [addrLine2, setAddrLine2] = useState(shopAddress.line2 || "");
  const [addrCity, setAddrCity] = useState(shopAddress.city);
  const [addrZip, setAddrZip] = useState(shopAddress.postalCode);
  const [addrCountry, setAddrCountry] = useState(shopAddress.country);
  const [addrState, setAddrState] = useState(shopAddress.state || "");

  // Clear typed provider credentials once the server has revalidated the masked fields.
  const lastSave = useRef(shipping.data);
  useEffect(() => {
    if (shipping.state === "idle" && saved && shipping.data !== lastSave.current) {
      lastSave.current = shipping.data;
      setScKey(labelConfig.sendcloudKey);
      setScSecret(labelConfig.sendcloudSecret);
      setShKey(labelConfig.shippoKey);
      setEpKey(labelConfig.easypostKey);
    }
  }, [shipping.state, shipping.data, saved, labelConfig]);

  const checks = [
    { label: "Return policies", detail: info.active ? `Active: ${info.active}` : "No active policy", ok: !!info.active },
    { label: "Customer portal", detail: branding.contact ? "Support email set" : "Optional support email missing", ok: !!branding.contact },
    { label: "Notifications", detail: info.relayConfigured ? "Email configured" : "Email not configured", ok: info.relayConfigured },
    { label: "Shipping & labels", detail: !providerSet ? "Store credentials missing" : addressSet ? "Store configuration present" : "Return address incomplete", ok: !!providerSet && !!addressSet },
    { label: "External agents", detail: hasMcpKey ? "MCP key present" : "Optional · no MCP key", ok: hasMcpKey },
  ];
  return <Page title="Settings"><div className="merchant-settings"><BlockStack gap="400">
    <SetupLink />
    <nav aria-label="Settings sections">{areas.map((name, i) => <Button key={name} pressed={i === area} onClick={() => setArea(i)}>{name}</Button>)}</nav>
    <div hidden={area !== 0}><BlockStack gap="400">
      <Card><BlockStack gap="300">
        <Text as="h2" variant="headingMd">{store || shopDomain}</Text>
        <p>{info.exchanges ? "Exchanges are enabled when the plan and item allow them." : "Customers can request refunds only."}</p>
        <InlineStack gap="400"><Link to="/">Review setup</Link><Link to="/policies">Manage policies</Link></InlineStack>
      </BlockStack></Card>
      <Card><BlockStack gap="300">
        <Text as="h2" variant="headingMd">Health check</Text>
        <p>Saved settings only. This does not verify delivery, credentials or carrier availability.</p>
        {checks.map(({ label, detail, ok }, i) => <div key={label} className="ns-check">
          {i === 0 ? <Link to="/policies">{label}</Link> : <Button variant="plain" onClick={() => setArea(i)}>{label}</Button>}
          <Badge tone={ok ? "success" : i === 0 || i === 2 ? "warning" : "info"}>{detail}</Badge>
        </div>)}
      </BlockStack></Card>
    </BlockStack></div>
    <div hidden={area !== 1}><BlockStack gap="400">
          <Card>
            <BlockStack gap="400">
              <Text variant="headingMd" as="h2" fontWeight="bold">Return Portal</Text>
              <Text variant="bodyMd" as="p">
                Give your customers a self-service return page. Add the link below to your store's navigation menu.
              </Text>

              <Banner tone="info">
                <Text variant="bodyMd" as="p">
                  Portal URL: <code style={{ wordBreak: "break-all" }}>https://returns.greeknous.com/return?shop={shopDomain}</code>
                </Text>
              </Banner>

              <Button onClick={() => { navigator.clipboard.writeText(`https://returns.greeknous.com/return?shop=${shopDomain}`).then(() => setCopiedPortal(true)).catch(() => setCopiedPortal(false)); }}>
                {copiedPortal ? "Copied!" : "Copy portal link"}
              </Button>

              <BlockStack gap="200">
                <Text variant="headingSm" as="h3" fontWeight="semibold">How to add to navigation</Text>
                <ol style={{ margin: 0, paddingLeft: 20, lineHeight: 1.8 }}>
                  <li>In Shopify Admin, open <strong>Content → Menus</strong></li>
                  <li>Click <strong>Main menu</strong> (or the menu of your choice)</li>
                  <li>Click <strong>Add menu item</strong></li>
                  <li>Name: <code>Start a Return</code></li>
                  <li>Link: paste the portal URL above</li>
                  <li>Click <strong>Save menu</strong></li>
                </ol>
              </BlockStack>

              <Text variant="bodySm" as="p" tone="subdued">
                Customers will verify their email with a one-time code before seeing their orders. Full guide: <a href="https://returns-docs-production.up.railway.app/guides/return-portal" target="_blank" rel="noreferrer">docs</a>
              </Text>
            </BlockStack>
          </Card>

          <PortalBranding key={shopDomain} branding={branding} revision={revision} store={store} />
    </BlockStack></div>
    <div hidden={area !== 2}>
      <Communications notices={info.notices} revision={info.noticesRevision} store={store} configured={info.relayConfigured} />
    </div>
    <div hidden={area !== 3}><BlockStack gap="400">
      {saved && <Banner tone="success">Shipping settings saved. No label was purchased.</Banner>}
      {shipping.data && "shippingError" in shipping.data && <Banner tone="warning">{shipping.data.shippingError}</Banner>}
          <Card>
            <BlockStack gap="400">
              <Text variant="headingMd" as="h2" fontWeight="bold">Label Provider</Text>
              <Text variant="bodyMd" as="p">
                Choose your shipping provider and enter your API credentials. Saving does not buy a label, contact the carrier or send email.
              </Text>

              <shipping.Form method="post">
                <input type="hidden" name="_action" value="save_labels" />
                <BlockStack gap="300">
                  <Select
                    label="Provider"
                    name="provider"
                    value={provider}
                    onChange={setProvider}
                    options={[
                      { label: "SendCloud (EU/NL — PostNL, DHL, DPD)", value: "sendcloud" },
                      { label: "Shippo (US/Global — UPS, FedEx, USPS)", value: "shippo" },
                      { label: "EasyPost (Global — UPS, FedEx, DHL, DPD)", value: "easypost" },
                    ]}
                  />

                  {provider === "sendcloud" && (
                    <BlockStack gap="200">
                      <TextField label="SendCloud API Key" type="password" name="sendcloudKey" value={scKey} onChange={setScKey} autoComplete="off" placeholder={scKey === "***" ? "•••••••• (saved)" : "Enter your API key"} />
                      <TextField label="SendCloud API Secret" name="sendcloudSecret" type="password" value={scSecret} onChange={setScSecret} autoComplete="off" placeholder={scSecret === "***" ? "•••••••• (saved)" : "Enter your API secret"} />
                    </BlockStack>
                  )}

                  {provider === "shippo" && (
                    <TextField label="Shippo API Key" type="password" name="shippoKey" value={shKey} onChange={setShKey} autoComplete="off" placeholder={shKey === "***" ? "•••••••• (saved)" : "Enter your API key"} />
                  )}

                  {provider === "easypost" && (
                    <TextField label="EasyPost API Key" type="password" name="easypostKey" value={epKey} onChange={setEpKey} autoComplete="off" placeholder={epKey === "***" ? "•••••••• (saved)" : "Enter your API key"} />
                  )}

                  <div style={{ marginTop: 16, borderTop: "1px solid #e1e3e5", paddingTop: 16 }}>
                    <Text variant="headingSm" as="h3" fontWeight="bold">Return address</Text>
                    <BlockStack gap="200">
                      <TextField label="Address Line 1" name="addrLine1" value={addrLine1} onChange={setAddrLine1} placeholder="Street, number" autoComplete="off" />
                      <TextField label="Address Line 2 (optional)" name="addrLine2" value={addrLine2} onChange={setAddrLine2} autoComplete="off" />
                      <TextField label="City" name="addrCity" value={addrCity} onChange={setAddrCity} autoComplete="off" />
                      <TextField label="Postal / ZIP code" name="addrZip" value={addrZip} onChange={setAddrZip} autoComplete="off" />
                      <TextField label="State/Province (optional)" name="addrState" value={addrState} onChange={setAddrState} autoComplete="off" />
                      <TextField label="Country (ISO code, e.g. NL, US, DE)" name="addrCountry" value={addrCountry} onChange={setAddrCountry} autoComplete="off" />
                    </BlockStack>
                  </div>

                  <Button submit variant="primary" loading={shipping.state !== "idle"}>Save shipping settings</Button>
                </BlockStack>
              </shipping.Form>
            </BlockStack>
          </Card>
    </BlockStack></div>
    <div hidden={area !== 4}><BlockStack gap="400">
      <Card><BlockStack gap="300">
        <Text as="h2" variant="headingMd">In-app assistants</Text>
        <p>Review policies, request advice and prepare customer messages. Available agents depend on your plan. No external MCP key is needed for these tools.</p>
        <InlineStack gap="300">
          <Link to="/">Open AI Command Center</Link><Link to="/policies">Policy Agent</Link>
          <Button variant="plain" onClick={() => setArea(1)}>Portal Assistant</Button>
          <Button variant="plain" onClick={() => setArea(2)}>Communication Assistant</Button>
        </InlineStack>
      </BlockStack></Card>
          <Card>
            <BlockStack gap="400">
              <Text variant="headingMd" as="h2" fontWeight="bold">MCP Server</Text>
              <Banner tone="info">
                <Text variant="bodyMd" as="p">Endpoint: <code>https://returns.greeknous.com/api/mcp</code></Text>
              </Banner>

              {newKey ? (
                <BlockStack gap="200">
                  <Banner tone="critical"><Text variant="bodyMd" as="p">Save this key now — it will not be shown again!</Text></Banner>
                  <div style={{ background: "#1a1a2e", color: "#fff", padding: 12, borderRadius: 6, fontFamily: "monospace", wordBreak: "break-all" }}>
                    {newKey}
                  </div>
                  <Button onClick={() => { navigator.clipboard.writeText(newKey); setCopiedMcp(true); }}>
                    {copiedMcp ? "Copied!" : "Copy to clipboard"}
                  </Button>
                </BlockStack>
              ) : (
                <BlockStack gap="200">
                  <Text variant="bodyMd" as="p">
                    {hasMcpKey ? "An MCP key exists. Generate a new one to replace it." : "No MCP key yet. Generate one for AI agent access."}
                  </Text>
                  <Button variant="primary" loading={fetcher.state !== "idle"} onClick={() => fetcher.submit({ _action: "generate_key" }, { method: "post" })}>
                    {hasMcpKey ? "Regenerate Key" : "Generate MCP Key"}
                  </Button>
                </BlockStack>
              )}
            </BlockStack>
          </Card>
    </BlockStack></div>
  </BlockStack></div></Page>;
}
