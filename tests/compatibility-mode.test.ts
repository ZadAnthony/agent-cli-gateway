import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import type { DiscoveryManager } from "../src/discovery/manager.js";
import type { DiscoverySnapshot } from "../src/discovery/types.js";
import { PROVIDER_ADAPTER_REVISION } from "../src/jobs/runtimeRevisions.js";
import {
  evaluateDriverPolicy,
  hostPrivilegePolicyPatch,
  shouldAutoAcknowledgeHostPrivilege
} from "../src/policy/evaluate.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import {
  matchBuild,
  matchCompatibilityBuild,
  matchDiscoveryEvidence,
} from "../src/providers/drivers/registry.js";
import { createBuiltInExecutionDrivers } from "../src/providers/drivers/builtins.js";
import { extractCompatText } from "../src/providers/drivers/builtins.js";
import { DriverRegistry } from "../src/providers/drivers/registry.js";
import type {
  DriverDescriptor,
  DriverExecutionContext,
  DriverRawResult,
  ProviderDriver,
  ProviderPublicResult
} from "../src/providers/drivers/types.js";
import { createGatewayServer, createGatewayServerForTest } from "../src/server.js";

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
      return {
        kind: "process",
        command: {
          executable: "fixture",
          argv: [],
          cwd: "/",
          timeoutMs: 1,
          stdin: "ignore",
          expectedOutputFormat: "json"
        }
      };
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

const build = descriptor().supportedBuilds[0]!;

const GROK_BASELINE_VERSION = "grok 0.2.106";

describe("compatibility matcher", () => {

  it("allows soft fingerprint drift in compatibility build match", () => {
    const result = matchCompatibilityBuild(build, {
      ...exactEvidence,
      binarySha256: "other-sha",
      fingerprints: { help: "other-help", protocol: "protocol-hash-1" }
    });
    expect(result.matched).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.warnings).toEqual(expect.arrayContaining([
      "binary_sha256_drift",
      "help_fingerprint_drift"
    ]));
  });

  it("allows a present compatibility executable whose SHA cannot be recorded", () => {
    const result = matchCompatibilityBuild(build, {
      ...exactEvidence,
      binarySha256: undefined
    });
    expect(result).toMatchObject({
      matched: true,
      degraded: true,
      warnings: expect.arrayContaining(["binary_identity_unavailable"])
    });
  });

  it("fails compatibility build match on platform mismatch", () => {
    const result = matchBuild(build, {
      ...exactEvidence,
      platform: "linux"
    });
    expect(result.matched).toBe(false);
  });

  it("allows version drift in compatibility discovery match", () => {
    const result = matchDiscoveryEvidence(
      {
        platform: "darwin",
        architecture: "arm64",
        binaryPresent: true,
        version: "grok 0.2.101 (deadbeef)",
        sha256: "live-sha",
        fingerprints: {
          help: "live-help",
          protocol: "live-protocol",
          schema: "live-schema",
          config: "live-config",
          platform: "live-platform",
          adapter: "live-adapter"
        }
      },
      {
        platform: "darwin",
        architecture: "arm64",
        version: GROK_BASELINE_VERSION,
        binarySha256: "baseline-sha",
        helpHash: "baseline-help",
        protocolHash: "baseline-protocol",
        schemaHash: "baseline-schema",
        configHash: "baseline-config",
        platformHash: "baseline-platform",
        adapterHash: "baseline-adapter"
      }
    );
    expect(result.matched).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.warnings).toContain("version_drift");
  });

});

describe("compat text extraction", () => {
  it("parses Grok 0.2.x streaming-json text frames", () => {
    const stdout = [
      '{"type":"thought","data":"thinking"}',
      '{"type":"text","data":"ok"}',
      '{"type":"end","sessionId":"s1"}'
    ].join("\n");
    expect(extractCompatText(stdout, "")).toBe("ok");
  });

  it("falls back to plain text", () => {
    expect(extractCompatText("ok\n", "")).toBe("ok");
  });
});


