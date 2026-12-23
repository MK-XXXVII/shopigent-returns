import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  Text,
  InlineStack,
} from "@shopify/polaris";
import shopify from "../shopify.server";
import prisma from "../lib/db.server";
import { refundTotals } from "../lib/refund.server";

import { PreventionAgent } from "../components/PreventionAgent";
import { preventionReport } from "../lib/agents/prevention.server";
import { currentPlan } from "../lib/subscription.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  const headers = { "Cache-Control": "private, no-store" };
  const form = await request.formData();
  if (form.get("_action") !== "prevention" || [...form.keys()].length !== 1) {
    return json({ error: "Invalid request." }, { status: 400, headers });
  }
  const { shop, accessToken } = session;
  if (!accessToken || (await currentPlan(shop, accessToken)).tier !== "pro") {
    return json({ error: "Prevention Agent requires a verified Pro plan." }, { status: 403, headers });
  }
  try {
    const report = await preventionReport(prisma, shop, accessToken, new Date());
    if (!report) return json({ error: "More than 2,000 requests in 60 days. No partial ranking shown." }, { status: 422, headers });
    return json({ report }, { headers });
  } catch {
    return json({ error: "Unable to check requests. Try again later." }, { status: 503, headers });
  }
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await shopify.authenticate.admin(request);
  const shop = session.shop;

  // Basic stats
  const totalReturns = await prisma.returnRequest.count({ where: { shop } });
  const statusCounts = await prisma.returnRequest.groupBy({
    by: ["status"],
    where: { shop },
    _count: true,
  });
  const statusMap: Record<string, number> = {};
  statusCounts.forEach((s) => { statusMap[s.status] = s._count; });

  // Total refunded amount
  const totalRefunded = await refundTotals(prisma, shop);

  // Average resolution time (for decided returns)
  const decidedReturns = await prisma.returnRequest.findMany({
    where: { shop, decidedAt: { not: null } },
    select: { createdAt: true, decidedAt: true },
  });
  let avgResolutionHours = 0;
  if (decidedReturns.length > 0) {
    const totalHours = decidedReturns.reduce((sum, r) => {
      const diff = (new Date(r.decidedAt!).getTime() - new Date(r.createdAt!).getTime()) / (1000 * 60 * 60);
      return sum + diff;
    }, 0);
    avgResolutionHours = Math.round(totalHours / decidedReturns.length);
  }

  // Include zero days, not the last 14 days with activity.
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 13));
  const recentReturns = await prisma.returnRequest.findMany({
    where: { shop, createdAt: { gte: start, lte: now } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true, status: true },
  });

  // Group by day
  const dailyCounts: Record<string, { total: number; approved: number; refunded: number }> = {};
  for (let d = 0; d < 14; d++) {
    dailyCounts[new Date(+start + d * 86400000).toISOString().slice(0, 10)] = { total: 0, approved: 0, refunded: 0 };
  }
  recentReturns.forEach((r) => {
    const day = new Date(r.createdAt).toISOString().slice(0, 10);
    if (!dailyCounts[day]) dailyCounts[day] = { total: 0, approved: 0, refunded: 0 };
    dailyCounts[day].total++;
    if (r.status === "APPROVED" || r.status === "REFUNDED") dailyCounts[day].approved++;
    if (r.status === "REFUNDED") {
      dailyCounts[day].refunded++;

    }
  });
  const dailyData = Object.entries(dailyCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-14);

  // Fraud signals
  const fraudCount = await prisma.fraudSignal.count({
    where: { return: { shop } },
  });
  const highRiskFraud = await prisma.fraudSignal.count({
    where: { return: { shop }, score: { gte: 0.5 } },
  });

  // Top return reasons
  const allReturns = await prisma.returnRequest.findMany({
    where: { shop, reason: { not: null } },
    select: { reason: true },
  });
  const reasonCounts: Record<string, number> = {};
  allReturns.forEach((r) => {
    const reason = r.reason?.toLowerCase().trim() || "other";
    // Normalize common reasons
    const key = reason.includes("fit") || reason.includes("size") ? "Sizing issue"
      : reason.includes("defect") || reason.includes("broken") || reason.includes("damage") ? "Defective"
      : reason.includes("color") || reason.includes("photo") || reason.includes("look") ? "Not as described"
      : reason.includes("change") || reason.includes("mind") ? "Changed mind"
      : reason.includes("quality") ? "Quality issue"
      : reason.includes("duplicate") ? "Duplicate order"
      : reason.includes("wrong") ? "Wrong item sent"
      : "Other";
    reasonCounts[key] = (reasonCounts[key] || 0) + 1;
  });
  const topReasons = Object.entries(reasonCounts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5);

  // All-time title counts are not variant IDs. Never add amounts across currencies.
  const items = await prisma.returnRequest.findMany({ where: { shop }, select: { items: true } });
  const productCounts = new Map<string, number>();
  for (const row of items) {
    if (!Array.isArray(row.items)) continue;
    for (const item of row.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const { title, quantity } = item;
      if (typeof title !== "string" || !title.trim() || typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0) continue;
      productCounts.set(title, (productCounts.get(title) ?? 0) + quantity);
    }
  }
  const topProducts = [...productCounts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));

  return json({
    stats: {
      totalReturns,
      pending: statusMap.PENDING || 0,
      approved: statusMap.APPROVED || 0,
      denied: statusMap.DENIED || 0,
      refunded: statusMap.REFUNDED || 0,
      exchange: statusMap.EXCHANGE || 0,
      totalRefunded,
      avgResolutionHours,
      fraudCount,
      highRiskFraud,
    },
    dailyData,
    topReasons: topReasons.map(([reason, count]) => ({ reason, count })),
    topProducts,
  }, { headers: { "Cache-Control": "private, no-store" } });
};

