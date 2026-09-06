import { describe, expect, it } from "vitest";

import { DriverRegistry } from "../src/providers/drivers/registry.js";
import type {
  DriverDescriptor,
  DriverExecutionContext,
  DriverRawResult,
  ProviderDriver,
  ProviderPublicResult
} from "../src/providers/drivers/types.js";

function descriptor(overrides: Partial<DriverDescriptor> = {}): DriverDescriptor {
  return {
    provider: "codex",
    driverId: "codex.fixture",
    revision: "driver-revision-1",
    driverMaturity: "stable",
    operations: [{ operationId: "codex.request", maturity: "stable", disposition: "exposed" }],
    supportedBuilds: [{
      platform: "darwin",
      architecture: "arm64",
      binarySha256: "binary-hash-1",
      adapterRevision: "adapter-revision-1",
      helpHash: "help-hash-1",
      protocolHash: "protocol-hash-1"
    }],
    model: { nativeFallbackControl: "suppressed", actualModelVerification: true },
    persistenceSuppression: "verified",
    access: {
      provider: "codex",
      driverId: "codex.fixture",
      supports: {
        workspaceScope: ["workspace"], ambientConfig: ["minimal"], memory: ["disabled", "session_only"],
        sandboxStrength: ["os_enforced"], providerLocalPersistence: "supported",
        providerServiceNoRetention: false, networkDenial: ["agentToolEgress"],
        networkEnforcement: { agentToolEgress: "os_sandbox" }, toolPolicy: "provider_policy",
        knownTools: ["request"], writableRoots: "os_sandbox"
      }
    },
    sessions: {
      callerSuppliedId: true,
      gatewayCreated: true,
      nativeIdCapture: true,
      fork: true
    },
    ephemeralCrashContainment: "unverified",
    evidence: {
      descriptorHash: "descriptor-hash-1",
      nativeSurfaceHash: "surface-hash-1",
      observedAt: "2026-07-13T00:00:00.000Z"
    },
    ...overrides
  };
}

function driver(value: DriverDescriptor = descriptor()): ProviderDriver {
  return {
    descriptor: value,
    async discover() {
      return {
        provider: value.provider,
        driverId: value.driverId,
        revision: value.revision,
        supported: true,
        evidenceHashes: [value.evidence.descriptorHash]
      };
    },
    async prepare(_spec, _context: DriverExecutionContext) {
      return { kind: "process", command: { executable: "fixture", argv: [], cwd: "/", timeoutMs: 1, stdin: "ignore", expectedOutputFormat: "json" } };
    },
    async execute(): Promise<DriverRawResult> { return { value: null, events: [] }; },
    async normalize(): Promise<ProviderPublicResult> {
      return { provider: value.provider, driverId: value.driverId, operationId: "codex.request", warnings: [] };
    }
  };
}

const exactEvidence = {
  provider: "codex" as const,
  driverId: "codex.fixture",
  driverRevision: "driver-revision-1",
  descriptorHash: "descriptor-hash-1",
  operationId: "codex.request",
  platform: "darwin" as const,
  architecture: "arm64" as const,
  binarySha256: "binary-hash-1",
  adapterRevision: "adapter-revision-1",
  fingerprints: { help: "help-hash-1", protocol: "protocol-hash-1" },
  experimentalOperationOptIns: [] as string[]
};

