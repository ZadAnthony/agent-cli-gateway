import { describe, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { defaultGatewayConfig, normalizeGatewayConfig } from "../src/config/schema.js";
import { createToolPolicy } from "../src/tools/policy.js";
import { registerTools } from "../src/tools/registerTools.js";

const LIST_TOOLS_METHOD = "tools/list";
const CALL_TOOL_METHOD = "tools/call";

const PUBLIC_TOOLS = [
  "gateway_status",
  "provider_models",
  "agent_run",
  "agent_continue",
  "agent_sessions",
  "agent_read",
  "job_list",
  "job_wait",
  "job_status",
  "job_result",
  "job_cancel"
];

async function listedTools(config = defaultGatewayConfig()): Promise<string[]> {
  const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
  registerTools(server, { config, executionService: {} as never });
  const handler = server["_requestHandlers"].get(LIST_TOOLS_METHOD);
  const result = await handler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
  return result?.tools.map((tool: { name: string }) => tool.name) ?? [];
}

function textPayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("tool policy", () => {
  it("publishes exactly the delegation lifecycle surface", async () => {
    expect((await listedTools()).sort()).toEqual([...PUBLIC_TOOLS].sort());
  });

  it("allows every public tool by default", () => {
    const policy = createToolPolicy(defaultGatewayConfig());
    for (const name of PUBLIC_TOOLS) expect(policy.isToolEnabled(name)).toBe(true);
  });

  it("removes a tool named in tools.disabled", async () => {
    const config = normalizeGatewayConfig({ version: 2, tools: { disabled: ["job_cancel"] } });
    expect(createToolPolicy(config).isToolEnabled("job_cancel")).toBe(false);
    expect(await listedTools(config)).not.toContain("job_cancel");
  });

  it("restricts the surface to a non-empty tools.allowlist", async () => {
    const config = normalizeGatewayConfig({
      version: 2,
      tools: { allowlist: ["agent_run", "job_wait"] }
    });
    expect((await listedTools(config)).sort()).toEqual(["agent_run", "job_wait"]);
    expect(createToolPolicy(config).isToolEnabled("agent_continue")).toBe(false);
  });

  it("reports a disabled provider through the tool policy", () => {
    const config = normalizeGatewayConfig({
      version: 2,
      providers: { grok: { enabled: false } }
    });
    const policy = createToolPolicy(config);
    expect(policy.isProviderEnabled("grok")).toBe(false);
    expect(policy.isProviderEnabled("claude")).toBe(true);
  });

  it("rejects a call to a tool the policy removed", async () => {
    const config = normalizeGatewayConfig({ version: 2, tools: { disabled: ["job_cancel"] } });
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, { config, executionService: {} as never });
    const handler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    const result = await handler?.(
      { method: CALL_TOOL_METHOD, params: { name: "job_cancel", arguments: { jobId: "j1" } } },
      {} as never
    );

    expect(result?.isError).toBe(true);
    expect(textPayload(result as never)).toMatchObject({
      ok: false,
      code: "unsupported_field"
    });
  });

  it("rejects a call to an unknown tool", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, { executionService: {} as never });
    const handler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    const result = await handler?.(
      { method: CALL_TOOL_METHOD, params: { name: "grok_x_search", arguments: {} } },
      {} as never
    );

    expect(result?.isError).toBe(true);
  });
});
