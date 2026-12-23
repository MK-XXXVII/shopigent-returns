import prisma from "./db.server";
import { Prisma, ReturnStatus } from "@prisma/client";
import { z } from "zod";
import { readReview, agentSuggestion } from "./return-policy.server";
import { isToolAllowed } from "./plans.server";
import { currentPlan } from "./subscription.server";
import { reasons } from "./portal-orders.server";
import { RETURNS_TOOLS } from "./mcp-types";

async function agentTier(shop: string) {
  const session = await prisma.session.findFirst({ where: { shop, isOnline: false }, select: { accessToken: true } });
  return (await currentPlan(shop, session?.accessToken)).tier;
}

function jsonRpcError(id: string | number, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function jsonRpcResult(id: string | number, result: any) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcToolResult(id: string | number, data: any) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } };
}

export async function handleMcpRequest(body: any, shop?: string) {
  const { method, id, params } = body;

  switch (method) {
    // === Lifecycle ===
    case "initialize":
      return jsonRpcResult(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "shopigent-returns", version: "0.1.0" },
      });

    case "tools/list": {
      const merchant = shop && await prisma.shop.findUnique({ where: { shop }, select: { uninstalledAt: true } });
      if (merchant && merchant.uninstalledAt) return jsonRpcError(id, -32001, "Tool unavailable");
      const tier = shop && merchant ? await agentTier(shop) : "free";
      return jsonRpcResult(id, { tools: RETURNS_TOOLS.filter(tool => isToolAllowed(tool.name, tier)) });
    }

    // === Tool implementations ===

    case "tools/call": {
      const toolName = params?.name;
      const args = params?.arguments || {};
      // The registry is also the execution allowlist. No tool may issue merchant confirmation.
      if (!RETURNS_TOOLS.some((tool) => tool.name === toolName)) return jsonRpcError(id, -32601, "Tool unavailable");
      if (!shop) return jsonRpcError(id, -32602, "Shop required");
      const merchant = await prisma.shop.findUnique({ where: { shop }, select: { uninstalledAt: true } });
      if (merchant?.uninstalledAt || (!isToolAllowed(toolName, "free") && (!merchant || !isToolAllowed(toolName, await agentTier(shop))))) {
        return jsonRpcError(id, -32001, "Tool unavailable");
      }
      if (toolName === "prevention_signals") {
        const since = new Date(Date.now() - 30 * 86400000);
        const rows = await prisma.returnRequest.groupBy({ by: ["reason"],
          where: { shop, createdAt: { gte: since }, reason: { in: [...reasons] } },
          _count: { _all: true }, orderBy: [{ _count: { reason: "desc" } }, { reason: "asc" }],
        });
        return jsonRpcToolResult(id, { advisoryOnly: true, since, categories: rows.map(r => ({ reason: r.reason, count: r._count._all })) });
      }
      if (toolName === "list_policies") {
        const policies = await prisma.policy.findMany({ where: { shop, isActive: true },
          orderBy: [{ priority: "asc" }, { id: "asc" }], select: { name: true, conditions: true, priority: true } });
        return jsonRpcToolResult(id, { policies });
      }
      if (toolName === "list_returns") {
        const filter = z.object({ status: z.nativeEnum(ReturnStatus).optional(), limit: z.number().int().min(1).max(50).default(10) }).safeParse(args);
        if (!filter.success) return jsonRpcError(id, -32602, "Invalid filter");
        const rows = await prisma.returnRequest.findMany({ where: { shop, status: filter.data.status },
          orderBy: { createdAt: "desc" }, take: filter.data.limit,
          select: { id: true, orderName: true, status: true, createdAt: true, items: true } });
        return jsonRpcToolResult(id, { returns: rows.map(({ items, ...row }) => ({ ...row, totalItems: Array.isArray(items) ? items.length : 0 })) });
      }
      if (typeof args.returnId !== "string") return jsonRpcError(id, -32602, "Return required");
      if (toolName === "suggest_resolution") {
        const proposal = agentSuggestion.safeParse(args);
        if (!proposal.success) return jsonRpcError(id, -32602, "Invalid suggestion");
        const saved = await prisma.$transaction(async (tx) => {
          const change = await tx.returnRequest.updateMany({
            where: { shop, id: args.returnId, status: "PENDING", operation: null, operationKey: null,
              ...(proposal.data.recommendation === "exchange" ? { exchange: { not: Prisma.AnyNull } } : {}) },
            data: { aiDecision: proposal.data, aiConfidence: null },
          });
          if (!change.count) return false;
          await tx.decisionLog.create({ data: { returnId: args.returnId, actor: "agent", action: "suggest_resolution",
            details: { recommendation: proposal.data.recommendation } } });
          return true;
        });
        return saved ? jsonRpcToolResult(id, { advisoryOnly: true, saved }) : jsonRpcError(id, -32602, "Pending return not found");
      }
      const record = await prisma.returnRequest.findFirst({ where: { id: args.returnId, shop }, select: {
        id: true, status: true, exchange: true, policyReview: true, fraudSignals: { select: { signal: true, score: true } },
      } });
      if (!record) return jsonRpcError(id, -32602, "Return not found");
      if (toolName === "check_fraud") return jsonRpcToolResult(id, { returnId: record.id, signals: record.fraudSignals });
      const review = readReview(record.policyReview);
      const draft = record.status !== "PENDING" ? "Check the latest merchant decision." :
        record.exchange ? "Customer requested an exchange. Review the selected variant, policy and current stock before approval." :
        review?.recommendation === "approve" && !record.fraudSignals.length
          ? "Consider approval without issuing a refund. Check the returned items before payment."
          : "Request merchant review. Check fulfillment, policy exceptions and any risk flags.";
      return jsonRpcToolResult(id, { returnId: record.id, status: record.status, review, signals: record.fraudSignals, advisoryOnly: true, draft });
    }
    default: return jsonRpcError(id, -32601, "Unknown method");
  }
}
