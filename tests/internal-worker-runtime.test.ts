import { describe, expect, it, vi } from "vitest";

import { defaultGatewayConfig } from "../src/config/schema.js";
import { DurableInvocationWorkerRequest, runDurableInvocationWorker } from "../src/execution/durableInvocation.js";
import { runInternalDurableWorkerForTest } from "../src/execution/internalWorkerRuntime.js";
import {
  executionContextManifestId,
  type ExecutionDriverBinding
} from "../src/execution/service.js";
import { EventRepository } from "../src/events/repository.js";
import { JobRepository } from "../src/jobs/repository.js";
import type { OperationRegistry, ResolvedOperation } from "../src/jobs/operationRegistry.js";
import type { OperationSpec } from "../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { DriverRuntimeError, type ProviderDriver } from "../src/providers/drivers/types.js";
import { openFixtureStateStore } from "../src/state/testing.js";

const config = defaultGatewayConfig();
const policy = normalizeExecutionPolicy({
  gatewayPersistenceMode: "durable",
  sideEffect: "read_only",
  memory: "disabled"
}, { provider: "claude" });
const binding: ExecutionDriverBinding = Object.freeze({
  descriptorHash: "parity-descriptor",
  discoveryRevision: "parity-discovery",
  evidenceHashes: Object.freeze(["parity-evidence"])
});

function parityDriver(counters: { prepare: ReturnType<typeof vi.fn>; execute: ReturnType<typeof vi.fn>; normalize: ReturnType<typeof vi.fn> }): ProviderDriver {
  return {
    descriptor: {
      provider: "claude",
      driverId: "claude.headless",
      revision: "parity-driver-v1",
      driverMaturity: "stable",
      operations: [{ operationId: "claude.request", maturity: "stable", disposition: "enabled" }],
      supportedBuilds: [],
      model: { nativeFallbackControl: "verified_absent", actualModelVerification: false },
      persistenceSuppression: "verified",
      access: { provider: "claude", driverId: "claude.headless" },
      sessions: { callerSuppliedId: false, gatewayCreated: false, nativeIdCapture: false, fork: false },
      ephemeralCrashContainment: "verified",
      evidence: { descriptorHash: "parity-descriptor", observedAt: "2026-08-10T00:00:00.000Z" }
    },
    async discover() {
      return {
        provider: "claude",
        driverId: "claude.headless",
        revision: "parity-driver-v1",
        supported: true,
        evidenceHashes: ["parity-evidence"]
      };
    },
    prepare: counters.prepare,
    execute: counters.execute,
    normalize: counters.normalize
  };
}

function operationSpec(mode: "success" | "failure", contextManifestId: string): OperationSpec {
  return {
    contractVersion: "1.0",
    stateSchemaVersion: 8,
    version: 2,
    gatewayPackageVersion: "parity-gateway",
    workerPackageVersion: "parity-worker",
    adapterId: "parity-adapter",
    adapterRevision: "parity-adapter-r1",
    operationId: "claude.request",
    provider: "claude",
    driverId: "claude.headless",
    driverRevision: "parity-driver-v1",
    catalogRevision: "parity-catalog",
    routerRevision: "parity-router",
    routeDecisionId: `parity-route-${mode}`,
    contextManifestId,
    policyRevision: "parity-policy",
    executionConfigRevision: "parity-execution",
    executionCwd: process.cwd(),
    cwdIdentity: "parity-cwd",
    payloadId: `parity-payload-${mode}`,
    argumentDigest: `parity-arguments-${mode}`
  };
}

function makeWorkerFixture(
  mode: "success" | "failure",
  driver: ProviderDriver,
  catalog: { resolveBound: ReturnType<typeof vi.fn> }
) {
  const fixture = openFixtureStateStore();
  const repository = new JobRepository(fixture.store);
  const arguments_ = { prompt: mode };
  const provisional = operationSpec(mode, "provisional");
  const spec = operationSpec(mode, executionContextManifestId({
    contextTransferMode: "task_only",
    policy,
    modelPolicy: "provider_default"
  }, provisional.executionCwd, arguments_, binding, config.executionMode));
  const job = repository.create({
    jobId: `parity-${mode}-${Math.random().toString(16).slice(2)}`,
    operationSpec: spec,
    requestHash: `parity-request-${mode}`,
    sensitivity: "public",
    payload: { toolName: "claude_request", arguments: arguments_ }
  });
  vi.spyOn(repository, "executionEnvelope").mockReturnValue({
    jobRouteDecisionId: spec.routeDecisionId,
    payloadId: spec.payloadId,
    payload: {},
    locks: [],
    routeDecision: {
      executionAccessProfile: policy,
      contextTransferMode: "task_only",
      modelPolicy: "provider_default",
      requestedModel: null,
      effort: null
    }
  });
  const operation: ResolvedOperation = {
    spec,
    requestToolName: "claude_request",
    arguments: arguments_,
    locks: [],
    revisions: { catalog: "parity-catalog", router: "parity-router", policy: "parity-policy" }
  };
  const registry = { resolve: vi.fn(() => operation) } as unknown as OperationRegistry;
  const events = new EventRepository(fixture.store);
  const claim = repository.claimQueued(job.jobId, `parity-dispatcher-${mode}`);
  if (!claim) throw new Error("parity job was not claimable");
  const common = {
    jobId: job.jobId,
    fence: claim.fence,
    repository,
    config,
    discovery: { current: () => ({ revision: "parity-discovery" }) } as never,
    catalog,
    eventRepository: events,
    registry
  };
  return { fixture, repository, job, events, common, driver };
}

