import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";

describe("v1 gateway configuration", () => {
  it("uses the exact zero-config defaults", () => {
    const config = normalizeGatewayConfig({});

    expect(config.executionMode).toBe("compatibility");
    // Compatibility product path trusts host-privileged Antigravity at workspace level.
    expect(config.sideEffects).toEqual({
      policy: "read_only",
      hostPrivilegedRouting: "trusted_workspace"
    });
    expect(config.context).toEqual({ mode: "auto", budgetBytes: 262_144 });
    expect(config.access).toEqual({
      workspaceScope: "workspace",
      ambientConfig: "native",
      memory: "disabled",
      toolAllowlist: [],
      toolDenylist: [],
      requiredSandboxStrength: "none",
      writableRoots: []
    });
    expect(config.network).toEqual({
      gatewayDiscoveryEgress: "local_only",
      providerControlEgress: "allow",
      modelEgress: "require",
      agentToolEgress: "allow"
    });
    expect(config.persistence).toEqual({ gatewayPersistenceMode: "auto" });
    expect(config.transport).toEqual({ kind: "stdio" });
  });

  it("keeps per-call host-privilege acknowledgement when executionMode is strict", () => {
    const config = normalizeGatewayConfig({ version: 1, executionMode: "strict" });
    expect(config.sideEffects.hostPrivilegedRouting).toBe("disabled");
  });

  it("normalizes every supported v1 configuration group", () => {
    const config = normalizeGatewayConfig({
      version: 1,
      providers: { codex: { enabled: false, binary: "~/bin/codex", driver: "codex.app_server", model: "gpt-5", effort: "high" } },
      tools: { enabled: ["grok.x_search"], disabled: ["grok.generate_image"] },
      routing: { primaryProvider: "codex", offloadPolicy: "cost_aware", providerOrder: ["codex", "claude"], costClasses: { codex: "premium" } },
      context: { mode: "scoped", budgetBytes: 1_024 },
      access: { workspaceScope: "explicit_paths", ambientConfig: "minimal", memory: "session_only", toolAllowlist: ["codex.request"], toolDenylist: ["codex.review"], requiredSandboxStrength: "provider_policy", writableRoots: ["~/workspace"] },
      sideEffects: { policy: "allow_workspace", hostPrivilegedRouting: "manual_only" },
      persistence: { gatewayPersistenceMode: "durable" },
      concurrency: { maxConcurrentJobs: 2, maxConcurrentPerProvider: 1 },
      timeouts: { healthMs: 1_000, requestMs: 2_000, idleMs: 3_000 },
      output: { maxBytes: 4_096 },
      stateBaseDir: "~/gateway-state",
      artifactBaseDir: "~/gateway-artifacts",
      transport: { kind: "loopback_http", host: "127.0.0.1", port: 7_777, bearerToken: "test-token", allowedOrigins: ["http://localhost"] }
    });

    expect(config.providers.codex).toMatchObject({ enabled: false, driver: "codex.app_server", model: "gpt-5", effort: "high" });
    expect(config.tools).toEqual({
      enabled: ["grok.x_search"],
      disabled: ["grok.generate_image"],
      surface: "default"
    });
    expect(config.routing).toEqual({ primaryProvider: "codex", offloadPolicy: "cost_aware", providerOrder: ["codex", "claude"], costClasses: { claude: "standard", codex: "premium", grok: "standard", agy: "standard" } });
    expect(config.context).toEqual({ mode: "scoped", budgetBytes: 1_024 });
    expect(config.access).toMatchObject({ workspaceScope: "explicit_paths", ambientConfig: "minimal", memory: "session_only", requiredSandboxStrength: "provider_policy" });
    expect(config.access.writableRoots[0]).toContain("workspace");
    expect(config.sideEffects).toEqual({ policy: "allow_workspace", hostPrivilegedRouting: "manual_only" });
    expect(config.persistence).toEqual({ gatewayPersistenceMode: "durable" });
    expect(config.concurrency).toEqual({ maxConcurrentJobs: 2, maxConcurrentPerProvider: 1 });
    expect(config.timeouts).toEqual({ healthMs: 1_000, requestMs: 2_000, idleMs: 3_000 });
    expect(config.output).toEqual({ maxBytes: 4_096 });
    expect(config.transport).toEqual({ kind: "loopback_http", host: "127.0.0.1", port: 7_777, bearerToken: "test-token", allowedOrigins: ["http://localhost"] });
  });

  it("migrates the explicit v0 envelope without accepting unknown v1 keys", () => {
    expect(normalizeGatewayConfig({ version: 0, config: { providers: { grok: { enabled: false } } } }).providers.grok.enabled).toBe(false);
    expect(() => normalizeGatewayConfig({ version: 1, unknownCurrentVersionKey: true })).toThrow();
    expect(() => normalizeGatewayConfig({ context: { mode: "auto", unknownContextKey: true } })).toThrow();
  });

  it("rejects persisted invocation acknowledgements and documents retention acknowledgement as invocation-scoped", async () => {
    expect(() => normalizeGatewayConfig({ version: 1, persistence: { acknowledgeSensitiveStorage: true } })).toThrow();
    expect(() => normalizeGatewayConfig({ version: 1, persistence: { acknowledgeProviderServiceRetention: true } })).toThrow();
    expect(() => normalizeGatewayConfig({ version: 1, persistence: { retentionDays: 30 } })).toThrow();

    const documentation = await readFile(new URL("../docs/CONFIGURATION.md", import.meta.url), "utf8");
    expect(documentation).toContain("invocation-scoped");
    expect(documentation).not.toContain("persistence.acknowledgeProviderServiceRetention");
  });
});
