import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { unknownDiscoverySnapshot } from "../src/capabilities/registry.js";
import { normalizeGatewayConfig, type NormalizedGatewayConfig } from "../src/config/schema.js";
import type { DiscoveryManager } from "../src/discovery/manager.js";
import type { DiscoverySnapshot } from "../src/discovery/types.js";
import { PROVIDER_ADAPTER_REVISION } from "../src/jobs/runtimeRevisions.js";
import { driverEnforcementMatrix, type MatrixDriverId } from "../src/policy/enforcementMatrix.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import type { ProviderDriver } from "../src/providers/drivers/types.js";
import { createGatewayServer } from "../src/server.js";
import type { CompletedProcess, PreparedCommand, ProviderId } from "../src/types.js";

const FIXTURE_BINARY_SHA256 = "a".repeat(64);

const fixtureDriverIds = {
  claude: "claude.headless",
  codex: "codex.exec_review",
  agy: "agy.headless"
} as const satisfies Partial<Record<ProviderId, MatrixDriverId>>;

type FixtureProvider = keyof typeof fixtureDriverIds;

interface InstrumentedDriver extends ProviderDriver {
  executions(): number;
  riskAcknowledgements(): Array<string | undefined>;
}

function requestOperation(provider: FixtureProvider): string {
  return `${provider}.request`;
}

function fixtureDriver(provider: FixtureProvider, config: NormalizedGatewayConfig): InstrumentedDriver {
  const driverId = fixtureDriverIds[provider];
  const operationId = requestOperation(provider);
  const acknowledgements: Array<string | undefined> = [];
  let executionCount = 0;
  const driver: ProviderDriver = {
    descriptor: {
      provider,
      driverId,
      revision: `${driverId}-v1`,
      driverMaturity: "stable",
      operations: [{ operationId, maturity: "stable", disposition: "exposed" }],
      supportedBuilds: [{
        platform: process.platform,
        architecture: process.arch,
        binarySha256: FIXTURE_BINARY_SHA256,
        adapterRevision: PROVIDER_ADAPTER_REVISION
      }],
      model: {
        nativeFallbackControl: provider === "agy" ? "unknown" : "suppressed",
        actualModelVerification: provider !== "agy"
      },
      persistenceSuppression: "unknown",
      access: structuredClone(driverEnforcementMatrix[driverId].descriptor),
      sessions: {
        callerSuppliedId: true,
        gatewayCreated: true,
        nativeIdCapture: true,
        fork: provider === "codex"
      },
      ephemeralCrashContainment: "unverified",
      evidence: {
        descriptorHash: `config-runtime-${driverId}`,
        observedAt: "2026-08-10T00:00:00.000Z"
      }
    },
    discover: async () => ({
      provider,
      driverId,
      revision: `${driverId}-v1`,
      supported: true,
      evidenceHashes: [`config-runtime-${driverId}`, FIXTURE_BINARY_SHA256]
    }),
    prepare: async (spec, context) => {
      acknowledgements.push(context.policy?.riskAcknowledgement);
      return {
        kind: "process",
        command: {
          executable: `/fixture/${provider}`,
          argv: [operationId],
          cwd: spec.executionCwd,
          env: {},
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          stdin: "ignore",
          expectedOutputFormat: "text"
        }
      };
    },
    execute: async () => {
      executionCount += 1;
      return { value: { text: `${provider} fixture` }, events: [] };
    },
    normalize: async (_raw, normalizedOperationId) => ({
      provider,
      driverId,
      operationId: normalizedOperationId,
      text: `${provider} fixture`,
      warnings: []
    })
  };
  return Object.assign(driver, {
    executions: () => executionCount,
    riskAcknowledgements: () => [...acknowledgements]
  });
}

function fixtureSnapshot(
  config: NormalizedGatewayConfig,
  providers: readonly FixtureProvider[]
): DiscoverySnapshot {
  const snapshot = unknownDiscoverySnapshot(config);
  snapshot.revision = "config-runtime-effects";
  snapshot.observedAt = "2026-08-10T00:00:00.000Z";
  for (const provider of providers) {
    snapshot.providers[provider] = {
      ...snapshot.providers[provider],
      binary: "present",
      authentication: provider === "agy" ? "unknown" : "ready",
      catalog: "ready",
      requestedModel: "eligible",
      policy: "eligible",
      requestEligibility: "eligible",
      binaryIdentity: {
        realpath: `/fixture/${provider}`,
        version: "fixture",
        size: 1,
        mtimeMs: 1,
        sha256: FIXTURE_BINARY_SHA256
      },
      fingerprints: {},
      models: [],
      evidence: [],
      warnings: []
    };
  }
  return snapshot;
}

function staticDiscovery(snapshot: DiscoverySnapshot): DiscoveryManager {
  return {
    startup: async () => snapshot,
    refresh: async () => snapshot,
    current: () => snapshot,
    invalidate: () => undefined
  } as unknown as DiscoveryManager;
}

function routePlanArguments(): Record<string, unknown> {
  return {
    requestHash: "config-runtime-route",
    requestedPlanStorage: "process_local",
    policy: normalizeExecutionPolicy({
      sideEffect: "read_only",
      sideEffectPolicy: "read_only"
    }, { provider: "claude" }),
    requiredInputModalities: ["text"],
    modelPolicy: "provider_default",
    preference: "balanced",
    offloadPolicy: "allow_primary",
    allowedProviders: ["claude", "codex"],
    deniedProviders: ["grok", "agy"],
    experimentalOperationOptIns: []
  };
}