// ─────────────────────────────────────────────────────────────
// PremiumStatCard — a polished KPI with a gradient icon chip.
// ─────────────────────────────────────────────────────────────
function StatCard({ label, value, tone, prefix, suffix, icon, gradient }: {
  label: string; value: string | number; tone?: string; prefix?: string; suffix?: string;
  icon?: string; gradient?: string;
}) {
  const valueColor =
    tone === "success" ? "#008060"
    : tone === "warning" ? "#B98900"
    : tone === "critical" ? "#D72C0D"
    : "#202123";
  return (
    <Card>
      <BlockStack gap="200">
        {/* Card name on top */}
        <Text variant="bodySm" as="span" tone="subdued">{label}</Text>
        {/* Icon + value on the SAME row */}
        <InlineStack gap="200" blockAlign="center">
          {icon && gradient && (
            // Gradient ring with white interior: the outer span carries the
            // gradient as padding (creating the colored border), while the
            // inner chip is white so the emoji stays fully visible.
            <div style={{
              width: 44, height: 44, borderRadius: 12, padding: 2,   // 2px ring = gradient
              background: gradient,
              display: "flex", alignItems: "center", justifyContent: "center",
              boxShadow: "0 2px 6px rgba(0,0,0,.1)",
            }}>
              <div style={{
                width: "100%", height: "100%", borderRadius: 10,
                background: "#fff", display: "flex", alignItems: "center", justifyContent: "center",
                fontSize: 18,
              }}>
                <span>{icon}</span>
              </div>
            </div>
          )}
          <div style={{ color: valueColor, overflowWrap: "anywhere", fontSize: 26, fontWeight: 700, lineHeight: 1.1 }}>
            {prefix}{typeof value === "number" ? value.toLocaleString() : value}{suffix}
          </div>
        </InlineStack>
      </BlockStack>
    </Card>
  );
}

// Premium progress bar with a gradient fill
function MiniBar({ value, max, label, color, gradient }: { value: number; max: number; label: string; color?: string; gradient?: string }) {
  const pct = max > 0 ? (value / max) * 100 : 0;
  return (
    <div style={{ marginBottom: 10 }}>
      <InlineStack align="space-between">
        <Text variant="bodySm" as="span">{label}</Text>
        <Text variant="bodySm" as="span" fontWeight="bold">{value}</Text>
      </InlineStack>
      <div style={{
        height: 10, background: "#eceef1", borderRadius: 6, overflow: "hidden", marginTop: 4,
      }}>
        <div style={{
          width: `${pct}%`, height: "100%",
          background: gradient || color || "#7C3AED",
          borderRadius: 6, transition: "width .4s ease",
        }} />
      </div>
    </div>
  );
}

