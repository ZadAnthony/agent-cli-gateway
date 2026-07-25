import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { providerIds } from "../../src/providers/registry.js";
import type { ProviderId } from "../../src/types.js";

const runSmoke = process.env.AGENT_CLI_GATEWAY_MCP_SMOKE === "1";
const healthTimeoutMs = 30_000;
const requestTimeoutMs = 180_000;
const providerToolById: Record<ProviderId, { name: string; args: Record<string, unknown> }> = {
  claude: {
    name: "claude_request",
    args: { prompt: "Reply exactly: ok" }
  },
  codex: {
    name: "codex_exec",
    args: { prompt: "Reply exactly: ok", sandboxMode: "read-only" }
  },
  grok: {
    name: "grok_request",
    args: { prompt: "Reply exactly: ok" }
  },
  agy: {
    name: "agy_request",
    args: { prompt: "Reply exactly: ok" }
  }
};

interface TextToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface SmokeSkip {
  provider: ProviderId;
  status: "skipped";
  reason: "provider_unavailable" | "request_unavailable";
  details: unknown;
}

interface SmokeOk {
  provider: ProviderId;
  status: "ok";
}

type SmokeOutcome = SmokeOk | SmokeSkip;

function projectRoot(): string {
  return process.cwd();
}

function tsxCommand(): string {
  const command = join(projectRoot(), "node_modules", ".bin", "tsx");
  if (!existsSync(command)) {
    throw new Error(`tsx binary not found at ${command}`);
  }
  return command;
}

function textPayload(result: TextToolResult): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (!text) throw new Error("missing text payload");
  return JSON.parse(text) as Record<string, unknown>;
}

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    name: "agent-cli-gateway-e2e",
    version: "0.1.0"
  });
  const transport = new StdioClientTransport({
    command: tsxCommand(),
    args: ["src/index.ts"],
    cwd: projectRoot(),
    stderr: "pipe"
  });

  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await transport.close();
  }
}

describe.skipIf(!runSmoke)("MCP stdio smoke", () => {
  it("lists tools and calls provider health through a subprocess server", async () => {
    await withClient(async client => {
      const listed = await client.listTools(undefined, { timeout: healthTimeoutMs });
      const toolNames = listed.tools.map(tool => tool.name);

      expect(toolNames).toContain("provider_health");
      expect(toolNames).toContain("claude_request");
      expect(toolNames).toContain("codex_exec");
      expect(toolNames).toContain("grok_request");
      expect(toolNames).toContain("agy_request");

      for (const provider of providerIds) {
        const result = await client.callTool(
          {
            name: "provider_health",
            arguments: { provider }
          },
          CallToolResultSchema,
          { timeout: healthTimeoutMs }
        ) as TextToolResult;
        const payload = textPayload(result);

        expect(result.isError).toBeUndefined();
        expect(payload.provider).toBe(provider);
        expect(["available", "unavailable", "degraded"]).toContain(payload.status);
        expect(Array.isArray(payload.warnings)).toBe(true);
      }
    });
  }, 120_000);

  it("calls baseline request tools when providers are available", async () => {
    await withClient(async client => {
      const outcomes: SmokeOutcome[] = [];

      for (const provider of providerIds) {
        const healthResult = await client.callTool(
          {
            name: "provider_health",
            arguments: { provider }
          },
          CallToolResultSchema,
          { timeout: healthTimeoutMs }
        ) as TextToolResult;
        const health = textPayload(healthResult);

        if (health.status !== "available") {
          outcomes.push({
            provider,
            status: "skipped",
            reason: "provider_unavailable",
            details: health
          });
          continue;
        }

        const requestTool = providerToolById[provider];
        const requestResult = await client.callTool(
          {
            name: requestTool.name,
            arguments: requestTool.args
          },
          CallToolResultSchema,
          { timeout: requestTimeoutMs }
        ) as TextToolResult;
        const payload = textPayload(requestResult);

        if (requestResult.isError) {
          expect(payload.provider).toBe(provider);
          expect(payload.ok).toBe(false);
          outcomes.push({
            provider,
            status: "skipped",
            reason: "request_unavailable",
            details: payload
          });
          continue;
        }

        expect(payload.provider).toBe(provider);
        expect(payload.ok).toBe(true);
        expect(String(payload.text ?? "").trim().toLowerCase()).toBe("ok");
        outcomes.push({ provider, status: "ok" });
      }

      expect(outcomes).toHaveLength(providerIds.length);
      for (const outcome of outcomes) {
        if (outcome.status === "skipped") {
          expect(outcome.provider).toMatch(/^(claude|codex|grok|agy)$/);
          expect(outcome.reason).toMatch(/^(provider_unavailable|request_unavailable)$/);
          expect(outcome.details).toBeDefined();
        }
      }
    });
  }, 600_000);
});

describe.skipIf(runSmoke)("MCP stdio smoke", () => {
  it("is available through npm run smoke:mcp", () => {
    expect(process.env.AGENT_CLI_GATEWAY_MCP_SMOKE).not.toBe("1");
  });
});
