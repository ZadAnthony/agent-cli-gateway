import { describe, expect, it, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { defaultGatewayConfig, normalizeGatewayConfig, normalizeQueuedV1GatewayConfig } from "../src/config/schema.js";
import { createGatewayServer } from "../src/server.js";
import { createToolPolicy } from "../src/tools/policy.js";
import { registerTools } from "../src/tools/registerTools.js";
import type { CommandRunner } from "../src/providers/base.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

const LIST_TOOLS_METHOD = "tools/list";
const CALL_TOOL_METHOD = "tools/call";

function completed(command: PreparedCommand, stdout: string): CompletedProcess {
  return {
    command,
    exitCode: 0,
    signal: null,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    timedOut: false
  };
}

function textPayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("tool policy", () => {
  it("allows stable tools by default", () => {
    const policy = createToolPolicy(defaultGatewayConfig());
    expect(policy.isToolEnabled("provider_health")).toBe(true);
  });

  it("omits experimental Grok X and advanced control tools from the default MCP surface", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server);

    const handler = server["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const result = await handler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    const names = result?.tools.map(tool => tool.name) ?? [];

    // Without live discovery/drivers, provider facades are absent; advanced tools stay hidden.
    expect(names).not.toContain("grok_x_search");
    expect(names).not.toContain("capability_catalog");
    expect(names).not.toContain("provider_native_invoke");
  });

  it("lists Grok X only for the exact opt-in and still requires the unified verifier", async () => {
    const facadeOnly = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(facadeOnly, {
      config: normalizeGatewayConfig({ tools: { allowlist: ["grok_x_search"], disabled: [] } })
    });
    const facadeHandler = facadeOnly["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const facadeResult = await facadeHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(facadeResult?.tools.map(tool => tool.name) ?? []).not.toContain("grok_x_search");
    const facadeCallHandler = facadeOnly["_requestHandlers"].get(CALL_TOOL_METHOD);
    const facadeCall = await facadeCallHandler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "grok_x_search", arguments: { query: "x" } }
    }, {} as never);
    expect(facadeCall?.isError).toBe(true);

    const normalized = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(normalized, {
      config: normalizeGatewayConfig({ tools: { experimental: ["grok.x_search"], disabled: [] } })
    });
    const normalizedHandler = normalized["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const normalizedResult = await normalizedHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(normalizedResult?.tools.map(tool => tool.name) ?? []).toContain("grok_x_search");
    const normalizedCallHandler = normalized["_requestHandlers"].get(CALL_TOOL_METHOD);
    const normalizedCall = await normalizedCallHandler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "grok_x_search", arguments: { query: "x" } }
    }, {} as never);
    expect(normalizedCall?.isError).toBe(true);
  });

  it("lists exact experimental Grok X opt-in on the default unified surface", async () => {
    const defaults = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(defaults, { executionService: {} as never });
    const defaultHandler = defaults["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const defaultResult = await defaultHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(defaultResult?.tools.map(tool => tool.name)).not.toContain("grok_x_search");

    const optedIn = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(optedIn, {
      config: normalizeGatewayConfig({ tools: { experimental: ["grok.x_search"] } }),
      executionService: {} as never
    });
    const optedInHandler = optedIn["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const optedInResult = await optedInHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(optedInResult?.tools.map(tool => tool.name)).toContain("grok_x_search");
  });

  it("projects Antigravity facade fields from registered operations", async () => {
    const defaults = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(defaults);
    const defaultHandler = defaults["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const defaultResult = await defaultHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    const defaultAgy = defaultResult?.tools.find(tool => tool.name === "agy_request");
    expect(defaultAgy?.inputSchema.properties).not.toHaveProperty("model");
    expect(defaultAgy?.inputSchema.properties).not.toHaveProperty("continue");
    expect(defaultAgy?.inputSchema.properties).not.toHaveProperty("sandbox");

    const modelOptIn = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(modelOptIn, {
      config: normalizeGatewayConfig({
        tools: { experimental: ["agy.exact_model"], disabled: [] }
      })
    });
    const modelHandler = modelOptIn["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const modelResult = await modelHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    const modelAgy = modelResult?.tools.find(tool => tool.name === "agy_request");
    expect(modelAgy?.inputSchema.properties).toHaveProperty("model");
    expect(modelAgy?.inputSchema.properties).not.toHaveProperty("continue");
    expect(modelAgy?.inputSchema.properties).not.toHaveProperty("sandbox");

    const continueOptIn = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(continueOptIn, {
      config: normalizeGatewayConfig({
        tools: { experimental: ["agy.continue_session"], disabled: [] }
      })
    });
    const continueHandler = continueOptIn["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const continueResult = await continueHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    const continueAgy = continueResult?.tools.find(tool => tool.name === "agy_resume_conversation");
    expect(continueAgy?.inputSchema.properties).not.toHaveProperty("continue");
    expect(continueAgy?.inputSchema.properties).not.toHaveProperty("model");
    expect(continueAgy?.inputSchema.properties).not.toHaveProperty("sandbox");
  });

  it("keeps opted-in Antigravity facade fields unavailable without a durable execution service", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "ok");
    };

    const defaults = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(defaults, { runner });
    const defaultHandler = defaults["_requestHandlers"].get(CALL_TOOL_METHOD);
    const defaultModel = await defaultHandler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "agy_request", arguments: { prompt: "x", model: "Gemini 3.5 Flash (Medium)" } }
    }, {} as never);
    const defaultContinue = await defaultHandler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "agy_resume_conversation", arguments: { prompt: "x", continue: true } }
    }, {} as never);
    const gatedSandbox = await defaultHandler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "agy_request", arguments: { prompt: "x", sandbox: true } }
    }, {} as never);
    for (const result of [defaultModel, defaultContinue, gatedSandbox]) {
      expect(result?.isError).toBe(true);
      expect(textPayload(result as never)).toMatchObject({ ok: false, code: "unsupported_field" });
    }
    expect(seen).toEqual([]);

    const exactModel = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(exactModel, {
      runner,
      config: normalizeGatewayConfig({
        tools: { experimental: ["agy.exact_model"], disabled: [] }
      })
    });
    const exactHandler = exactModel["_requestHandlers"].get(CALL_TOOL_METHOD);
    const exactResult = await exactHandler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "agy_request", arguments: { prompt: "x", model: "Gemini 3.5 Flash (Medium)" } }
    }, {} as never);
    expect(exactResult?.isError).toBe(true);
    expect(textPayload(exactResult as never)).toMatchObject({ ok: false, code: "capability_unavailable" });
    expect(seen).toEqual([]);
  });

  it("keeps experimental opt-ins separate from an explicit facade allowlist", () => {
    const policy = createToolPolicy(normalizeGatewayConfig({
      tools: {
        experimental: ["grok.x_search"],
        allowlist: ["provider_health", "codex_exec"],
        disabled: ["codex_exec"]
      }
    }));

    expect(policy.isToolEnabled("provider_health")).toBe(true);
    expect(policy.isToolEnabled("codex_exec")).toBe(false);
    expect(policy.isToolEnabled("grok_x_search")).toBe(false);

    const optInOnly = createToolPolicy(normalizeGatewayConfig({
      tools: { experimental: ["grok.x_search"] }
    }));
    expect(optInOnly.isToolEnabled("provider_health")).toBe(true);
  });

  it("keeps a queued v1 operation-id allowlist semantics intact", () => {
    const policy = createToolPolicy(
      normalizeQueuedV1GatewayConfig({ version: 1, tools: { enabled: ["grok.x_search"] } }),
      new Set(["grok.x_search"])
    );

    // v1's overloaded list enabled both registration and the matching facade.
    expect(policy.isToolEnabled("grok_x_search")).toBe(true);
    expect(policy.isToolEnabled("provider_health")).toBe(false);
  });

  it("keeps v2 disabled at the facade boundary while preserving queued v1 operation denial", () => {
    const registered = new Set(["grok.x_search"]);
    const v2 = createToolPolicy(normalizeGatewayConfig({
      tools: { experimental: ["grok.x_search"], disabled: ["grok_x_search"] }
    }), registered);
    expect(v2.isOperationEnabled("grok.x_search")).toBe(true);
    expect(v2.isToolEnabled("grok_x_search")).toBe(false);

    const queuedV1 = createToolPolicy(
      normalizeQueuedV1GatewayConfig({ version: 1, tools: { disabled: ["grok.x_search"] } }),
      registered
    );
    expect(queuedV1.isOperationEnabled("grok.x_search")).toBe(false);
    expect(queuedV1.isToolEnabled("grok_x_search")).toBe(false);
  });

  it("filters listed MCP tools", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, {
      config: normalizeGatewayConfig({
        tools: { allowlist: ["provider_health"], disabled: [] }
      })
    });

    const handler = server["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const result = await handler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(result?.tools.map(tool => tool.name)).toEqual(["provider_health"]);
  });

  it("applies v2 allowlist and disabled policy to every unified public facade before direct dispatch", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    const controlServices = vi.fn(() => {
      throw new Error("disabled control facade must not be dispatched");
    });
    registerTools(server, {
      config: normalizeGatewayConfig({
        tools: {
          allowlist: ["gateway_status", "agent_run", "job_status", "codex_review", "route_plan"],
          disabled: ["agent_run", "job_status", "codex_review", "route_plan"]
        }
      }),
      // Supplying these turns on the unified surface. Every direct call below
      // must be denied before either dependency is touched.
      executionService: {} as never,
      controlServices
    });

    const listHandler = server["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const listed = await listHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(listed?.tools.map(tool => tool.name)).toEqual(["gateway_status"]);

    const callHandler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    for (const name of ["agent_run", "job_status", "codex_review", "route_plan", "provider_health"]) {
      const result = await callHandler?.({
        method: CALL_TOOL_METHOD,
        params: { name, arguments: {} }
      }, {} as never);
      expect(result?.isError).toBe(true);
      expect(textPayload(result as never)).toMatchObject({ ok: false, code: "unsupported_field" });
    }
    expect(controlServices).not.toHaveBeenCalled();
  });

  it("uses the assembled unified surface as the direct CallTool boundary", async () => {
    const defaultControlServices = vi.fn(() => ({} as never));
    const defaults = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(defaults, {
      config: normalizeGatewayConfig({ tools: { surface: "default" } }),
      executionService: {} as never,
      controlServices: defaultControlServices
    });
    const defaultList = defaults["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const defaultTools = await defaultList?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(defaultTools?.tools.map(tool => tool.name)).not.toEqual(expect.arrayContaining(["route_plan", "job_list"]));

    const defaultCall = defaults["_requestHandlers"].get(CALL_TOOL_METHOD);
    for (const name of ["route_plan", "job_list"]) {
      const result = await defaultCall?.({ method: CALL_TOOL_METHOD, params: { name, arguments: {} } }, {} as never);
      expect(result?.isError).toBe(true);
      expect(textPayload(result as never)).toMatchObject({ ok: false, code: "unsupported_field" });
    }
    expect(defaultControlServices).not.toHaveBeenCalled();

    const fullControlServices = vi.fn(() => ({} as never));
    const full = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(full, {
      config: normalizeGatewayConfig({ tools: { surface: "full" } }),
      executionService: {} as never,
      controlServices: fullControlServices
    });
    const fullList = full["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const fullTools = await fullList?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(fullTools?.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["route_plan", "job_list"]));

    const fullCall = full["_requestHandlers"].get(CALL_TOOL_METHOD);
    const routePlan = await fullCall?.({ method: CALL_TOOL_METHOD, params: { name: "route_plan", arguments: {} } }, {} as never);
    expect(routePlan?.isError).toBe(true);
    expect(fullControlServices).toHaveBeenCalledTimes(1);

    const jobList = await fullCall?.({ method: CALL_TOOL_METHOD, params: { name: "job_list", arguments: {} } }, {} as never);
    expect(jobList?.isError).toBe(true);
    expect(textPayload(jobList as never)).toMatchObject({ code: "capability_unavailable" });
  });

  it("does not list tools for disabled providers", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, {
      config: normalizeGatewayConfig({
        providers: {
          grok: { enabled: false }
        }
      })
    });

    const handler = server["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const result = await handler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    const toolNames = result?.tools.map(tool => tool.name) ?? [];

    expect(toolNames).not.toContain("grok_request");
    expect(toolNames).not.toContain("grok_x_search");
    expect(toolNames).not.toContain("grok_generate_image");
    expect(toolNames).not.toContain("grok_generate_video");
    expect(toolNames).toContain("provider_health");
  });

  it("rejects disabled tools with a typed error", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, {
      config: normalizeGatewayConfig({
        tools: { disabled: ["codex_exec"] }
      })
    });

    const handler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    const result = await handler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "codex_exec", arguments: { prompt: "x" } }
    }, {} as never);
    expect(result?.isError).toBe(true);
    expect(textPayload(result as never)).toMatchObject({
      ok: false,
      code: "unsupported_field"
    });
  });

  it("rejects calls to unregistered gated and experimental facades before dispatch", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server);

    const handler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    for (const [name, code] of [
      ["grok_x_search", "unsupported_field"],
      ["grok_generate_image", "capability_unavailable"],
      ["grok_generate_video", "capability_unavailable"]
    ] as const) {
      const result = await handler?.({
        method: CALL_TOOL_METHOD,
        params: { name, arguments: { prompt: "x", query: "x" } }
      }, {} as never);
      expect(result?.isError).toBe(true);
      expect(textPayload(result as never)).toMatchObject({ ok: false, code });
    }
  });

  it("rejects direct requests for disabled provider tools with a typed error", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, {
      config: normalizeGatewayConfig({
        providers: {
          grok: { enabled: false }
        }
      })
    });

    const handler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    const result = await handler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "grok_request", arguments: { prompt: "x" } }
    }, {} as never);

    expect(result?.isError).toBe(true);
    expect(textPayload(result as never)).toMatchObject({
      ok: false,
      code: "unsupported_field",
      provider: "grok"
    });
  });

  it("rejects provider inspection for disabled providers with a typed error", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, {
      config: normalizeGatewayConfig({
        providers: {
          grok: { enabled: false }
        }
      })
    });

    const handler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    const result = await handler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "provider_health", arguments: { provider: "grok" } }
    }, {} as never);

    expect(result?.isError).toBe(true);
    expect(textPayload(result as never)).toMatchObject({
      ok: false,
      code: "unsupported_field",
      provider: "grok"
    });
  });

  it("rejects job_start for disabled provider request tools with a typed error", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, {
      config: normalizeGatewayConfig({
        providers: {
          grok: { enabled: false }
        }
      })
    });

    const handler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    const result = await handler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "job_start", arguments: { toolName: "grok_request", arguments: { prompt: "x" } } }
    }, {} as never);

    expect(result?.isError).toBe(true);
    expect(textPayload(result as never)).toMatchObject({
      ok: false,
      code: "unsupported_field",
      provider: "grok"
    });
  });

  it("does not bypass exact-driver resolution for a provider-specific binary override", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "ok");
    };

    const { server } = createGatewayServer({
      config: normalizeGatewayConfig({
        providers: {
          codex: { binary: "/custom/codex" }
        }
      }),
      runner
    });

    const handler = server["_requestHandlers"].get(CALL_TOOL_METHOD);
    const result = await handler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "codex_exec", arguments: { prompt: "x" } }
    }, {} as never);

    expect(result?.isError).toBe(true);
    expect(textPayload(result as never)).toMatchObject({
      ok: false,
      code: "unsupported_field"
    });
    expect(seen).toEqual([]);
  });
});
