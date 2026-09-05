import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { defaultGatewayConfig, normalizeGatewayConfig } from "../src/config/schema.js";
import { CONTRACT_VERSION } from "../src/contracts/index.js";
import { DurableInvocationAdapter } from "../src/execution/durableInvocation.js";
import {
  executionContextManifestId,
  type ExecutionDriverBinding,
  type ExecutionSessionBinding
} from "../src/execution/service.js";
import { EventRepository } from "../src/events/repository.js";
import type { VerifiedDriverCatalog } from "../src/execution/verifiedDriverCatalog.js";
import { computeExecutionConfigRevision } from "../src/jobs/bootstrap.js";
import { boundOperationDigest, canonicalOperationLocks, cwdIdentityFor } from "../src/jobs/operationBinding.js";
import { JobRepository } from "../src/jobs/repository.js";
import type { ResolvedOperation } from "../src/jobs/operationRegistry.js";
import { OPERATION_SPEC_VERSION, type JobRuntimeRevisions } from "../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../src/jobs/types.js";
import { JobWorker } from "../src/jobs/worker.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { runOwnedProcess } from "../src/process/runner.js";
import type { ProviderDriver } from "../src/providers/drivers/types.js";
import { SessionRepository } from "../src/sessions/repository.js";
import { SessionService, type CreatePersistentSessionInput } from "../src/sessions/service.js";
import { CURRENT_SCHEMA_VERSION } from "../src/state/schema.js";
import { openFixtureStateStore } from "../src/state/testing.js";

const policy = normalizeExecutionPolicy({
  gatewayPersistenceMode: "durable",
  sideEffect: "read_only",
  memory: "disabled"
}, { provider: "claude" });
const codexForkPolicy = normalizeExecutionPolicy({
  gatewayPersistenceMode: "durable",
  sideEffect: "workspace_write",
  memory: "session_only",
  continuationIntent: true,
  writableRoots: [process.cwd()]
}, { provider: "codex", continuation: true });
const codexCapturePolicy = normalizeExecutionPolicy({
  gatewayPersistenceMode: "durable",
  sideEffect: "workspace_write",
  sideEffectPolicy: "allow_workspace",
  workspaceScope: "workspace_plus",
  requiredSandboxStrength: "provider_policy",
  memory: "disabled",
  writableRoots: [process.cwd(), "/tmp/captured-session-root"]
}, { provider: "codex" });
const agyFullAccessPolicy = normalizeExecutionPolicy({
  gatewayPersistenceMode: "durable",
  sideEffect: "external_write",
  sideEffectPolicy: "allow_external",
  nativePermissions: "full_access",
  memory: "native",
  riskAcknowledgement: "host_privileged_native_memory"
}, { provider: "agy" });
const config = defaultGatewayConfig();

const binding: ExecutionDriverBinding = Object.freeze({
  descriptorHash: "fixture-descriptor",
  discoveryRevision: "fixture-discovery",
  evidenceHashes: Object.freeze(["fixture-evidence"])
});

function codexForkSource(overrides: Partial<CreatePersistentSessionInput> = {}): CreatePersistentSessionInput {
  return {
    gatewaySessionId: "fork-source-session",
    provider: "codex",
    driverId: "codex.exec_review",
    nativeConversationId: "source-thread",
    nativeIdentityVerified: true,
    workspaceIdentity: "workspace-codex-source",
    modelPolicy: "provider_default",
    requestedModel: null,
    actualModel: null,
    effort: null,
    executionAccessProfile: {
      workspaceScope: "workspace",
      memory: "session_only",
      sandboxStrength: "provider_policy",
      sideEffect: "workspace_write"
    },
    policyRevision: "fixture-policy",
    providerFingerprint: "fixture-descriptor",
    contextManifestId: "fixture-context",
    origin: "known_native",
    sensitivity: "internal",
    ...overrides
  };
}

function operationSpec(
  contextManifestId: string,
  cwd = process.cwd(),
  operationId = "claude.request",
  provider: "claude" | "codex" | "agy" = "claude"
): OperationSpec {
  const driverId = provider === "codex"
    ? "codex.exec_review"
    : provider === "agy" ? "agy.headless" : "claude.headless";
  return {
    contractVersion: "1.0",
    stateSchemaVersion: 8,
    version: 2,
    gatewayPackageVersion: "fixture-gateway",
    workerPackageVersion: "fixture-worker",
    adapterId: "fixture-adapter",
    adapterRevision: "fixture-adapter-revision",
    operationId,
    provider,
    driverId,
    driverRevision: "fixture-driver-revision",
    catalogRevision: "fixture-catalog",
    routerRevision: "fixture-router",
    routeDecisionId: "fixture-route",
    contextManifestId,
    policyRevision: "fixture-policy",
    executionConfigRevision: "fixture-execution",
    executionCwd: cwd,
    cwdIdentity: "fixture-cwd",
    payloadId: "fixture-payload",
    argumentDigest: "fixture-arguments"
  };
}

