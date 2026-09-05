import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import { MemoryDiscoveryCache } from "../src/discovery/cache.js";
import { DiscoveryManager } from "../src/discovery/manager.js";
import type { NativeControlProbe } from "../src/discovery/types.js";
import type { CommandRunner } from "../src/providers/base.js";
import { callProviderTool, providerTools } from "../src/tools/providerTools.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

function completed(command: PreparedCommand, stdout: string, exitCode = 0): CompletedProcess {
  return {
    command,
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    timedOut: false
  };
}

function textPayload(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const text = result.content[0]?.text;
  if (!text) throw new Error("missing text payload");
  return JSON.parse(text);
}

function discoveryOutput(command: PreparedCommand): string {
  const key = `${command.executable} ${command.argv.join(" ")}`;
  if (command.argv[0] === "--version") return `${command.executable} 1.0.0\n`;
  if (key === "claude auth status --json") return JSON.stringify({ loggedIn: true });
  if (key === "codex login status") return "Logged in using ChatGPT\n";
  if (key === "grok inspect --json") return JSON.stringify({ authenticated: true });
  if (key === "grok models") return "grok-4.5 (default)\n";
  if (key === "agy models") return "Gemini 3.5 Flash (Medium)\n";
  if (command.argv[0] === "--help") return `${command.executable} help\n`;
  throw new Error(`unexpected discovery command: ${key}`);
}

function fixtureDiscovery(runner: CommandRunner): DiscoveryManager {
  const nativeControlProbe: NativeControlProbe = {
    async probe(provider, operation) {
      return {
        provider,
        probeId: operation,
        outcome: "success",
        networkDomain: "provider_control",
        observedAt: "2026-07-10T00:00:00.000Z",
        fingerprint: `${provider}:${operation}`,
        metadata: operation === "model/list" ? { models: [{ id: "gpt-5.5" }] } : undefined
      };
    }
  };
  return new DiscoveryManager({
    runner,
    cache: new MemoryDiscoveryCache(),
    nativeControlProbe,
    now: () => new Date("2026-07-10T00:00:00.000Z"),
    platform: "linux",
    architecture: "x64"
  });
}

describe("provider tools", () => {
  it("lists provider inspection tools", () => {
    expect(providerTools.map(tool => tool.name)).toEqual([
      "provider_health",
      "provider_capabilities",
      "provider_models"
    ]);
  });

  it("calls provider_health with a validated provider id", async () => {
    const runner: CommandRunner = async command => completed(command, "codex-cli 0.142.5\n");

    const result = await callProviderTool(
      "provider_health",
      { provider: "codex" },
      { providerOptions: { runner } }
    );

    expect(result.isError).toBeUndefined();
    expect(textPayload(result)).toMatchObject({
      provider: "codex",
      status: "degraded",
      version: "codex-cli 0.142.5"
    });
  });

  it("calls provider_capabilities", async () => {
    const result = await callProviderTool("provider_capabilities", { provider: "grok" });
    const payload = textPayload(result) as { provider: string; supports: Record<string, boolean> };

    expect(payload.provider).toBe("grok");
    expect(payload.supports.request).toBe(true);
    expect(payload.supports.imageGeneration).toBe(true);
  });

  it("reads provider_models repeatedly from the immutable snapshot without new commands", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, discoveryOutput(command));
    };
    const discovery = fixtureDiscovery(runner);
    const snapshot = await discovery.startup();
    const commandCountAfterStartup = seen.length;

    const first = await callProviderTool("provider_models", { provider: "grok" }, { discovery });
    const second = await callProviderTool("provider_models", { provider: "grok" }, { discovery });

    expect(textPayload(first)).toMatchObject({
      provider: "grok",
      revision: snapshot.revision,
      models: [
        {
          provider: "grok",
          id: "grok-4.5",
          isDefault: true
        }
      ]
    });
    expect(textPayload(second)).toEqual(textPayload(first));
    expect(commandCountAfterStartup).toBe(13);
    expect(seen).toHaveLength(commandCountAfterStartup);
  });

  it("returns useful unknown catalog information when provider_models has no startup snapshot", async () => {
    const result = await callProviderTool("provider_models", { provider: "grok" });
    const payload = textPayload(result) as { provider: string; availability: string; models: unknown[]; note?: string };

    expect(result.isError).toBeUndefined();
    expect(payload).toMatchObject({
      provider: "grok",
      availability: "unknown",
      models: [],
      note: expect.stringMatching(/incomplete/u)
    });
  });

  it("returns cached catalog status without a live fallback when models are unavailable", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      if (command.executable === "grok" && command.argv[0] === "models") return completed(command, "", 2);
      return completed(command, discoveryOutput(command));
    };
    const discovery = fixtureDiscovery(runner);
    await discovery.startup();
    const commandCountAfterStartup = seen.length;
    const result = await callProviderTool("provider_models", { provider: "grok" }, { discovery });
    const payload = textPayload(result) as { provider: string; availability: string; models: unknown[]; note?: string };

    expect(result.isError).toBeUndefined();
    expect(payload).toMatchObject({
      provider: "grok",
      availability: "unavailable",
      models: [],
      note: expect.stringMatching(/incomplete/u)
    });
    expect(seen).toHaveLength(commandCountAfterStartup);
  });

  it("includes configured defaults without treating them as a complete catalog", async () => {
    const result = await callProviderTool("provider_models", { provider: "codex" }, {
      config: normalizeGatewayConfig({
        providers: { codex: { model: "gpt-6-codex", effort: "high" } }
      })
    });

    expect(textPayload(result)).toMatchObject({
      provider: "codex",
      availability: "unknown",
      models: [],
      defaultModel: "gpt-6-codex",
      defaultEffort: "high",
      note: expect.stringMatching(/incomplete/u)
    });
  });

  it("returns an MCP tool error for invalid provider ids", async () => {
    const result = await callProviderTool("provider_health", { provider: "gemini" });
    const payload = textPayload(result) as { ok: boolean; code: string };

    expect(result.isError).toBe(true);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("unsupported_field");
  });

  it("uses provider-specific overrides when provided by id", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "custom-codex 1.0.0\n");
    };

    const result = await callProviderTool(
      "provider_health",
      { provider: "codex" },
      {
        providerOptionsById: {
          codex: {
            executable: "/custom/codex",
            probeTimeoutMs: 12_345,
            runner
          }
        }
      }
    );

    expect(result.isError).toBeUndefined();
    expect(seen[0]).toMatchObject({
      executable: "/custom/codex",
      timeoutMs: 12_345
    });
  });
});
