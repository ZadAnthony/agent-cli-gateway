import { describe, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { defaultGatewayConfig, normalizeGatewayConfig } from "../src/config/schema.js";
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
      config: normalizeGatewayConfig({ tools: { enabled: ["grok_x_search"], disabled: [] } }),
      runner: async command => completed(command, JSON.stringify({
        structuredOutput: { query: "x", canSearchX: true, results: [] }
      }))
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
      config: normalizeGatewayConfig({ tools: { enabled: ["grok.x_search"], disabled: [] } }),
      runner: async command => completed(command, JSON.stringify({
        structuredOutput: { query: "x", canSearchX: true, results: [] }
      }))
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
        tools: { enabled: ["agy_request", "agy.exact_model"], disabled: [] }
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
        tools: { enabled: ["agy_resume_conversation", "agy.continue_session"], disabled: [] }
      })
    });
    const continueHandler = continueOptIn["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const continueResult = await continueHandler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    const continueAgy = continueResult?.tools.find(tool => tool.name === "agy_resume_conversation");
    expect(continueAgy?.inputSchema.properties).not.toHaveProperty("continue");
    expect(continueAgy?.inputSchema.properties).not.toHaveProperty("model");
    expect(continueAgy?.inputSchema.properties).not.toHaveProperty("sandbox");
  });

  it("enforces Antigravity field operations through MCP dispatch", async () => {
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
        tools: { enabled: ["agy_request", "agy.exact_model"], disabled: [] }
      })
    });
    const exactHandler = exactModel["_requestHandlers"].get(CALL_TOOL_METHOD);
    const exactResult = await exactHandler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "agy_request", arguments: { prompt: "x", model: "Gemini 3.5 Flash (Medium)" } }
    }, {} as never);
    expect(exactResult?.isError).toBeUndefined();
    expect(seen.at(-1)?.argv).toEqual([
      "--print",
      "x",
      "--model",
      "Gemini 3.5 Flash (Medium)"
    ]);

    const exactContinue = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(exactContinue, {
      runner,
      config: normalizeGatewayConfig({
        tools: { enabled: ["agy_resume_conversation", "agy.continue_session"], disabled: [] }
      })
    });
    const continueHandler = exactContinue["_requestHandlers"].get(CALL_TOOL_METHOD);
    const continueResult = await continueHandler?.({
      method: CALL_TOOL_METHOD,
      params: { name: "agy_resume_conversation", arguments: { prompt: "x", continue: true } }
    }, {} as never);
    expect(continueResult?.isError).toBe(true);
    expect(JSON.parse(continueResult?.content[0]?.type === "text" ? continueResult.content[0].text : "{}"))
      .toMatchObject({ code: "session_continuation_unavailable" });
    expect(seen.at(-1)?.argv).toEqual([
      "--print",
      "x",
      "--model",
      "Gemini 3.5 Flash (Medium)"
    ]);
  });

  it("applies enabled allowlist and disabled denylist with disabled winning", () => {
    const policy = createToolPolicy(normalizeGatewayConfig({
      tools: {
        enabled: ["provider_health", "codex_exec"],
        disabled: ["codex_exec"]
      }
    }));

    expect(policy.isToolEnabled("provider_health")).toBe(true);
    expect(policy.isToolEnabled("codex_exec")).toBe(false);
    expect(policy.isToolEnabled("grok_x_search")).toBe(false);
  });

  it("filters listed MCP tools", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, {
      config: normalizeGatewayConfig({
        tools: { enabled: ["provider_health"], disabled: [] }
      })
    });

    const handler = server["_requestHandlers"].get(LIST_TOOLS_METHOD);
    const result = await handler?.({ method: LIST_TOOLS_METHOD, params: {} }, {} as never);
    expect(result?.tools.map(tool => tool.name)).toEqual(["provider_health"]);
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
        tools: { enabled: [], disabled: ["codex_exec"] }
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
    for (const name of ["grok_x_search", "grok_generate_image", "grok_generate_video"]) {
      const result = await handler?.({
        method: CALL_TOOL_METHOD,
        params: { name, arguments: { prompt: "x", query: "x" } }
      }, {} as never);
      expect(result?.isError).toBe(true);
      expect(textPayload(result as never)).toMatchObject({ ok: false, code: "unsupported_field" });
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
      code: "capability_unavailable"
    });
    expect(seen).toEqual([]);
  });
});
