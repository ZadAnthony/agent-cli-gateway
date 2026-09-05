import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { appendPublicJobEventInDatabase } from "../events/persistence.js";
import { JOB_STATE_ACCESS, StateStore, StateStoreError } from "../state/store.js";
import type { Lease } from "../state/leases.js";
import { validateLockRequests } from "./locks.js";
import { sessionIdentityForOperation } from "./operationBinding.js";
import {
  JobError,
  JOB_FAILURE_REASONS,
  JOB_FAILURE_STAGES,
  type BoundDurableJobRequest,
  type DurableJobRecord,
  type DurableJobRequest,
  type JobCrashInjector,
  type JobFailureReason,
  type JobFailureDiagnostic,
  type JobFailureStage,
  type JobLeaseClaim,
  type JobLockRecord,
  type JobLockRequest,
  type JobSensitivity,
  type JobState,
  type ProcessIdentity,
  type StoredExecutionEnvelope
} from "./types.js";

const TERMINAL_STATES = new Set<JobState>(["succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"]);
const TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;
const PROVIDER_SPAWN_IDENTITY_BUDGET_MS = 1_000;

export interface JobRepositoryOptions {
  dispatchLeaseMs?: number;
  workerLeaseMs?: number;
  scannerLeaseMs?: number;
  maxEventsPerJob?: number;
  crashInjector?: JobCrashInjector;
}

interface JobRow {
  job_id: string;
  state: string;
  operation_spec_json: string;
  request_hash: string;
  route_decision_id: string | null;
  fence: number;
  lease_owner: string | null;
  lease_kind: string | null;
  lease_expires_at_ms: number | null;
  dispatch_intent_at: string | null;
  spawn_intent_at: string | null;
  process_identity_json: string | null;
  terminal_result_json: string | null;
  cancellation_requested_at: string | null;
  termination_confirmed: number;
  created_at: string;
  updated_at: string;
}

interface JobPayloadRow extends JobRow {
  payload_json: string | null;
}