export default function AnalyticsPage() {
  const { stats, dailyData, topReasons, topProducts } = useLoaderData<typeof loader>();

  const maxDaily = Math.max(...dailyData.map(d => d[1].total), 1);

  return (
    <Page title="Analytics" subtitle="Return performance overview">
      <Layout>
        <Layout.Section>
          <style>{`
            /* Analytics stat grids — avoid orphan last card (Total Refunded).
               6 cards → 2/line on mobile, 3/line on tablet+, 6/line wide. */
            .ana-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; }
            @media (min-width: 768px) { .ana-grid { grid-template-columns: repeat(3, 1fr); } }
            @media (min-width: 1200px) { .ana-grid { grid-template-columns: repeat(4, 1fr); } }
            .ana-grid-wide { display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; }
            @media (min-width: 768px) { .ana-grid-wide { grid-template-columns: repeat(4, 1fr); } }
          `}</style>
          <BlockStack gap="400">
            {/* Top stats row */}
            <div className="ana-grid">
              <StatCard label="Total requests" value={stats.totalReturns} icon="📦" gradient="linear-gradient(135deg,#7C3AED,#10B981)" />
              <StatCard label="Pending" value={stats.pending} tone="warning" icon="⏳" gradient="linear-gradient(135deg,#F59E0B,#F97316)" />
              <StatCard label="Approved" value={stats.approved} tone="success" icon="✅" gradient="linear-gradient(135deg,#10B981,#059669)" />
              <StatCard label="Denied" value={stats.denied} tone="critical" icon="🚫" gradient="linear-gradient(135deg,#F43F5E,#DC2626)" />
              <StatCard label="Refunded" value={stats.refunded} icon="💸" gradient="linear-gradient(135deg,#3B82F6,#06B6D4)" />
              <StatCard label="Refunded by currency" value={stats.totalRefunded} icon="💰" gradient="linear-gradient(135deg,#8B5CF6,#7C3AED)" />
            </div>

            {/* Exchange and risk metrics */}
            <div className="ana-grid-wide">
              <StatCard label="Open exchanges" value={stats.exchange} icon="⚡" gradient="linear-gradient(135deg,#A855F7,#7C3AED)" />
              <StatCard label="Avg Resolution Time" value={stats.avgResolutionHours} suffix="h" icon="⏱" gradient="linear-gradient(135deg,#64748B,#475569)" />
              <StatCard label="Fraud Signals" value={stats.fraudCount} tone={stats.fraudCount > 0 ? "warning" : undefined} icon="🛡️" gradient="linear-gradient(135deg,#EF4444,#B91C1C)" />
              <StatCard label="High Risk Alerts" value={stats.highRiskFraud} tone={stats.highRiskFraud > 0 ? "critical" : undefined} icon="⚠️" gradient="linear-gradient(135deg,#F97316,#EA580C)" />
            </div>

            <PreventionAgent />

            {/* Daily trend chart */}
            <Card>
              <BlockStack gap="300">
                <Text variant="headingMd" as="h2" fontWeight="bold">Requests · last 14 days (UTC)</Text>
                {dailyData.every(([, d]) => !d.total) ? (
                  <Text variant="bodyMd" as="p" tone="subdued">No data for the last 14 days.</Text>
                ) : (
                  <div style={{ display: "flex", gap: 4, alignItems: "flex-end", height: 120, padding: "8px 0" }}>
                    {dailyData.map(([day, data]) => (
                      <div key={day} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", height: "100%", justifyContent: "flex-end" }}>
                        <div style={{
                          width: "100%", maxWidth: 40,
                          height: `${(data.total / maxDaily) * 100}%`,
                          background: "linear-gradient(180deg,#8B5CF6,#7C3AED)",
                          borderRadius: "4px 4px 0 0",
                          minHeight: data.total > 0 ? 4 : 0,
                          position: "relative",
                          boxShadow: "0 2px 6px rgba(124,58,237,.3)",
                        }}>
                          {data.total > 0 && (
                            <span style={{
                              position: "absolute", top: -16, left: "50%", transform: "translateX(-50%)",
                              fontSize: 10,
                            }}>
                              {data.total}
                            </span>
                          )}
                        </div>
                        <span title={day} style={{ fontSize: 9, marginTop: 4, color: "var(--p-color-text-secondary)" }}>
                          {day.slice(8)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </BlockStack>
            </Card>

            {/* Two column layout for reasons + products */}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 300px),1fr))", overflowWrap: "anywhere", gap: 16 }}>
              {/* Top return reasons */}
              <Card>
                <BlockStack gap="200">
                  <Text variant="headingMd" as="h2" fontWeight="bold">Top Return Reasons</Text>
                  {topReasons.length === 0 ? (
                    <Text variant="bodyMd" as="p" tone="subdued">No data yet.</Text>
                  ) : (
                    topReasons.map(({ reason, count }) => (
                      <MiniBar
                        key={reason}
                        label={reason}
                        value={count}
                        max={topReasons[0]?.count || 1}
                        gradient="linear-gradient(90deg,#F59E0B,#F97316)"
                      />
                    ))
                  )}
                </BlockStack>
              </Card>

              {/* Top returned products */}
              <Card>
                <BlockStack gap="200">
                  <Text variant="headingMd" as="h2" fontWeight="bold">Most requested items · all time</Text>
                  {topProducts.length === 0 ? (
                    <Text variant="bodyMd" as="p" tone="subdued">No data yet.</Text>
                  ) : (
                    topProducts.map(({ name, count }) => (
                      <div key={name}>
                        <InlineStack align="space-between">
                          <Text variant="bodySm" as="span">{name}</Text>
                          <Text variant="bodySm" as="span" fontWeight="bold">x{count}</Text>
                        </InlineStack>

                      </div>
                    ))
                  )}
                </BlockStack>
              </Card>
            </div>
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
  );
}