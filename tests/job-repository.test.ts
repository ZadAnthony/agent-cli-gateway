import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import { JobRepository } from "../src/jobs/repository.js";
import type { OperationSpec } from "../src/jobs/types.js";
import {
  durableRouteFixture,
  inspectStateRows,
  openFixtureStateStore
} from "../src/state/testing.js";

function operation(suffix = "1", overrides: Record<string, unknown> = {}) {
  const operationSpec: OperationSpec = {
    version: 1,
    operationId: "codex.request",
    provider: "codex",
    driverId: "codex.exec",
    routeDecisionId: `decision-${suffix}`,
    contextManifestId: `context-${suffix}`,
    policyRevision: "policy-1",
    payloadId: `payload-${suffix}`,
    argumentDigest: `sha256:arguments-${suffix}`
  };
  return {
    operationSpec,
    requestHash: `sha256:request-${suffix}`,
    sensitivity: "internal",
    payload: { prompt: "payload-only secret" },
    locks: [
      { type: "provider", key: "codex" },
      { type: "cwd", key: "sha256:cwd" },
      { type: "conversation", key: `conversation-${suffix}` }
    ],
    ...overrides
  };
}

describe("JobRepository durable state machine", () => {
  it("atomically consumes an authoritative route and commits decision, payload, idempotency, and dispatch intent", () => {
    const fixture = openFixtureStateStore();
    const route = durableRouteFixture(fixture.store, "task10-create");
    try {
      const repository = new JobRepository(fixture.store);
      const request = operation("atomic", { requestHash: route.command.requestHash });
      const job = repository.createBound({
        routePlanStore: route.planStore,
        command: route.command,
        decision: {
          routeDecisionId: request.operationSpec.routeDecisionId,
          modelPolicy: "provider_default",
          requestedModel: null,
          actualModel: null,
          effort: null,
          contextTransferMode: "task_only",
          executionAccessProfile: {},
          gatewayPersistence: "durable",
          sideEffect: "read_only",
          nativeFallbackControl: "suppressed",
          maturity: "stable"
        },
        job: { ...request, idempotencyKey: "key-atomic" }
      });

      expect(job.state).toBe("queued");
      expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toHaveLength(1);
      expect(inspectStateRows(fixture.databasePath, "route_decisions")[0]).toMatchObject({
        route_decision_id: request.operationSpec.routeDecisionId
      });
      const [jobRow] = inspectStateRows(fixture.databasePath, "jobs");
      expect(jobRow).toMatchObject({ state: "queued", dispatch_intent_at: expect.any(String) });
      expect(String(jobRow.operation_spec_json)).toContain(request.operationSpec.payloadId);
      expect(String(jobRow.operation_spec_json)).not.toContain("payload-only secret");
      expect(inspectStateRows(fixture.databasePath, "job_payloads")[0]).toMatchObject({
        payload_id: request.operationSpec.payloadId
      });
      expect(JSON.stringify(inspectStateRows(fixture.databasePath, "job_payloads"))).toContain("payload-only secret");
      expect(inspectStateRows(fixture.databasePath, "idempotency_keys")[0]).toMatchObject({
        key: "key-atomic",
        job_id: job.jobId,
        route_decision_id: request.operationSpec.routeDecisionId
      });
      const backup = readFileSync(fixture.store.createSanitizedBackup(fixture.backupDirectory), "utf8");
      expect(backup).not.toContain(request.operationSpec.payloadId);
      expect(backup).not.toContain(request.operationSpec.contextManifestId);
      expect(JSON.parse(backup)).toMatchObject({
        jobs: [expect.objectContaining({ operationVersion: null, operationPayloadId: null })]
      });
      expect(backup).not.toContain("payload-only secret");
    } finally {
      fixture.close();
    }
  });

  it.each(["before_job_commit", "at_job_commit"] as const)(
    "rolls back the complete route/job graph on %s",
    point => {
      const fixture = openFixtureStateStore();
      const route = durableRouteFixture(fixture.store, `task10-${point}`);
      try {
        const request = operation(point, { requestHash: route.command.requestHash });
        const repository = new JobRepository(fixture.store, {
          crashInjector: (at: string) => { if (at === point) throw new Error(`crash:${point}`); }
        });
        expect(() => repository.createBound({
          routePlanStore: route.planStore,
          command: route.command,
          decision: {
            routeDecisionId: request.operationSpec.routeDecisionId,
            modelPolicy: "provider_default",
            requestedModel: null,
            actualModel: null,
            effort: null,
            contextTransferMode: "task_only",
            executionAccessProfile: {},
            gatewayPersistence: "durable",
            sideEffect: "read_only",
            nativeFallbackControl: "suppressed",
            maturity: "stable"
          },
          job: { ...request, idempotencyKey: `key-${point}` }
        })).toThrow(`crash:${point}`);
        for (const table of [
          "route_plan_consumptions", "route_decisions", "jobs", "job_payloads", "idempotency_keys"
        ]) expect(inspectStateRows(fixture.databasePath, table)).toEqual([]);
      } finally {
        fixture.close();
      }
    }
  );

  it.each(["sensitive", "restricted"] as const)(
    "gates %s before every durable write",
    sensitivity => {
      const fixture = openFixtureStateStore();
      try {
        const repository = new JobRepository(fixture.store);
        expect(() => repository.create(operation("gated", { sensitivity }))).toThrowError(
          expect.objectContaining({ code: "capability_gated", details: { reason: "sensitive_execution_gated" } })
        );
        for (const table of ["jobs", "job_payloads", "job_events", "artifacts", "resource_locks"]) {
          expect(inspectStateRows(fixture.databasePath, table)).toEqual([]);
        }
      } finally {
        fixture.close();
      }
    }
  );

  it("returns the original job for the same idempotency key/hash and rejects a conflict", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const first = repository.createIdempotent(operation(), "key-1", "sha256:same");
      const replay = repository.createIdempotent(operation(), "key-1", "sha256:same");

      expect(replay.jobId).toBe(first.jobId);
      expect(() => repository.createIdempotent(operation(), "key-1", "sha256:different"))
        .toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
      expect(repository.list()).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("rejects every stale-fence mutation", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 100, workerLeaseMs: 100 });
      const job = repository.create(operation());
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-a");

      for (const mutate of [
        () => repository.heartbeat(job.jobId, claim.fence - 1, "worker-a"),
        () => repository.recordSpawnIntent(job.jobId, claim.fence - 1, "worker-a"),
        () => repository.complete(job.jobId, claim.fence - 1, "worker-a", { ok: true }),
        () => repository.cancel(job.jobId, claim.fence - 1)
      ]) {
        expect(mutate).toThrowError(expect.objectContaining({ code: "stale_fence" }));
      }
    } finally {
      fixture.close();
    }
  });

  it("rejects worker mutations after lease expiry or from the wrong owner", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const wrongOwner = repository.create(operation("wrong-owner"));
      const wrongClaim = repository.claimQueued(wrongOwner.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(wrongOwner.jobId, wrongClaim.fence, "worker-a");
      expect(() => repository.recordSpawnIntent(wrongOwner.jobId, wrongClaim.fence, "worker-b"))
        .toThrowError(expect.objectContaining({ code: "stale_fence" }));

      const expired = repository.create(operation("expired-owner"));
      const expiredClaim = repository.claimQueued(expired.jobId, "dispatcher-b");
      repository.exchangeForWorkerLease(expired.jobId, expiredClaim.fence, "worker-b");
      fixture.setNow("2026-07-11T00:00:00.101Z");
      for (const mutate of [
        () => repository.recordSpawnIntent(expired.jobId, expiredClaim.fence, "worker-b"),
        () => repository.complete(expired.jobId, expiredClaim.fence, "worker-b", { ok: true }),
        () => repository.fail(expired.jobId, expiredClaim.fence, "worker-b", "provider_failed"),
        () => repository.incompatible(expired.jobId, expiredClaim.fence, "worker-b")
      ]) expect(mutate).toThrowError(expect.objectContaining({ code: "stale_fence" }));
    } finally {
      fixture.close();
    }
  });

  it("lets the control plane request running cancellation without terminalizing the worker-owned job", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation("control-cancel"));
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-a");
      expect(repository.requestCancellation(job.jobId, claim.fence)).toMatchObject({
        state: "cancelling",
        leaseOwner: "worker-a",
        leaseKind: "worker"
      });
      expect(() => repository.cancel(job.jobId, claim.fence))
        .toThrowError(expect.objectContaining({ code: "stale_fence" }));
      expect(repository.get(job.jobId)).toMatchObject({ state: "cancelling", leaseOwner: "worker-a" });
    } finally {
      fixture.close();
    }
  });

  it("atomically quarantines an unconfirmed worker process and every held lock", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const request = operation("unconfirmed-process");
      const job = repository.create(request);
      const claim = repository.claimQueued(job.jobId, "dispatcher-unconfirmed-process");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-unconfirmed-process");
      repository.acquireLocks(job.jobId, claim.fence, "worker-unconfirmed-process", request.locks);
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-unconfirmed-process");
      repository.recordProcessIdentity(job.jobId, claim.fence, "worker-unconfirmed-process", {
        pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-unconfirmed"
      });
      repository.requestWorkerCancellation(job.jobId, claim.fence, "worker-unconfirmed-process");

      expect(() => repository.quarantineUnconfirmedProcess(
        job.jobId, claim.fence, "worker-impostor", "termination_unconfirmed"
      )).toThrowError(expect.objectContaining({ code: "stale_fence" }));
      expect(() => repository.quarantineUnconfirmedProcess(
        job.jobId, claim.fence - 1, "worker-unconfirmed-process", "termination_unconfirmed"
      )).toThrowError(expect.objectContaining({ code: "stale_fence" }));

      const orphan = repository.quarantineUnconfirmedProcess(
        job.jobId, claim.fence, "worker-unconfirmed-process", "termination_unconfirmed"
      );
      expect(orphan).toMatchObject({
        state: "orphan_process_unknown",
        fence: claim.fence + 1,
        terminationConfirmed: false,
        quarantined: true
      });
      expect(orphan).not.toHaveProperty("leaseOwner");
      expect(repository.locksFor(job.jobId)).toEqual(
        expect.arrayContaining(request.locks.map(lock => expect.objectContaining({ ...lock, quarantined: true })))
      );
      expect(inspectStateRows(fixture.databasePath, "job_events").at(-1)).toMatchObject({
        job_id: job.jobId,
        event_json: expect.stringContaining("orphan_process_unknown")
      });
    } finally {
      fixture.close();
    }
  });

  it("never terminalizes cancellation when process termination is unconfirmed", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const request = operation("unconfirmed-cancel");
      const job = repository.create(request);
      const claim = repository.claimQueued(job.jobId, "dispatcher-unconfirmed-cancel");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-unconfirmed-cancel");
      repository.acquireLocks(job.jobId, claim.fence, "worker-unconfirmed-cancel", request.locks);
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-unconfirmed-cancel");
      repository.requestWorkerCancellation(job.jobId, claim.fence, "worker-unconfirmed-cancel");

      expect(() => repository.markCancelled(
        job.jobId, claim.fence, "worker-unconfirmed-cancel", false
      )).toThrowError(expect.objectContaining({ code: "job_state_invalid" }));
      expect(repository.get(job.jobId)).toMatchObject({ state: "cancelling", terminationConfirmed: false });
      expect(repository.locksFor(job.jobId)).toEqual(
        expect.arrayContaining(request.locks.map(lock => expect.objectContaining({ ...lock, quarantined: false })))
      );
    } finally {
      fixture.close();
    }
  });

  it("atomically authorizes each process-control stage and never shortens the cancellation lease", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = repository.create(operation("stage-authority"));
      const claim = repository.claimQueued(job.jobId, "dispatcher-stage-authority");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-stage-authority");
      const cancelling = repository.requestWorkerCancellation(
        job.jobId, claim.fence, "worker-stage-authority", 1_000
      );
      const extendedExpiry = cancelling.leaseExpiresAtMs!;

      fixture.setNow("2026-07-11T00:00:00.500Z");
      expect(repository.heartbeat(job.jobId, claim.fence, "worker-stage-authority").leaseExpiresAtMs)
        .toBe(extendedExpiry);
      expect(repository.authorizeProcessControl(job.jobId, claim.fence, "worker-stage-authority"))
        .toBe(true);
      expect(repository.get(job.jobId)?.leaseExpiresAtMs).toBe(extendedExpiry);
      expect(repository.authorizeProcessControl(job.jobId, claim.fence, "worker-impostor")).toBe(false);

      fixture.setNow("2026-07-11T00:00:01.001Z");
      expect(repository.authorizeProcessControl(job.jobId, claim.fence, "worker-stage-authority")).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it("never replays after spawn_intent and quarantines all held locks", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 100, workerLeaseMs: 100 });
      const job = repository.create(operation());
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-a");
      repository.acquireLocks(job.jobId, claim.fence, "worker-a", operation().locks);
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-a");
      fixture.setNow("2026-07-11T00:00:00.101Z");

      expect(repository.reconcile(job.jobId)).toMatchObject({
        state: "orphan_process_unknown",
        quarantined: true
      });
      expect(repository.locksFor(job.jobId)).toEqual(
        expect.arrayContaining(operation().locks.map(lock => expect.objectContaining({ ...lock, quarantined: true })))
      );
      expect(repository.claimQueued(job.jobId, "dispatcher-b")).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("serializes provider/cwd/conversation locks and keeps quarantine conflicts blocking", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 100, workerLeaseMs: 100 });
      const locks = operation("held").locks;
      const holders = locks.map((lock, index) => {
        const holder = repository.create(operation(`holder-${index}`));
        const claim = repository.claimQueued(holder.jobId, `dispatcher-holder-${index}`);
        repository.exchangeForWorkerLease(holder.jobId, claim.fence, `worker-holder-${index}`);
        repository.acquireLocks(holder.jobId, claim.fence, `worker-holder-${index}`, [lock]);

        const contender = repository.create(operation(`live-contender-${index}`));
        const contenderClaim = repository.claimQueued(contender.jobId, `dispatcher-live-${index}`);
        repository.exchangeForWorkerLease(contender.jobId, contenderClaim.fence, `worker-live-${index}`);
        expect(() => repository.acquireLocks(contender.jobId, contenderClaim.fence, `worker-live-${index}`, [lock]))
          .toThrowError(expect.objectContaining({ code: expect.stringMatching(/provider_busy|resource_busy/) }));
        repository.recordSpawnIntent(holder.jobId, claim.fence, `worker-holder-${index}`);
        return { holder, claim, lock };
      });

      fixture.setNow("2026-07-11T00:00:00.101Z");
      for (const [index, { holder, lock }] of holders.entries()) {
        expect(repository.reconcile(holder.jobId)).toMatchObject({ quarantined: true });
        const contender = repository.create(operation(`quarantine-contender-${index}`));
        const claim = repository.claimQueued(contender.jobId, `dispatcher-quarantine-${index}`);
        repository.exchangeForWorkerLease(contender.jobId, claim.fence, `worker-quarantine-${index}`);
        expect(() => repository.acquireLocks(contender.jobId, claim.fence, `worker-quarantine-${index}`, [lock]))
          .toThrowError(expect.objectContaining({ code: expect.stringMatching(/provider_busy|resource_busy/) }));
      }
    } finally {
      fixture.close();
    }
  });

  it("completes public/internal durable jobs without constructing or waiting for PurgeService", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation("public", { sensitivity: "public" }));
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-a");
      repository.acquireLocks(job.jobId, claim.fence, "worker-a", operation().locks);
      repository.complete(job.jobId, claim.fence, "worker-a", { ok: true, public: "done" });

      expect(repository.get(job.jobId)).toMatchObject({ state: "succeeded" });
      expect(repository.locksFor(job.jobId)).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "purge_audit")).toEqual([]);
    } finally {
      fixture.close();
    }
  });
});