function parseJson(value: string | null): unknown {
  if (value === null) return undefined;
  try { return JSON.parse(value) as unknown; } catch { return undefined; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function payloadBody(payloadJson: string | null): Record<string, unknown> | undefined {
  const stored = parseJson(payloadJson);
  if (!isRecord(stored)) return undefined;
  const body = stored.version === 1 && Object.hasOwn(stored, "body") ? stored.body : stored;
  return isRecord(body) ? body : undefined;
}

function providerFor(row: JobRow): "claude" | "codex" | "grok" | "agy" | undefined {
  const spec = parseJson(row.operation_spec_json);
  const provider = isRecord(spec) ? spec.provider : undefined;
  return provider === "claude" || provider === "codex" || provider === "grok" || provider === "agy"
    ? provider
    : undefined;
}

function sessionIdentityForRow(row: JobPayloadRow): string | undefined {
  const provider = providerFor(row);
  const body = payloadBody(row.payload_json);
  const args = body?.arguments;
  if (!provider || !isRecord(args)) return undefined;
  return sessionIdentityForOperation(provider, args, body?.sessionBinding);
}

function gatewaySessionIdFromPayload(payloadJson: string | null): string | undefined {
  const binding = payloadBody(payloadJson)?.sessionBinding;
  return isRecord(binding) && typeof binding.gatewaySessionId === "string"
    ? binding.gatewaySessionId
    : undefined;
}

function gatewaySessionIdFromResult(resultJson: string | null): string | undefined {
  const result = parseJson(resultJson);
  const structured = isRecord(result) ? result.structuredContent : undefined;
  const metadata = isRecord(structured) ? structured.metadata : undefined;
  const session = isRecord(metadata) ? metadata.session : undefined;
  return isRecord(session) && typeof session.gatewaySessionId === "string"
    ? session.gatewaySessionId
    : undefined;
}

function readLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("invalid read limit");
  return Math.min(limit, 100);
}

function record(row: JobRow): DurableJobRecord {
  const state = row.state as JobState;
  return {
    jobId: row.job_id,
    state,
    operationSpec: parseJson(row.operation_spec_json),
    requestHash: row.request_hash,
    ...(row.route_decision_id ? { routeDecisionId: row.route_decision_id } : {}),
    fence: row.fence,
    ...(row.lease_owner ? { leaseOwner: row.lease_owner } : {}),
    ...(row.lease_kind === "dispatch" || row.lease_kind === "worker" ? { leaseKind: row.lease_kind } : {}),
    ...(row.lease_expires_at_ms === null ? {} : { leaseExpiresAtMs: row.lease_expires_at_ms }),
    ...(row.dispatch_intent_at ? { dispatchIntentAt: row.dispatch_intent_at } : {}),
    ...(row.spawn_intent_at ? { spawnIntentAt: row.spawn_intent_at } : {}),
    ...(row.cancellation_requested_at ? { cancellationRequestedAt: row.cancellation_requested_at } : {}),
    terminationConfirmed: row.termination_confirmed === 1,
    ...(row.process_identity_json ? { processIdentity: parseJson(row.process_identity_json) as ProcessIdentity } : {}),
    ...(row.terminal_result_json ? { result: parseJson(row.terminal_result_json) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(state === "orphan_process_unknown" && row.termination_confirmed === 0 ? { quarantined: true } : {})
  };
}

function hasUsableProcessIdentity(value: unknown): value is ProcessIdentity {
  if (!value || Array.isArray(value) || typeof value !== "object") return false;
  const identity = value as Partial<ProcessIdentity>;
  return Number.isSafeInteger(identity.pid) && identity.pid! > 1 && identity.pid! <= 2_147_483_647 &&
    Number.isSafeInteger(identity.pgid) && identity.pgid === identity.pid;
}

function processIsConfirmedAbsent(target: number): boolean {
  try {
    process.kill(target, 0);
    return false;
  } catch (error) {
    return Boolean(error && typeof error === "object" && "code" in error &&
      (error as NodeJS.ErrnoException).code === "ESRCH");
  }
}

function assertAllowedSensitivity(sensitivity: JobSensitivity): void {
  if (sensitivity === "sensitive" || sensitivity === "restricted") {
    throw new JobError("capability_gated", "capability_gated", { reason: "sensitive_execution_gated" });
  }
}

function validateDuration(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0 || value > 60_000) throw new RangeError(`invalid ${name}`);
  return value;
}

function validateEventCap(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 100_000) throw new RangeError("invalid event queue cap");
  return value;
}

export class JobRepository {
  readonly dispatchLeaseMs: number;
  readonly workerLeaseMs: number;
  readonly scannerLeaseMs: number;
  readonly maxEventsPerJob: number;
  private readonly crashInjector?: JobCrashInjector;

  constructor(readonly store: StateStore, options: JobRepositoryOptions = {}) {
    this.dispatchLeaseMs = validateDuration(options.dispatchLeaseMs ?? 5_000, "dispatch lease");
    this.workerLeaseMs = validateDuration(options.workerLeaseMs ?? 15_000, "worker lease");
    this.scannerLeaseMs = validateDuration(options.scannerLeaseMs ?? 1_000, "scanner lease");
    this.maxEventsPerJob = validateEventCap(options.maxEventsPerJob ?? 10_000);
    this.crashInjector = options.crashInjector;
  }

  create(input: DurableJobRequest): DurableJobRecord {
    assertAllowedSensitivity(input.sensitivity);
    this.crashInjector?.("before_job_commit", input.jobId);
    const job = this.store[JOB_STATE_ACCESS](({ database, transaction, nowIso }) => {
      const created = transaction.createIdempotentJob({
        ...(input.jobId ? { jobId: input.jobId } : {}),
        operationSpec: input.operationSpec,
        requestHash: input.requestHash,
        sensitivity: input.sensitivity
      });
      database.prepare(`
        INSERT INTO job_payloads(payload_id, job_id, payload_json, sensitivity, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(this.payloadId(input), created.jobId, this.payloadEnvelope(input), input.sensitivity, nowIso);
      database.prepare("UPDATE jobs SET dispatch_intent_at = ?, updated_at = ? WHERE job_id = ?")
        .run(nowIso, nowIso, created.jobId);
      this.crashInjector?.("at_job_commit", created.jobId);
      return this.getInDatabase(database, created.jobId);
    });
    this.crashInjector?.("after_job_commit", job.jobId);
    return job;
  }

  createIdempotent(input: DurableJobRequest, key: string, requestHash: string): DurableJobRecord {
    assertAllowedSensitivity(input.sensitivity);
    if (!TOKEN.test(key)) throw new JobError("idempotency_conflict", "invalid idempotency key");
    this.crashInjector?.("before_job_commit", input.jobId);
    let createdNow = false;
    const job = this.store[JOB_STATE_ACCESS](({ database, transaction, nowIso }) => {
      let created;
      try {
        created = transaction.createIdempotentJob({
          ...(input.jobId ? { jobId: input.jobId } : {}),
          operationSpec: input.operationSpec,
          requestHash,
          idempotencyKey: key,
          sensitivity: input.sensitivity
        });
      } catch (error) {
        if (error instanceof StateStoreError && error.code === "idempotency_conflict") {
          throw new JobError("idempotency_conflict", "idempotency_conflict", undefined, { cause: error });
        }
        throw error;
      }
      createdNow = created.created;
      if (created.created) {
        database.prepare(`
          INSERT INTO job_payloads(payload_id, job_id, payload_json, sensitivity, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(this.payloadId(input), created.jobId, this.payloadEnvelope(input), input.sensitivity, nowIso);
        database.prepare("UPDATE jobs SET dispatch_intent_at = ?, updated_at = ? WHERE job_id = ?")
          .run(nowIso, nowIso, created.jobId);
        this.crashInjector?.("at_job_commit", created.jobId);
      }
      return this.getInDatabase(database, created.jobId);
    });
    if (createdNow) this.crashInjector?.("after_job_commit", job.jobId);
    return job;
  }

  createBound(input: BoundDurableJobRequest): DurableJobRecord {
    assertAllowedSensitivity(input.job.sensitivity);
    this.crashInjector?.("before_job_commit", input.job.jobId);
    let createdNow = false;
    const job = this.store[JOB_STATE_ACCESS](({ database, transaction, nowIso }) => {
      let bound;
      try {
        bound = transaction.bindRouteAndCreateJob({
          routePlanStore: input.routePlanStore,
          command: input.command,
          decision: input.decision,
          job: {
            ...(input.job.jobId ? { jobId: input.job.jobId } : {}),
            operationSpec: input.job.operationSpec,
            idempotencyKey: input.job.idempotencyKey,
            sensitivity: input.job.sensitivity
          }
        });
      } catch (error) {
        if (error instanceof StateStoreError && error.code === "idempotency_conflict") {
          throw new JobError("idempotency_conflict", "idempotency_conflict", undefined, { cause: error });
        }
        throw error;
      }
      createdNow = bound.job.created;
      if (bound.job.created) {
        database.prepare(`
          INSERT INTO job_payloads(payload_id, job_id, payload_json, sensitivity, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(this.payloadId(input.job), bound.job.jobId, this.payloadEnvelope(input.job), input.job.sensitivity, nowIso);
        database.prepare("UPDATE jobs SET dispatch_intent_at = ?, updated_at = ? WHERE job_id = ?")
          .run(nowIso, nowIso, bound.job.jobId);
        this.crashInjector?.("at_job_commit", bound.job.jobId);
      }
      return this.getInDatabase(database, bound.job.jobId);
    });
    if (createdNow) this.crashInjector?.("after_job_commit", job.jobId);
    return job;
  }

  get(jobId: string): DurableJobRecord | undefined {
    return this.store[JOB_STATE_ACCESS](({ database }) => this.findInDatabase(database, jobId));
  }

  list(): DurableJobRecord[] {
    return this.store[JOB_STATE_ACCESS](({ database }) =>
      (database.prepare("SELECT * FROM jobs ORDER BY created_at, rowid").all() as unknown as JobRow[]).map(record));
  }

  /** Public listings are bounded newest-first; lifecycle callers retain list(). */
  listRecent(limit = 100): DurableJobRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("invalid read limit");
    return this.store[JOB_STATE_ACCESS](({ database }) =>
      (database.prepare(`
        SELECT * FROM jobs
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      `).all(limit) as unknown as JobRow[]).map(record));
  }

  /**
   * Return the bounded chronological ledger for one durable Gateway session.
   * Fresh sessions use the terminal projection as their origin association;
   * older rows retain their historical job-id association.
   */
  listForSession(gatewaySessionId: string, limit?: number): DurableJobRecord[] {
    if (!TOKEN.test(gatewaySessionId)) throw new JobError("job_not_found");
    const boundedLimit = readLimit(limit);
    return this.store[JOB_STATE_ACCESS](({ database }) => {
      const rows = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        ORDER BY j.created_at ASC, j.rowid ASC
      `).all() as unknown as JobPayloadRow[];
      return rows.filter(row =>
        row.job_id === gatewaySessionId ||
        gatewaySessionIdFromPayload(row.payload_json) === gatewaySessionId ||
        gatewaySessionIdFromResult(row.terminal_result_json) === gatewaySessionId
      // Keep the newest bounded window but present it in chronological order,
      // so consumers can safely select `.at(-1)` as the last session turn.
      ).slice(-boundedLimit).map(record);
    });
  }

  findIdempotent(key: string, requestHash: string): DurableJobRecord | undefined {
    if (!TOKEN.test(key) || !TOKEN.test(requestHash)) throw new JobError("idempotency_conflict");
    return this.store[JOB_STATE_ACCESS](({ database }) => {
      const row = database.prepare(
        "SELECT request_hash, job_id FROM idempotency_keys WHERE key = ?"
      ).get(key) as { request_hash: string; job_id: string } | undefined;
      if (!row) return undefined;
      if (row.request_hash !== requestHash) throw new JobError("idempotency_conflict");
      const job = this.findInDatabase(database, row.job_id);
      if (!job) throw new JobError("job_not_found");
      return job;
    });
  }

  claimQueued(jobId: string, owner: string): JobLeaseClaim | undefined {
    if (!TOKEN.test(owner)) throw new JobError("job_state_invalid", "invalid lease owner");
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      const current = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.job_id = ?
      `).get(jobId) as JobPayloadRow | undefined;
      if (!current || current.state !== "queued") return undefined;
      const sessionIdentity = sessionIdentityForRow(current);
      if (sessionIdentity && this.hasActiveSessionInDatabase(database, sessionIdentity)) return undefined;
      return this.claimQueuedRowInDatabase(database, current, owner, nowIso, nowMs);
    });
  }

  /**
   * Claim durable work immediately after accepting one request. For a bound
   * session, the requested job may be behind an older queued peer, so claim
   * that peer instead and let the terminal worker hand off the next turn.
   */
  claimForHandoff(jobId: string, owner: string): JobLeaseClaim | undefined {
    if (!TOKEN.test(owner)) throw new JobError("job_state_invalid", "invalid lease owner");
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      const target = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.job_id = ?
      `).get(jobId) as JobPayloadRow | undefined;
      if (!target || target.state !== "queued") return undefined;
      const sessionIdentity = sessionIdentityForRow(target);
      if (sessionIdentity === undefined) {
        return this.claimQueuedRowInDatabase(database, target, owner, nowIso, nowMs);
      }
      if (this.hasActiveSessionInDatabase(database, sessionIdentity)) return undefined;
      const queued = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.state = 'queued'
        ORDER BY j.created_at ASC, j.rowid ASC
      `).all() as unknown as JobPayloadRow[];
      const oldestPeer = queued.find(row => sessionIdentityForRow(row) === sessionIdentity);
      return oldestPeer
        ? this.claimQueuedRowInDatabase(database, oldestPeer, owner, nowIso, nowMs)
        : undefined;
    });
  }

  claimNextQueued(owner: string): JobLeaseClaim | undefined {
    if (!TOKEN.test(owner)) throw new JobError("job_state_invalid", "invalid lease owner");
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      const activeRows = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.state IN ('dispatching', 'running', 'waiting_for_approval', 'cancelling')
          OR (j.state = 'orphan_process_unknown' AND j.termination_confirmed = 0)
      `).all() as unknown as JobPayloadRow[];
      const activeSessions = new Set(
        activeRows.map(sessionIdentityForRow).filter((identity): identity is string => identity !== undefined)
      );
      const queuedRows = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.state = 'queued'
        ORDER BY j.created_at ASC, j.rowid ASC
      `).all() as unknown as JobPayloadRow[];
      const candidate = queuedRows.find(row => {
        const sessionIdentity = sessionIdentityForRow(row);
        return sessionIdentity === undefined || !activeSessions.has(sessionIdentity);
      });
      if (!candidate) return undefined;
      return this.claimQueuedRowInDatabase(database, candidate, owner, nowIso, nowMs);
    });
  }

  /**
   * A detached worker calls this only after it has committed a safe terminal
   * state. It advances one queued turn in the same native/Gateway session.
   */
  claimSessionSuccessor(completedJobId: string, owner: string): JobLeaseClaim | undefined {
    if (!TOKEN.test(owner)) throw new JobError("job_state_invalid", "invalid lease owner");
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      const completed = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.job_id = ?
      `).get(completedJobId) as JobPayloadRow | undefined;
      if (!completed || !TERMINAL_STATES.has(completed.state as JobState) ||
          (completed.state === "orphan_process_unknown" && completed.termination_confirmed === 0)) {
        return undefined;
      }
      const sessionIdentity = sessionIdentityForRow(completed);
      if (sessionIdentity === undefined || this.hasActiveSessionInDatabase(database, sessionIdentity)) return undefined;
      const queued = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.state = 'queued'
        ORDER BY j.created_at ASC, j.rowid ASC
      `).all() as unknown as JobPayloadRow[];
      const successor = queued.find(row => sessionIdentityForRow(row) === sessionIdentity);
      return successor
        ? this.claimQueuedRowInDatabase(database, successor, owner, nowIso, nowMs)
        : undefined;
    });
  }

  exchangeForWorkerLease(jobId: string, fence: number, owner: string): JobLeaseClaim {
    return this.mutateWithFence(jobId, fence, ({ database, nowIso, nowMs }) => {
      const changed = database.prepare(`
        UPDATE jobs SET state = 'running', lease_owner = ?, lease_kind = 'worker',
          lease_expires_at = ?, lease_expires_at_ms = ?, updated_at = ?
        WHERE job_id = ? AND fence = ? AND state = 'dispatching' AND lease_kind = 'dispatch'
          AND lease_expires_at_ms > ?
      `).run(
        owner, new Date(nowMs + this.workerLeaseMs).toISOString(), nowMs + this.workerLeaseMs,
        nowIso, jobId, fence, nowMs
      ).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
    });
  }

  heartbeat(jobId: string, fence: number, owner: string): DurableJobRecord {
    return this.mutateAsWorker(jobId, fence, owner, ({ database, nowIso, nowMs }) => {
      const candidateExpiry = nowMs + this.workerLeaseMs;
      const changed = database.prepare(`
        UPDATE jobs SET
          lease_expires_at = CASE WHEN lease_expires_at_ms >= ? THEN lease_expires_at ELSE ? END,
          lease_expires_at_ms = MAX(lease_expires_at_ms, ?), updated_at = ?
        WHERE job_id = ? AND fence = ? AND lease_kind = 'worker' AND lease_owner = ?
          AND lease_expires_at_ms > ?
      `).run(candidateExpiry, new Date(candidateExpiry).toISOString(), candidateExpiry,
        nowIso, jobId, fence, owner, nowMs).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
    });
  }

  authorizeProcessControl(jobId: string, fence: number, owner: string): boolean {
    return this.authorizeWorkerAction(jobId, fence, owner, this.workerLeaseMs, false);
  }

  authorizeProviderSpawn(jobId: string, fence: number, owner: string): boolean {
    return this.authorizeWorkerAction(
      jobId,
      fence,
      owner,
      Math.max(this.workerLeaseMs, PROVIDER_SPAWN_IDENTITY_BUDGET_MS),
      true
    );
  }

  /**
   * A detached worker process did not cross the OS spawn barrier. The exact
   * dispatch lease remains authoritative, so publish a durable failure rather
   * than leaving an accepted job in dispatching until a later scanner run.
   */
  failDispatchSpawn(jobId: string, fence: number, owner: string): DurableJobRecord {
    if (!TOKEN.test(owner)) throw new JobError("stale_fence");
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      const current = database.prepare(`
        SELECT j.*, p.payload_json
        FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.job_id = ?
      `).get(jobId) as JobPayloadRow | undefined;
      const sessionIdentity = current ? sessionIdentityForRow(current) : undefined;
      const result = JSON.stringify({
        ok: false,
        code: "spawn_failed",
        details: { stage: "provider_process", reason: "spawn_failure" }
      });
      const changed = database.prepare(`
        UPDATE jobs SET state = 'failed', terminal_result_json = ?, termination_confirmed = 1,
          lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL, lease_expires_at_ms = NULL,
          updated_at = ?
        WHERE job_id = ? AND fence = ? AND state = 'dispatching' AND lease_owner = ?
          AND lease_kind = 'dispatch' AND lease_expires_at_ms > ?
          AND spawn_intent_at IS NULL AND process_identity_json IS NULL
      `).run(result, nowIso, jobId, fence, owner, nowMs).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
      this.appendEventInDatabase(database, jobId, { type: "terminal", state: "failed", at: nowIso });
      this.releaseLocksInDatabase(database, jobId, fence);

      // A failed detached handoff cannot safely advance its native session.
      // Stop only peers still queued in this transaction; active peers retain
      // their own owner and terminal path.
      if (sessionIdentity !== undefined) {
        const queuedPeers = database.prepare(`
          SELECT j.*, p.payload_json
          FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
          WHERE j.state = 'queued'
          ORDER BY j.created_at ASC, j.rowid ASC
        `).all() as unknown as JobPayloadRow[];
        for (const peer of queuedPeers) {
          if (sessionIdentityForRow(peer) !== sessionIdentity) continue;
          const terminalized = database.prepare(`
            UPDATE jobs SET state = 'failed', terminal_result_json = ?, termination_confirmed = 1,
              lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL, lease_expires_at_ms = NULL,
              updated_at = ?
            WHERE job_id = ? AND state = 'queued' AND fence = ?
          `).run(result, nowIso, peer.job_id, peer.fence).changes;
          if (Number(terminalized) !== 1) continue;
          this.appendEventInDatabase(database, peer.job_id, { type: "terminal", state: "failed", at: nowIso });
          this.releaseLocksInDatabase(database, peer.job_id, peer.fence);
        }
      }
      return this.getInDatabase(database, jobId);
    });
  }

  private authorizeWorkerAction(
    jobId: string,
    fence: number,
    owner: string,
    renewalMs: number,
    requireRunning: boolean
  ): boolean {
    if (!TOKEN.test(owner)) return false;
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      const candidateExpiry = nowMs + renewalMs;
      const changed = database.prepare(`
        UPDATE jobs SET
          lease_expires_at = CASE WHEN lease_expires_at_ms >= ? THEN lease_expires_at ELSE ? END,
          lease_expires_at_ms = MAX(lease_expires_at_ms, ?), updated_at = ?
        WHERE job_id = ? AND fence = ? AND lease_owner = ? AND lease_kind = 'worker'
          AND lease_expires_at_ms > ? AND ${requireRunning
            ? "state = 'running' AND cancellation_requested_at IS NULL"
            : "state IN ('running', 'cancelling')"}
      `).run(candidateExpiry, new Date(candidateExpiry).toISOString(), candidateExpiry,
        nowIso, jobId, fence, owner, nowMs).changes;
      return Number(changed) === 1;
    });
  }

  recordSpawnIntent(jobId: string, fence: number, owner: string): DurableJobRecord {
    return this.mutateAsWorker(jobId, fence, owner, ({ database, nowIso }) => {
      const changed = database.prepare(`
        UPDATE jobs SET spawn_intent_at = COALESCE(spawn_intent_at, ?), updated_at = ?
        WHERE job_id = ? AND fence = ? AND state IN ('running', 'cancelling')
      `).run(nowIso, nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
    });
  }

  /** A competing session turn has not crossed a provider boundary, so retry it in queue order. */
  requeueUnspawned(jobId: string, fence: number, owner: string): DurableJobRecord {
    return this.mutateAsWorker(jobId, fence, owner, ({ database, nowIso }) => {
      const changed = database.prepare(`
        UPDATE jobs SET state = 'queued', fence = fence + 1,
          lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL, lease_expires_at_ms = NULL,
          updated_at = ?
        WHERE job_id = ? AND fence = ? AND state = 'running'
          AND spawn_intent_at IS NULL AND cancellation_requested_at IS NULL
      `).run(nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
      this.releaseLocksInDatabase(database, jobId, fence);
    });
  }

  recordProcessIdentity(jobId: string, fence: number, owner: string, identity: ProcessIdentity): DurableJobRecord {
    if (!Number.isInteger(identity.pid) || identity.pid <= 0 || !Number.isInteger(identity.pgid) || identity.pgid <= 0) {
      throw new JobError("job_state_invalid", "invalid process identity");
    }
    return this.mutateAsWorker(jobId, fence, owner, ({ database, nowIso }) => {
      const changed = database.prepare(`
        UPDATE jobs SET process_identity_json = ?, updated_at = ?
        WHERE job_id = ? AND fence = ? AND spawn_intent_at IS NOT NULL AND state IN ('running', 'cancelling')
      `).run(JSON.stringify(identity), nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
    });
  }

  acquireLocks(jobId: string, fence: number, owner: string, locks: readonly JobLockRequest[]): JobLockRecord[] {
    const validated = validateLockRequests(locks);
    return this.store[JOB_STATE_ACCESS](({ database, nowMs }) => {
      this.assertWorkerOwnership(database, jobId, fence, owner, nowMs);
      for (const lock of validated) {
        try {
          database.prepare(`
            INSERT INTO resource_locks(resource_type, resource_key, job_id, fence, quarantined)
            VALUES (?, ?, ?, ?, 0)
          `).run(lock.type, lock.key, jobId, fence);
        } catch (error) {
          if (error instanceof Error && /constraint/i.test(error.message)) {
            throw new JobError(lock.type === "provider" ? "provider_busy" : "resource_busy");
          }
          throw error;
        }
      }
      return this.locksInDatabase(database, jobId);
    });
  }

  locksFor(jobId: string): JobLockRecord[] {
    return this.store[JOB_STATE_ACCESS](({ database }) => this.locksInDatabase(database, jobId));
  }

  complete(jobId: string, fence: number, owner: string, result: unknown): DurableJobRecord {
    return this.mutateAsWorker(jobId, fence, owner, ({ database, nowIso }) => {
      const succeeded = database.prepare(`
        UPDATE jobs SET state = 'succeeded', terminal_result_json = ?, lease_owner = NULL,
          lease_kind = NULL, lease_expires_at = NULL, lease_expires_at_ms = NULL, updated_at = ?
        WHERE job_id = ? AND fence = ? AND state = 'running' AND cancellation_requested_at IS NULL
      `).run(JSON.stringify(result), nowIso, jobId, fence).changes;
      if (Number(succeeded) === 1) {
        this.appendEventInDatabase(database, jobId, { type: "terminal", state: "succeeded", at: nowIso });
        this.releaseLocksInDatabase(database, jobId, fence);
        return;
      }
      const cancelled = database.prepare(`
        UPDATE jobs SET state = 'cancelled', terminal_result_json = NULL, termination_confirmed = 1,
          lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL, lease_expires_at_ms = NULL,
          updated_at = ?
        WHERE job_id = ? AND fence = ? AND state = 'cancelling' AND cancellation_requested_at IS NOT NULL
      `).run(nowIso, jobId, fence).changes;
      if (Number(cancelled) !== 1) throw new JobError("stale_fence");
      this.appendEventInDatabase(database, jobId, { type: "terminal", state: "cancelled", at: nowIso });
      this.releaseLocksInDatabase(database, jobId, fence);
    });
  }

  fail(
    jobId: string,
    fence: number,
    owner: string,
    code: string,
    details?: Readonly<JobFailureDiagnostic>
  ): DurableJobRecord {
    const identity = details?.identity;
    const runtimeIdentityReason =
      details?.reason === "runtime_identity_unavailable" ||
      details?.reason === "runtime_identity_mismatch";
    const providerProcessReason =
      details?.reason === "spawn_failure" ||
      details?.reason === "process_close_unconfirmed" ||
      details?.reason === "zdr_upload_url_required";
    const identityContextAllowed =
      (details?.stage === "runtime_binding" && runtimeIdentityReason) ||
      (details?.stage !== undefined && identity?.mode === "compatibility");
    const identityValid = identity === undefined || (
      identityContextAllowed &&
      (identity.mode === "compatibility" || identity.mode === "strict") &&
      typeof identity.expectedVersion === "string" && identity.expectedVersion.length <= 256 &&
      /^[a-f0-9]{64}$/u.test(identity.expectedSha256) &&
      (identity.actualVersion === undefined ||
        (typeof identity.actualVersion === "string" && identity.actualVersion.length <= 256)) &&
      (identity.actualSha256 === undefined || /^[a-f0-9]{64}$/u.test(identity.actualSha256))
    );
    if (!TOKEN.test(code) ||
        (details?.stage !== undefined && !JOB_FAILURE_STAGES.includes(details.stage)) ||
        (details?.reason !== undefined && (
          !JOB_FAILURE_REASONS.includes(details.reason) ||
          (runtimeIdentityReason
            ? details.stage !== "runtime_binding"
            : providerProcessReason
              ? details.stage !== "provider_process"
              : details.stage !== "output_parse")
        )) ||
        !identityValid) {
      throw new JobError("job_state_invalid", "invalid failure diagnostic");
    }
    return this.terminal(jobId, fence, owner, "failed", {
      ok: false,
      code,
      ...(details?.stage || details?.reason || details?.identity ? {
        details: {
          ...(details.stage ? { stage: details.stage } : {}),
          ...(details.reason ? { reason: details.reason } : {}),
          ...(details.identity ? { identity: details.identity } : {})
        }
      } : {})
    });
  }

  incompatible(
    jobId: string,
    fence: number,
    owner: string,
    reason?: "legacy_binding_incomplete" | "verified_binding_unavailable" | "binding_manifest_mismatch"
  ): DurableJobRecord {
    return this.terminal(jobId, fence, owner, "incompatible", {
      ok: false,
      // Publicly, an incompatible durable job means its persisted execution
      // binding cannot be reused by this Gateway generation. Keep the worker's
      // internal operation_incompatible sentinel private to the state machine.
      code: "incompatible_job_version",
      ...(reason ? { details: { reason } } : {})
    });
  }

  requestCancellation(jobId: string, fence: number): DurableJobRecord {
    return this.mutateWithFence(jobId, fence, ({ database, nowIso }) => {
      const changed = database.prepare(`
        UPDATE jobs SET state = 'cancelling', cancellation_requested_at = COALESCE(cancellation_requested_at, ?),
          updated_at = ? WHERE job_id = ? AND fence = ? AND state IN ('dispatching', 'running', 'cancelling')
      `).run(nowIso, nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
    });
  }

  requestCancellationById(jobId: string): DurableJobRecord {
    return this.store[JOB_STATE_ACCESS](({ database, nowIso }) => {
      const current = this.getInDatabase(database, jobId);
      if (TERMINAL_STATES.has(current.state)) return current;
      if (current.state === "queued" || current.state === "dispatching") {
        const changed = database.prepare(`
          UPDATE jobs SET state = 'cancelled',
            cancellation_requested_at = COALESCE(cancellation_requested_at, ?),
            terminal_result_json = NULL, termination_confirmed = 1,
            lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL,
            lease_expires_at_ms = NULL, updated_at = ?
          WHERE job_id = ? AND state IN ('queued', 'dispatching')
        `).run(nowIso, nowIso, jobId).changes;
        if (Number(changed) !== 1) throw new JobError("job_state_invalid");
        this.appendEventInDatabase(database, jobId, { type: "terminal", state: "cancelled", at: nowIso });
        this.releaseLocksInDatabase(database, jobId, current.fence);
        return this.getInDatabase(database, jobId);
      }
      if (current.state === "running" || current.state === "cancelling") {
        const changed = database.prepare(`
          UPDATE jobs SET state = 'cancelling',
            cancellation_requested_at = COALESCE(cancellation_requested_at, ?), updated_at = ?
          WHERE job_id = ? AND state IN ('running', 'cancelling')
        `).run(nowIso, nowIso, jobId).changes;
        if (Number(changed) !== 1) throw new JobError("job_state_invalid");
        return this.getInDatabase(database, jobId);
      }
      throw new JobError("job_state_invalid");
    });
  }

  requestWorkerCancellation(
    jobId: string,
    fence: number,
    owner: string,
    cancellationBudgetMs: number = this.workerLeaseMs
  ): DurableJobRecord {
    const budgetMs = validateDuration(cancellationBudgetMs, "cancellation budget");
    return this.mutateAsWorker(jobId, fence, owner, ({ database, nowIso, nowMs }) => {
      const candidateExpiry = nowMs + budgetMs;
      const changed = database.prepare(`
        UPDATE jobs SET state = 'cancelling', cancellation_requested_at = COALESCE(cancellation_requested_at, ?),
          lease_expires_at = CASE WHEN lease_expires_at_ms >= ? THEN lease_expires_at ELSE ? END,
          lease_expires_at_ms = MAX(lease_expires_at_ms, ?), updated_at = ?
        WHERE job_id = ? AND fence = ? AND state IN ('running', 'cancelling')
      `).run(nowIso, candidateExpiry, new Date(candidateExpiry).toISOString(), candidateExpiry,
        nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
    });
  }

  markCancelled(jobId: string, fence: number, owner: string, terminationConfirmed: boolean): DurableJobRecord {
    if (!terminationConfirmed) throw new JobError("job_state_invalid", "termination_unconfirmed");
    const cancelled = this.mutateAsWorker(jobId, fence, owner, ({ database, nowIso }) => {
      const changed = database.prepare(`
        UPDATE jobs SET state = 'cancelled', terminal_result_json = NULL, termination_confirmed = ?,
          lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL, lease_expires_at_ms = NULL,
          updated_at = ? WHERE job_id = ? AND fence = ? AND state = 'cancelling'
      `).run(1, nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
      this.appendEventInDatabase(database, jobId, { type: "terminal", state: "cancelled", at: nowIso });
      this.releaseLocksInDatabase(database, jobId, fence);
    });
    this.crashInjector?.("after_cancellation", jobId);
    return cancelled;
  }

  cancel(jobId: string, fence: number): DurableJobRecord {
    return this.mutateWithFence(jobId, fence, ({ database, nowIso }) => {
      const changed = database.prepare(`
        UPDATE jobs SET state = 'cancelled', cancellation_requested_at = COALESCE(cancellation_requested_at, ?),
          terminal_result_json = NULL, termination_confirmed = 1, lease_owner = NULL, lease_kind = NULL,
          lease_expires_at = NULL, lease_expires_at_ms = NULL, updated_at = ?
        WHERE job_id = ? AND fence = ? AND state IN ('queued', 'dispatching')
      `).run(nowIso, nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
      this.appendEventInDatabase(database, jobId, { type: "terminal", state: "cancelled", at: nowIso });
      this.releaseLocksInDatabase(database, jobId, fence);
    });
  }

  quarantineUnconfirmedProcess(jobId: string, fence: number, owner: string, reason: string): DurableJobRecord {
    if (!TOKEN.test(reason)) throw new JobError("job_state_invalid", "invalid quarantine reason");
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      this.assertWorkerOwnership(database, jobId, fence, owner, nowMs);
      const changed = database.prepare(`
        UPDATE jobs SET state = 'orphan_process_unknown', fence = fence + 1,
          terminal_result_json = NULL, termination_confirmed = 0,
          lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL,
          lease_expires_at_ms = NULL, updated_at = ?
        WHERE job_id = ? AND fence = ? AND state IN ('running', 'cancelling')
          AND spawn_intent_at IS NOT NULL
      `).run(nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("job_state_invalid");
      database.prepare("UPDATE resource_locks SET quarantined = 1 WHERE job_id = ?").run(jobId);
      this.appendEventInDatabase(database, jobId, {
        type: "terminal", state: "orphan_process_unknown", reason, at: nowIso
      });
      return this.getInDatabase(database, jobId);
    });
  }

  resolveOrphanProcessExit(jobId: string, expectedFence: number): DurableJobRecord {
    return this.store[JOB_STATE_ACCESS](({ database, nowIso }) => {
      const current = this.getInDatabase(database, jobId);
      if (current.fence !== expectedFence) throw new JobError("stale_fence");
      if (current.state !== "orphan_process_unknown" || current.terminationConfirmed ||
          !hasUsableProcessIdentity(current.processIdentity)) {
        throw new JobError("job_state_invalid", "process_exit_unconfirmed");
      }

      const pidAbsent = processIsConfirmedAbsent(current.processIdentity.pid);
      const groupAbsent = processIsConfirmedAbsent(-current.processIdentity.pgid);
      if (!pidAbsent || !groupAbsent) throw new JobError("job_state_invalid", "process_exit_unconfirmed");

      const changed = database.prepare(`
        UPDATE jobs SET termination_confirmed = 1, updated_at = ?
        WHERE job_id = ? AND fence = ? AND state = 'orphan_process_unknown' AND termination_confirmed = 0
      `).run(nowIso, jobId, expectedFence).changes;
      if (Number(changed) !== 1) throw new JobError("job_state_invalid", "process_exit_unconfirmed");
      database.prepare("DELETE FROM resource_locks WHERE job_id = ? AND quarantined = 1").run(jobId);
      return this.getInDatabase(database, jobId);
    });
  }

  reconcile(jobId: string): DurableJobRecord {
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      const current = this.getInDatabase(database, jobId);
      if (TERMINAL_STATES.has(current.state) || current.state === "queued") return current;
      if (current.leaseExpiresAtMs === undefined || current.leaseExpiresAtMs > nowMs) return current;
      if (current.spawnIntentAt) {
        database.prepare(`
          UPDATE jobs SET state = 'orphan_process_unknown', fence = fence + 1,
            lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL, lease_expires_at_ms = NULL,
            updated_at = ? WHERE job_id = ? AND fence = ?
        `).run(nowIso, jobId, current.fence);
        database.prepare("UPDATE resource_locks SET quarantined = 1 WHERE job_id = ?").run(jobId);
        this.appendEventInDatabase(database, jobId, {
          type: "terminal", state: "orphan_process_unknown", reason: "worker_lease_expired", at: nowIso
        });
      } else {
        database.prepare(`
          UPDATE jobs SET state = 'queued', fence = fence + 1,
            lease_owner = NULL, lease_kind = NULL, lease_expires_at = NULL, lease_expires_at_ms = NULL,
            updated_at = ? WHERE job_id = ? AND fence = ?
        `).run(nowIso, jobId, current.fence);
        database.prepare("DELETE FROM resource_locks WHERE job_id = ? AND quarantined = 0").run(jobId);
      }
      return this.getInDatabase(database, jobId);
    });
  }

  reconcileExpired(limit = 100): DurableJobRecord[] {
    const ids = this.store[JOB_STATE_ACCESS](({ database, nowMs }) =>
      (database.prepare(`
        SELECT job_id FROM jobs WHERE lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms <= ?
        ORDER BY lease_expires_at_ms, job_id LIMIT ?
      `).all(nowMs, limit) as Array<{ job_id: string }>).map(row => row.job_id));
    const reconciled = new Map(ids.map(jobId => [jobId, this.reconcile(jobId)]));
    const orphans = this.store[JOB_STATE_ACCESS](({ database }) => database.prepare(`
      SELECT job_id, fence FROM jobs
      WHERE state = 'orphan_process_unknown' AND termination_confirmed = 0
        AND process_identity_json IS NOT NULL
    `).all() as Array<{ job_id: string; fence: number }>);
    for (const orphan of orphans) {
      try {
        reconciled.set(orphan.job_id, this.resolveOrphanProcessExit(orphan.job_id, orphan.fence));
      } catch (error) {
        // 仍存活、身份不明或其它 scanner 已收口的任务保持原状态；真实存储故障继续上报。
        if (!(error instanceof JobError) || !["job_state_invalid", "stale_fence"].includes(error.code)) throw error;
      }
    }
    return [...reconciled.values()];
  }

  acquireScannerLease(owner: string): Lease | undefined {
    return this.store.transaction(transaction => transaction.acquireLease("job-dispatch-scanner", owner, this.scannerLeaseMs));
  }

  releaseScannerLease(lease: Lease): boolean {
    return this.store.transaction(transaction => transaction.releaseLease(lease));
  }

  payload(jobId: string): unknown {
    return this.store[JOB_STATE_ACCESS](({ database }) => {
      const row = database.prepare("SELECT payload_json FROM job_payloads WHERE job_id = ?").get(jobId) as
        | { payload_json: string }
        | undefined;
      const stored = row ? parseJson(row.payload_json) : undefined;
      if (stored && !Array.isArray(stored) && typeof stored === "object" &&
          Object.hasOwn(stored, "body") && (stored as Record<string, unknown>).version === 1) {
        return (stored as Record<string, unknown>).body;
      }
      return stored;
    });
  }

  executionEnvelope(jobId: string): StoredExecutionEnvelope {
    return this.store[JOB_STATE_ACCESS](({ database }) => {
      const row = database.prepare(`
        SELECT j.route_decision_id, p.payload_id, p.payload_json, d.payload_json AS route_payload_json
        FROM jobs j
        LEFT JOIN job_payloads p ON p.job_id = j.job_id
        LEFT JOIN route_decisions d ON d.route_decision_id = j.route_decision_id
        WHERE j.job_id = ?
      `).get(jobId) as {
        route_decision_id: string | null; payload_id: string | null; payload_json: string | null;
        route_payload_json: string | null;
      } | undefined;
      if (!row || !row.payload_id || !row.payload_json) throw new JobError("operation_incompatible");
      const stored = parseJson(row.payload_json);
      const payload = stored && !Array.isArray(stored) && typeof stored === "object" &&
        (stored as Record<string, unknown>).version === 1
        ? (stored as Record<string, unknown>).body
        : undefined;
      const locks = stored && !Array.isArray(stored) && typeof stored === "object" &&
        (stored as Record<string, unknown>).version === 1
        ? (stored as Record<string, unknown>).locks
        : undefined;
      return {
        ...(row.route_decision_id ? { jobRouteDecisionId: row.route_decision_id } : {}),
        payloadId: row.payload_id,
        payload,
        locks,
        ...(row.route_payload_json ? { routeDecision: parseJson(row.route_payload_json) } : {})
      };
    });
  }

  lockRequests(jobId: string): readonly JobLockRequest[] {
    return this.store[JOB_STATE_ACCESS](({ database }) => {
      const row = database.prepare("SELECT payload_json FROM job_payloads WHERE job_id = ?").get(jobId) as
        | { payload_json: string }
        | undefined;
      const stored = row ? parseJson(row.payload_json) : undefined;
      if (!stored || Array.isArray(stored) || typeof stored !== "object") return [];
      const locks = (stored as Record<string, unknown>).locks;
      return Array.isArray(locks) ? validateLockRequests(locks as JobLockRequest[]) : [];
    });
  }

  private payloadId(input: DurableJobRequest): string {
    const value = input.operationSpec as Record<string, unknown>;
    return typeof value.payloadId === "string" && TOKEN.test(value.payloadId) ? value.payloadId : randomUUID();
  }

  private payloadEnvelope(input: DurableJobRequest): string {
    return JSON.stringify({ version: 1, body: input.payload, locks: validateLockRequests(input.locks ?? []) });
  }

  private terminal(jobId: string, fence: number, owner: string, state: "failed" | "incompatible", result: unknown): DurableJobRecord {
    return this.mutateAsWorker(jobId, fence, owner, ({ database, nowIso }) => {
      const changed = database.prepare(`
        UPDATE jobs SET state = ?, terminal_result_json = ?, lease_owner = NULL, lease_kind = NULL,
          lease_expires_at = NULL, lease_expires_at_ms = NULL, updated_at = ?
        WHERE job_id = ? AND fence = ? AND state IN ('dispatching', 'running')
      `).run(state, JSON.stringify(result), nowIso, jobId, fence).changes;
      if (Number(changed) !== 1) throw new JobError("stale_fence");
      this.appendEventInDatabase(database, jobId, { type: "terminal", state, at: nowIso });
      this.releaseLocksInDatabase(database, jobId, fence);
    });
  }

  private mutateWithFence(
    jobId: string,
    fence: number,
    mutation: (access: { database: DatabaseSync; nowIso: string; nowMs: number }) => void
  ): DurableJobRecord {
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      this.assertCurrentFence(database, jobId, fence);
      mutation({ database, nowIso, nowMs });
      return this.getInDatabase(database, jobId);
    });
  }

  private mutateAsWorker(
    jobId: string,
    fence: number,
    owner: string,
    mutation: (access: { database: DatabaseSync; nowIso: string; nowMs: number }) => void
  ): DurableJobRecord {
    return this.store[JOB_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      this.assertWorkerOwnership(database, jobId, fence, owner, nowMs);
      mutation({ database, nowIso, nowMs });
      return this.getInDatabase(database, jobId);
    });
  }

  private assertWorkerOwnership(database: DatabaseSync, jobId: string, fence: number, owner: string, nowMs: number): void {
    if (!TOKEN.test(owner)) throw new JobError("stale_fence");
    const row = database.prepare(`
      SELECT fence, lease_owner, lease_kind, lease_expires_at_ms FROM jobs WHERE job_id = ?
    `).get(jobId) as {
      fence: number; lease_owner: string | null; lease_kind: string | null; lease_expires_at_ms: number | null;
    } | undefined;
    if (!row) throw new JobError("job_not_found");
    if (row.fence !== fence || row.lease_owner !== owner || row.lease_kind !== "worker" ||
        row.lease_expires_at_ms === null || row.lease_expires_at_ms <= nowMs) throw new JobError("stale_fence");
  }

  private assertCurrentFence(database: DatabaseSync, jobId: string, fence: number): void {
    const row = database.prepare("SELECT fence FROM jobs WHERE job_id = ?").get(jobId) as { fence: number } | undefined;
    if (!row) throw new JobError("job_not_found");
    if (row.fence !== fence) throw new JobError("stale_fence");
  }

  private findInDatabase(database: DatabaseSync, jobId: string): DurableJobRecord | undefined {
    const row = database.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as unknown as JobRow | undefined;
    return row ? record(row) : undefined;
  }

  private getInDatabase(database: DatabaseSync, jobId: string): DurableJobRecord {
    const found = this.findInDatabase(database, jobId);
    if (!found) throw new JobError("job_not_found");
    return found;
  }

  private locksInDatabase(database: DatabaseSync, jobId: string): JobLockRecord[] {
    return (database.prepare(`
      SELECT resource_type, resource_key, job_id, fence, quarantined
      FROM resource_locks WHERE job_id = ? ORDER BY resource_type, resource_key
    `).all(jobId) as Array<{
      resource_type: JobLockRecord["type"]; resource_key: string; job_id: string; fence: number; quarantined: number;
    }>).map(row => ({
      type: row.resource_type,
      key: row.resource_key,
      jobId: row.job_id,
      fence: row.fence,
      quarantined: row.quarantined === 1
    }));
  }

  private claimQueuedRowInDatabase(
    database: DatabaseSync,
    candidate: JobPayloadRow,
    owner: string,
    nowIso: string,
    nowMs: number
  ): JobLeaseClaim | undefined {
    const nextFence = candidate.fence + 1;
    const changed = database.prepare(`
      UPDATE jobs SET state = 'dispatching', fence = ?, lease_owner = ?, lease_kind = 'dispatch',
        lease_expires_at = ?, lease_expires_at_ms = ?, updated_at = ?
      WHERE job_id = ? AND state = 'queued' AND fence = ?
    `).run(
      nextFence, owner, new Date(nowMs + this.dispatchLeaseMs).toISOString(), nowMs + this.dispatchLeaseMs,
      nowIso, candidate.job_id, candidate.fence
    ).changes;
    return Number(changed) === 1 ? this.getInDatabase(database, candidate.job_id) : undefined;
  }

  private hasActiveSessionInDatabase(database: DatabaseSync, sessionIdentity: string): boolean {
    const activeRows = database.prepare(`
      SELECT j.*, p.payload_json
      FROM jobs j LEFT JOIN job_payloads p ON p.job_id = j.job_id
      WHERE j.state IN ('dispatching', 'running', 'waiting_for_approval', 'cancelling')
        OR (j.state = 'orphan_process_unknown' AND j.termination_confirmed = 0)
    `).all() as unknown as JobPayloadRow[];
    return activeRows.some(row => sessionIdentityForRow(row) === sessionIdentity);
  }

  private appendEventInDatabase(database: DatabaseSync, jobId: string, event: unknown): void {
    const value = event as { type?: unknown; state?: unknown; reason?: unknown; at?: unknown };
    if (value.type !== "terminal" || typeof value.state !== "string" || typeof value.at !== "string") {
      throw new JobError("job_state_invalid", "invalid normalized job event");
    }
    appendPublicJobEventInDatabase(database, {
      jobId,
      kind: "completed",
      observedAt: value.at,
      payload: {
        state: value.state,
        ...(typeof value.reason === "string" ? { reason: value.reason } : {})
      }
    }, value.at, { maxEventsPerJob: this.maxEventsPerJob });
  }

  private releaseLocksInDatabase(database: DatabaseSync, jobId: string, fence: number): void {
    database.prepare(
      "DELETE FROM resource_locks WHERE job_id = ? AND fence = ? AND quarantined = 0"
    ).run(jobId, fence);
  }
}