function publicSequence(events: EventRepository, jobId: string) {
  return events.list({ jobId, limit: 100 }).events.map(event => ({
    kind: event.kind,
    payload: event.payload
  }));
}

describe("server and hidden durable worker parity", () => {
  it("uses one fake verified driver for equivalent result, error, warning, and event ordering", async () => {
    const counters = {
      prepare: vi.fn(async spec => ({
        kind: "process" as const,
        command: {
          executable: process.execPath,
          argv: [String((spec.executionBinding.arguments as { prompt: string }).prompt)],
          cwd: process.cwd(),
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          expectedOutputFormat: "text" as const
        }
      })),
      execute: vi.fn(async (invocation, sink) => {
        await sink.emit({ kind: "message_delta", observedAt: "2026-08-10T00:00:00.000Z", payload: { text: "delta" } });
        await sink.emit({ kind: "completed", observedAt: "2026-08-10T00:00:01.000Z", payload: { state: "provider_finished" } });
        await sink.emit({ kind: "warning", observedAt: "2026-08-10T00:00:02.000Z", payload: { code: "fixture_event", message: "fixture event" } });
        return { value: { mode: invocation.command.argv[0] }, events: [] };
      }),
      normalize: vi.fn(async raw => {
        const mode = (raw.value as { mode: string }).mode;
        if (mode === "failure") throw new DriverRuntimeError("protocol_incompatible", "fixture normalize failure");
        return {
          provider: "claude" as const,
          driverId: "claude.headless",
          operationId: "claude.request",
          text: "fixture success",
          warnings: [{ code: "fixture_warning", message: "fixture warning" }]
        };
      })
    };
    const driver = parityDriver(counters);
    const catalog = {
      resolveBound: vi.fn(async () => ({
        driver,
        operation: driver.descriptor.operations[0]!,
        binding
      }))
    };
    const serverSuccess = makeWorkerFixture("success", driver, catalog);
    const internalSuccess = makeWorkerFixture("success", driver, catalog);
    const serverFailure = makeWorkerFixture("failure", driver, catalog);
    const internalFailure = makeWorkerFixture("failure", driver, catalog);
    try {
      const serverSuccessResult = await runDurableInvocationWorker({
        ...serverSuccess.common,
        ownerId: "server-parity-success",
        policyRevision: "parity-policy",
        allowProcessFreeSuccessForTest: true
      } satisfies DurableInvocationWorkerRequest);
      const internalSuccessResult = await runInternalDurableWorkerForTest({
        ...internalSuccess.common,
        ownerId: "internal-parity-success",
        policyRevision: "parity-policy"
      }, internalSuccess.common);
      const serverFailureResult = await runDurableInvocationWorker({
        ...serverFailure.common,
        ownerId: "server-parity-failure",
        policyRevision: "parity-policy",
        allowProcessFreeSuccessForTest: true
      } satisfies DurableInvocationWorkerRequest);
      const internalFailureResult = await runInternalDurableWorkerForTest({
        ...internalFailure.common,
        ownerId: "internal-parity-failure",
        policyRevision: "parity-policy"
      }, internalFailure.common);

      expect(serverSuccessResult).toMatchObject({ state: "succeeded" });
      expect(internalSuccessResult).toMatchObject({ state: "succeeded" });
      expect(serverSuccessResult.result).toEqual(internalSuccessResult.result);
      expect(publicSequence(serverSuccess.events, serverSuccess.job.jobId))
        .toEqual(publicSequence(internalSuccess.events, internalSuccess.job.jobId));
      expect(serverFailureResult).toMatchObject({ state: "failed", result: { code: "protocol_incompatible" } });
      expect(internalFailureResult).toMatchObject({ state: "failed", result: { code: "protocol_incompatible" } });
      expect(serverFailureResult.result).toEqual(internalFailureResult.result);
      expect(publicSequence(serverFailure.events, serverFailure.job.jobId))
        .toEqual(publicSequence(internalFailure.events, internalFailure.job.jobId));
      expect(catalog.resolveBound).toHaveBeenCalledTimes(4);
      expect(counters.prepare).toHaveBeenCalledTimes(4);
      expect(counters.execute).toHaveBeenCalledTimes(4);
      expect(counters.normalize).toHaveBeenCalledTimes(4);
    } finally {
      serverSuccess.fixture.close();
      internalSuccess.fixture.close();
      serverFailure.fixture.close();
      internalFailure.fixture.close();
    }
  });

});
