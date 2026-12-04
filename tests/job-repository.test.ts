import { describe, expect, it, vi } from "vitest";

import { JobRepository } from "../src/jobs/repository.js";
import { SessionRepository } from "../src/sessions/repository.js";
import { JOB_STATE_ACCESS } from "../src/state/store.js";
import {
  inspectStateRows,
  openFixtureStateStore
} from "../src/state/testing.js";

function operation(suffix = "1", overrides: Record<string, unknown> = {}) {
  const operationSpec = {
    version: 1,
    operationId: "codex.request",
    provider: "codex",
    driverId: "codex.exec",
    contextManifestId: `context-${suffix}`,
    payloadId: `payload-${suffix}`,
    argumentDigest: `sha256:arguments-${suffix}`
  };
  return {
    operationSpec,
    requestHash: `sha256:request-${suffix}`,
    payload: { prompt: "payload-only secret" },
    locks: [
      { type: "provider", key: "codex" },
      { type: "cwd", key: "sha256:cwd" },
      { type: "conversation", key: `conversation-${suffix}` }
    ],
    ...overrides
  };
}

function sessionPayload(gatewaySessionId: string, nativeConversationId: string) {
  return {
    toolName: "codex_exec",
    arguments: { prompt: "session turn", sessionId: nativeConversationId, cwd: process.cwd() },
    sessionBinding: {
      gatewaySessionId,
      provider: "codex",
      providerFingerprint: "fixture-descriptor",
      nativeConversationId
    }
  };
}

function orphanedJob(repository: JobRepository, suffix: string, withIdentity = true) {
  const request = operation(suffix, {
    locks: [
      { type: "provider", key: `codex-${suffix}` },
      { type: "cwd", key: `sha256:cwd-${suffix}` },
      { type: "conversation", key: `conversation-${suffix}` }
    ]
  });
  const job = repository.create(request);
  const claim = repository.claimQueued(job.jobId, `dispatcher-${suffix}`)!;
  const owner = `worker-${suffix}`;
  repository.exchangeForWorkerLease(job.jobId, claim.fence, owner);
  repository.acquireLocks(job.jobId, claim.fence, owner, request.locks);
  repository.recordSpawnIntent(job.jobId, claim.fence, owner);
  const identity = {
    pid: 43_210,
    pgid: 43_210,
    executableRealpath: "/fixture/codex",
    startIdentity: `start-${suffix}`
  };
  if (withIdentity) repository.recordProcessIdentity(job.jobId, claim.fence, owner, identity);
  const orphan = repository.quarantineUnconfirmedProcess(
    job.jobId, claim.fence, owner, "termination_unconfirmed"
  );
  return { request, job, orphan, identity };
}

