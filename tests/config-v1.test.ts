import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";

describe("v2 gateway configuration and v1 migration", () => {
  it("uses the exact zero-config defaults", () => {
    const config = normalizeGatewayConfig({});

    expect(config.version).toBe(2);
    expect(config.executionMode).toBe("compatibility");
    expect(config.sideEffects.hostPrivilegedRouting).toBe("trusted_workspace");
    // Every dispatch names its provider, so a normalized config carries no
    // routing group at all.
    expect(config).not.toHaveProperty("routing");
  });

  it("accepts a v1 file only when every field maps directly to v2", () => {
    const config = normalizeGatewayConfig({
      version: 1,
      providers: { codex: { enabled: false, binary: "/opt/codex" } },
      tools: { disabled: ["job_cancel"] },
      timeouts: { requestMs: 4_000 }
    });

    expect(config).toMatchObject({
      version: 2,
      providers: { codex: { enabled: false, binary: "/opt/codex" } },
      tools: { allowlist: [], disabled: ["job_cancel"] },
      timeouts: { requestMs: 4_000 }
    });
  });

  it("normalizes every retained v2 configuration group", () => {
    const config = normalizeGatewayConfig({
      version: 2,
      providers: { codex: { enabled: false, binary: "~/bin/codex", model: "gpt-5.6-sol", effort: "high" } },
      tools: {
        allowlist: ["provider_health", "grok_x_search"],
        disabled: ["grok_generate_image"]
      },
      sideEffects: { hostPrivilegedRouting: "trusted_workspace" },
      timeouts: { healthMs: 1_000, requestMs: 2_000, idleMs: 3_000 },
      output: { maxBytes: 4_096 },
      stateBaseDir: "~/gateway-state"
    });

    expect(config.providers.codex).toMatchObject({
      enabled: false,
      binary: expect.stringContaining("bin/codex"),
      model: "gpt-5.6-sol",
      effort: "high"
    });
    expect(config.tools).toEqual({
      allowlist: ["provider_health", "grok_x_search"],
      disabled: ["grok_generate_image"]
    });
    expect(config.sideEffects.hostPrivilegedRouting).toBe("trusted_workspace");
    expect(config.timeouts).toEqual({ healthMs: 1_000, requestMs: 2_000, idleMs: 3_000 });
    expect(config.output).toEqual({ maxBytes: 4_096 });
    expect(config.stateBaseDir).toContain("gateway-state");
  });

  it("rejects removed and ambiguous public fields with migration guidance", () => {
    expect(() => normalizeGatewayConfig({ version: 1, tools: { enabled: ["grok.x_search"] } }))
      .toThrow("replace tools.enabled with tools.allowlist");
    expect(() => normalizeGatewayConfig({ version: 1, tools: { disabled: ["grok.x_search"] } }))
      .toThrow("replace operation ids in tools.disabled with MCP facade names");
    expect(() => normalizeGatewayConfig({ version: 2, tools: { enabled: ["grok.x_search"] } }))
      .toThrow("tools.enabled is ambiguous");
    expect(() => normalizeGatewayConfig({ version: 2, artifactBaseDir: "/tmp/artifacts" }))
      .toThrow("artifactBaseDir has no production effect");
    expect(() => normalizeGatewayConfig({ version: 1, artifactBaseDir: "/tmp/artifacts" }))
      .toThrow("remove artifactBaseDir; stateBaseDir controls durable Gateway state");
    // Retired knobs now say so instead of being silently ignored.
    expect(() => normalizeGatewayConfig({ version: 2, routing: { primaryProvider: "codex" } }))
      .toThrow("routing is unsupported");
    expect(() => normalizeGatewayConfig({ version: 2, routing: { providerOrder: ["codex", "claude"] } }))
      .toThrow("routing is unsupported");
    expect(() => normalizeGatewayConfig({ version: 2, executionMode: "strict" }))
      .toThrow("executionMode is unsupported");
    expect(() => normalizeGatewayConfig({ version: 2, tools: { surface: "full" } }))
      .toThrow("tools.surface is unsupported");
    expect(() => normalizeGatewayConfig({ version: 2, tools: { experimental: ["grok.x_search"] } }))
      .toThrow("tools.experimental is unsupported");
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

  it("rejects persisted invocation acknowledgements and documents retention acknowledgement as invocation-scoped", async () => {
    expect(() => normalizeGatewayConfig({ version: 2, persistence: { acknowledgeSensitiveStorage: true } })).toThrow();
    expect(() => normalizeGatewayConfig({ version: 2, persistence: { acknowledgeProviderServiceRetention: true } })).toThrow();
    expect(() => normalizeGatewayConfig({ version: 2, persistence: { retentionDays: 30 } })).toThrow();

    const documentation = await readFile(new URL("../docs/CONFIGURATION.md", import.meta.url), "utf8");
    expect(documentation).toContain("invocation-scoped");
    expect(documentation).not.toContain("persistence.acknowledgeProviderServiceRetention");
  });
});
