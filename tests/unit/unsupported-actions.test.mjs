import assert from "node:assert/strict";
import { test } from "node:test";

// Import only after installing a deny-all data layer in this test process.
process.env.NODE_ENV = "test";
const accesses = [];
globalThis.__prisma = new Proxy({}, {
  get(_, property) {
    accesses.push(property);
    throw new Error("Unexpected database access");
  },
});
const { handleMcpRequest } = await import("../../app/lib/mcp-handler.server.ts");
const { action } = await import("../../app/routes/api.quick-action.tsx");

test("an unavailable exchange is neither advertised nor executable", async () => {
  const list = await handleMcpRequest({ method: "tools/list", id: 1 });
  const names = list.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("analyze_return"));
  assert.ok(!names.includes("exchange_return"));
  const result = await handleMcpRequest({
    method: "tools/call", id: 2, params: { name: "exchange_return", arguments: {} },
  }, "example.invalid");
  assert.equal(result.error.code, -32601);
  assert.deepEqual(accesses, []);
});

test("quick actions still reject requests without Bearer credentials", async () => {
  const request = new Request("https://example.invalid/api/quick-action", {
    method: "POST", body: "{}",
  });
  const response = await action({ request });
  assert.equal(response.status, 401);
  assert.deepEqual(accesses, []);
});
