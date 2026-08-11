import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig, normalizeQueuedV1GatewayConfig } from "../src/config/schema.js";

describe("v2 gateway configuration and v1 migration", () => {
  it("uses the exact zero-config defaults", () => {
    const config = normalizeGatewayConfig({});

    expect(config.version).toBe(2);
    expect(config.executionMode).toBe("compatibility");
    expect(config.sideEffects.hostPrivilegedRouting).toBe("trusted_workspace");
    expect(config.routing).toEqual({
      providerOrder: ["claude", "codex", "grok", "agy"],
      costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
    });
  });

  it("keeps per-call host-privilege acknowledgement when executionMode is strict", () => {
    const config = normalizeGatewayConfig({ version: 2, executionMode: "strict" });
    expect(config.sideEffects.hostPrivilegedRouting).toBe("disabled");
  });

  it("accepts a v1 file only when every field maps directly to v2", () => {
    const config = normalizeGatewayConfig({
      version: 1,
      executionMode: "strict",
      providers: { codex: { enabled: false, binary: "/opt/codex" } },
      tools: { disabled: ["job_cancel"], surface: "full" },
      routing: { providerOrder: ["codex", "claude", "grok", "agy"] },
      timeouts: { requestMs: 4_000 }
    });

    expect(config).toMatchObject({
      version: 2,
      executionMode: "strict",
      providers: { codex: { enabled: false, binary: "/opt/codex" } },
      tools: { experimental: [], allowlist: [], disabled: ["job_cancel"], surface: "full" },
      routing: { providerOrder: ["codex", "claude", "grok", "agy"] },
      timeouts: { requestMs: 4_000 }
    });
  });

  it("normalizes every retained v2 configuration group", () => {
    const config = normalizeGatewayConfig({
      version: 2,
      providers: { codex: { enabled: false, binary: "~/bin/codex" } },
      tools: {
        experimental: ["grok.x_search"],
        allowlist: ["provider_health", "grok_x_search"],
        disabled: ["grok_generate_image"]
      },
      routing: { providerOrder: ["codex", "claude", "grok", "agy"], costClasses: { codex: "premium" } },
      sideEffects: { hostPrivilegedRouting: "trusted_workspace" },
      timeouts: { healthMs: 1_000, requestMs: 2_000, idleMs: 3_000 },
      output: { maxBytes: 4_096 },
      stateBaseDir: "~/gateway-state"
    });

    expect(config.providers.codex).toMatchObject({ enabled: false, binary: expect.stringContaining("bin/codex") });
    expect(config.tools).toEqual({
      experimental: ["grok.x_search"],
      allowlist: ["provider_health", "grok_x_search"],
      disabled: ["grok_generate_image"],
      surface: "default"
    });
    expect(config.routing).toEqual({ providerOrder: ["codex", "claude", "grok", "agy"], costClasses: { claude: "standard", codex: "premium", grok: "standard", agy: "standard" } });
    expect(config.sideEffects.hostPrivilegedRouting).toBe("trusted_workspace");
    expect(config.timeouts).toEqual({ healthMs: 1_000, requestMs: 2_000, idleMs: 3_000 });
    expect(config.output).toEqual({ maxBytes: 4_096 });
    expect(config.stateBaseDir).toContain("gateway-state");
  });

  it("rejects removed and ambiguous public fields with migration guidance", () => {
    expect(() => normalizeGatewayConfig({ version: 1, tools: { enabled: ["grok.x_search"] } }))
      .toThrow("replace tools.enabled with tools.experimental");
    expect(() => normalizeGatewayConfig({ version: 1, tools: { disabled: ["grok.x_search"] } }))
      .toThrow("replace operation ids in tools.disabled with MCP facade names");
    expect(() => normalizeGatewayConfig({ version: 2, tools: { enabled: ["grok.x_search"] } }))
      .toThrow("tools.enabled is ambiguous");
    expect(() => normalizeGatewayConfig({ version: 2, providers: { codex: { model: "gpt-5" } } }))
      .toThrow("providers.codex.model is unsupported");
    expect(() => normalizeGatewayConfig({ version: 2, artifactBaseDir: "/tmp/artifacts" }))
      .toThrow("artifactBaseDir has no production effect");
    expect(() => normalizeGatewayConfig({ version: 1, artifactBaseDir: "/tmp/artifacts" }))
      .toThrow("remove artifactBaseDir; stateBaseDir controls durable Gateway state");
    expect(() => normalizeGatewayConfig({ version: 2, routing: { primaryProvider: "codex" } }))
      .toThrow("routing.primaryProvider is unsupported");
    expect(() => normalizeGatewayConfig({ version: 2, routing: { providerOrder: ["codex", "claude"] } }))
      .toThrow("routing.providerOrder must list every provider exactly once");
    expect(() => normalizeGatewayConfig({ version: 2, routing: { providerOrder: ["codex", "claude", "grok", "grok"] } }))
      .toThrow("routing.providerOrder must list every provider exactly once");
    expect(() => normalizeGatewayConfig({ version: 2, tools: { disabled: ["grok.x_search"] } }))
      .toThrow("tools.disabled accepts exact MCP facade names only");
    expect(() => normalizeGatewayConfig({ version: 2, access: { memory: "native" } }))
      .toThrow("access is unsupported as gateway-wide configuration");
    expect(() => normalizeGatewayConfig({ version: 2, network: { agentToolEgress: "deny" } }))
      .toThrow("network is unsupported as gateway-wide configuration");
    expect(() => normalizeGatewayConfig({ version: 2, sideEffects: { policy: "allow_workspace" } }))
      .toThrow("sideEffects.policy is unsupported as gateway-wide configuration");
    expect(() => normalizeGatewayConfig({ version: 2, sideEffects: { hostPrivilegedRouting: "manual_only" } }))
      .toThrow("sideEffects.hostPrivilegedRouting: manual_only is unsupported");
    expect(() => normalizeGatewayConfig({ version: 2, persistence: { gatewayPersistenceMode: "durable" } }))
      .toThrow("persistence is unsupported as gateway-wide configuration");
    expect(() => normalizeGatewayConfig({ version: 2, transport: { kind: "loopback_http" } }))
      .toThrow("transport is unsupported");
  });

  it("migrates only unambiguous v0 fields", () => {
    expect(normalizeGatewayConfig({ version: 0, config: { providers: { grok: { enabled: false } } } }).providers.grok.enabled).toBe(false);
    expect(() => normalizeGatewayConfig({ version: 0, config: { tools: { enabled: ["grok.x_search"] } } }))
      .toThrow("v0 tools.enabled is ambiguous");
    expect(() => normalizeGatewayConfig({ version: 0, config: { tools: { disabled: ["grok.x_search"] } } }))
      .toThrow("v0 tools.disabled contains operation ids");
    expect(() => normalizeGatewayConfig({ version: 0, config: { artifactBaseDir: "/tmp/artifacts" } }))
      .toThrow("v0 artifactBaseDir has no production effect");
    expect(() => normalizeGatewayConfig({ version: 2, unknownCurrentVersionKey: true })).toThrow();
  });

  it("uses the legacy parser only for queued v1 worker payloads", () => {
    const queued = normalizeQueuedV1GatewayConfig({
      version: 1,
      providers: { grok: { model: "legacy-model", effort: "high", driver: "grok.headless" } },
      tools: { enabled: ["grok.x_search", "provider_health"], disabled: ["grok_generate_video"] },
      routing: { primaryProvider: "grok", offloadPolicy: "cost_aware" },
      context: { mode: "scoped", budgetBytes: 1_024 },
      concurrency: { maxConcurrentJobs: 2, maxConcurrentPerProvider: 1 },
      transport: { kind: "loopback_http", bearerToken: "legacy-token" }
    });

    expect(queued.version).toBe(1);
    expect(queued.tools).toEqual({
      experimental: ["grok.x_search", "provider_health"],
      allowlist: ["grok.x_search", "provider_health"],
      disabled: ["grok_generate_video"],
      surface: "default"
    });
    expect(queued.providers.grok).toMatchObject({ model: "legacy-model", effort: "high" });
    expect(queued.legacyV1ExecutionProjection).toMatchObject({
      version: 1,
      artifactBaseDir: expect.any(String),
      providers: { grok: { driver: "grok.headless", model: "legacy-model", effort: "high" } },
      routing: { primaryProvider: "grok", offloadPolicy: "cost_aware" },
      context: { mode: "scoped", budgetBytes: 1_024 },
      concurrency: { maxConcurrentJobs: 2, maxConcurrentPerProvider: 1 },
      transport: { kind: "stdio" }
    });
  });

  it("rejects persisted invocation acknowledgements and documents retention acknowledgement as invocation-scoped", async () => {
    expect(() => normalizeGatewayConfig({ version: 2, persistence: { acknowledgeSensitiveStorage: true } })).toThrow();
    expect(() => normalizeGatewayConfig({ version: 2, persistence: { acknowledgeProviderServiceRetention: true } })).toThrow();
    expect(() => normalizeGatewayConfig({ version: 2, persistence: { retentionDays: 30 } })).toThrow();

    const documentation = await readFile(new URL("../docs/CONFIGURATION.md", import.meta.url), "utf8");
    expect(documentation).toContain("invocation-scoped");
    expect(documentation).not.toContain("persistence.acknowledgeProviderServiceRetention");
  });
});
