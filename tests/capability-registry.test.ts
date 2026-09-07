import { describe, expect, it } from "vitest";

import { CapabilityRegistry, capabilityDescriptors } from "../src/capabilities/registry.js";
import { normalizeGatewayConfig } from "../src/config/schema.js";
import type { DiscoverySnapshot, ProviderDiscovery } from "../src/discovery/types.js";
import { createCompatibilityRequestDrivers } from "../src/providers/drivers/builtins.js";
import type { ProviderId } from "../src/types.js";

const PROVIDERS = ["claude", "codex", "grok", "agy"] as const satisfies readonly ProviderId[];
const OBSERVED_AT = "2026-07-10T00:00:00.000Z";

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
      { provider, probeId: "version", outcome: "success", networkDomain: "local", observedAt: OBSERVED_AT }
    ],
    warnings: []
  };
}

function fixtureSnapshot(overrides: Partial<Record<ProviderId, Partial<ProviderDiscovery>>> = {}): DiscoverySnapshot {
  return {
    revision: "fixture-revision",
    observedAt: OBSERVED_AT,
    providers: Object.fromEntries(
      PROVIDERS.map(provider => [provider, { ...providerDiscovery(provider), ...overrides[provider] }])
    ) as Record<ProviderId, ProviderDiscovery>
  };
}

function registryFor(overrides: Partial<Record<ProviderId, Partial<ProviderDiscovery>>> = {}): CapabilityRegistry {
  return new CapabilityRegistry({
    snapshot: fixtureSnapshot(overrides),
    descriptors: capabilityDescriptors,
    experimentalOptIns: new Set()
  });
}

describe("capability registry", () => {
  it("declares exactly the operations a registered driver implements", () => {
    // A cataloged operation nobody can execute is a promise the Gateway cannot
    // keep. The catalog and the driver set are the same list or one of them is
    // lying.
    const drivers = createCompatibilityRequestDrivers({ config: normalizeGatewayConfig({}) });
    const implemented = drivers.flatMap(driver =>
      driver.descriptor.operations.map(operation => operation.operationId)
    );

    expect([...capabilityDescriptors.map(descriptor => descriptor.operationId)].sort())
      .toEqual([...implemented].sort());
    expect(implemented).toHaveLength(8);
  });

  it("binds every declared operation to the driver that implements it", () => {
    const drivers = createCompatibilityRequestDrivers({ config: normalizeGatewayConfig({}) });
    for (const descriptor of capabilityDescriptors) {
      const driver = drivers.find(candidate => candidate.descriptor.driverId === descriptor.driverIds[0]);
      expect({ operationId: descriptor.operationId, provider: driver?.descriptor.provider })
        .toEqual({ operationId: descriptor.operationId, provider: descriptor.provider });
    }
  });

  it("derives availability and evidence from the discovery snapshot", () => {
    const registry = registryFor({
      codex: {
        binary: "missing",
        authentication: "unknown",
        catalog: "unavailable",
        requestedModel: "unknown",
        requestEligibility: "blocked"
      }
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

  it("attributes provider readiness evidence to each of that provider's operations", () => {
    const registry = registryFor({
      codex: {
        evidence: [
          { provider: "codex", probeId: "version", outcome: "success", networkDomain: "local", observedAt: OBSERVED_AT },
          { provider: "codex", probeId: "login.status", outcome: "success", networkDomain: "provider_control", observedAt: OBSERVED_AT },
          { provider: "codex", probeId: "model/list", outcome: "success", networkDomain: "provider_control", observedAt: OBSERVED_AT },
          { provider: "codex", probeId: "help", outcome: "success", networkDomain: "local", observedAt: OBSERVED_AT }
        ]
      }
    });

    for (const operationId of ["codex.request", "codex.resume_session"]) {
      expect(registry.get(operationId)).toMatchObject({ availability: "available" });
      expect(registry.get(operationId)?.evidence.map(item => item.evidenceId))
        .toEqual(["codex:version", "codex:login.status", "codex:model/list"]);
    }
  });

  it("omits model catalog evidence when requested model readiness is unknown", () => {
    const registry = registryFor({
      codex: {
        requestedModel: "unknown",
        requestEligibility: "unknown",
        evidence: [
          { provider: "codex", probeId: "version", outcome: "success", networkDomain: "local", observedAt: OBSERVED_AT },
          { provider: "codex", probeId: "login.status", outcome: "success", networkDomain: "provider_control", observedAt: OBSERVED_AT },
          { provider: "codex", probeId: "model/list", outcome: "success", networkDomain: "provider_control", observedAt: OBSERVED_AT }
        ]
      }
    });

    expect(registry.get("codex.request")?.evidence.map(item => item.evidenceId))
      .toEqual(["codex:version", "codex:login.status"]);
  });

  it("refuses a blocked provider, a missing login, and an invalid model", () => {
    expect(registryFor({ grok: { policy: "blocked" } }).availability("grok.request"))
      .toMatchObject({ available: false, reason: expect.stringContaining("policy") });
    expect(registryFor({ grok: { authentication: "missing" } }).availability("grok.request"))
      .toMatchObject({ available: false, reason: expect.stringContaining("authentication") });
    expect(registryFor({ grok: { requestedModel: "invalid" } }).availability("grok.request"))
      .toMatchObject({ available: false, reason: expect.stringContaining("model") });
  });

  it("catalogs the four approved providers and nothing else", () => {
    const registry = CapabilityRegistry.catalog(fixtureSnapshot());

    expect(new Set(registry.list().map(descriptor => descriptor.provider))).toEqual(new Set(PROVIDERS));
    expect(registry.list()).toHaveLength(capabilityDescriptors.length);
  });
});
