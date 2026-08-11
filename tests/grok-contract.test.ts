import { describe, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import type { CommandRunner } from "../src/providers/base.js";
import { getProvider } from "../src/providers/registry.js";
import { callRequestTool } from "../src/tools/requestTools.js";
import { registerTools } from "../src/tools/registerTools.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

function completed(command: PreparedCommand, stdout: string, stderr = "", exitCode = 0): CompletedProcess {
  return {
    command,
    exitCode,
    signal: null,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 2,
    timedOut: false
  };
}

function textPayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (!text) throw new Error("missing text payload");
  return JSON.parse(text) as Record<string, unknown>;
}

describe("grok unique capability contracts", () => {
  it("prepares verified X search as grok JSON output with a schema", () => {
    const command = getProvider("grok").prepareXSearch?.({
      query: "from:xai Grok",
      limit: 5
    });

    expect(command).toBeDefined();
    expect(command?.executable).toBe("grok");
    expect(command?.expectedOutputFormat).toBe("json");
    expect(command?.argv[0]).toBe("-p");
    expect(command?.argv[1]).toContain("X/Twitter search");
    expect(command?.argv[1]).toContain("from:xai Grok");
    expect(command?.argv).toContain("--output-format");
    expect(command?.argv).toContain("json");
    expect(command?.argv).toContain("--json-schema");
  });

  it("keeps Grok X search unavailable without the unified execution driver", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(
        command,
        JSON.stringify({
          text: "{\"query\":\"from:xai Grok\",\"canSearchX\":true,\"results\":[],\"notes\":\"ok\"}",
          sessionId: "grok-session-1",
          requestId: "grok-request-1",
          structuredOutput: {
            query: "from:xai Grok",
            canSearchX: true,
            results: [],
            notes: "ok"
          }
        })
      );
    };

    const result = await callRequestTool("grok_x_search", { query: "from:xai Grok", limit: 5 }, {
      runner,
      config: normalizeGatewayConfig({ tools: { experimental: ["grok.x_search"], disabled: [] } })
    });
    const payload = textPayload(result);

    expect(result.isError).toBe(true);
    expect(seen).toEqual([]);
    expect(payload).toMatchObject({
      ok: false,
      code: "capability_unavailable",
      provider: "grok"
    });
  });

  it("requires the unified execution service for Grok media facades", async () => {
    const image = await callRequestTool("grok_generate_image", {
      prompt: "make a tiny image"
    });
    const video = await callRequestTool("grok_generate_video", {
      prompt: "make a tiny video"
    });
    expect(image.isError).toBe(true);
    expect(video.isError).toBe(true);
    expect(textPayload(image)).toMatchObject({ ok: false, provider: "grok" });
    expect(textPayload(video)).toMatchObject({ ok: false, provider: "grok" });
  });

  it("keeps media dispatch fail-closed without a unified execution service", async () => {
    const server = new Server({ name: "test", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server);

    const callHandler = server["_requestHandlers"].get("tools/call");
    const called = await callHandler?.({
      method: "tools/call",
      params: { name: "grok_generate_image", arguments: { prompt: "x" } }
    }, {} as never);
    expect(called?.isError).toBe(true);
    expect(textPayload(called as never)).toMatchObject({ ok: false, code: "capability_unavailable" });
  });
});
