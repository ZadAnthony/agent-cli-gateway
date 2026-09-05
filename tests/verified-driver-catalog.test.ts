import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import type { DiscoverySnapshot, ProviderDiscovery } from "../src/discovery/types.js";
import { VerifiedDriverCatalog } from "../src/execution/verifiedDriverCatalog.js";
import type { OperationSpec } from "../src/jobs/types.js";
import { createBuiltInExecutionDrivers } from "../src/providers/drivers/builtins.js";

function unavailable(provider: ProviderDiscovery["provider"]): ProviderDiscovery {
  return {
    provider,
    binary: "missing",
    authentication: "missing",
    catalog: "unknown",
    requestedModel: "unknown",
    policy: "eligible",
    requestEligibility: "unknown",
    fingerprints: {},
    models: [],
    evidence: [],
    warnings: []
  };
}

function snapshot(binary: ProviderDiscovery["binary"]): DiscoverySnapshot {
  return {
    revision: `catalog-${binary}`,
    observedAt: "2026-09-05T00:00:00.000Z",
    providers: {
      claude: unavailable("claude"),
      codex: unavailable("codex"),
      grok: {
        provider: "grok",
        binary,
        // Ordinary compatibility calls defer authentication truth to the
        // selected native CLI instead of treating this probe as a hot-path
        // authorization gate.
        authentication: "unknown",
        catalog: "unavailable",
        requestedModel: "unknown",
        policy: "eligible",
        requestEligibility: "unknown",
        fingerprints: {},
        models: [],
        evidence: [],
        warnings: []
      },
      agy: unavailable("agy")
    }
  };
}

describe("compatibility verified driver catalog", () => {
  it("keeps a present provider callable when auth and model probes are stale", async () => {
    const config = normalizeGatewayConfig({
      version: 2,
      executionMode: "compatibility",
      providers: {
        claude: { enabled: false },
        codex: { enabled: false },
        grok: { enabled: true },
        agy: { enabled: false }
      }
    });
    const drivers = createBuiltInExecutionDrivers({ config });
    const catalog = new VerifiedDriverCatalog({ config, resolveDrivers: () => drivers });
    const discovery = snapshot("present");

    await catalog.verify(discovery);

    const candidate = catalog.candidates(discovery).find(item => item.operation.operationId === "grok.request");
    expect(candidate).toBeDefined();
    const bound = await catalog.resolveBound({
      provider: "grok",
      operationId: "grok.request",
      driverId: candidate!.driver.descriptor.driverId,
      driverRevision: candidate!.driver.descriptor.revision
    } as OperationSpec, discovery);
    expect(bound?.driver.descriptor.provider).toBe("grok");
  });

  it("does not advertise a provider whose binary probe explicitly failed", async () => {
    const config = normalizeGatewayConfig({
      version: 2,
      executionMode: "compatibility",
      providers: {
        claude: { enabled: false },
        codex: { enabled: false },
        grok: { enabled: true },
        agy: { enabled: false }
      }
    });
    const drivers = createBuiltInExecutionDrivers({ config });
    const catalog = new VerifiedDriverCatalog({ config, resolveDrivers: () => drivers });
    const discovery = snapshot("missing");

    await catalog.verify(discovery);

    expect(catalog.candidates(discovery)).toEqual([]);
  });
});