function processProbeError(code: string): NodeJS.ErrnoException {
  const error = new Error(`synthetic process probe ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("JobRepository durable state machine", () => {
  it("returns chronological session history from origin metadata, bindings, and legacy ids", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const gatewaySessionId = "gateway-history-session";
      fixture.setNow("2026-07-11T00:00:01.000Z");
      const origin = repository.create(operation("history-origin", {
        payload: { toolName: "codex_exec", arguments: { prompt: "fresh", cwd: process.cwd() } },
        locks: []
      }));
      const originClaim = repository.claimQueued(origin.jobId, "dispatcher-history-origin")!;
      repository.exchangeForWorkerLease(origin.jobId, originClaim.fence, "worker-history-origin");
      repository.complete(origin.jobId, originClaim.fence, "worker-history-origin", {
        structuredContent: { metadata: { session: { gatewaySessionId } } }
      });

      fixture.setNow("2026-07-11T00:00:02.000Z");
      const continuation = repository.create(operation("history-continuation", {
        payload: sessionPayload(gatewaySessionId, "history-native"), locks: []
      }));
      fixture.setNow("2026-07-11T00:00:03.000Z");
      const legacy = repository.create(operation("history-legacy", {
        jobId: gatewaySessionId, payload: { prompt: "legacy" }, locks: []
      }));

      expect(repository.listForSession(gatewaySessionId).map(job => job.jobId)).toEqual([
        origin.jobId, continuation.jobId, legacy.jobId
      ]);
      expect(repository.listForSession(gatewaySessionId, 1).map(job => job.jobId)).toEqual([legacy.jobId]);
      expect(() => repository.listForSession(gatewaySessionId, 0)).toThrow(RangeError);
    } finally {
      fixture.close();
    }
  });

  it("lists a newest-first bounded window without changing lifecycle list ordering", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      fixture.setNow("2026-07-11T00:00:01.000Z");
      const oldest = repository.create(operation("recent-oldest", { locks: [] }));
      fixture.setNow("2026-07-11T00:00:02.000Z");
      const middle = repository.create(operation("recent-middle", { locks: [] }));
      fixture.setNow("2026-07-11T00:00:03.000Z");
      const newest = repository.create(operation("recent-newest", { locks: [] }));

      expect(repository.list().map(job => job.jobId)).toEqual([oldest.jobId, middle.jobId, newest.jobId]);
      expect(repository.listRecent(2).map(job => job.jobId)).toEqual([newest.jobId, middle.jobId]);
      expect(repository.listRecent().map(job => job.jobId)).toEqual([newest.jobId, middle.jobId, oldest.jobId]);
      expect(() => repository.listRecent(0)).toThrow(RangeError);
    } finally {
      fixture.close();
    }
  });

  it("queues same-native turns while claiming a different session concurrently", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const active = repository.create(operation("queue-active", {
        payload: sessionPayload("gateway-active", "shared-native"), locks: []
      }));
      const activeClaim = repository.claimQueued(active.jobId, "dispatcher-active")!;
      repository.exchangeForWorkerLease(active.jobId, activeClaim.fence, "worker-active");

      const sameSession = repository.create(operation("queue-same", {
        payload: sessionPayload("gateway-alias", "shared-native"), locks: []
      }));
      const independent = repository.create(operation("queue-independent", {
        payload: sessionPayload("gateway-independent", "other-native"), locks: []
      }));

      expect(repository.claimQueued(sameSession.jobId, "dispatcher-direct")).toBeUndefined();
      expect(repository.claimNextQueued("dispatcher-next")?.jobId).toBe(independent.jobId);
      expect(repository.get(sameSession.jobId)).toMatchObject({ state: "queued" });

      repository.complete(active.jobId, activeClaim.fence, "worker-active", { ok: true });
      expect(repository.claimNextQueued("dispatcher-after-active")?.jobId).toBe(sameSession.jobId);
    } finally {
      fixture.close();
    }
  });

  it("hands off the oldest queued peer for a later same-session acceptance", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      fixture.setNow("2026-07-11T00:00:01.000Z");
      const first = repository.create(operation("handoff-first", {
        payload: sessionPayload("gateway-fifo-first", "handoff-native"), locks: []
      }));
      fixture.setNow("2026-07-11T00:00:02.000Z");
      const later = repository.create(operation("handoff-later", {
        payload: sessionPayload("gateway-fifo-later", "handoff-native"), locks: []
      }));

      const firstClaim = repository.claimForHandoff(later.jobId, "dispatcher-handoff");
      expect(firstClaim).toMatchObject({ jobId: first.jobId, state: "dispatching" });
      expect(repository.get(later.jobId)).toMatchObject({ state: "queued" });
      expect(repository.claimForHandoff(later.jobId, "dispatcher-handoff-replay")).toBeUndefined();

      repository.exchangeForWorkerLease(first.jobId, firstClaim!.fence, "worker-handoff-first");
      const terminal = repository.complete(first.jobId, firstClaim!.fence, "worker-handoff-first", { ok: true });
      const successor = repository.claimSessionSuccessor(terminal.jobId, "dispatcher-handoff-successor");
      expect(successor).toMatchObject({ jobId: later.jobId, state: "dispatching" });
    } finally {
      fixture.close();
    }
  });

  it("uses insertion order when same-millisecond jobs sort opposite to their ids", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      fixture.setNow("2026-07-11T00:00:00.000Z");
      const first = repository.create(operation("same-ms-first", {
        jobId: "job-z-first",
        payload: sessionPayload("gateway-same-ms", "same-ms-native"),
        locks: []
      }));
      const next = repository.create(operation("same-ms-next", {
        jobId: "job-a-next",
        payload: sessionPayload("gateway-same-ms-next", "same-ms-native"),
        locks: []
      }));
      expect(first.jobId > next.jobId).toBe(true);

      const handoff = repository.claimForHandoff(next.jobId, "dispatcher-same-ms-handoff")!;
      expect(handoff.jobId).toBe(first.jobId);
      repository.exchangeForWorkerLease(first.jobId, handoff.fence, "worker-same-ms-first");
      const terminal = repository.complete(first.jobId, handoff.fence, "worker-same-ms-first", { ok: true });
      expect(repository.claimSessionSuccessor(terminal.jobId, "dispatcher-same-ms-successor"))
        .toMatchObject({ jobId: next.jobId });

      const queuedFirst = repository.create(operation("same-ms-queued-first", {
        jobId: "job-z-queued-first", locks: []
      }));
      const queuedNext = repository.create(operation("same-ms-queued-next", {
        jobId: "job-a-queued-next", locks: []
      }));
      expect(queuedFirst.jobId > queuedNext.jobId).toBe(true);
      expect(repository.claimNextQueued("dispatcher-same-ms-next"))
        .toMatchObject({ jobId: queuedFirst.jobId });
    } finally {
      fixture.close();
    }
  });

  it("does not advance a same-session successor after an unconfirmed orphan", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const first = repository.create(operation("handoff-orphan-first", {
        payload: sessionPayload("gateway-orphan-first", "handoff-orphan-native"), locks: []
      }));
      const later = repository.create(operation("handoff-orphan-later", {
        payload: sessionPayload("gateway-orphan-later", "handoff-orphan-native"), locks: []
      }));
      const claim = repository.claimQueued(first.jobId, "dispatcher-orphan-first")!;
      repository.exchangeForWorkerLease(first.jobId, claim.fence, "worker-orphan-first");
      repository.recordSpawnIntent(first.jobId, claim.fence, "worker-orphan-first");
      const orphan = repository.quarantineUnconfirmedProcess(
        first.jobId, claim.fence, "worker-orphan-first", "termination_unconfirmed"
      );

      expect(repository.claimSessionSuccessor(orphan.jobId, "dispatcher-orphan-successor")).toBeUndefined();
      expect(repository.get(later.jobId)).toMatchObject({ state: "queued" });
    } finally {
      fixture.close();
    }
  });

  it("terminalizes an exact dispatch-spawn failure without leaving a replayable job", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation("dispatch-spawn-failed", { locks: [] }));
      const claim = repository.claimQueued(job.jobId, "dispatcher-spawn-failed")!;

      const failed = repository.failDispatchSpawn(job.jobId, claim.fence, "dispatcher-spawn-failed");
      expect(failed).toMatchObject({
        state: "failed",
        terminationConfirmed: true,
        result: {
          ok: false,
          code: "spawn_failed",
          details: { stage: "provider_process", reason: "spawn_failure" }
        }
      });
      expect(repository.claimNextQueued("dispatcher-after-spawn-failed")).toBeUndefined();
      expect(() => repository.failDispatchSpawn(job.jobId, claim.fence, "dispatcher-spawn-failed"))
        .toThrowError(expect.objectContaining({ code: "stale_fence" }));
    } finally {
      fixture.close();
    }
  });

  it("terminalizes only queued peers in a failed detached session handoff", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      fixture.setNow("2026-07-11T00:00:01.000Z");
      const first = repository.create(operation("dispatch-failure-first", {
        payload: sessionPayload("gateway-failure-first", "dispatch-failure-native"), locks: []
      }));
      fixture.setNow("2026-07-11T00:00:02.000Z");
      const second = repository.create(operation("dispatch-failure-second", {
        payload: sessionPayload("gateway-failure-second", "dispatch-failure-native"), locks: []
      }));
      fixture.setNow("2026-07-11T00:00:03.000Z");
      const third = repository.create(operation("dispatch-failure-third", {
        payload: sessionPayload("gateway-failure-third", "dispatch-failure-native"), locks: []
      }));
      const unrelated = repository.create(operation("dispatch-failure-unrelated", {
        payload: sessionPayload("gateway-failure-unrelated", "dispatch-unrelated-native"), locks: []
      }));
      const active = repository.create(operation("dispatch-failure-active", {
        payload: sessionPayload("gateway-failure-active", "dispatch-active-native"), locks: []
      }));
      const activeClaim = repository.claimQueued(active.jobId, "dispatcher-failure-active")!;
      repository.exchangeForWorkerLease(active.jobId, activeClaim.fence, "worker-failure-active");

      const claim = repository.claimForHandoff(third.jobId, "dispatcher-failure")!;
      expect(claim.jobId).toBe(first.jobId);
      repository.failDispatchSpawn(first.jobId, claim.fence, "dispatcher-failure");

      for (const jobId of [first.jobId, second.jobId, third.jobId]) {
        expect(repository.get(jobId)).toMatchObject({
          state: "failed",
          terminationConfirmed: true,
          result: {
            ok: false,
            code: "spawn_failed",
            details: { stage: "provider_process", reason: "spawn_failure" }
          }
        });
      }
      expect(repository.get(unrelated.jobId)).toMatchObject({ state: "queued" });
      expect(repository.get(active.jobId)).toMatchObject({ state: "running", fence: activeClaim.fence });

      const fresh = repository.create(operation("dispatch-failure-fresh", {
        payload: sessionPayload("gateway-failure-fresh", "dispatch-failure-native"), locks: []
      }));
      expect(repository.claimForHandoff(fresh.jobId, "dispatcher-failure-fresh"))
        .toMatchObject({ jobId: fresh.jobId, state: "dispatching" });
    } finally {
      fixture.close();
    }
  });

  it("atomically commits payload, idempotency, and dispatch intent", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const request = operation("atomic");
      const job = repository.createBound({
        requestHash: request.requestHash,
        job: { ...request, idempotencyKey: "key-atomic" }
      });

      expect(job.state).toBe("queued");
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
        job_id: job.jobId
      });
    } finally {
      fixture.close();
    }
  });

  it.each(["before_job_commit", "at_job_commit"] as const)(
    "rolls back the complete binding graph on %s",
    point => {
      const fixture = openFixtureStateStore();
      try {
        const request = operation(point);
        const repository = new JobRepository(fixture.store, {
          crashInjector: (at: string) => { if (at === point) throw new Error(`crash:${point}`); }
        });
        expect(() => repository.createBound({
          requestHash: request.requestHash,
          job: { ...request, idempotencyKey: `key-${point}` }
        })).toThrow(`crash:${point}`);
        for (const table of ["jobs", "job_payloads", "idempotency_keys"]) {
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
    } finally {
      fixture.close();
    }
  });

  it("confirms a quarantined process exit only after both PID probes return ESRCH", () => {
    const fixture = openFixtureStateStore();
    const killSpy = vi.spyOn(process, "kill");
    try {
      const repository = new JobRepository(fixture.store);
      const { job, orphan, identity } = orphanedJob(repository, "resolve-absent");
      fixture.store[JOB_STATE_ACCESS](({ database }) => {
        database.prepare("UPDATE jobs SET terminal_result_json = ? WHERE job_id = ?").run(
          JSON.stringify({ historical: "result" }), job.jobId
        );
      });
      const jobBefore = inspectStateRows(fixture.databasePath, "jobs");
      fixture.setNow("2026-07-11T00:00:00.001Z");
      killSpy.mockImplementation((pid, signal) => {
        expect(signal).toBe(0);
        expect([identity.pid, -identity.pgid]).toContain(pid);
        throw processProbeError("ESRCH");
      });

      const resolved = repository.resolveOrphanProcessExit(job.jobId, orphan.fence);

      expect(killSpy).toHaveBeenNthCalledWith(1, identity.pid, 0);
      expect(killSpy).toHaveBeenNthCalledWith(2, -identity.pgid, 0);
      expect(killSpy).toHaveBeenCalledTimes(2);
      expect(resolved).toMatchObject({
        state: "orphan_process_unknown",
        fence: orphan.fence,
        terminationConfirmed: true,
        processIdentity: identity,
        spawnIntentAt: orphan.spawnIntentAt,
        result: { historical: "result" }
      });
      expect(resolved).not.toHaveProperty("quarantined");
      expect(repository.locksFor(job.jobId)).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([
        expect.objectContaining({
          state: jobBefore[0]!.state,
          fence: jobBefore[0]!.fence,
          spawn_intent_at: jobBefore[0]!.spawn_intent_at,
          process_identity_json: jobBefore[0]!.process_identity_json,
          terminal_result_json: jobBefore[0]!.terminal_result_json,
          termination_confirmed: 1,
          updated_at: "2026-07-11T00:00:00.001Z"
        })
      ]);

      const confirmedRows = inspectStateRows(fixture.databasePath, "jobs");
      expect(() => repository.resolveOrphanProcessExit(job.jobId, orphan.fence))
        .toThrowError(expect.objectContaining({ code: "job_state_invalid" }));
      expect(killSpy).toHaveBeenCalledTimes(2);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual(confirmedRows);
    } finally {
      killSpy.mockRestore();
      fixture.close();
    }
  });

  it.each([
    ["a live PID", "alive", "ESRCH"],
    ["a live process group", "ESRCH", "alive"],
    ["an EPERM process probe", "EPERM", "ESRCH"],
    ["an unknown process probe error", "EIO", "ESRCH"]
  ] as const)("keeps quarantine when %s prevents conclusive absence", (_label, pidResult, groupResult) => {
    const fixture = openFixtureStateStore();
    const killSpy = vi.spyOn(process, "kill");
    try {
      const repository = new JobRepository(fixture.store);
      const { job, orphan, identity } = orphanedJob(repository, `resolve-${pidResult}-${groupResult}`);
      const jobsBefore = inspectStateRows(fixture.databasePath, "jobs");
      const locksBefore = inspectStateRows(fixture.databasePath, "resource_locks");
      killSpy.mockImplementation((pid, signal) => {
        expect(signal).toBe(0);
        const result = pid === identity.pid ? pidResult : groupResult;
        if (result === "alive") return;
        throw processProbeError(result);
      });

      expect(() => repository.resolveOrphanProcessExit(job.jobId, orphan.fence))
        .toThrowError(expect.objectContaining({ code: "job_state_invalid" }));

      expect(killSpy).toHaveBeenNthCalledWith(1, identity.pid, 0);
      expect(killSpy).toHaveBeenNthCalledWith(2, -identity.pgid, 0);
      expect(killSpy).toHaveBeenCalledTimes(2);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual(jobsBefore);
      expect(inspectStateRows(fixture.databasePath, "resource_locks")).toEqual(locksBefore);
    } finally {
      killSpy.mockRestore();
      fixture.close();
    }
  });

  it("rejects stale, non-orphan, missing, and invalid identity recovery requests without probing or writing", () => {
    const fixture = openFixtureStateStore();
    const killSpy = vi.spyOn(process, "kill");
    try {
      const repository = new JobRepository(fixture.store);
      const { job: orphaned, orphan } = orphanedJob(repository, "resolve-reject");
      const noIdentity = orphanedJob(repository, "resolve-no-identity", false);
      const invalidIdentity = orphanedJob(repository, "resolve-invalid-identity", false);
      fixture.store[JOB_STATE_ACCESS](({ database }) => {
        database.prepare("UPDATE jobs SET process_identity_json = ? WHERE job_id = ?").run(
          JSON.stringify({ pid: 43_210, pgid: 43_211 }), invalidIdentity.job.jobId
        );
      });
      const queued = repository.create(operation("resolve-queued"));
      const jobsBefore = inspectStateRows(fixture.databasePath, "jobs");
      const locksBefore = inspectStateRows(fixture.databasePath, "resource_locks");
      killSpy.mockImplementation(() => { throw new Error("process probe must not run"); });

      expect(() => repository.resolveOrphanProcessExit(orphaned.jobId, orphan.fence + 1))
        .toThrowError(expect.objectContaining({ code: "stale_fence" }));
      expect(() => repository.resolveOrphanProcessExit(queued.jobId, queued.fence))
        .toThrowError(expect.objectContaining({ code: "job_state_invalid" }));
      expect(() => repository.resolveOrphanProcessExit(noIdentity.job.jobId, noIdentity.orphan.fence))
        .toThrowError(expect.objectContaining({ code: "job_state_invalid" }));
      expect(() => repository.resolveOrphanProcessExit(invalidIdentity.job.jobId, invalidIdentity.orphan.fence))
        .toThrowError(expect.objectContaining({ code: "job_state_invalid" }));

      expect(killSpy).not.toHaveBeenCalled();
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual(jobsBefore);
      expect(inspectStateRows(fixture.databasePath, "resource_locks")).toEqual(locksBefore);
    } finally {
      killSpy.mockRestore();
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

  it("completes durable jobs and releases their locks", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation("public"));
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-a");
      repository.acquireLocks(job.jobId, claim.fence, "worker-a", operation().locks);
      repository.complete(job.jobId, claim.fence, "worker-a", { ok: true, public: "done" });

      expect(repository.get(job.jobId)).toMatchObject({ state: "succeeded" });
      expect(repository.locksFor(job.jobId)).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("prunes only old terminal jobs beyond maxKeep and maxAgeMs while protecting sessions, idempotency, and orphans", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const sessions = new SessionRepository(fixture.store);

      expect(repository.pruneTerminalJobs()).toBe(0);
      expect(() => repository.pruneTerminalJobs({ maxKeep: -1 })).toThrow(RangeError);
      expect(() => repository.pruneTerminalJobs({ maxAgeMs: -1 })).toThrow(RangeError);

      fixture.setNow("2026-01-01T00:00:00.000Z");

      // 1) Active session jobs (via metadata and via payload) must never be pruned.
      const activeSession = sessions.create({
        gatewaySessionId: "session-active-keep",
        provider: "codex",
        driverId: "codex.exec_review",
        nativeConversationId: "native-active",
        nativeIdentityVerified: true,
        workspaceIdentity: "sha256:workspace",
        modelPolicy: "provider_default",
        requestedModel: null,
        actualModel: null,
        effort: null,
        access: "workspace_write",
        providerFingerprint: "fp-1",
        origin: "gateway_created"
      });
      const activeOriginJob = repository.create(operation("active-origin", { locks: [] }));
      const activeOriginClaim = repository.claimQueued(activeOriginJob.jobId, "dispatcher-ao")!;
      repository.exchangeForWorkerLease(activeOriginJob.jobId, activeOriginClaim.fence, "worker-ao");
      repository.complete(activeOriginJob.jobId, activeOriginClaim.fence, "worker-ao", {
        structuredContent: { metadata: { session: { gatewaySessionId: activeSession.gatewaySessionId } } }
      });

      const activeTurnJob = repository.create(operation("active-turn", {
        payload: sessionPayload(activeSession.gatewaySessionId, "native-active"),
        locks: []
      }));
      const activeTurnClaim = repository.claimQueued(activeTurnJob.jobId, "dispatcher-at")!;
      repository.exchangeForWorkerLease(activeTurnJob.jobId, activeTurnClaim.fence, "worker-at");
      repository.complete(activeTurnJob.jobId, activeTurnClaim.fence, "worker-at", { ok: true });

      // 2) Closed session job CAN be pruned once old and beyond maxKeep.
      const closedSession = sessions.create({
        gatewaySessionId: "session-closed-prune",
        provider: "codex",
        driverId: "codex.exec_review",
        nativeConversationId: "native-closed",
        nativeIdentityVerified: true,
        workspaceIdentity: "sha256:workspace",
        modelPolicy: "provider_default",
        requestedModel: null,
        actualModel: null,
        effort: null,
        access: "workspace_write",
        providerFingerprint: "fp-1",
        origin: "gateway_created"
      });
      sessions.close(closedSession.gatewaySessionId);
      const closedTurnJob = repository.create(operation("closed-turn", {
        payload: sessionPayload(closedSession.gatewaySessionId, "native-closed"),
        locks: []
      }));
      const closedTurnClaim = repository.claimQueued(closedTurnJob.jobId, "dispatcher-ct")!;
      repository.exchangeForWorkerLease(closedTurnJob.jobId, closedTurnClaim.fence, "worker-ct");
      repository.complete(closedTurnJob.jobId, closedTurnClaim.fence, "worker-ct", { ok: true });

      // 3) Old job with expired idempotency key (created at 2026-01-01; key expires after 30 days).
      const oldExpiredIdemJob = repository.createIdempotent(
        operation("old-expired-idem", { locks: [] }),
        "idem-expired",
        "sha256:request-old-expired-idem"
      );
      const oldExpiredClaim = repository.claimQueued(oldExpiredIdemJob.jobId, "dispatcher-oe")!;
      repository.exchangeForWorkerLease(oldExpiredIdemJob.jobId, oldExpiredClaim.fence, "worker-oe");
      repository.complete(oldExpiredIdemJob.jobId, oldExpiredClaim.fence, "worker-oe", { ok: true });

      // 4) Unconfirmed orphan must never be pruned.
      const { orphan: unconfirmedOrphan } = orphanedJob(repository, "unconfirmed-prune");

      // 5) Queued (non-terminal) job must never be pruned.
      const queuedJob = repository.create(operation("queued-keep", { locks: [] }));

      // Advance 20 days: create an old job with unexpired idempotency key (expires at day 50).
      fixture.setNow("2026-01-21T00:00:00.000Z");
      const unexpiredIdemJob = repository.createIdempotent(
        operation("unexpired-idem", { locks: [] }),
        "idem-unexpired",
        "sha256:request-unexpired-idem"
      );
      const unexpiredClaim = repository.claimQueued(unexpiredIdemJob.jobId, "dispatcher-ui")!;
      repository.exchangeForWorkerLease(unexpiredIdemJob.jobId, unexpiredClaim.fence, "worker-ui");
      repository.complete(unexpiredIdemJob.jobId, unexpiredClaim.fence, "worker-ui", { ok: true });

      // Advance to day 45 (2026-02-15):
      // - activeOriginJob, activeTurnJob, closedTurnJob, oldExpiredIdemJob are 45 days old (> 30 days)
      // - unexpiredIdemJob is 25 days old (idempotency retain_until_ms = day 50 > day 45)
      // - Add 2 fresh terminal jobs (younger than 30 days) so newest maxKeep=2 preserves them.
      fixture.setNow("2026-02-15T00:00:00.000Z");
      const fresh1 = repository.create(operation("fresh-1", { locks: [] }));
      const fresh1Claim = repository.claimQueued(fresh1.jobId, "dispatcher-f1")!;
      repository.exchangeForWorkerLease(fresh1.jobId, fresh1Claim.fence, "worker-f1");
      repository.complete(fresh1.jobId, fresh1Claim.fence, "worker-f1", { ok: true });

      const fresh2 = repository.create(operation("fresh-2", { locks: [] }));
      const fresh2Claim = repository.claimQueued(fresh2.jobId, "dispatcher-f2")!;
      repository.exchangeForWorkerLease(fresh2.jobId, fresh2Claim.fence, "worker-f2");
      repository.complete(fresh2.jobId, fresh2Claim.fence, "worker-f2", { ok: true });

      const deleted = repository.pruneTerminalJobs({ maxKeep: 2, maxAgeMs: 30 * 24 * 3600 * 1000 });
      expect(deleted).toBe(2); // closedTurnJob + oldExpiredIdemJob

      expect(repository.get(closedTurnJob.jobId)).toBeUndefined();
      expect(repository.get(oldExpiredIdemJob.jobId)).toBeUndefined();
      expect(inspectStateRows(fixture.databasePath, "idempotency_keys")).toEqual([
        expect.objectContaining({ key: "idem-unexpired", job_id: unexpiredIdemJob.jobId })
      ]);

      for (const retained of [
        activeOriginJob.jobId,
        activeTurnJob.jobId,
        unconfirmedOrphan.jobId,
        queuedJob.jobId,
        unexpiredIdemJob.jobId,
        fresh1.jobId,
        fresh2.jobId
      ]) {
        expect(repository.get(retained)).toBeDefined();
      }
    } finally {
      fixture.close();
    }
  });
});