function manifest(
  spec: OperationSpec,
  args: Record<string, unknown>,
  sessionBinding?: ExecutionSessionBinding,
  executionPolicy = policy,
  requestedModel: string | null = null,
  timeoutMs?: number
): string {
  return executionContextManifestId({
    contextTransferMode: "task_only",
    policy: executionPolicy,
    modelPolicy: "provider_default",
    ...(requestedModel === null ? {} : { requestedModel }),
    ...(sessionBinding ? { sessionBinding } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs })
  }, spec.executionCwd, args, binding, config.executionMode);
}

function fixtureDriver(execute: ProviderDriver["execute"], counters: {
  prepare: ReturnType<typeof vi.fn>;
  normalize: ReturnType<typeof vi.fn>;
}, operationId = "claude.request", provider: "claude" | "codex" | "agy" = "claude"): ProviderDriver {
  const driverId = provider === "codex"
    ? "codex.exec_review"
    : provider === "agy" ? "agy.headless" : "claude.headless";
  return {
    descriptor: {
      provider,
      driverId,
      revision: "fixture-driver-revision",
      driverMaturity: "stable",
      operations: [{ operationId, maturity: "stable", disposition: "enabled" }],
      supportedBuilds: [],
      model: { nativeFallbackControl: "verified_absent", actualModelVerification: false },
      persistenceSuppression: "verified",
      access: { provider, driverId },
      sessions: {
        callerSuppliedId: false,
        gatewayCreated: provider === "codex" || provider === "agy",
        nativeIdCapture: provider === "codex" || provider === "agy",
        fork: provider === "codex"
      },
      ephemeralCrashContainment: "verified",
      evidence: { descriptorHash: "fixture-descriptor", observedAt: "2026-08-10T00:00:00.000Z" }
    },
    async discover() {
      return {
        provider,
        driverId,
        revision: "fixture-driver-revision",
        supported: true,
        evidenceHashes: ["fixture-evidence"]
      };
    },
    prepare: counters.prepare,
    execute,
    normalize: counters.normalize
  };
}

function resolved(spec: OperationSpec, args: Record<string, unknown>, locks: ResolvedOperation["locks"] = []): ResolvedOperation {
  return {
    spec,
    requestToolName: "claude_request",
    arguments: args,
    locks,
    revisions: { catalog: "fixture-catalog", router: "fixture-router", policy: "fixture-policy" }
  };
}

function routeEnvelope(
  profile: unknown = policy,
  payload: Record<string, unknown> = {},
  requestedModel: string | null = null
) {
  return {
    jobRouteDecisionId: "fixture-route",
    payloadId: "fixture-payload",
    payload,
    locks: [],
    routeDecision: {
      executionAccessProfile: profile,
      contextTransferMode: "task_only",
      modelPolicy: "provider_default",
      requestedModel,
      effort: null
    }
  };
}