describe("DriverRegistry", () => {
  it("resolves only the bound driver with exact build and fingerprint evidence", () => {
    const selected = new DriverRegistry([driver()]).resolve(exactEvidence);
    expect(selected.descriptor.driverId).toBe("codex.fixture");
    expect(selected.descriptor).toEqual(descriptor());
  });

  it("tolerates fingerprint drift but never substitutes another registered driver", () => {
    const alternate = driver(descriptor({ driverId: "codex.alternate", access: { ...descriptor().access, driverId: "codex.alternate" } }));
    const registry = new DriverRegistry([driver(), alternate]);
    // A CLI upgrade changes help/protocol fingerprints. Execution stays runnable;
    // the native process remains the authority for a genuinely broken binary.
    const drifted = registry.resolve({ ...exactEvidence, fingerprints: { ...exactEvidence.fingerprints, help: "stale" } });
    expect(drifted.descriptor.driverId).toBe("codex.fixture");
    expect(() => registry.resolve({ ...exactEvidence, driverId: "codex.missing" }))
      .toThrow("capability_unavailable");
  });

  it("rejects stale driver revisions and descriptor hashes without fallback", () => {
    const revisedDescriptor = descriptor({
      revision: "driver-revision-2",
      evidence: {
        ...descriptor().evidence,
        descriptorHash: "descriptor-hash-2"
      }
    });
    const registry = new DriverRegistry([driver(revisedDescriptor)]);
    expect(() => registry.resolve(exactEvidence)).toThrow("capability_drift");
    expect(() => registry.resolve({
      ...exactEvidence,
      driverRevision: "driver-revision-2"
    })).toThrow("capability_drift");
    expect(() => registry.resolve({
      ...exactEvidence,
      descriptorHash: "descriptor-hash-2"
    })).toThrow("capability_drift");
    expect(registry.resolve({
      ...exactEvidence,
      driverRevision: "driver-revision-2",
      descriptorHash: "descriptor-hash-2"
    }).descriptor).toEqual(revisedDescriptor);
  });

  it("requires explicit opt-in for experimental drivers and never resolves gated operations", () => {
    const experimental = driver(descriptor({ driverMaturity: "experimental" }));
    const registry = new DriverRegistry([experimental]);
    expect(() => registry.resolve(exactEvidence)).toThrow("capability_unavailable");
    expect(() => registry.resolve({ ...exactEvidence, experimentalOperationOptIns: ["codex.fixture"] }))
      .toThrow("capability_unavailable");
    expect(registry.resolve({ ...exactEvidence, experimentalOperationOptIns: ["codex.request"] }).descriptor.driverId)
      .toBe("codex.fixture");

    const experimentalOperation = new DriverRegistry([driver(descriptor({
      operations: [{ operationId: "codex.request", maturity: "experimental", disposition: "exposed" }]
    }))]);
    expect(() => experimentalOperation.resolve(exactEvidence)).toThrow("capability_unavailable");
    expect(experimentalOperation.resolve({
      ...exactEvidence, experimentalOperationOptIns: ["codex.request"]
    }).descriptor.driverId).toBe("codex.fixture");

    const gated = new DriverRegistry([driver(descriptor({
      operations: [{ operationId: "codex.request", maturity: "gated", disposition: "catalog_only" }]
    }))]);
    expect(() => gated.resolve({ ...exactEvidence, experimentalOperationOptIns: ["codex.request"] }))
      .toThrow("capability_unavailable");
  });

  it("rejects duplicate identities and internally contradictory descriptors", () => {
    expect(() => new DriverRegistry([driver(), driver()])).toThrow("duplicate_driver");
    expect(() => new DriverRegistry([driver(descriptor({
      access: { ...descriptor().access, provider: "claude" }
    }))])).toThrow("invalid_driver_descriptor");
    expect(() => new DriverRegistry([driver(descriptor({ evidence: {
      descriptorHash: "not-a-hash with spaces", observedAt: "not-a-date"
    } }))])).toThrow("invalid_driver_descriptor");
    expect(() => new DriverRegistry([driver({
      ...descriptor(), rawProviderEnvelope: "forbidden"
    } as DriverDescriptor)])).toThrow("invalid_driver_descriptor");
    expect(() => new DriverRegistry([driver(descriptor({
      supportedBuilds: [{
        ...descriptor().supportedBuilds[0]!, architecture: "potato" as NodeJS.Architecture
      }]
    }))])).toThrow("invalid_driver_descriptor");
    expect(() => new DriverRegistry([driver(descriptor({
      sessions: {} as DriverDescriptor["sessions"]
    }))])).toThrow("invalid_driver_descriptor");
  });

  it("snapshots validated descriptor evidence so source reassignment cannot drift selection", () => {
    const registered = driver();
    const registry = new DriverRegistry([registered]);
    const selected = registry.resolve(exactEvidence);
    expect(selected).not.toBe(registered);
    expect(Object.isFrozen(selected)).toBe(true);
    expect(Object.isFrozen(selected.descriptor)).toBe(true);
    expect(Object.isFrozen(selected.descriptor.supportedBuilds[0])).toBe(true);
    expect(() => {
      (selected.descriptor.supportedBuilds[0] as { helpHash?: string }).helpHash = "mutated";
    }).toThrow();
    (registered as { descriptor: DriverDescriptor }).descriptor = descriptor({
      supportedBuilds: [{
        ...descriptor().supportedBuilds[0]!, binarySha256: "replacement-binary"
      }]
    });
    expect(registry.resolve(exactEvidence)).toBe(selected);
    expect(registry.resolve({ ...exactEvidence, binarySha256: "replacement-binary" })).toBe(selected);
    expect(registry.list()).toEqual([selected]);
  });
});