async function firstRouteCandidate(config: NormalizedGatewayConfig): Promise<FixtureProvider> {
  const drivers = [fixtureDriver("claude", config), fixtureDriver("codex", config)];
  const runtime = createGatewayServer({
    config,
    discovery: staticDiscovery(fixtureSnapshot(config, ["claude", "codex"])),
    executionDrivers: drivers
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "config-runtime-route", version: "1" });
  try {
    await runtime.startup();
    await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: "route_plan", arguments: routePlanArguments() });
    const payload = result.structuredContent as {
      ok?: boolean;
      value?: { candidates?: Array<{ provider?: FixtureProvider }> };
    };
    if (payload.ok !== true || !payload.value?.candidates?.[0]?.provider) {
      throw new Error(`route plan did not return a candidate: ${JSON.stringify(payload)}`);
    }
    return payload.value.candidates[0].provider;
  } finally {
    await client.close().catch(() => undefined);
    await runtime.close().catch(() => undefined);
    await clientTransport.close().catch(() => undefined);
    await serverTransport.close().catch(() => undefined);
  }
}

function completed(command: PreparedCommand): CompletedProcess {
  return {
    command,
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    timedOut: false
  };
}

describe("v2 configuration runtime effects", () => {
  it("joins providerOrder and costClasses into the server route_plan result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-config-routing-"));
    try {
      const shared = {
        version: 2 as const,
        executionMode: "compatibility" as const,
        tools: { surface: "full" as const },
        providers: {
          claude: { binary: "/fixture/claude" },
          codex: { binary: "/fixture/codex" },
          grok: { enabled: false },
          agy: { enabled: false }
        }
      };
      const orderedClaude = normalizeGatewayConfig({
        ...shared,
        stateBaseDir: join(directory, "ordered-claude-state"),
        routing: {
          providerOrder: ["claude", "codex", "grok", "agy"],
          costClasses: { claude: "standard", codex: "standard" }
        }
      });
      const orderedCodex = normalizeGatewayConfig({
        ...shared,
        stateBaseDir: join(directory, "ordered-codex-state"),
        routing: {
          providerOrder: ["codex", "claude", "grok", "agy"],
          costClasses: { claude: "standard", codex: "standard" }
        }
      });
      const costFavoursCodex = normalizeGatewayConfig({
        ...shared,
        stateBaseDir: join(directory, "cost-state"),
        routing: {
          providerOrder: ["claude", "codex", "grok", "agy"],
          costClasses: { claude: "premium", codex: "economy" }
        }
      });

      await expect(firstRouteCandidate(orderedClaude)).resolves.toBe("claude");
      await expect(firstRouteCandidate(orderedCodex)).resolves.toBe("codex");
      await expect(firstRouteCandidate(costFavoursCodex)).resolves.toBe("codex");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("changes unified Agy execution from acknowledgement rejection to trusted execution", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-config-host-"));
    const run = async (hostPrivilegedRouting: "disabled" | "trusted_workspace") => {
      const config = normalizeGatewayConfig({
        version: 2,
        executionMode: "compatibility",
        tools: { surface: "full" },
        stateBaseDir: join(directory, `${hostPrivilegedRouting}-state`),
        providers: {
          claude: { enabled: false },
          codex: { enabled: false },
          grok: { enabled: false },
          agy: { binary: "/fixture/agy" }
        },
        sideEffects: { hostPrivilegedRouting }
      });
      const driver = fixtureDriver("agy", config);
      const runtime = createGatewayServer({
        config,
        discovery: staticDiscovery(fixtureSnapshot(config, ["agy"])),
        executionDrivers: [driver]
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: `config-runtime-host-${hostPrivilegedRouting}`, version: "1" });
      try {
        await runtime.startup();
        await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
        const result = await client.callTool({
          name: "agent_run",
          arguments: {
            prompt: "host privilege fixture",
            routingMode: "manual",
            provider: "agy",
            cwd: process.cwd(),
            operationId: "agy.request",
            responseMode: "async",
            idempotencyKey: `config-runtime-host-${hostPrivilegedRouting}`
          }
        });
        return { result, runtime, driver };
      } finally {
        // The caller owns the runtime close after it observes the queued job.
        await client.close().catch(() => undefined);
        await clientTransport.close().catch(() => undefined);
        await serverTransport.close().catch(() => undefined);
      }
    };

    let disabled: Awaited<ReturnType<typeof run>> | undefined;
    let trusted: Awaited<ReturnType<typeof run>> | undefined;
    try {
      disabled = await run("disabled");
      expect(disabled.result.structuredContent).toMatchObject({
        ok: false,
        code: "host_privilege_acknowledgement_required"
      });
      expect(disabled.driver.executions()).toBe(0);

      trusted = await run("trusted_workspace");
      expect(trusted.result.structuredContent).toMatchObject({
        ok: true,
        provider: "agy",
        job: { state: "queued" }
      });
      await trusted.runtime.jobDispatcher?.scanOnce();
      expect(trusted.driver.executions()).toBe(1);
      expect(trusted.driver.riskAcknowledgements()).toEqual(["host_privileged_native_memory"]);
    } finally {
      await disabled?.runtime.close().catch(() => undefined);
      await trusted?.runtime.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("passes v2 healthMs to each live discovery command", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-config-health-"));
    const seen: PreparedCommand[] = [];
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 2,
        stateBaseDir: join(directory, "state"),
        timeouts: { healthMs: 73 }
      }),
      discoveryRunner: async command => {
        seen.push(command);
        return completed(command);
      }
    });
    try {
      await runtime.startup();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(command => command.timeoutMs === 73)).toBe(true);
    } finally {
      await runtime.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
