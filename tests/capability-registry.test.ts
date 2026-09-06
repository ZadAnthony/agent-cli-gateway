import { describe, expect, it } from "vitest";

import { CapabilityRegistry } from "../src/capabilities/registry.js";
import { capabilityDescriptors } from "../src/capabilities/registration.js";
import { normalizeGatewayConfig } from "../src/config/schema.js";
import type { DiscoverySnapshot, ProviderDiscovery } from "../src/discovery/types.js";
import type { ProviderId } from "../src/types.js";

const PROVIDERS = ["claude", "codex", "grok", "agy"] as const satisfies readonly ProviderId[];

function providerDiscovery(provider: ProviderId): ProviderDiscovery {
  return {
    provider,
    binary: "present",
    authentication: provider === "agy" ? "unknown" : "ready",
    catalog: provider === "claude" ? "unavailable" : "ready",
    requestedModel: "eligible",
    policy: "eligible",
    requestEligibility: "eligible",
    fingerprints: {},
    models: [],
    evidence: [
      {
        provider,
        probeId: "version",
        outcome: "success",
        networkDomain: "local",
        observedAt: "2026-07-10T00:00:00.000Z"
      }
    ],
    warnings: []
  };
}

function fixtureSnapshot(overrides: Partial<Record<ProviderId, Partial<ProviderDiscovery>>> = {}): DiscoverySnapshot {
  return {
    revision: "fixture-revision",
    observedAt: "2026-07-10T00:00:00.000Z",
    providers: Object.fromEntries(
      PROVIDERS.map(provider => [provider, { ...providerDiscovery(provider), ...overrides[provider] }])
    ) as Record<ProviderId, ProviderDiscovery>
  };
}

function fixtureCapabilityRegistry(experimental: string[] = []): CapabilityRegistry {
  return new CapabilityRegistry({
    snapshot: fixtureSnapshot(),
    descriptors: capabilityDescriptors,
    experimentalOptIns: new Set(experimental)
  });
}

