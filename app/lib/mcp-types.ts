// MCP Protocol types for Shopigent Returns
export interface McpRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: any;
}

export interface McpResponse {
  jsonrpc: "2.0";
  id: string | number;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, any>;
    required?: string[];
  };
}

export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}



export const RETURNS_TOOLS: McpTool[] = [
  {
    name: "prevention_signals",
    description: "Pro: rank standard return reasons in the past 30 days. Counts only; suggest what to investigate, not automatic changes.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "suggest_resolution",
    description: "Save a private recommendation for merchant review on an active Growth or Pro plan. No customer data in the reason. Never approves, pays or contacts the customer.",
    inputSchema: { type: "object", properties: {
      returnId: { type: "string" }, recommendation: { type: "string", enum: ["approve", "review", "deny", "exchange"] },
      reason: { type: "string", minLength: 1, maxLength: 500 },
    }, required: ["returnId", "recommendation", "reason"] },
  },

  {
    name: "analyze_return",
    description: "Explain the policy and risk evidence at submission and suggest a review draft. Merchant decides; no payments.",
    inputSchema: {
      type: "object",
      properties: {
        returnId: { type: "string", description: "The return request UUID" },
      },
      required: ["returnId"],
    },
  },

  {
    name: "check_fraud",
    description: "Read the flags recorded for this return. Absence of flags is not proof of safety.",
    inputSchema: {
      type: "object",
      properties: {
        returnId: { type: "string", description: "The return request UUID" },

      },
      required: ["returnId"],
    },
  },
  {
    name: "list_policies",
    description: "List all active return policies for the store.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_policy_recommendation",
    description: "Read the policy snapshot saved when the customer submitted their request.",
    inputSchema: {
      type: "object",
      properties: {
        returnId: { type: "string", description: "The return request UUID" },
      },
      required: ["returnId"],
    },
  },
  {
    name: "list_returns",
    description: "List return requests, optionally filtered by status.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Filter by status: PENDING, APPROVED, DENIED, EXCHANGE, SHIPPED, REFUNDED, CLOSED" },
        limit: { type: "number", description: "Max results (default 10)" },
      },
    },
  },
];