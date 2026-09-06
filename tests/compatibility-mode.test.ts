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
  matchExactBuild
} from "../src/providers/drivers/registry.js";
import { createBuiltInExecutionDrivers } from "../src/providers/drivers/builtins.js";
import {
  buildGrokMediaAgentPrompt,
  extractCompatMediaPath,
  extractCompatText
} from "../src/providers/drivers/builtins.js";
import { GROK_BASELINE_VERSION } from "../src/providers/drivers/grok/descriptor.js";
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

describe("compatibility matcher", () => {
  it("keeps exact build matching fail-closed on sha drift", () => {
    expect(matchExactBuild(build, {
      ...exactEvidence,
      binarySha256: "other-sha"
    })).toBe(false);
  });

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
    expect(matchBuild("strict", build, {
      ...exactEvidence,
      binarySha256: undefined
    }).matched).toBe(false);
  });

  it("fails compatibility build match on platform mismatch", () => {
    const result = matchBuild("compatibility", build, {
      ...exactEvidence,
      platform: "linux"
    });
    expect(result.matched).toBe(false);
  });

  it("allows version drift in compatibility discovery match", () => {
    const result = matchDiscoveryEvidence(
      "compatibility",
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

  it("fails strict discovery match on the same version drift", () => {
    const result = matchDiscoveryEvidence(
      "strict",
      {
        platform: "darwin",
        architecture: "arm64",
        binaryPresent: true,
        version: "grok 0.2.101 (deadbeef)",
        sha256: "baseline-sha",
        fingerprints: {
          help: "baseline-help",
          protocol: "baseline-protocol",
          schema: "baseline-schema",
          config: "baseline-config",
          platform: "baseline-platform",
          adapter: "baseline-adapter"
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
    expect(result.matched).toBe(false);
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

describe("grok media compat", () => {
  it("builds image_gen agent prompts", () => {
    const prompt = buildGrokMediaAgentPrompt("grok.generate_image", {
      prompt: "a red circle",
      aspectRatio: "1:1"
    });
    expect(prompt).toContain("image_gen");
    expect(prompt).toContain("a red circle");
    expect(prompt).toContain("1:1");
  });

  it("requires image path for edit", () => {
    expect(() => buildGrokMediaAgentPrompt("grok.edit_image", { prompt: "make blue" }))
      .toThrow(/image is required/i);
  });

  it("uses only recent media attributed to the minted Grok session for direct paths and fallback", async () => {
    const sessionsRoot = await mkdtemp(join(tmpdir(), "gateway-grok-sessions-"));
    const executionCwd = await mkdtemp(join(tmpdir(), "gateway-grok-media-cwd-"));
    const thisSession = "11111111-1111-4111-8111-111111111111";
    const otherSession = "22222222-2222-4222-8222-222222222222";
    const startedAtMs = Date.now();
    try {
      const encodedCwd = encodeURIComponent(await realpath(executionCwd));
      const otherPath = join(sessionsRoot, encodedCwd, otherSession, "images", "other.png");
      await mkdir(join(sessionsRoot, encodedCwd, otherSession, "images"), { recursive: true });
      await writeFile(otherPath, "other invocation media");

      expect(extractCompatMediaPath(
        "", "", "grok.generate_image", startedAtMs,
        executionCwd, thisSession, sessionsRoot
      )).toBeUndefined();
      expect(extractCompatMediaPath(
        JSON.stringify({ type: "text", data: otherPath }), "", "grok.generate_image", startedAtMs,
        executionCwd, thisSession, sessionsRoot
      )).toBeUndefined();

      const thisPath = join(sessionsRoot, encodedCwd, thisSession, "images", "this.png");
      await mkdir(join(sessionsRoot, encodedCwd, thisSession, "images"), { recursive: true });
      await writeFile(thisPath, "this invocation media");
      expect(extractCompatMediaPath(
        "", "", "grok.generate_image", startedAtMs,
        executionCwd, thisSession, sessionsRoot
      )).toBe(thisPath);

      // A foreign path reported in stdout cannot override the current
      // invocation's session inventory.
      expect(extractCompatMediaPath(
        JSON.stringify({ type: "text", data: otherPath }), "", "grok.generate_image", startedAtMs,
        executionCwd, thisSession, sessionsRoot
      )).toBe(thisPath);
      expect(extractCompatMediaPath(
        JSON.stringify({ type: "text", data: thisPath }), "", "grok.generate_image", startedAtMs,
        executionCwd, thisSession, sessionsRoot
      )).toBe(thisPath);
      expect(extractCompatMediaPath(
        JSON.stringify({ type: "text", data: thisPath }), "", "grok.generate_image", startedAtMs,
        executionCwd, "not-a-minted-session", sessionsRoot
      )).toBeUndefined();
    } finally {
      await rm(sessionsRoot, { recursive: true, force: true });
      await rm(executionCwd, { recursive: true, force: true });
    }
  });

  it("rejects a foreign direct path when the current Grok session has only stale media", async () => {
    const sessionsRoot = await mkdtemp(join(tmpdir(), "gateway-grok-sessions-"));
    const executionCwd = await mkdtemp(join(tmpdir(), "gateway-grok-media-cwd-"));
    const thisSession = "33333333-3333-4333-8333-333333333333";
    const otherSession = "44444444-4444-4444-8444-444444444444";
    const startedAtMs = Date.now();
    try {
      const encodedCwd = encodeURIComponent(await realpath(executionCwd));
      const stalePath = join(sessionsRoot, encodedCwd, thisSession, "images", "stale.png");
      const foreignPath = join(sessionsRoot, encodedCwd, otherSession, "images", "foreign.png");
      await mkdir(join(sessionsRoot, encodedCwd, thisSession, "images"), { recursive: true });
      await mkdir(join(sessionsRoot, encodedCwd, otherSession, "images"), { recursive: true });
      await writeFile(stalePath, "stale current-session media");
      await writeFile(foreignPath, "foreign media");
      await utimes(stalePath, new Date(startedAtMs - 10_000), new Date(startedAtMs - 10_000));

      expect(extractCompatMediaPath(
        JSON.stringify({ type: "text", data: foreignPath }), "", "grok.generate_image", startedAtMs,
        executionCwd, thisSession, sessionsRoot
      )).toBeUndefined();
    } finally {
      await rm(sessionsRoot, { recursive: true, force: true });
      await rm(executionCwd, { recursive: true, force: true });
    }
  });
});

describe("host privilege workspace trust", () => {
  it("auto-acknowledges under trusted_workspace for any route mode", () => {
    expect(shouldAutoAcknowledgeHostPrivilege("trusted_workspace", "auto")).toBe(true);
    expect(shouldAutoAcknowledgeHostPrivilege("trusted_workspace", "manual")).toBe(true);
    expect(shouldAutoAcknowledgeHostPrivilege("manual_only", "manual")).toBe(true);
    expect(shouldAutoAcknowledgeHostPrivilege("manual_only", "auto")).toBe(false);
    expect(shouldAutoAcknowledgeHostPrivilege("disabled", "manual")).toBe(false);
  });

  it("injects riskAcknowledgement for agy when trusted", () => {
    expect(hostPrivilegePolicyPatch("agy", "trusted_workspace", "auto", undefined)).toEqual({
      riskAcknowledgement: "host_privileged_native_memory"
    });
    expect(hostPrivilegePolicyPatch("codex", "trusted_workspace", "manual", undefined)).toEqual({});
    expect(hostPrivilegePolicyPatch("agy", "disabled", "manual", undefined)).toEqual({});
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

  it("accepts strict", () => {
    expect(normalizeGatewayConfig({ version: 1, executionMode: "strict" }).executionMode).toBe("strict");
  });

  it("rejects unknown modes", () => {
    expect(() => normalizeGatewayConfig({ version: 1, executionMode: "loose" })).toThrow();
  });
});

describe("DriverRegistry compatibility matchMode", () => {
  it("allows fingerprint drift when matchMode is compatibility", () => {
    const selected = new DriverRegistry([driver()]).resolve({
      ...exactEvidence,
      matchMode: "compatibility",
      binarySha256: "other-sha",
      fingerprints: { help: "other-help", protocol: "protocol-hash-1" }
    });
    expect(selected.descriptor.driverId).toBe("codex.fixture");
  });

  it("still fails closed on platform mismatch in compatibility mode", () => {
    expect(() => new DriverRegistry([driver()]).resolve({
      ...exactEvidence,
      matchMode: "compatibility",
      platform: "linux"
    })).toThrow(/capability_drift/);
  });

  it("defaults omitted matchMode to strict fail-closed", () => {
    expect(() => new DriverRegistry([driver()]).resolve({
      ...exactEvidence,
      binarySha256: "other-sha"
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
    expect(matchDiscoveryEvidence("compatibility", liveDrift, evidence).matched).toBe(true);
    expect(matchDiscoveryEvidence("strict", liveDrift, evidence).matched).toBe(false);
    expect(matchDiscoveryEvidence("strict", liveExact, evidence).matched).toBe(true);
  });
});

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "discovery_refresh rebinds execution drivers",
  () => {
  it("re-verifies drivers after discovery revision changes", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "gateway-refresh-reverify-"));
    try {
      const config = normalizeGatewayConfig({
        version: 1,
        executionMode: "compatibility",
        stateBaseDir: join(temporary, "state"),
        // This regression covers legacy provider facades, which intentionally
        // live on the opt-in full surface.
        tools: { surface: "full" }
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
        current: () => snapshot,
        invalidate: () => undefined
      } as unknown as DiscoveryManager;

      const gateway = createGatewayServer({ config, discovery });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "refresh-reverify", version: "1" });
      try {
        await gateway.startup();
        await Promise.all([gateway.server.connect(serverTransport), client.connect(clientTransport)]);
        const before = await client.listTools();
        const beforeNames = before.tools.map(tool => tool.name);
        expect(beforeNames).toEqual(expect.arrayContaining([
          "claude_request", "codex_exec", "grok_request", "agy_request"
        ]));
        await client.callTool({ name: "discovery_refresh", arguments: {} });
        const after = await client.listTools();
        const afterNames = after.tools.map(tool => tool.name);
        // Regression: refresh used to drop every verified driver by changing revision
        // without re-verify, leaving only the missing-provider 19-tool surface.
        expect(afterNames).toEqual(expect.arrayContaining([
          "claude_request", "codex_exec", "grok_request", "agy_request"
        ]));
        // Default product surface is slim; facades must remain after refresh.
        expect(afterNames.length).toBeGreaterThan(10);
      } finally {
        await clientTransport.close().catch(() => undefined);
        await gateway.close().catch(() => undefined);
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }, 60_000);
});

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "Gateway runtime compatibility vs strict",
  () => {
    it("activates drifted built-in drivers only under compatibility", async () => {
      const temporary = await mkdtemp(join(tmpdir(), "gateway-compat-"));
      try {
        const compatibilityConfig = normalizeGatewayConfig({
          version: 1,
          executionMode: "compatibility",
          stateBaseDir: join(temporary, "state-compat"),
          tools: { surface: "full" }
        });
        const strictConfig = normalizeGatewayConfig({
          version: 1,
          executionMode: "strict",
          stateBaseDir: join(temporary, "state-strict"),
          tools: { surface: "full" }
        });

        let snapshot: DiscoverySnapshot | undefined;
        const drivers = createBuiltInExecutionDrivers({
          config: compatibilityConfig,
          currentDiscovery: () => snapshot
        });
        snapshot = {
          revision: "drifted-snapshot",
          observedAt: "2026-07-15T00:00:00.000Z",
          providers: Object.fromEntries(drivers.map(driver => {
            const build = driver.descriptor.supportedBuilds[0]!;
            const provider = driver.descriptor.provider;
            return [provider, {
              provider,
              binary: "present",
              authentication: provider === "agy" ? "unknown" : "ready",
              catalog: "unavailable",
              requestedModel: "unknown",
              policy: "eligible",
              requestEligibility: provider === "agy" ? "unknown" : "eligible",
              binaryIdentity: {
                realpath: `/fixture/${provider}`,
                version: `${provider}-drifted-version`,
                size: 1,
                mtimeMs: 1,
                sha256: `drifted-sha-${provider}`
              },
              fingerprints: {
                help: `drifted-help-${provider}`,
                protocol: build.protocolHash,
                schema: build.schemaHash,
                config: build.configHash,
                platform: build.helpHash, // intentionally wrong soft field usage; platform hash drift
                adapter: `drifted-adapter-${provider}`
              },
              models: [],
              evidence: provider === "agy" ? [{
                provider: "agy",
                probeId: "models",
                outcome: "success",
                networkDomain: "local",
                observedAt: "2026-07-15T00:00:00.000Z",
                fingerprint: "drifted-model-probe"
              }] : [],
              warnings: []
            }];
          })) as DiscoverySnapshot["providers"]
        };

        const discovery = {
          startup: async () => snapshot!,
          refresh: async () => snapshot!,
          current: () => snapshot,
          invalidate: () => undefined
        } as unknown as DiscoveryManager;

        async function listedProviderFacades(config: typeof compatibilityConfig): Promise<string[]> {
          const gateway = createGatewayServer({ config, discovery });
          const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
          const client = new Client({ name: "compat-runtime-test", version: "1" });
          try {
            await gateway.startup();
            await Promise.all([gateway.server.connect(serverTransport), client.connect(clientTransport)]);
            const listed = await client.listTools();
            return listed.tools.map(tool => tool.name).filter(name =>
              name === "claude_request" || name === "codex_exec" || name === "grok_request" || name === "agy_request"
            ).sort();
          } finally {
            await clientTransport.close().catch(() => undefined);
            await gateway.close().catch(() => undefined);
          }
        }

        const compatibilityTools = await listedProviderFacades(compatibilityConfig);
        const strictTools = await listedProviderFacades(strictConfig);

        expect(compatibilityTools).toEqual([
          "agy_request",
          "claude_request",
          "codex_exec",
          "grok_request"
        ]);
        expect(strictTools).toEqual([]);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }, 60_000);
  }
);

describe("Gateway compatibility execution without a binary SHA", () => {
  it("executes full-surface Grok X search synchronously and through job_start under read-only policy", { timeout: 30_000 }, async () => {
    const temporary = await mkdtemp(join(tmpdir(), "gateway-compat-no-sha-"));
    await mkdir(join(temporary, "grok-context"));
    const config = normalizeGatewayConfig({
      version: 2,
      executionMode: "compatibility",
      stateBaseDir: join(temporary, "state"),
      providers: {
        claude: { enabled: false },
        codex: { enabled: false },
        grok: { enabled: true, binary: "grok" },
        agy: { enabled: false }
      },
      tools: { surface: "full", experimental: ["grok.x_search"] }
    });
    const unavailable = (provider: "claude" | "codex" | "agy") => ({
      provider,
      binary: "missing" as const,
      authentication: "missing" as const,
      catalog: "unknown" as const,
      requestedModel: "unknown" as const,
      policy: "disabled" as const,
      requestEligibility: "ineligible" as const,
      fingerprints: {},
      models: [],
      evidence: [],
      warnings: []
    });
    const snapshot: DiscoverySnapshot = {
      revision: "compat-no-sha-revision",
      observedAt: "2026-08-10T00:00:00.000Z",
      providers: {
        claude: unavailable("claude"),
        codex: unavailable("codex"),
        grok: {
          provider: "grok",
          binary: "present",
          authentication: "ready",
          catalog: "unavailable",
          requestedModel: "unknown",
          policy: "eligible",
          requestEligibility: "eligible",
          fingerprints: {},
          models: [],
          evidence: [],
          warnings: []
        },
        agy: unavailable("agy")
      }
    };
    const nativeCommands: Array<{ argv: readonly string[] }> = [];
    const processExecutor = async (command: { argv: string[] }) => {
      nativeCommands.push({ argv: [...command.argv] });
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify({
          query: "from:OpenAI",
          results: [{ text: "update", url: "https://x.com/OpenAI/status/123" }]
        }),
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true
      };
    };
    const discovery = {
      startup: async () => snapshot,
      refresh: async () => snapshot,
      current: () => snapshot,
      invalidate: () => undefined
    } as unknown as DiscoveryManager;
    const runtime = createGatewayServerForTest(
      { config, discovery },
      { processExecutor, grokXSearchExecutionCwd: join(temporary, "grok-context") }
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "compat-no-sha-client", version: "1" });
    try {
      await runtime.startup();
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
      const listed = await client.listTools();
      expect(listed.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        "grok_x_search", "job_start", "job_result"
      ]));
      const request = client.callTool({
        name: "grok_x_search",
        arguments: { query: "from:OpenAI", limit: 1, cwd: process.cwd() }
      });
      for (let attempt = 0; attempt < 100 && runtime.jobRepository!.list().length === 0; attempt += 1) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      await runtime.jobDispatcher?.scanOnce();
      const result = await request;

      if (result.structuredContent?.ok !== true) {
        const details = result.structuredContent?.details as { jobId?: string } | undefined;
        throw new Error(JSON.stringify({
          result: result.structuredContent,
          job: details?.jobId ? runtime.jobRepository?.get(details.jobId) : undefined,
          events: details?.jobId ? runtime.eventRepository?.list({ jobId: details.jobId }) : undefined
        }));
      }
      expect(result.structuredContent).toMatchObject({
        ok: true,
        warnings: expect.arrayContaining([expect.objectContaining({
          code: "grok_x_search_runtime_identity_unavailable",
          message: expect.stringContaining("compatibility execution continued")
        })]),
        value: {
          structured: {
            query: "from:OpenAI",
            results: [{ url: "https://x.com/OpenAI/status/123" }]
          }
        }
      });
      const jobId = (result.structuredContent.job as { jobId: string }).jobId;
      expect(runtime.jobRepository!.executionEnvelope(jobId).routeDecision).toMatchObject({
        executionAccessProfile: { sideEffect: "read_only", sideEffectPolicy: "read_only" }
      });
      expect(runtime.sessionService?.get(jobId)).toBeUndefined();

      const started = await client.callTool({
        name: "job_start",
        arguments: {
          toolName: "grok_x_search",
          arguments: { query: "from:OpenAI", limit: 1, cwd: process.cwd() }
        }
      });
      expect(started.structuredContent).toMatchObject({
        ok: true,
        operation: "job_start",
        job: { state: expect.any(String) }
      });
      const startedJobId = (started.structuredContent!.job as { jobId: string }).jobId;
      expect(runtime.jobRepository!.executionEnvelope(startedJobId).routeDecision).toMatchObject({
        executionAccessProfile: { sideEffect: "read_only", sideEffectPolicy: "read_only" }
      });

      await runtime.jobDispatcher?.scanOnce();
      expect(runtime.jobRepository!.get(startedJobId)).toMatchObject({ state: "succeeded" });
      const completed = await client.callTool({ name: "job_result", arguments: { jobId: startedJobId } });
      expect(completed.structuredContent).toMatchObject({
        ok: true,
        value: {
          job: { jobId: startedJobId, state: "succeeded" },
          result: {
            ok: true,
            structured: {
              query: "from:OpenAI",
              results: [{ url: "https://x.com/OpenAI/status/123" }]
            }
          }
        }
      });
      expect(nativeCommands).toHaveLength(2);
      for (const command of nativeCommands) {
        expect(command.argv).toEqual(expect.arrayContaining([
          "-p", "--output-format", "json", "--tools", "x_search", "--no-memory", "--no-subagents"
        ]));
      }
    } finally {
      await client.close().catch(() => undefined);
      await runtime.close().catch(() => undefined);
      await rm(temporary, { recursive: true, force: true });
    }
  });
});
