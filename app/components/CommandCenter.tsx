import { useState } from "react";
import { Link, type ShouldRevalidateFunction } from "@remix-run/react";
import { Badge, BlockStack, Icon, InlineStack, Text } from "@shopify/polaris";
import { AdjustIcon, ChartLineIcon, ChevronDownIcon, MagicIcon, ReturnIcon } from "@shopify/polaris-icons";
import type { DashboardData } from "../lib/dashboard.server";
import { DecisionCard } from "./DecisionCard";
import { PolicyAgent } from "./PolicyAgent";
import { PreventionAgent } from "./PreventionAgent";

// Preview actions do not mutate the dashboard or need a second catalog lookup.
export const revalidateDashboard: ShouldRevalidateFunction = ({ formMethod, formData, currentUrl, nextUrl, defaultShouldRevalidate }) => {
  const intent = formData?.get("_action");
  if (currentUrl.href === nextUrl.href && formMethod?.toUpperCase() === "POST" && typeof intent === "string" &&
    ["preview_resolution", "agent_preview", "prevention", "setup_sample"].includes(intent)) return false;
  return defaultShouldRevalidate;
};

const agents = [
  { id: "resolution", name: "Resolution Agent", icon: ReturnIcon, plan: "Growth" },
  { id: "policy", name: "Policy Agent", icon: AdjustIcon, plan: "Pro" },
  { id: "prevention", name: "Prevention Agent", icon: ChartLineIcon, plan: "Pro" },
] as const;

type Agent = typeof agents[number]["id"];
export function CommandCenter({ data }: { data: DashboardData }) {
  const { tier, nextCase, activePolicies, stats } = data;
  const [selected, setSelected] = useState<Agent | null>(null);
  const prompts = {
    resolution: nextCase ? `Check ${nextCase.orderName || "the next request"} and draft a reply` : "No request ready for advice",
    policy: activePolicies ? `Test a rule against ${activePolicies} active ${activePolicies === 1 ? "policy" : "policies"}` : "Simulate your first return rule",
    prevention: stats.totalReturns ? "Find recurring issues by variant" : "Compare trends after requests arrive",
  };
  const pro = !data.unverified && tier === "pro";
  const resolution = !data.unverified && (pro || tier === "growth");
  return <section aria-label="AI Command Center"><BlockStack gap="300">
    <InlineStack gap="200" blockAlign="center">
      <span className="sg-mark"><Icon source={MagicIcon} /></span>
      <Text as="h2" variant="headingLg">AI Command Center</Text>
    </InlineStack>
    <div className="sg-agents">
      {agents.map(({ id, name, icon, plan }) => {
        const allowed = id === "resolution" ? resolution : pro;
        const ready = id === "resolution" ? !!nextCase : id === "policy" || stats.totalReturns > 0;
        const content = <>
          <span className="sg-agent-header"><span className="sg-mark"><Icon source={icon} /></span>
            <strong>{name}</strong>{!allowed ? <Badge>{plan}</Badge> : ready && <span className="sg-arrow"><Icon source={ChevronDownIcon} /></span>}
          </span>
          <span className="sg-muted">{prompts[id]}</span>
        </>;
        if (!allowed) return <Link key={id} className="sg-agent" to="/app/billing" aria-label={`${name} · View plans`}>{content}</Link>;
        return <button key={id} type="button" className="sg-agent" disabled={!ready}
          aria-expanded={ready && selected === id} aria-controls={ready ? `sg-${id}` : undefined}
          onClick={() => setSelected(selected === id ? null : id)}>{content}</button>;
      })}
    </div>
    {/* Keep draft edits when switching panels. No analysis runs until requested. */}
    {resolution && nextCase && <div id="sg-resolution" hidden={selected !== "resolution"}>
      <DecisionCard key={`${nextCase.id}:${nextCase.updatedAt}:${nextCase.flagged}`} caseId={nextCase.id} revision={nextCase.updatedAt} disabled={false} />
    </div>}
    {pro && <div id="sg-policy" hidden={selected !== "policy"}><PolicyAgent /></div>}
    {pro && stats.totalReturns > 0 && <div id="sg-prevention" hidden={selected !== "prevention"}><PreventionAgent /></div>}
    <Text as="p" tone="subdued">Local comparisons and rules, not automatic decisions. Review each suggestion before acting.</Text>
  </BlockStack></section>;
}
