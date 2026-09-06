import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

import { defaultGatewayConfig } from "../src/config/schema.js";
import { ExecutionService, type ExecutionCreateRequest } from "../src/execution/service.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { JobDispatcher } from "../src/jobs/dispatcher.js";
import type { OperationRegistry, ResolvedOperation } from "../src/jobs/operationRegistry.js";
import { JobRepository } from "../src/jobs/repository.js";
import type { JobLockRequest, OperationSpec } from "../src/jobs/types.js";
import { JobWorker, type JobCrashPoint } from "../src/jobs/worker.js";
import { driverEnforcementMatrix } from "../src/policy/enforcementMatrix.js";
import { createGatewayRouterAuthority } from "../src/routing/planStore.js";
import type { RouterPlanInput } from "../src/routing/types.js";
import { openFixtureStateStore } from "../src/state/testing.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

function mutateState(databasePath: string, callback: (database: InstanceType<typeof DatabaseSync>) => void): void {
  const database = new DatabaseSync(databasePath);
  try { callback(database); } finally { database.close(); }
}

function operation() {
  return {
    operationSpec: {
      version: 1 as const,
      operationId: "codex.request",
      provider: "codex" as const,
      driverId: "codex.exec",
      routeDecisionId: "decision-crash",
      contextManifestId: "context-crash",
      policyRevision: "policy-1",
      payloadId: "payload-crash",
      argumentDigest: "sha256:crash"
    },
    requestHash: "sha256:crash",
    sensitivity: "internal" as const,
    payload: { prompt: "crash fixture" },
    locks: [{ type: "provider", key: "codex" }]
  };
}

function resolvingRegistry(locks: readonly JobLockRequest[]): OperationRegistry {
  const resolved: ResolvedOperation = {
    spec: operation().operationSpec as unknown as OperationSpec,
    requestToolName: "codex_exec",
    arguments: { prompt: "worker lock fixture" },
    locks,
    revisions: { catalog: "fixture-catalog", router: "fixture-router", policy: "fixture-policy" }
  };
  return { resolve: vi.fn(() => resolved) } as unknown as OperationRegistry;
}

function operationWithLocks(suffix: string, locks: readonly JobLockRequest[]) {
  const request = operation();
  return {
    ...request,
    operationSpec: { ...request.operationSpec, payloadId: `payload-${suffix}` },
    requestHash: `sha256:${suffix}`,
    locks
  };
}

const crashPoints: Array<{
  point: JobCrashPoint;
  replay: "none" | "queued" | "orphan" | "terminal";
}> = [
  { point: "before_job_commit", replay: "none" },
  { point: "after_job_commit", replay: "queued" },
  { point: "after_dispatch_claim", replay: "queued" },
  { point: "after_worker_lease", replay: "queued" },
  { point: "after_spawn_intent", replay: "orphan" },
  { point: "after_provider_spawn", replay: "orphan" },
  { point: "after_identity_persist", replay: "orphan" },
  { point: "after_result_commit", replay: "terminal" }
];

const durableConfig = defaultGatewayConfig();
const durablePolicy = normalizeExecutionPolicy({
  gatewayPersistenceMode: "durable",
  sideEffect: "read_only",
  memory: "disabled"
}, { provider: "codex" });

function durableRouting(input: ExecutionCreateRequest, requestHash: string): RouterPlanInput {
  return {
    requestHash,
    catalogRevision: "crash-catalog",
    policyRevision: "crash-policy",
    requestedPlanStorage: "process_local",
    candidates: [{
      provider: "codex",
      operationId: "codex.request",
      driverId: "codex.exec_review",
      availability: "available",
      maturity: "stable",
      driverMaturity: "stable",
      disposition: "exposed",
      registered: true,
      authentication: "ready",
      requestedModelEligibility: "eligible",
      inputModalities: ["text"],
      operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace", networkDomains: [], tools: [] },
      policyDescriptor: driverEnforcementMatrix["codex.exec_review"].descriptor,
      nativeFallbackControl: "verified_absent",
      actualModelVerification: true,
      uniqueCapabilityFit: 1,
      taskAffinity: 1,
      quality: 1,
      speed: 1
    }],
    policy: input.policy,
    requiredInputModalities: ["text"],
    modelPolicy: input.modelPolicy,
    preference: "balanced",
    originProvider: "codex",
    offloadPolicy: "allow_primary",
    allowedProviders: ["codex"],
    deniedProviders: [],
    experimentalOperationOptIns: []
  };
}