describe("capability registry", () => {
  it("catalogs the Codex imagegen facade as stable and exposed", () => {
    const registry = fixtureCapabilityRegistry();

    expect(registry.get("codex.generate_image")).toMatchObject({
      provider: "codex",
      maturity: "stable",
      disposition: "exposed",
      sideEffect: "external_write"
    });
    expect(registry.registeredOperations()).toContain("codex.generate_image");
  });

  it("catalogs product Grok media as stable exposed and leaves edit_video gated", () => {
    const registry = fixtureCapabilityRegistry();

    expect(registry.get("grok.generate_image")).toMatchObject({
      provider: "grok",
      maturity: "stable",
      disposition: "exposed"
    });
    expect(registry.get("grok.edit_image")).toMatchObject({ maturity: "stable", disposition: "exposed" });
    expect(registry.get("grok.generate_video")).toMatchObject({ maturity: "stable", disposition: "exposed" });
    expect(registry.get("grok.edit_video")).toMatchObject({ maturity: "gated", disposition: "catalog_only" });
    expect(registry.registeredOperations()).toContain("grok.generate_image");
  });

  it("exposes experimental Grok X only with the exact normalized opt-in", () => {
    expect(fixtureCapabilityRegistry().registeredOperations()).not.toContain("grok.x_search");
    expect(fixtureCapabilityRegistry(["grok_x_search"]).registeredOperations()).not.toContain("grok.x_search");
    expect(fixtureCapabilityRegistry(["grok.x_search"]).registeredOperations()).toContain("grok.x_search");
    expect(fixtureCapabilityRegistry(["grok.x_search"]).get("grok.x_search")).toMatchObject({
      maturity: "experimental",
      disposition: "exposed",
      availability: "available",
      sideEffect: "read_only"
    });
  });

  it("derives availability and evidence from the discovery snapshot", () => {
    const registry = new CapabilityRegistry({
      snapshot: fixtureSnapshot({
        codex: {
          binary: "missing",
          authentication: "unknown",
          catalog: "unavailable",
          requestedModel: "unknown",
          requestEligibility: "blocked"
        }
      }),
      descriptors: capabilityDescriptors,
      experimentalOptIns: new Set()
    });

    expect(registry.get("codex.request")).toMatchObject({
      availability: "unavailable",
      unavailabilityReason: expect.stringContaining("binary")
    });
    expect(registry.get("codex.request")?.evidence).toEqual([
      expect.objectContaining({ evidenceId: "codex:version" })
    ]);
    expect(registry.availability("codex.request")).toMatchObject({
      available: false,
      reason: expect.stringContaining("binary")
    });
  });

  it("keeps specialized operations unknown without matching evidence", () => {
    const observedAt = "2026-07-10T00:00:00.000Z";
    const registry = new CapabilityRegistry({
      snapshot: fixtureSnapshot({
        codex: {
          evidence: [
            { provider: "codex", probeId: "version", outcome: "success", networkDomain: "local", observedAt },
            { provider: "codex", probeId: "login.status", outcome: "success", networkDomain: "provider_control", observedAt },
            { provider: "codex", probeId: "model/list", outcome: "success", networkDomain: "provider_control", observedAt },
            { provider: "codex", probeId: "app-server.initialize", outcome: "success", networkDomain: "provider_control", observedAt },
            { provider: "codex", probeId: "account/read", outcome: "success", networkDomain: "provider_control", observedAt },
            { provider: "codex", probeId: "help", outcome: "success", networkDomain: "local", observedAt }
          ]
        }
      }),
      descriptors: capabilityDescriptors,
      experimentalOptIns: new Set(["codex.app_server_driver"])
    });

    expect(registry.get("codex.request")).toMatchObject({ availability: "available" });
    expect(registry.get("codex.request")?.evidence.map(item => item.evidenceId)).toEqual([
      "codex:version",
      "codex:login.status",
      "codex:model/list"
    ]);
    expect(registry.get("codex.fork_session")).toMatchObject({
      availability: "unknown",
      unavailabilityReason: expect.stringContaining("operation-specific")
    });
    expect(registry.get("codex.fork_session")?.evidence).toEqual([]);
    expect(registry.get("codex.app_server_driver")).toMatchObject({ availability: "available" });
    expect(registry.get("codex.app_server_driver")?.evidence.map(item => item.evidenceId)).toEqual([
      "codex:model/list",
      "codex:app-server.initialize",
      "codex:account/read"
    ]);
    expect(registry.get("agy.auth_status")).toMatchObject({
      availability: "unknown",
      unavailabilityReason: expect.stringContaining("operation-specific")
    });
    expect(registry.get("agy.auth_status")?.evidence).toEqual([]);
  });

  it("omits model evidence when generic request model readiness is unknown", () => {
    const observedAt = "2026-07-10T00:00:00.000Z";
    const registry = new CapabilityRegistry({
      snapshot: fixtureSnapshot({
        codex: {
          requestedModel: "unknown",
          requestEligibility: "unknown",
          evidence: [
            { provider: "codex", probeId: "version", outcome: "success", networkDomain: "local", observedAt },
            { provider: "codex", probeId: "login.status", outcome: "success", networkDomain: "provider_control", observedAt },
            { provider: "codex", probeId: "model/list", outcome: "success", networkDomain: "provider_control", observedAt }
          ]
        }
      }),
      descriptors: capabilityDescriptors,
      experimentalOptIns: new Set()
    });

    expect(registry.get("codex.request")?.evidence.map(item => item.evidenceId)).toEqual([
      "codex:version",
      "codex:login.status"
    ]);
  });

  it("keeps auth and model catalogs unknown without matching probe evidence", () => {
    const registry = fixtureCapabilityRegistry();

    expect(registry.get("claude.auth_status")).toMatchObject({
      availability: "unknown",
      unavailabilityReason: expect.stringContaining("operation-specific")
    });
    expect(registry.get("claude.auth_status")?.evidence).toEqual([]);
    expect(registry.get("codex.model_catalog")).toMatchObject({
      availability: "unknown",
      unavailabilityReason: expect.stringContaining("operation-specific")
    });
    expect(registry.get("codex.model_catalog")?.evidence).toEqual([]);
  });

  it("uses matching probe outcomes for auth and model catalog availability", () => {
    const observedAt = "2026-07-11T00:00:00.000Z";
    const registryForOutcome = (outcome: "success" | "failure" | "unknown") => new CapabilityRegistry({
      snapshot: fixtureSnapshot({
        claude: {
          authentication: "ready",
          evidence: [
            { provider: "claude", probeId: "auth.status", outcome, networkDomain: "provider_control", observedAt }
          ]
        },
        codex: {
          catalog: "ready",
          evidence: [
            { provider: "codex", probeId: "model/list", outcome, networkDomain: "provider_control", observedAt }
          ]
        }
      }),
      descriptors: capabilityDescriptors,
      experimentalOptIns: new Set()
    });

    const success = registryForOutcome("success");
    expect(success.get("claude.auth_status")).toMatchObject({ availability: "available" });
    expect(success.get("claude.auth_status")?.evidence.map(item => item.evidenceId)).toEqual([
      "claude:auth.status"
    ]);
    expect(success.get("codex.model_catalog")).toMatchObject({ availability: "available" });
    expect(success.get("codex.model_catalog")?.evidence.map(item => item.evidenceId)).toEqual([
      "codex:model/list"
    ]);

    const failure = registryForOutcome("failure");
    expect(failure.get("claude.auth_status")).toMatchObject({
      availability: "unavailable",
      unavailabilityReason: expect.stringContaining("failed")
    });
    expect(failure.get("codex.model_catalog")).toMatchObject({
      availability: "unavailable",
      unavailabilityReason: expect.stringContaining("failed")
    });

    const unknown = registryForOutcome("unknown");
    expect(unknown.get("claude.auth_status")).toMatchObject({
      availability: "unknown",
      unavailabilityReason: expect.stringContaining("incomplete")
    });
    expect(unknown.get("codex.model_catalog")).toMatchObject({
      availability: "unknown",
      unavailabilityReason: expect.stringContaining("incomplete")
    });
  });

  it("prioritizes missing binaries over stale successful auth and model catalog evidence", () => {
    const observedAt = "2026-07-11T00:00:00.000Z";
    const registry = new CapabilityRegistry({
      snapshot: fixtureSnapshot({
        claude: {
          binary: "missing",
          evidence: [
            { provider: "claude", probeId: "auth.status", outcome: "success", networkDomain: "provider_control", observedAt }
          ]
        },
        codex: {
          binary: "missing",
          evidence: [
            { provider: "codex", probeId: "model/list", outcome: "success", networkDomain: "provider_control", observedAt }
          ]
        }
      }),
      descriptors: capabilityDescriptors,
      experimentalOptIns: new Set()
    });

    expect(registry.get("claude.auth_status")).toMatchObject({
      availability: "unavailable",
      unavailabilityReason: expect.stringContaining("binary")
    });
    expect(registry.get("claude.auth_status")?.evidence.map(item => item.evidenceId)).toEqual([
      "claude:auth.status"
    ]);
    expect(registry.get("codex.model_catalog")).toMatchObject({
      availability: "unavailable",
      unavailabilityReason: expect.stringContaining("binary")
    });
    expect(registry.get("codex.model_catalog")?.evidence.map(item => item.evidenceId)).toEqual([
      "codex:model/list"
    ]);
  });

  it("prioritizes unknown binary state over stale successful auth and model catalog evidence", () => {
    const observedAt = "2026-07-11T00:00:00.000Z";
    const registry = new CapabilityRegistry({
      snapshot: fixtureSnapshot({
        claude: {
          binary: "unknown",
          evidence: [
            { provider: "claude", probeId: "auth.status", outcome: "success", networkDomain: "provider_control", observedAt }
          ]
        },
        codex: {
          binary: "unknown",
          evidence: [
            { provider: "codex", probeId: "model/list", outcome: "success", networkDomain: "provider_control", observedAt }
          ]
        }
      }),
      descriptors: capabilityDescriptors,
      experimentalOptIns: new Set()
    });

    expect(registry.get("claude.auth_status")).toMatchObject({
      availability: "unknown",
      unavailabilityReason: expect.stringContaining("binary")
    });
    expect(registry.get("claude.auth_status")?.evidence.map(item => item.evidenceId)).toEqual([
      "claude:auth.status"
    ]);
    expect(registry.get("codex.model_catalog")).toMatchObject({
      availability: "unknown",
      unavailabilityReason: expect.stringContaining("binary")
    });
    expect(registry.get("codex.model_catalog")?.evidence.map(item => item.evidenceId)).toEqual([
      "codex:model/list"
    ]);
  });

  it("seeds the approved four-provider floor without inventing a provider", () => {
    const providers = new Set(fixtureCapabilityRegistry().list().map(descriptor => descriptor.provider));

    expect(providers).toEqual(new Set(PROVIDERS));
    expect(fixtureCapabilityRegistry().get("claude.model_catalog")).toMatchObject({
      maturity: "gated",
      disposition: "catalog_only"
    });
    expect(fixtureCapabilityRegistry().get("agy.sandbox")).toMatchObject({
      maturity: "gated",
      disposition: "catalog_only"
    });
    expect(fixtureCapabilityRegistry().get("agy.structured_request")).toMatchObject({
      maturity: "gated",
      disposition: "catalog_only"
    });
    expect(fixtureCapabilityRegistry().get("grok.login")).toMatchObject({ disposition: "out_of_scope" });
  });

  it("builds the catalog from discovery and normalized config", () => {
    const registry = CapabilityRegistry.catalog(
      fixtureSnapshot(),
      normalizeGatewayConfig({ tools: { experimental: ["grok.x_search"], disabled: [] } })
    );

    expect(registry.registeredOperations()).toContain("grok.x_search");
  });
});
