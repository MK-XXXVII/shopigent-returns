import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useRouteError,
  isRouteErrorResponse,
  Link,
  useLoaderData,
  useLocation,
} from "@remix-run/react";
import { AppProvider as PolarisAppProvider } from "@shopify/polaris";
import { AppProvider as ShopifyAppProvider } from "@shopify/shopify-app-remix/react";
import { NavMenu } from "@shopify/app-bridge-react";
import polarisStyles from "@shopify/polaris/build/esm/styles.css?url";
import { authenticate, login } from "./shopify.server";
import type { LoaderFunctionArgs } from "@remix-run/node";

export const links = () => [{ rel: "stylesheet", href: polarisStyles }];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  // Public routes (customer portal) — no Shopify admin auth
  const isPublic = url.pathname.startsWith("/return") || url.pathname.startsWith("/api/auth");
  if (!isPublic) {
    // Skip auth if no shop param (e.g. stale embedded nav) — let the remount handle it
    const shop = url.searchParams.get("shop");
    if (shop) {
      await authenticate.admin(request);
    } else {
      // No shop param — redirect to login to let the framework handle re-auth
      await login(request);
    }
  }
  return { apiKey: process.env.SHOPIFY_API_KEY || "", isPublic };
};

export default function App() {
  const { apiKey, isPublic } = useLoaderData<typeof loader>();
  const location = useLocation();
  // NavMenu key forces re-mount on route change (fixes embedded nav not updating)
  const navKey = location.pathname + location.search;

  return (
    <html>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <link rel="preconnect" href="https://cdn.shopify.com/" />
        <link
          rel="stylesheet"
          href="https://cdn.shopify.com/static/fonts/inter/v4/inter.css"
        />
        <Meta />
        <Links />
      </head>
      <body>
        {isPublic ? (
          <PolarisAppProvider i18n={{}}>
            <Outlet />
          </PolarisAppProvider>
        ) : (
          <ShopifyAppProvider isEmbeddedApp apiKey={apiKey}>
            <NavMenu key={navKey}>
              <Link to="/">Dashboard</Link>
              <Link to="/policies">Policies</Link>
              <Link to="/returns">Returns</Link>
              <Link to="/app/exchanges">Exchanges</Link>
              <Link to="/analytics">Analytics</Link>
              <Link to="/app/billing">Billing</Link>
              <Link to="/settings">Settings</Link>
              <Link to="/app/fraud-rules">Fraud Rules</Link>
            </NavMenu>
            <Outlet />
          </ShopifyAppProvider>
          )}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();

  if (isRouteErrorResponse(error)) {
    return (
      <div style={{ fontFamily: "Arial", padding: 40, textAlign: "center" }}>
        <h1 style={{ color: "#5c6ac4" }}>Shopigent Returns</h1>
        <p>{error.data || "Re-authenticating — please wait..."}</p>
        {error.status === 500 && <p style={{ color: "#666", fontSize: 13 }}>{error.status} {error.statusText}</p>}
      </div>
    );
  }

  return (
    <div style={{ fontFamily: "Arial", padding: 40, textAlign: "center" }}>
      <h1 style={{ color: "#5c6ac4" }}>Shopigent Returns</h1>
      <p>{(error as Error)?.message || "Re-authenticating — please wait..."}</p>
    </div>
  );
}