describe("host privilege workspace trust", () => {
  it("auto-acknowledges only under trusted_workspace", () => {
    expect(shouldAutoAcknowledgeHostPrivilege("trusted_workspace")).toBe(true);
    expect(shouldAutoAcknowledgeHostPrivilege("disabled")).toBe(false);
  });

  it("injects riskAcknowledgement for agy when trusted", () => {
    expect(hostPrivilegePolicyPatch("agy", "trusted_workspace", undefined)).toEqual({
      riskAcknowledgement: "host_privileged_native_memory"
    });
    expect(hostPrivilegePolicyPatch("codex", "trusted_workspace", undefined)).toEqual({});
    expect(hostPrivilegePolicyPatch("agy", "disabled", undefined)).toEqual({});
  });

  it("makes host-privileged agy eligible after workspace trust patch", () => {
    const access = {
      provider: "agy" as const,
      driverId: "agy.headless",
      hostPrivileged: true as const,
      supports: {
        workspaceScope: ["workspace"] as const,
        ambientConfig: ["native"] as const,
        memory: ["native"] as const,
        sandboxStrength: ["none"] as const,
        providerLocalPersistence: "supported" as const,
        providerServiceNoRetention: true,
        networkDenial: [],
        networkEnforcement: {},
        toolPolicy: "unenforced" as const,
        knownTools: ["request"],
        writableRoots: "unenforced" as const
      }
    };
    const denied = evaluateDriverPolicy(
      access,
      normalizeExecutionPolicy({ sideEffect: "external_write", sideEffectPolicy: "allow_external" }, { provider: "agy" })
    );
    expect(denied.eligible).toBe(false);
    expect(denied.code).toBe("host_privilege_acknowledgement_required");

    const trusted = evaluateDriverPolicy(
      access,
      normalizeExecutionPolicy({
        sideEffect: "external_write",
        sideEffectPolicy: "allow_external",
        ...hostPrivilegePolicyPatch("agy", "trusted_workspace", "manual", undefined)
      }, { provider: "agy" })
    );
    expect(trusted.eligible).toBe(true);
  });
});

describe("config executionMode", () => {
  it("defaults to compatibility", () => {
    expect(normalizeGatewayConfig({}).executionMode).toBe("compatibility");
  });

  it("normalizes a retired strict setting from an older config file", () => {
    expect(normalizeGatewayConfig({ version: 1, executionMode: "strict" }).executionMode).toBe("compatibility");
  });

  it("rejects unknown modes", () => {
    expect(() => normalizeGatewayConfig({ version: 1, executionMode: "loose" })).toThrow();
  });
});

describe("DriverRegistry build matching", () => {
  it("allows fingerprint drift so a CLI upgrade stays runnable", () => {
    const selected = new DriverRegistry([driver()]).resolve({
      ...exactEvidence,
      binarySha256: "other-sha",
      fingerprints: { help: "other-help", protocol: "protocol-hash-1" }
    });
    expect(selected.descriptor.driverId).toBe("codex.fixture");
  });

  it("still fails closed on platform mismatch", () => {
    expect(() => new DriverRegistry([driver()]).resolve({
      ...exactEvidence,
      platform: "linux"
    })).toThrow(/capability_drift/);
  });
});