function setup(input: {
  driver: ProviderDriver;
  args?: Record<string, unknown>;
  contextManifestId?: string;
  routeProfile?: unknown;
  locks?: ResolvedOperation["locks"];
  verifiedBindingAvailable?: boolean;
  allowProcessFreeSuccessForTest?: boolean;
  operationId?: string;
  provider?: "claude" | "codex" | "agy";
  jobId?: string;
  manifestPolicy?: typeof policy;
  requestedModel?: string | null;
  timeoutMs?: number;
  adapterConfig?: typeof config;
  sessionBinding?: ExecutionSessionBinding;
  sessionService?: SessionService;
  createSessionService?: (repository: JobRepository) => SessionService;
  eventRepository?: EventRepository;
  withEventRepository?: boolean;
}) {
  const fixture = openFixtureStateStore();
  const repository = new JobRepository(fixture.store);
  const sessionService = input.sessionService ?? input.createSessionService?.(repository);
  const args = input.args ?? { prompt: "fixture" };
  const initialSpec = operationSpec("placeholder", process.cwd(), input.operationId, input.provider);
  const spec = operationSpec(
    input.contextManifestId ?? manifest(
      initialSpec, args, input.sessionBinding, input.manifestPolicy, input.requestedModel ?? null, input.timeoutMs
    ),
    process.cwd(),
    input.operationId,
    input.provider
  );
  const job = repository.create({
    jobId: input.jobId ?? `job-${Math.random().toString(16).slice(2)}`,
    operationSpec: spec,
    requestHash: "fixture-request",
    sensitivity: "public",
    payload: {
      toolName: "claude_request",
      arguments: args,
      ...(input.timeoutMs === undefined ? {} : { executionLimits: { timeoutMs: input.timeoutMs } })
    }
  });
  const catalog = {
    resolveBound: vi.fn(async () => input.verifiedBindingAvailable === false
      ? undefined
      : ({
          driver: input.driver,
          operation: input.driver.descriptor.operations.find(operation => operation.operationId === spec.operationId) ??
            input.driver.descriptor.operations[0]!,
          binding
        }))
  } as unknown as VerifiedDriverCatalog;
  vi.spyOn(repository, "executionEnvelope").mockReturnValue(routeEnvelope(
    input.routeProfile,
    {
      ...(input.sessionBinding === undefined ? {} : { sessionBinding: input.sessionBinding }),
      ...(input.timeoutMs === undefined ? {} : { executionLimits: { timeoutMs: input.timeoutMs } })
    },
    input.requestedModel ?? null
  ));
  const eventRepository = input.eventRepository ??
    (input.withEventRepository ? new EventRepository(fixture.store) : undefined);
  const adapter = new DurableInvocationAdapter({
    repository,
    discovery: { current: () => ({ revision: "fixture-discovery" }) } as never,
    catalog,
    config: input.adapterConfig ?? config,
    ...(sessionService ? { sessionService } : {}),
    ...(eventRepository ? { eventRepository } : {}),
    ...(input.allowProcessFreeSuccessForTest ? { allowProcessFreeSuccessForTest: true } : {})
  });
  const registry = {
    resolve: vi.fn(() => resolved(spec, args, input.locks))
  } as never;
  const worker = new JobWorker(repository, {
    ownerId: "durable-invocation-worker",
    registry,
    preflight: context => adapter.preflight(context),
    execute: context => adapter.execute(context)
  });
  return { fixture, repository, job, worker, catalog, eventRepository, sessionService };
}