function canonicalJob(repository: JobRepository, suffix: string) {
  const authority = createGatewayRouterAuthority({
    routerRevision: "crash-router",
    providerOrder: durableConfig.routing.providerOrder,
    costClasses: durableConfig.routing.costClasses
  });
  const service = new ExecutionService({
    repository,
    config: durableConfig,
    ...authority,
    routing: durableRouting,
    driverBinding: () => ({
      descriptorHash: "crash-descriptor",
      discoveryRevision: "crash-discovery",
      evidenceHashes: ["crash-evidence"]
    })
  });
  return service.createJob({
    requestId: `crash-${suffix}`,
    publicOperation: "agent_run",
    responseMode: "async",
    route: { mode: "manual", provider: "codex", operationId: "codex.request" },
    arguments: { prompt: suffix, cwd: process.cwd() },
    policy: durablePolicy,
    modelPolicy: "provider_default",
    idempotencyKey: `canonical-${suffix}`
  }).job;
}

describe("durable job crash recovery", () => {
  it.each(crashPoints)("recovers $point only on the safe side of spawn_intent", async ({ point, replay }) => {
    const fixture = openFixtureStateStore();
    const crashInjector = (at: JobCrashPoint) => {
      if (at === point) throw new Error(`crash:${point}`);
    };
    try {
      const repository = new JobRepository(fixture.store, {
        crashInjector,
        dispatchLeaseMs: 100,
        workerLeaseMs: 100
      });
      const dispatcher = new JobDispatcher(repository, async () => undefined, {
        ownerId: "dispatcher-a",
        crashInjector
      });
      const worker = new JobWorker(repository, {
        ownerId: "worker-a",
        crashInjector,
        execute: async ({ recordSpawnedProcess, recordProcessCloseConfirmed }) => {
          recordSpawnedProcess({ pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-1" });
          recordProcessCloseConfirmed();
          return { ok: true, public: "done" };
        },
        interrupt: vi.fn(),
        signalProcessGroup: vi.fn()
      });

      let jobId: string | undefined;
      try {
        const job = canonicalJob(repository, `crash-${point}`);
        jobId = job.jobId;
        await dispatcher.scanOnce();
        const claimed = repository.get(job.jobId)!;
        await worker.run(job.jobId, claimed.fence);
      } catch (error) {
        expect(String(error)).toContain(`crash:${point}`);
      }

      if (replay === "none") {
        expect(repository.list()).toEqual([]);
        return;
      }
      jobId ??= repository.list()[0]?.jobId;
      expect(jobId).toBeDefined();
      fixture.setNow("2026-07-11T00:00:00.101Z");
      const reconciled = repository.reconcile(jobId!);
      if (replay === "queued") expect(reconciled).toMatchObject({ state: "queued" });
      if (replay === "orphan") expect(reconciled).toMatchObject({ state: "orphan_process_unknown", quarantined: true });
      if (replay === "terminal") expect(reconciled.state).toMatch(/succeeded|cancelled/);
    } finally {
      fixture.close();
    }
  });

  it("marks an incompatible OperationSpec without invoking a provider", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const invalid = operation();
      invalid.operationSpec = { ...invalid.operationSpec, version: 999 } as unknown as OperationSpec;
      const job = repository.create(invalid);
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      const execute = vi.fn();
      const worker = new JobWorker(repository, { ownerId: "worker-a", execute });

      await worker.run(job.jobId, claim.fence);

      expect(repository.get(job.jobId)).toMatchObject({ state: "incompatible" });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("never executes a structurally valid but unbound durable job", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation());
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      const execute = vi.fn();
      await new JobWorker(repository, { ownerId: "worker-a", execute }).run(job.jobId, claim.fence);
      expect(repository.get(job.jobId)).toMatchObject({ state: "incompatible" });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it.each([
    ["provider", (database: InstanceType<typeof DatabaseSync>, jobId: string) => {
      const row = database.prepare("SELECT operation_spec_json AS value FROM jobs WHERE job_id = ?").get(jobId) as { value: string };
      database.prepare("UPDATE jobs SET operation_spec_json = ? WHERE job_id = ?")
        .run(JSON.stringify({ ...JSON.parse(row.value), provider: "grok" }), jobId);
    }],
    ["driver", (database: InstanceType<typeof DatabaseSync>, jobId: string) => {
      const row = database.prepare("SELECT operation_spec_json AS value FROM jobs WHERE job_id = ?").get(jobId) as { value: string };
      database.prepare("UPDATE jobs SET operation_spec_json = ? WHERE job_id = ?")
        .run(JSON.stringify({ ...JSON.parse(row.value), driverId: "grok.headless" }), jobId);
    }],
    ["toolName", (database: InstanceType<typeof DatabaseSync>, jobId: string) => {
      const row = database.prepare("SELECT payload_json AS value FROM job_payloads WHERE job_id = ?").get(jobId) as { value: string };
      const envelope = JSON.parse(row.value);
      envelope.body.toolName = "grok_request";
      database.prepare("UPDATE job_payloads SET payload_json = ? WHERE job_id = ?").run(JSON.stringify(envelope), jobId);
    }],
    ["payloadId", (database: InstanceType<typeof DatabaseSync>, jobId: string) => {
      database.prepare("UPDATE job_payloads SET payload_id = 'payload-corrupt' WHERE job_id = ?").run(jobId);
    }],
    ["argumentDigest", (database: InstanceType<typeof DatabaseSync>, jobId: string) => {
      const row = database.prepare("SELECT operation_spec_json AS value FROM jobs WHERE job_id = ?").get(jobId) as { value: string };
      database.prepare("UPDATE jobs SET operation_spec_json = ? WHERE job_id = ?")
        .run(JSON.stringify({ ...JSON.parse(row.value), argumentDigest: "sha256:corrupt" }), jobId);
    }],
    ["routeDecision", (database: InstanceType<typeof DatabaseSync>, jobId: string) => {
      const row = database.prepare(`
        SELECT d.route_decision_id AS id, d.payload_json AS value
        FROM route_decisions d JOIN jobs j ON j.route_decision_id = d.route_decision_id WHERE j.job_id = ?
      `).get(jobId) as { id: string; value: string };
      const decision = JSON.parse(row.value);
      decision.revisions.policy = "policy-corrupt";
      database.prepare("UPDATE route_decisions SET payload_json = ? WHERE route_decision_id = ?")
        .run(JSON.stringify(decision), row.id);
    }]
  ] as const)("rejects a persisted %s mismatch before provider spawn", async (_field, corrupt) => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = canonicalJob(repository, `corrupt-${_field}`);
      mutateState(fixture.databasePath, database => corrupt(database, job.jobId));
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      const execute = vi.fn();

      await new JobWorker(repository, { ownerId: "worker-a", execute }).run(job.jobId, claim.fence);

      expect(repository.get(job.jobId)).toMatchObject({ state: "incompatible" });
      expect(repository.get(job.jobId)?.spawnIntentAt).toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it.each([
    ["remove", "succeeded", 1],
    ["add", "incompatible", 0],
    ["reorder", "succeeded", 1]
  ] as const)(
    "accepts only the empty fresh-session lock graph after %s tampering",
    async (tamper, expectedState, expectedCalls) => {
      const fixture = openFixtureStateStore();
      try {
        const repository = new JobRepository(fixture.store);
        const job = canonicalJob(repository, `locks-${tamper}`);
        mutateState(fixture.databasePath, database => {
          const row = database.prepare("SELECT payload_json AS value FROM job_payloads WHERE job_id = ?")
            .get(job.jobId) as { value: string };
          const envelope = JSON.parse(row.value) as { locks: Array<Record<string, unknown>> };
          if (tamper === "remove") envelope.locks.shift();
          if (tamper === "add") envelope.locks.push({ type: "cwd", key: "sha256:attacker" });
          if (tamper === "reorder") envelope.locks.reverse();
          database.prepare("UPDATE job_payloads SET payload_json = ? WHERE job_id = ?")
            .run(JSON.stringify(envelope), job.jobId);
        });
        const claim = repository.claimQueued(job.jobId, "dispatcher-lock-graph");
        const execute = vi.fn(async () => ({ ok: true }));

        await new JobWorker(repository, { ownerId: "worker-lock-graph", execute }).run(job.jobId, claim.fence);

        expect(repository.get(job.jobId)).toMatchObject({ state: expectedState });
        expect(execute).toHaveBeenCalledTimes(expectedCalls);
        expect(repository.get(job.jobId)?.spawnIntentAt).toEqual(
          expectedState === "incompatible" ? undefined : expect.any(String)
        );
      } finally {
        fixture.close();
      }
    }
  );

  it.each([
    ["provider", { type: "provider", key: "codex" }],
    ["resource", { type: "cwd", key: "sha256:shared-worker-cwd" }]
  ] as const)("requeues a pre-spawn %s lock conflict without disturbing its holder", async (_kind, lock) => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const locks = [lock];
      const holder = repository.create(operationWithLocks(`lock-holder-${_kind}`, locks));
      const holderClaim = repository.claimQueued(holder.jobId, "dispatcher-lock-holder")!;
      repository.exchangeForWorkerLease(holder.jobId, holderClaim.fence, "worker-lock-holder");
      repository.acquireLocks(holder.jobId, holderClaim.fence, "worker-lock-holder", locks);
      const holderBefore = repository.get(holder.jobId)!;
      const holderLocksBefore = repository.locksFor(holder.jobId);

      const contender = repository.create(operationWithLocks(`lock-contender-${_kind}`, locks));
      const contenderClaim = repository.claimQueued(contender.jobId, "dispatcher-lock-contender")!;
      const execute = vi.fn(async () => ({ ok: true }));
      const worker = new JobWorker(repository, {
        ownerId: "worker-lock-contender",
        registry: resolvingRegistry(locks),
        execute
      });

      await expect(worker.run(contender.jobId, contenderClaim.fence)).resolves.toMatchObject({
        state: "queued",
        fence: contenderClaim.fence + 1
      });

      const queued = repository.get(contender.jobId)!;
      expect(queued.state).toBe("queued");
      expect(queued.spawnIntentAt).toBeUndefined();
      expect(queued.leaseOwner).toBeUndefined();
      expect(queued.leaseKind).toBeUndefined();
      expect(repository.locksFor(contender.jobId)).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
      expect(repository.get(holder.jobId)).toEqual(holderBefore);
      expect(repository.locksFor(holder.jobId)).toEqual(holderLocksBefore);

      fixture.setNow("2026-07-11T00:00:20.000Z");
      expect(repository.reconcile(contender.jobId)).toMatchObject({
        state: "queued",
        fence: contenderClaim.fence + 1
      });
    } finally {
      fixture.close();
    }
  });

  it("keeps the uncontended pre-spawn path able to execute and release its lock", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const locks = [{ type: "cwd" as const, key: "sha256:uncontended-worker-cwd" }];
      const job = repository.create(operationWithLocks("uncontended-worker", locks));
      const claim = repository.claimQueued(job.jobId, "dispatcher-uncontended-worker")!;
      const execute = vi.fn(async () => ({ ok: true }));
      const worker = new JobWorker(repository, {
        ownerId: "worker-uncontended",
        registry: resolvingRegistry(locks),
        execute
      });

      await expect(worker.run(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "succeeded",
        fence: claim.fence
      });

      expect(repository.get(job.jobId)?.spawnIntentAt).toBeDefined();
      expect(repository.locksFor(job.jobId)).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it("loses ownership before spawn_intent without spawning or committing a terminal result", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = canonicalJob(repository, "lease-before-spawn");
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      const execute = vi.fn();
      const worker = new JobWorker(repository, {
        ownerId: "worker-a",
        crashInjector: point => {
          if (point === "after_worker_lease") fixture.setNow("2026-07-11T00:00:00.101Z");
        },
        execute
      });

      await expect(worker.run(job.jobId, claim.fence)).resolves.toMatchObject({ state: "queued" });
      expect(execute).not.toHaveBeenCalled();
      expect(repository.get(job.jobId)?.spawnIntentAt).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("keeps a short worker lease alive through a slow durable preflight", async () => {
    const fixture = openFixtureStateStore();
    let releasePreflight: (() => void) | undefined;
    let running: Promise<unknown> | undefined;
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = canonicalJob(repository, "slow-preflight-heartbeat");
      const claim = repository.claimQueued(job.jobId, "dispatcher-a")!;
      let preflightStarted!: () => void;
      const started = new Promise<void>(resolve => { preflightStarted = resolve; });
      const preflight = new Promise<void>(resolve => { releasePreflight = resolve; });
      const execute = vi.fn(async () => ({ ok: true }));
      const worker = new JobWorker(repository, {
        ownerId: "worker-a",
        heartbeatIntervalMs: 5,
        preflight: async () => {
          preflightStarted();
          await preflight;
        },
        execute
      });

      running = worker.run(job.jobId, claim.fence);
      await started;
      // The initial exchange expires at .100. Advance while preflight remains
      // pending and wait for its heartbeat to carry that lease past .150.
      fixture.setNow("2026-07-11T00:00:00.050Z");
      const extensionDeadline = Date.now() + 500;
      while ((repository.get(job.jobId)?.leaseExpiresAtMs ?? 0) < Date.parse("2026-07-11T00:00:00.150Z") &&
             Date.now() < extensionDeadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(repository.get(job.jobId)).toMatchObject({
        state: "running",
        fence: claim.fence,
        leaseExpiresAtMs: Date.parse("2026-07-11T00:00:00.150Z")
      });

      // This is after the original .100 expiry. Without the preflight
      // heartbeat, recovery would requeue and increment the fence here.
      fixture.setNow("2026-07-11T00:00:00.101Z");
      expect(repository.reconcile(job.jobId)).toMatchObject({ state: "running", fence: claim.fence });

      releasePreflight();
      await expect(running).resolves.toMatchObject({ state: "succeeded", fence: claim.fence });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      releasePreflight?.();
      await running?.catch(() => undefined);
      fixture.close();
    }
  });

  it("loses ownership before result commit and quarantines without committing output", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = canonicalJob(repository, "lease-before-result");
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      const worker = new JobWorker(repository, {
        ownerId: "worker-a",
        execute: async ({ recordSpawnedProcess }) => {
          recordSpawnedProcess({
            pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "linux:1"
          });
          fixture.setNow("2026-07-11T00:00:00.101Z");
          return { ok: true };
        }
      });

      await expect(worker.run(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "orphan_process_unknown",
        quarantined: true
      });
      expect(repository.get(job.jobId)).not.toMatchObject({ state: "succeeded" });
    } finally {
      fixture.close();
    }
  });

  it("keeps cancellation terminal when provider output arrives late", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, {
        crashInjector: (point: JobCrashPoint) => {
          if (point === "after_cancellation") throw new Error("crash:after_cancellation");
        }
      });
      const job = canonicalJob(repository, "late-cancellation");
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      let announceStarted!: () => void;
      let releaseLateOutput!: () => void;
      const started = new Promise<void>(resolve => { announceStarted = resolve; });
      const lateOutput = new Promise<void>(resolve => { releaseLateOutput = resolve; });
      const worker = new JobWorker(repository, {
        ownerId: "worker-a",
        execute: async ({ recordSpawnedProcess }) => {
          recordSpawnedProcess({
            pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-1"
          });
          announceStarted();
          await lateOutput;
          return { ok: true, public: "late" };
        },
        interrupt: vi.fn(async () => undefined),
        signalProcessGroup: vi.fn(async () => ({ closeConfirmed: true }))
      });
      const running = worker.run(job.jobId, claim.fence);
      await started;
      const owned = repository.get(job.jobId)!;
      await expect(worker.cancel(job.jobId, owned.fence)).rejects.toThrow("crash:after_cancellation");
      releaseLateOutput();
      await running;

      expect(repository.get(job.jobId)).toMatchObject({ state: "cancelled" });
      expect(repository.get(job.jobId)).not.toMatchObject({ state: "succeeded" });
    } finally {
      fixture.close();
    }
  });

  it("atomically resolves cancellation that lands between the worker pre-read and complete", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = canonicalJob(repository, "complete-cancel-race");
      const claim = repository.claimQueued(job.jobId, "dispatcher-complete-cancel-race");
      const originalComplete = repository.complete.bind(repository);
      vi.spyOn(repository, "complete").mockImplementation((jobId, fence, owner, result) => {
        repository.requestCancellation(jobId, fence);
        return originalComplete(jobId, fence, owner, result);
      });
      const worker = new JobWorker(repository, {
        ownerId: "worker-complete-cancel-race",
        execute: async () => ({ ok: true, public: "naturally closed" })
      });

      await expect(worker.run(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "cancelled",
        terminationConfirmed: true
      });
      expect(repository.get(job.jobId)).toMatchObject({ state: "cancelled", terminationConfirmed: true });
      fixture.setNow("2026-07-11T00:00:20.000Z");
      expect(repository.reconcile(job.jobId)).toMatchObject({ state: "cancelled" });
    } finally {
      fixture.close();
    }
  });

});
