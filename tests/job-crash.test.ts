import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

import { defaultGatewayConfig } from "../src/config/schema.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { JobDispatcher } from "../src/jobs/dispatcher.js";
import { JobRepository } from "../src/jobs/repository.js";
import type { OperationSpec } from "../src/jobs/types.js";
import { JobWorker, type JobCrashPoint } from "../src/jobs/worker.js";
import { callJobTool } from "../src/tools/jobTools.js";
import { inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";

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

async function canonicalJob(repository: JobRepository, suffix: string) {
  const result = await callJobTool("job_start", {
    toolName: "codex_exec",
    arguments: { prompt: suffix },
    idempotencyKey: `canonical-${suffix}`
  }, { jobRepository: repository, config: defaultGatewayConfig() });
  if (result.content[0]?.type !== "text") throw new Error("canonical job creation failed");
  if (result.isError) {
    const failure = JSON.parse(result.content[0].text) as { message?: string };
    throw new Error(failure.message ?? "canonical job creation failed");
  }
  return repository.get(String((JSON.parse(result.content[0].text) as { jobId: string }).jobId))!;
}

async function canonicalLockedJob(repository: JobRepository, suffix: string) {
  const result = await callJobTool("job_start", {
    toolName: "claude_request",
    arguments: { prompt: suffix, workingDir: process.cwd(), sessionId: `session-${suffix}` },
    idempotencyKey: `canonical-locks-${suffix}`
  }, { jobRepository: repository, config: defaultGatewayConfig() });
  if (result.content[0]?.type !== "text" || result.isError) throw new Error("canonical locked job creation failed");
  return repository.get(String((JSON.parse(result.content[0].text) as { jobId: string }).jobId))!;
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
        const job = await canonicalJob(repository, `crash-${point}`);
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
      const job = await canonicalJob(repository, `corrupt-${_field}`);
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

  it.each(["remove", "add", "reorder"] as const)(
    "rejects persisted lock graph %s tampering before spawn_intent",
    async tamper => {
      const fixture = openFixtureStateStore();
      try {
        const repository = new JobRepository(fixture.store);
        const job = await canonicalLockedJob(repository, `locks-${tamper}`);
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

        expect(repository.get(job.jobId)).toMatchObject({ state: "incompatible" });
        expect(repository.get(job.jobId)?.spawnIntentAt).toBeUndefined();
        expect(execute).not.toHaveBeenCalled();
      } finally {
        fixture.close();
      }
    }
  );

  it("loses ownership before spawn_intent without spawning or committing a terminal result", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = await canonicalJob(repository, "lease-before-spawn");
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

  it("loses ownership before result commit and quarantines without committing output", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = await canonicalJob(repository, "lease-before-result");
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
      const job = await canonicalJob(repository, "late-cancellation");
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
      const job = await canonicalJob(repository, "complete-cancel-race");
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

  it("never interrupts or signals after its worker lease expires", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = await canonicalJob(repository, "expired-cancel-owner");
      const claim = repository.claimQueued(job.jobId, "dispatcher-expired-cancel");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-expired-cancel");
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-expired-cancel");
      repository.recordProcessIdentity(job.jobId, claim.fence, "worker-expired-cancel", {
        pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-expired"
      });
      fixture.setNow("2026-07-11T00:00:00.101Z");
      const interrupt = vi.fn(async () => undefined);
      const signalProcessGroup = vi.fn(async () => ({ closeConfirmed: true }));
      const worker = new JobWorker(repository, {
        ownerId: "worker-expired-cancel",
        execute: async () => undefined,
        interrupt,
        signalProcessGroup
      });

      await expect(worker.cancel(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "orphan_process_unknown",
        quarantined: true
      });
      expect(interrupt).not.toHaveBeenCalled();
      expect(signalProcessGroup).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("never interrupts or signals when another worker owns the live lease", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "wrong-cancel-owner");
      const claim = repository.claimQueued(job.jobId, "dispatcher-wrong-cancel");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-real-owner");
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-real-owner");
      repository.recordProcessIdentity(job.jobId, claim.fence, "worker-real-owner", {
        pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-wrong"
      });
      const interrupt = vi.fn(async () => undefined);
      const signalProcessGroup = vi.fn(async () => ({ closeConfirmed: true }));
      const worker = new JobWorker(repository, {
        ownerId: "worker-impostor",
        execute: async () => undefined,
        interrupt,
        signalProcessGroup
      });

      await expect(worker.cancel(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "running",
        leaseOwner: "worker-real-owner"
      });
      expect(interrupt).not.toHaveBeenCalled();
      expect(signalProcessGroup).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("reauthorizes direct cancellation after native interrupt and never sends TERM or KILL on lease loss", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = await canonicalJob(repository, "direct-native-lease-loss");
      const claim = repository.claimQueued(job.jobId, "dispatcher-direct-native-loss");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-direct-native-loss");
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-direct-native-loss");
      repository.recordProcessIdentity(job.jobId, claim.fence, "worker-direct-native-loss", {
        pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-direct-native-loss"
      });
      const signalProcessGroup = vi.fn();
      const worker = new JobWorker(repository, {
        ownerId: "worker-direct-native-loss",
        execute: async () => undefined,
        interrupt: async () => { fixture.setNow("2026-07-11T00:00:00.101Z"); },
        signalProcessGroup,
        interruptTimeoutMs: 10,
        cancellationGraceMs: 10
      });

      await expect(worker.cancel(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "orphan_process_unknown",
        quarantined: true
      });
      expect(signalProcessGroup).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("bounds native cancellation before completing process-group termination", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "bounded-cancel");
      const claim = repository.claimQueued(job.jobId, "dispatcher-bounded-cancel");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-bounded-cancel");
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-bounded-cancel");
      repository.recordProcessIdentity(job.jobId, claim.fence, "worker-bounded-cancel", {
        pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-bounded"
      });
      const interrupt = vi.fn(async () => await new Promise<void>(() => undefined));
      const signalProcessGroup = vi.fn(async (_identity, signal: "SIGTERM" | "SIGKILL") => ({
        closeConfirmed: signal === "SIGTERM"
      }));
      const worker = new JobWorker(repository, {
        ownerId: "worker-bounded-cancel",
        execute: async () => undefined,
        interrupt,
        signalProcessGroup,
        interruptTimeoutMs: 10,
        cancellationGraceMs: 10
      });

      const cancelled = await Promise.race([
        worker.cancel(job.jobId, claim.fence),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("cancel timeout")), 250))
      ]);

      expect(cancelled).toMatchObject({ state: "cancelled", terminationConfirmed: true });
      expect(interrupt).toHaveBeenCalledTimes(1);
      expect(signalProcessGroup).toHaveBeenCalledTimes(1);
      expect(signalProcessGroup).toHaveBeenCalledWith(expect.any(Object), "SIGTERM");
    } finally {
      fixture.close();
    }
  });

  it("uses authorized SIGINT then TERM for normal owned direct cancellation", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "direct-baseline-signals");
      const claim = repository.claimQueued(job.jobId, "dispatcher-direct-baseline");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-direct-baseline");
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-direct-baseline");
      repository.recordProcessIdentity(job.jobId, claim.fence, "worker-direct-baseline", {
        pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-direct-baseline"
      });
      const signals: string[] = [];
      const worker = new JobWorker(repository, {
        ownerId: "worker-direct-baseline",
        execute: async () => undefined,
        signalProcessGroup: async (_identity, signal) => {
          signals.push(signal);
          return { closeConfirmed: signal === "SIGTERM" };
        },
        cancellationGraceMs: 10
      });

      await expect(worker.cancel(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "cancelled",
        terminationConfirmed: true
      });
      expect(signals).toEqual(["SIGINT", "SIGTERM"]);
    } finally {
      fixture.close();
    }
  });

  it.each([
    ["sensitive", "auto"],
    ["sensitive", "durable"],
    ["restricted", "auto"],
    ["restricted", "durable"]
  ] as const)("gates %s/%s with acknowledgements before every side effect", async (sensitivity, gatewayPersistenceMode) => {
    const fixture = openFixtureStateStore();
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-task10-gate-"));
    try {
      const repository = new JobRepository(fixture.store);
      const providerRun = vi.fn();
      const result = await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "must-not-materialize" }
      }, {
        jobRepository: repository,
        artifactBaseDir,
        runner: providerRun,
        persistenceResolution: {
          driverId: "codex.exec",
          driverRevision: "driver-r1",
          fingerprint: "fingerprint-r1",
          authenticatedAccount: null,
          policy: normalizeExecutionPolicy({
            sensitivity,
            gatewayPersistenceMode,
            acknowledgeSensitiveStorage: true,
            acknowledgeProviderServiceRetention: true,
            providerLocalPersistencePolicy: "native",
            providerServiceRetentionPolicy: "accept_provider_terms"
          }, { provider: "codex" })
        }
      } as never);

      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: "text" });
      expect(JSON.parse(result.content[0]!.type === "text" ? result.content[0]!.text : "{}")).toMatchObject({
        code: "capability_gated",
        details: { reason: "sensitive_execution_gated" }
      });
      for (const table of [
        "route_plan_consumptions", "route_decisions", "jobs", "job_payloads", "job_events", "artifacts", "resource_locks"
      ]) expect(inspectStateRows(fixture.databasePath, table)).toEqual([]);
      expect(providerRun).not.toHaveBeenCalled();
      expect(await readdir(artifactBaseDir)).toEqual([]);
    } finally {
      fixture.close();
      await rm(artifactBaseDir, { recursive: true, force: true });
    }
  });
});