describe("DurableInvocationAdapter binding and closure boundaries", () => {
  it("executes one verified historical binding through the runtime exactly once", async () => {
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "claude" as const,
        driverId: "claude.headless",
        operationId,
        text: "fixture result",
        files: [{ path: "/fixture/result.txt", mimeType: "text/plain" }],
        links: ["https://example.test/result", "https://example.test/result"],
        warnings: []
      }))
    };
    const execute = vi.fn(async (_invocation, _sink, _signal, host) => {
      expect(host).toBeDefined();
      return { value: {}, events: [] };
    });
    const input = setup({
      driver: fixtureDriver(execute, counters),
      allowProcessFreeSuccessForTest: true
    });
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result).toMatchObject({
        state: "succeeded",
        result: {
          structuredContent: {
            ok: true,
            text: "fixture result",
            files: [{ path: "/fixture/result.txt", mimeType: "text/plain" }],
            links: ["https://example.test/result"]
          }
        }
      });
      expect(input.catalog.resolveBound).toHaveBeenCalledTimes(1);
      expect(counters.prepare).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(counters.normalize).toHaveBeenCalledTimes(1);
    } finally {
      input.fixture.close();
    }
  });

  it("uses a persisted execution budget after the worker config changes", async () => {
    const timeoutMs = 123_456;
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "claude" as const,
        driverId: "claude.headless",
        operationId,
        text: "budget result",
        warnings: []
      }))
    };
    const input = setup({
      driver: fixtureDriver(vi.fn(async () => ({ value: {}, events: [] })), counters),
      timeoutMs,
      adapterConfig: normalizeGatewayConfig({ timeouts: { requestMs: 7 } }),
      allowProcessFreeSuccessForTest: true
    });
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-budget")!;
      await expect(input.worker.run(input.job.jobId, claim.fence)).resolves.toMatchObject({
        state: "succeeded", result: { structuredContent: { text: "budget result" } }
      });
      expect(counters.prepare).toHaveBeenCalledTimes(1);
    } finally {
      input.fixture.close();
    }
  });

  it("accepts an ordinary provider-default turn with a requested native model", async () => {
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "claude" as const, driverId: "claude.headless", operationId, text: "model result", warnings: []
      }))
    };
    const input = setup({
      driver: fixtureDriver(vi.fn(async () => ({ value: {}, events: [] })), counters),
      requestedModel: "claude-native-selection",
      allowProcessFreeSuccessForTest: true
    });
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-model")!;
      await expect(input.worker.run(input.job.jobId, claim.fence)).resolves.toMatchObject({
        state: "succeeded", result: { structuredContent: { ok: true, text: "model result" } }
      });
      expect(counters.prepare).toHaveBeenCalledTimes(1);
    } finally {
      input.fixture.close();
    }
  });

  it("persists writable roots with a newly captured native session", async () => {
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "codex" as const,
        driverId: "codex.exec_review",
        operationId,
        nativeSessionId: "captured-codex-thread",
        warnings: []
      }))
    };
    const input = setup({
      driver: fixtureDriver(vi.fn(async () => ({ value: {}, events: [] })), counters, "codex.request", "codex"),
      provider: "codex",
      operationId: "codex.request",
      routeProfile: codexCapturePolicy,
      manifestPolicy: codexCapturePolicy,
      createSessionService: repository => new SessionService(new SessionRepository(repository.store)),
      allowProcessFreeSuccessForTest: true
    });
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-capture")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);
      const gatewaySessionId = (result.result as {
        structuredContent?: { metadata?: { session?: { gatewaySessionId?: string } } };
      }).structuredContent?.metadata?.session?.gatewaySessionId;

      expect(gatewaySessionId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(input.sessionService!.requireContinuable(gatewaySessionId!)).toMatchObject({
        provider: "codex",
        nativeConversationId: "captured-codex-thread",
        executionAccessProfile: {
          workspaceScope: "workspace_plus",
          memory: "disabled",
          sandboxStrength: "provider_policy",
          sideEffect: "workspace_write",
          writableRoots: [process.cwd(), "/tmp/captured-session-root"]
        }
      });
    } finally {
      input.fixture.close();
    }
  });

  it("binds and persists an explicit Agy full-access marker with a newly captured session", async () => {
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "agy" as const,
        driverId: "agy.headless",
        operationId,
        nativeSessionId: "captured-agy-conversation",
        warnings: []
      }))
    };
    const args = { prompt: "capture Agy full access" };
    const legacyAgyPolicy = normalizeExecutionPolicy({
      gatewayPersistenceMode: "durable",
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external",
      memory: "native",
      riskAcknowledgement: "host_privileged_native_memory"
    }, { provider: "agy" });
    const agySpec = operationSpec("placeholder", process.cwd(), "agy.request", "agy");
    expect(manifest(agySpec, args, undefined, agyFullAccessPolicy))
      .not.toBe(manifest(agySpec, args, undefined, legacyAgyPolicy));

    const input = setup({
      driver: fixtureDriver(vi.fn(async () => ({ value: {}, events: [] })), counters, "agy.request", "agy"),
      provider: "agy",
      operationId: "agy.request",
      args,
      routeProfile: agyFullAccessPolicy,
      manifestPolicy: agyFullAccessPolicy,
      createSessionService: repository => new SessionService(new SessionRepository(repository.store)),
      allowProcessFreeSuccessForTest: true
    });
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-agy-full")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);
      const gatewaySessionId = (result.result as {
        structuredContent?: { metadata?: { session?: { gatewaySessionId?: string } } };
      }).structuredContent?.metadata?.session?.gatewaySessionId;

      expect(input.sessionService!.requireContinuable(gatewaySessionId!)).toMatchObject({
        provider: "agy",
        nativeConversationId: "captured-agy-conversation",
        executionAccessProfile: {
          sideEffect: "external_write",
          nativePermissions: "full_access",
          writableRoots: []
        }
      });
    } finally {
      input.fixture.close();
    }
  });

  it("recovers a patch-only historical binding through real registry, prepare, execute, and normalize", async () => {
    const args = { prompt: "recover historical patch" };
    const executionCwd = realpathSync.native(process.cwd());
    const cwdIdentity = cwdIdentityFor(executionCwd);
    const runtimeRevisions: JobRuntimeRevisions = {
      gatewayPackageVersion: "0.1.2", workerPackageVersion: "0.1.2",
      adapterId: "fixture-adapter", adapterRevision: "fixture-adapter-revision",
      driverRevisions: { "claude.headless": "fixture-driver-revision" }
    };
    const baseSpec: OperationSpec = {
      ...operationSpec("placeholder", executionCwd),
      contractVersion: CONTRACT_VERSION,
      stateSchemaVersion: CURRENT_SCHEMA_VERSION,
      version: OPERATION_SPEC_VERSION,
      gatewayPackageVersion: "0.1.1",
      workerPackageVersion: "0.1.1",
      adapterId: runtimeRevisions.adapterId,
      adapterRevision: runtimeRevisions.adapterRevision,
      executionConfigRevision: computeExecutionConfigRevision(config),
      cwdIdentity,
      argumentDigest: boundOperationDigest("claude", args, executionCwd, cwdIdentity)
    };
    const spec = { ...baseSpec, contextManifestId: manifest(baseSpec, args) };
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: { executable: process.execPath, argv: ["-e", ""], cwd: executionCwd,
          timeoutMs: config.timeouts.requestMs, maxOutputBytes: config.output.maxBytes, expectedOutputFormat: "text" as const }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "claude" as const, driverId: "claude.headless", operationId, text: "recovered", warnings: []
      }))
    };
    const providerExecute = vi.fn(async () => ({ value: {}, events: [] }));
    const fixture = openFixtureStateStore();
    const repository = new JobRepository(fixture.store);
    const driver = fixtureDriver(providerExecute, counters);
    const catalog = { resolveBound: vi.fn(async () => ({ driver, operation: driver.descriptor.operations[0]!, binding })) } as unknown as VerifiedDriverCatalog;
    const adapter = new DurableInvocationAdapter({
      repository, discovery: { current: () => ({ revision: "fixture-discovery" }) } as never,
      catalog, config, allowProcessFreeSuccessForTest: true
    });
    const job = repository.create({
      jobId: "patch-only-recovery", operationSpec: spec, requestHash: "patch-only-request",
      sensitivity: "public", payload: { toolName: "claude_request", arguments: args },
      locks: canonicalOperationLocks(spec.provider, args, spec.cwdIdentity)
    });
    vi.spyOn(repository, "executionEnvelope").mockReturnValue({
      jobRouteDecisionId: spec.routeDecisionId, payloadId: spec.payloadId, payload: { toolName: "claude_request", arguments: args },
      locks: canonicalOperationLocks(spec.provider, args, spec.cwdIdentity),
      routeDecision: {
        routeDecisionId: spec.routeDecisionId, provider: spec.provider, operationId: spec.operationId, driverId: spec.driverId,
        revisions: { catalog: spec.catalogRevision, router: spec.routerRevision, policy: spec.policyRevision },
        executionAccessProfile: policy, contextTransferMode: "task_only",
        modelPolicy: "provider_default", requestedModel: null, effort: null
      }
    });
    const worker = new JobWorker(repository, {
      ownerId: "patch-only-recovery-worker", config, runtimeRevisions,
      preflight: context => adapter.preflight(context), execute: context => adapter.execute(context)
    });

    try {
      const claim = repository.claimQueued(job.jobId, "patch-only-recovery-dispatcher")!;
      await expect(worker.run(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "succeeded", result: { structuredContent: { ok: true, text: "recovered" } }
      });
      expect(counters.prepare).toHaveBeenCalledTimes(1);
      expect(providerExecute).toHaveBeenCalledTimes(1);
      expect(counters.normalize).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it.each([
    ["binding manifest drift", "binding_manifest_mismatch", "not-a-manifest", policy, true],
    ["incomplete legacy fallback row", "legacy_binding_incomplete", undefined, {}, true],
    ["unavailable verified candidate", "verified_binding_unavailable", undefined, policy, false]
  ] as const)("marks %s incompatible before any spawn authority", async (
    _label,
    reason,
    contextManifestId,
    routeProfile,
    verifiedBindingAvailable
  ) => {
    const counters = {
      prepare: vi.fn(),
      normalize: vi.fn()
    };
    const execute = vi.fn();
    const input = setup({
      driver: fixtureDriver(execute, counters),
      ...(contextManifestId === undefined ? {} : { contextManifestId }),
      routeProfile,
      verifiedBindingAvailable
    });
    try {
      const authorize = vi.spyOn(input.repository, "authorizeProviderSpawn");
      const onSpawn = vi.spyOn(input.repository, "recordProcessIdentity");
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result).toMatchObject({
        state: "incompatible",
        result: { ok: false, code: "incompatible_job_version", details: { reason } }
      });
      expect(result.spawnIntentAt).toBeUndefined();
      expect(authorize).not.toHaveBeenCalled();
      expect(onSpawn).not.toHaveBeenCalled();
      expect(counters.prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(counters.normalize).not.toHaveBeenCalled();
    } finally {
      input.fixture.close();
    }
  });

  it.each([
    ["missing", undefined],
    ["malformed", { gatewaySessionId: 7 } as unknown as ExecutionSessionBinding]
  ] as const)("marks a %s continuation binding incompatible before any provider step", async (_label, sessionBinding) => {
    const counters = { prepare: vi.fn(), normalize: vi.fn() };
    const execute = vi.fn();
    const input = setup({
      driver: fixtureDriver(execute, counters, "claude.resume_session"),
      operationId: "claude.resume_session",
      // The continuation guard must run before manifest/catalog resolution.
      contextManifestId: "continuation-preflight-never-reaches-manifest",
      sessionBinding
    });
    try {
      const authorize = vi.spyOn(input.repository, "authorizeProviderSpawn");
      const onSpawn = vi.spyOn(input.repository, "recordProcessIdentity");
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result).toMatchObject({
        state: "incompatible",
        result: {
          ok: false,
          code: "incompatible_job_version",
          details: { reason: "legacy_binding_incomplete" }
        }
      });
      expect(result.spawnIntentAt).toBeUndefined();
      expect(input.catalog.resolveBound).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(onSpawn).not.toHaveBeenCalled();
      expect(counters.prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(counters.normalize).not.toHaveBeenCalled();
    } finally {
      input.fixture.close();
    }
  });

  it("marks a changed persisted continuation binding incompatible before any provider step", async () => {
    const sessionBinding: ExecutionSessionBinding = {
      gatewaySessionId: "fixture-changed-session",
      provider: "claude",
      providerFingerprint: "fixture-descriptor",
      nativeSessionId: "native-bound"
    };
    const counters = { prepare: vi.fn(), normalize: vi.fn() };
    const execute = vi.fn();
    const input = setup({
      driver: fixtureDriver(execute, counters, "claude.resume_session"),
      operationId: "claude.resume_session",
      sessionBinding,
      sessionService: {
        requireContinuable: vi.fn(() => ({
          ...sessionBinding,
          nativeSessionId: "native-changed"
        }))
      } as unknown as SessionService
    });
    try {
      const authorize = vi.spyOn(input.repository, "authorizeProviderSpawn");
      const onSpawn = vi.spyOn(input.repository, "recordProcessIdentity");
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result).toMatchObject({
        state: "incompatible",
        result: {
          ok: false,
          code: "incompatible_job_version",
          details: { reason: "legacy_binding_incomplete" }
        }
      });
      expect(result.spawnIntentAt).toBeUndefined();
      expect(input.catalog.resolveBound).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(onSpawn).not.toHaveBeenCalled();
      expect(counters.prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(counters.normalize).not.toHaveBeenCalled();
    } finally {
      input.fixture.close();
    }
  });

  it("suppresses provider completion when normalization fails before the durable terminal commit", async () => {
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async () => { throw new Error("protocol_incompatible: fixture normalization failed"); })
    };
    const execute = vi.fn(async (_invocation, sink) => {
      await sink.emit({
        kind: "completed",
        observedAt: "2026-08-10T00:00:00.000Z",
        payload: { state: "provider_finished" }
      });
      return { value: {}, events: [] };
    });
    const input = setup({
      driver: fixtureDriver(execute, counters),
      allowProcessFreeSuccessForTest: true,
      withEventRepository: true
    });
    const completion = vi.spyOn(input.repository, "complete");
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result).toMatchObject({ state: "failed", result: { code: "protocol_incompatible" } });
      expect(completion).not.toHaveBeenCalled();
      const events = input.eventRepository?.list({ jobId: input.job.jobId, limit: 10 }).events ?? [];
      expect(events).toEqual([expect.objectContaining({ kind: "completed", payload: { state: "failed" } })]);
      expect(events.some(event => event.payload.state === "provider_finished")).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(counters.normalize).toHaveBeenCalledTimes(1);
    } finally {
      input.fixture.close();
    }
  });

  it("does not commit a continuation session or result after its renewal lease is lost mid-flight", async () => {
    const sessionBinding: ExecutionSessionBinding = {
      gatewaySessionId: "fixture-continuation",
      provider: "claude",
      providerFingerprint: "fixture-descriptor",
      nativeSessionId: "native-continuation"
    };
    const persistedSession = {
      ...sessionBinding,
      provider: "claude",
      nativeIdentityVerified: true
    };
    const commitContinuationNativeIdentity = vi.fn();
    const sessionService = {
      requireContinuable: vi.fn(() => persistedSession),
      beginContinuation: vi.fn(() => ({ session: persistedSession, lease: {} })),
      renewContinuation: vi.fn(() => { throw new Error("stale_fence: continuation lease lost"); }),
      continuationRenewIntervalMs: () => 1,
      commitContinuationNativeIdentity,
      endContinuation: vi.fn(() => true)
    } as unknown as SessionService;
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "claude" as const,
        driverId: "claude.headless",
        operationId,
        nativeSessionId: "native-continuation",
        warnings: []
      }))
    };
    const execute = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return { value: {}, events: [] };
    });
    const input = setup({
      driver: fixtureDriver(execute, counters, "claude.resume_session"),
      operationId: "claude.resume_session",
      sessionBinding,
      sessionService,
      allowProcessFreeSuccessForTest: true
    });
    const completion = vi.spyOn(input.repository, "complete");
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result.state).toBe("failed");
      expect(result.result).not.toMatchObject({ structuredContent: { ok: true } });
      expect(commitContinuationNativeIdentity).not.toHaveBeenCalled();
      expect(completion).not.toHaveBeenCalled();
      expect(counters.normalize).toHaveBeenCalledTimes(1);
      expect(sessionService.endContinuation).toHaveBeenCalledTimes(1);
    } finally {
      input.fixture.close();
    }
  });

  it("commits a distinct Codex fork child after the source continuation lease is settled", async () => {
    const sessionBinding: ExecutionSessionBinding = {
      gatewaySessionId: "fork-source-session",
      provider: "codex",
      providerFingerprint: "fixture-descriptor",
      nativeConversationId: "source-thread"
    };
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "codex" as const,
        driverId: "codex.exec_review",
        operationId,
        nativeSessionId: "forked-thread",
        structured: { type: "forked" },
        warnings: []
      }))
    };
    const execute = vi.fn(async () => ({ value: {}, events: [] }));
    const input = setup({
      driver: fixtureDriver(execute, counters, "codex.fork_session", "codex"),
      operationId: "codex.fork_session",
      provider: "codex",
      jobId: "fork-durable-child",
      args: { prompt: "fork fixture", sessionId: "source-thread" },
      routeProfile: codexForkPolicy,
      manifestPolicy: codexForkPolicy,
      sessionBinding,
      createSessionService: repository => {
        const service = new SessionService(new SessionRepository(repository.store));
        service.create(codexForkSource());
        return service;
      },
      allowProcessFreeSuccessForTest: true
    });
    try {
      const service = input.sessionService!;
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);
      const gatewaySessionId = (result.result as {
        structuredContent?: { metadata?: { session?: { gatewaySessionId?: string } } };
      }).structuredContent?.metadata?.session?.gatewaySessionId;

      expect(result).toMatchObject({
        state: "succeeded",
        result: {
          structuredContent: {
            ok: true,
            metadata: { session: { gatewaySessionId: expect.stringMatching(/^[0-9a-f-]{36}$/u) } }
          }
        }
      });
      expect(gatewaySessionId).not.toBe(input.job.jobId);
      expect(service.requireContinuable("fork-source-session")).toMatchObject({
        nativeConversationId: "source-thread",
        providerFingerprint: "fixture-descriptor",
        state: "active"
      });
      expect(service.requireContinuable(gatewaySessionId!)).toMatchObject({
        provider: "codex",
        nativeConversationId: "forked-thread",
        workspaceIdentity: expect.stringMatching(/^sha256:/u),
        contextManifestId: input.job.operationSpec.contextManifestId,
        origin: "gateway_created",
        executionAccessProfile: {
          workspaceScope: codexForkPolicy.workspaceScope,
          memory: codexForkPolicy.memory,
          sandboxStrength: codexForkPolicy.requiredSandboxStrength,
          sideEffect: codexForkPolicy.sideEffect,
          writableRoots: codexForkPolicy.writableRoots
        }
      });
      expect(counters.prepare).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(counters.normalize).toHaveBeenCalledTimes(1);
    } finally {
      input.fixture.close();
    }
  });

  it.each([
    ["same", "source-thread"],
    ["missing", undefined]
  ] as const)("fails a %s Codex fork identity without committing a child session", async (_label, nativeSessionId) => {
    const sessionBinding: ExecutionSessionBinding = {
      gatewaySessionId: "fork-source-session",
      provider: "codex",
      providerFingerprint: "fixture-descriptor",
      nativeConversationId: "source-thread"
    };
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "codex" as const,
        driverId: "codex.exec_review",
        operationId,
        ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
        warnings: []
      }))
    };
    const execute = vi.fn(async () => ({ value: {}, events: [] }));
    const jobId = `fork-${_label}-failure`;
    const input = setup({
      driver: fixtureDriver(execute, counters, "codex.fork_session", "codex"),
      operationId: "codex.fork_session",
      provider: "codex",
      jobId,
      args: { prompt: "fork fixture", sessionId: "source-thread" },
      routeProfile: codexForkPolicy,
      manifestPolicy: codexForkPolicy,
      sessionBinding,
      createSessionService: repository => {
        const service = new SessionService(new SessionRepository(repository.store));
        service.create(codexForkSource());
        return service;
      },
      allowProcessFreeSuccessForTest: true
    });
    try {
      const service = input.sessionService!;
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result).toMatchObject({ state: "failed", result: { code: "session_continuation_unavailable" } });
      expect(service.get(jobId)).toBeUndefined();
      expect(service.requireContinuable("fork-source-session")).toMatchObject({ nativeConversationId: "source-thread" });
      expect(counters.normalize).toHaveBeenCalledTimes(1);
    } finally {
      input.fixture.close();
    }
  });

  it("does not commit a fork child after its continuation renewal lease is lost", async () => {
    const sessionBinding: ExecutionSessionBinding = {
      gatewaySessionId: "fork-source-session",
      provider: "codex",
      providerFingerprint: "fixture-descriptor",
      nativeConversationId: "source-thread"
    };
    const persistedSession = { ...sessionBinding, nativeIdentityVerified: true };
    const commitFork = vi.fn();
    const sessionService = {
      requireContinuable: vi.fn(() => persistedSession),
      beginContinuation: vi.fn(() => ({ session: persistedSession, lease: {} })),
      renewContinuation: vi.fn(() => { throw new Error("stale_fence: continuation lease lost"); }),
      continuationRenewIntervalMs: () => 1,
      commitFork,
      endContinuation: vi.fn(() => true)
    } as unknown as SessionService;
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn(async (_raw, operationId) => ({
        provider: "codex" as const,
        driverId: "codex.exec_review",
        operationId,
        nativeSessionId: "forked-thread",
        warnings: []
      }))
    };
    const execute = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return { value: {}, events: [] };
    });
    const input = setup({
      driver: fixtureDriver(execute, counters, "codex.fork_session", "codex"),
      operationId: "codex.fork_session",
      provider: "codex",
      args: { prompt: "fork fixture", sessionId: "source-thread" },
      routeProfile: codexForkPolicy,
      manifestPolicy: codexForkPolicy,
      sessionBinding,
      sessionService,
      allowProcessFreeSuccessForTest: true
    });
    const completion = vi.spyOn(input.repository, "complete");
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result.state).toBe("failed");
      expect(result.result).not.toMatchObject({ structuredContent: { ok: true } });
      expect(commitFork).not.toHaveBeenCalled();
      expect(completion).not.toHaveBeenCalled();
      expect(counters.normalize).toHaveBeenCalledTimes(1);
      expect(sessionService.endContinuation).toHaveBeenCalledTimes(1);
    } finally {
      input.fixture.close();
    }
  });

  it.skipIf(process.platform === "win32")("quarantines a started invocation when group closure remains unknown", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-durable-invocation-"));
    const counters = {
      prepare: vi.fn(async () => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: ["-e", ""],
          cwd: directory,
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      normalize: vi.fn()
    };
    const execute = vi.fn(async (invocation, _sink, signal, host) => {
      if (!host) throw new Error("missing invocation process host");
      const escaped = [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });",
        "child.unref();"
      ].join("");
      return {
        value: await runOwnedProcess({
          ...invocation.command,
          argv: ["-e", escaped]
        }, { ...host.processOptions(signal), groupCloseTimeoutMs: 30 }),
        events: []
      };
    });
    const input = setup({
      driver: fixtureDriver(execute, counters),
      locks: [{ type: "provider", key: "claude" }]
    });
    try {
      const claim = input.repository.claimQueued(input.job.jobId, "durable-invocation-dispatcher")!;
      const result = await input.worker.run(input.job.jobId, claim.fence);

      expect(result).toMatchObject({ state: "orphan_process_unknown", quarantined: true, terminationConfirmed: false });
      expect(result.processIdentity).toBeDefined();
      expect(input.repository.locksFor(input.job.jobId)).toEqual([
        expect.objectContaining({ type: "provider", quarantined: true })
      ]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(counters.normalize).not.toHaveBeenCalled();
    } finally {
      const pid = input.repository.get(input.job.jobId)?.processIdentity?.pid;
      if (pid) {
        try { process.kill(-pid, "SIGKILL"); } catch { /* escaped child test cleanup */ }
      }
      input.fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