describe("Grok headless discover compatibility", () => {
  const evidence = {
    version: GROK_BASELINE_VERSION,
    observedAt: "2026-07-14T00:00:00.000Z",
    platform: "darwin" as const,
    architecture: "arm64" as const,
    binarySha256: "baseline-sha",
    adapterRevision: PROVIDER_ADAPTER_REVISION,
    adapterHash: "adapter-hash",
    platformHash: "platform-hash",
    helpHash: "help-hash",
    protocolHash: "protocol-hash",
    schemaHash: "schema-hash",
    configHash: "config-hash",
    nativeSurfaceHash: "surface-hash",
    nativeFallbackControl: "verified_absent" as const,
    noMemory: true as const,
    nativeToolIds: [] as const,
    nativeToolListHash: "tool-list-hash"
  };

  function snapshot(version: string, sha256: string): DiscoverySnapshot {
    return {
      revision: "rev-1",
      observedAt: "2026-07-15T00:00:00.000Z",
      providers: {
        claude: {
          provider: "claude", binary: "missing", authentication: "missing", catalog: "unknown",
          requestedModel: "unknown", policy: "eligible", requestEligibility: "unknown",
          fingerprints: {}, models: [], evidence: [], warnings: []
        },
        codex: {
          provider: "codex", binary: "missing", authentication: "missing", catalog: "unknown",
          requestedModel: "unknown", policy: "eligible", requestEligibility: "unknown",
          fingerprints: {}, models: [], evidence: [], warnings: []
        },
        grok: {
          provider: "grok",
          binary: "present",
          authentication: "ready",
          catalog: "unavailable",
          requestedModel: "unknown",
          policy: "eligible",
          requestEligibility: "eligible",
          binaryIdentity: {
            realpath: "/fixture/grok",
            version,
            size: 1,
            mtimeMs: 1,
            sha256
          },
          fingerprints: {
            help: "help-hash",
            protocol: "protocol-hash",
            schema: "schema-hash",
            config: "config-hash",
            platform: "platform-hash",
            adapter: "adapter-hash"
          },
          models: [],
          evidence: [],
          warnings: []
        },
        agy: {
          provider: "agy", binary: "missing", authentication: "unknown", catalog: "unknown",
          requestedModel: "unknown", policy: "eligible", requestEligibility: "unknown",
          fingerprints: {}, models: [], evidence: [], warnings: []
        }
      }
    };
  }

  it("supports drifted Grok versions in compatibility mode", () => {
    const drifted = snapshot("grok 0.2.101 (5bc4b5dfadcf)", "live-sha");
    const exact = snapshot(GROK_BASELINE_VERSION, "baseline-sha");
    const liveDrift = {
      platform: "darwin" as const,
      architecture: "arm64" as const,
      binaryPresent: true,
      version: drifted.providers.grok.binaryIdentity!.version,
      sha256: drifted.providers.grok.binaryIdentity!.sha256,
      fingerprints: drifted.providers.grok.fingerprints
    };
    const liveExact = {
      platform: "darwin" as const,
      architecture: "arm64" as const,
      binaryPresent: true,
      version: exact.providers.grok.binaryIdentity!.version,
      sha256: exact.providers.grok.binaryIdentity!.sha256,
      fingerprints: exact.providers.grok.fingerprints
    };
    expect(matchDiscoveryEvidence(liveDrift, evidence).matched).toBe(true);
    expect(matchDiscoveryEvidence(liveDrift, evidence).degraded).toBe(true);
    expect(matchDiscoveryEvidence(liveExact, evidence)).toMatchObject({ matched: true, degraded: false });
  });
});

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "discovery_refresh rebinds execution drivers",
  () => {
  it("re-verifies drivers after discovery revision changes", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "gateway-refresh-reverify-"));
    try {
      const config = normalizeGatewayConfig({
        version: 2,
        stateBaseDir: join(temporary, "state")
      });
      let revision = 0;
      let snapshot: DiscoverySnapshot | undefined;
      const drivers = createBuiltInExecutionDrivers({
        config,
        currentDiscovery: () => snapshot
      });
      function makeSnapshot(rev: string, shaSuffix: string): DiscoverySnapshot {
        return {
          revision: rev,
          observedAt: "2026-07-15T00:00:00.000Z",
          providers: Object.fromEntries(drivers.map(driver => {
            const build = driver.descriptor.supportedBuilds[0]!;
            const provider = driver.descriptor.provider;
            return [provider, {
              provider,
              binary: "present",
              authentication: provider === "claude" ? "ready" : "unknown",
              catalog: "unavailable",
              requestedModel: "unknown",
              policy: "eligible",
              requestEligibility: "eligible",
              binaryIdentity: {
                realpath: `/fixture/${provider}`,
                version: `${provider}-v-drift`,
                size: 1,
                mtimeMs: 1,
                sha256: `sha-${shaSuffix}-${provider}`
              },
              fingerprints: {
                help: `help-${shaSuffix}`,
                protocol: build.protocolHash,
                schema: build.schemaHash,
                config: build.configHash,
                platform: build.helpHash,
                adapter: `adapter-${shaSuffix}`
              },
              models: [],
              evidence: provider === "agy" ? [{
                provider: "agy",
                probeId: "models",
                outcome: "success",
                networkDomain: "local",
                observedAt: "2026-07-15T00:00:00.000Z",
                fingerprint: `probe-${shaSuffix}`
              }] : [],
              warnings: []
            }];
          })) as DiscoverySnapshot["providers"]
        };
      }
      snapshot = makeSnapshot("rev-0", "0");
      const discovery = {
        startup: async () => {
          snapshot = makeSnapshot(`rev-${++revision}`, String(revision));
          return snapshot;
        },
        refresh: async () => {
          snapshot = makeSnapshot(`rev-${++revision}`, String(revision));
          return snapshot!;
        },
        previewRefresh: async () => makeSnapshot(`rev-${revision + 1}`, String(revision + 1)),
        publish: async (candidate: DiscoverySnapshot) => {
          revision += 1;
          snapshot = candidate;
          return candidate;
        },
        current: () => snapshot,
        invalidate: () => undefined
      } as unknown as DiscoveryManager;

      const gateway = createGatewayServer({ config, discovery });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "refresh-reverify", version: "1" });
      try {
        await gateway.startup();
        await Promise.all([gateway.server.connect(serverTransport), client.connect(clientTransport)]);
        const verifiedProviders = async (): Promise<string[]> => {
          const status = await client.callTool({ name: "gateway_status", arguments: {} });
          const value = (status.structuredContent as {
            value: { diagnostics: { verifiedExecutionProviders: string[] } };
          }).value;
          return [...value.diagnostics.verifiedExecutionProviders].sort();
        };

        const before = await verifiedProviders();
        expect(before).toEqual(["agy", "claude", "codex", "grok"]);
        // Regression: refresh used to drop every verified driver by changing the
        // revision without re-verifying, leaving the Gateway unable to dispatch.
        await gateway.discovery.refresh();
        expect(await verifiedProviders()).toEqual(before);
      } finally {
        await clientTransport.close().catch(() => undefined);
        await gateway.close().catch(() => undefined);
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }, 60_000);
});

