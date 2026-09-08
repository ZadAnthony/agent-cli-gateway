import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { DatabaseSync as DatabaseSyncType, StatementSync } from "node:sqlite";

import { LeaseRepository, type Lease, type LeaseTransaction } from "./leases.js";
import { CURRENT_SCHEMA_VERSION, SCHEMA_SQL } from "./schema.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const IDEMPOTENCY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ALLOWED_PRAGMAS = new Set(["journal_mode", "foreign_keys", "busy_timeout", "secure_delete"]);
const TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;
const JOB_STATES = new Set([
  "queued", "dispatching", "running", "waiting_for_approval", "cancelling",
  "succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"
]);
export type StateStoreErrorCode =
  | "nested_transaction"
  | "async_transaction"
  | "database_busy"
  | "idempotency_conflict"
  | "invalid_json"
  | "state_corrupt"
  | "schema_version_mismatch"
  | "invalid_lease_ttl"
  | "stale_lease"
  | "post_commit_failure"
  | "transaction_closed"
  | "store_closed";

export class StateStoreError extends Error {
  constructor(readonly code: StateStoreErrorCode, message: string = code, options?: ErrorOptions) {
    super(message, options);
    this.name = "StateStoreError";
  }
}

export interface StateStoreOpenOptions {
  path: string;
  busyTimeoutMs?: number;
  clock?: () => Date;
}

export interface CreateJobInput {
  jobId?: string;
  state?: string;
  operationSpec: unknown;
  requestHash: string;
  idempotencyKey?: string;
  payloadId?: string;
  payload?: unknown;
}

export interface JobRecord {
  jobId: string;
  state: string;
  requestHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface WalCheckpointResult {
  busy: number;
  logFrames: number;
  checkpointedFrames: number;
}

export interface CreateJobResult extends JobRecord {
  created: boolean;
}

export interface StateTransaction extends LeaseTransaction {
  createIdempotentJob(input: CreateJobInput): CreateJobResult;
  assertLease(lease: Lease): void;
  onCommit(hook: () => void): void;
  onRollback(hook: () => void): void;
}

/** Internal capability used only by the durable jobs subsystem. */
export const JOB_STATE_ACCESS = Symbol("agent-cli-gateway.job-state-access");
/** Internal capability used only by the persistent sessions subsystem. */
export const SESSION_STATE_ACCESS = Symbol("agent-cli-gateway.session-state-access");
/** Read-only WAL access that never reserves the SQLite writer lock. */
export const STATE_READ_ACCESS = Symbol("agent-cli-gateway.state-read-access");

export interface JobStateAccess {
  database: DatabaseSyncType;
  transaction: StateTransaction;
  nowIso: string;
  nowMs: number;
}

export interface StateReadAccess {
  database: DatabaseSyncType;
  nowIso: string;
  nowMs: number;
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type SqliteValue = string | number | bigint | null | Uint8Array;

function changes(statement: StatementSync, ...args: SqliteValue[]): number {
  return Number(statement.run(...args).changes);
}

function sqliteBusy(error: unknown): boolean {
  return error instanceof Error && /SQLITE_BUSY|database is locked/i.test(error.message);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return Boolean(value && typeof (value as { then?: unknown }).then === "function");
}

function requireToken(value: unknown, field: string): string {
  if (typeof value !== "string" || !TOKEN.test(value)) {
    throw new StateStoreError("state_corrupt", `invalid persisted ${field}`);
  }
  return value;
}

function requireInputToken(value: unknown, field: string): string {
  if (typeof value !== "string" || !TOKEN.test(value)) {
    throw new StateStoreError("invalid_json", `invalid ${field}`);
  }
  return value;
}

function toJsonValue(value: unknown, seen = new Set<object>(), path = "$"): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new StateStoreError("invalid_json", `non-finite number at ${path}`);
    return value;
  }
  if (typeof value !== "object") throw new StateStoreError("invalid_json", `non-JSON value at ${path}`);
  if (seen.has(value)) throw new StateStoreError("invalid_json", `cyclic value at ${path}`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0 ||
          Object.keys(value).some(key => !/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= value.length)) {
        throw new StateStoreError("invalid_json", `non-JSON array property at ${path}`);
      }
      const result: JsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) throw new StateStoreError("invalid_json", `sparse array at ${path}`);
        result.push(toJsonValue(value[index], seen, `${path}[${index}]`));
      }
      return result;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new StateStoreError("invalid_json", `non-plain object at ${path}`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new StateStoreError("invalid_json", `symbol key at ${path}`);
    }
    const result = Object.create(null) as Record<string, JsonValue>;
    for (const [key, item] of Object.entries(value)) result[key] = toJsonValue(item, seen, `${path}.${key}`);
    return result;
  } finally {
    seen.delete(value);
  }
}

function encodeJson(value: unknown): string {
  try {
    return JSON.stringify(toJsonValue(value));
  } catch (error) {
    if (error instanceof StateStoreError) throw error;
    throw new StateStoreError("invalid_json", "value could not be serialized", { cause: error });
  }
}

function encodeJsonObject(value: unknown, field: string): string {
  const normalized = toJsonValue(value);
  if (!normalized || Array.isArray(normalized) || typeof normalized !== "object") {
    throw new StateStoreError("invalid_json", `${field} must be an object`);
  }
  return JSON.stringify(normalized);
}

function decodeJsonObject(text: unknown, field: string): Record<string, JsonValue> {
  if (typeof text !== "string") throw new StateStoreError("state_corrupt", `invalid ${field}`);
  let value: JsonValue;
  try {
    value = toJsonValue(JSON.parse(text));
  } catch (error) {
    throw new StateStoreError("state_corrupt", `invalid ${field}`, { cause: error });
  }
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new StateStoreError("state_corrupt", `${field} must be an object`);
  }
  return value;
}

function freezeCopy<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (target: unknown): void => {
    if (!target || typeof target !== "object" || Object.isFrozen(target)) return;
    for (const nested of Object.values(target)) freeze(nested);
    Object.freeze(target);
  };
  freeze(copy);
  return copy;
}

function canonicalEpoch(value: string, field: string): number {
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) {
    throw new StateStoreError("state_corrupt", `invalid persisted ${field}`);
  }
  return epoch;
}

class StateTransactionImpl implements StateTransaction {
  readonly routeTransactionNow: string;
  readonly nowMs: number;
  private readonly commitHooks: Array<() => void> = [];
  private readonly rollbackHooks: Array<() => void> = [];
  private active = true;

  constructor(private readonly database: DatabaseSyncType, nowMs: number) {
    if (!Number.isInteger(nowMs) || !Number.isFinite(nowMs)) throw new StateStoreError("state_corrupt", "invalid store clock");
    this.nowMs = nowMs;
    this.routeTransactionNow = new Date(nowMs).toISOString();
  }

  /**
   * One job, its payload, and its idempotency key commit together. A replayed
   * key returns the original job only when the request hash still matches.
   */
  createIdempotentJob(input: CreateJobInput): CreateJobResult {
    this.assertActive();
    requireInputToken(input.requestHash, "requestHash");
    if (input.idempotencyKey) {
      requireInputToken(input.idempotencyKey, "idempotencyKey");
      const existing = this.findIdempotencyRow(input.idempotencyKey);
      if (existing) {
        if (existing.request_hash !== input.requestHash) throw new StateStoreError("idempotency_conflict");
        const job = this.getJobRecord(existing.job_id);
        if (!job) throw new StateStoreError("state_corrupt", "idempotency job missing");
        return { ...job, created: false };
      }
    }

    const jobId = input.jobId ?? randomUUID();
    requireInputToken(jobId, "jobId");
    const state = input.state ?? "queued";
    if (!JOB_STATES.has(state)) throw new StateStoreError("invalid_json", "invalid job state");
    this.database.prepare(`
      INSERT INTO jobs(job_id, state, operation_spec_json, request_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      jobId, state, encodeJsonObject(input.operationSpec, "operation spec"), input.requestHash,
      this.routeTransactionNow, this.routeTransactionNow
    );
    if (input.payload !== undefined) {
      const payloadId = input.payloadId ?? randomUUID();
      requireInputToken(payloadId, "payloadId");
      this.database.prepare(`
        INSERT INTO job_payloads(payload_id, job_id, payload_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(payloadId, jobId, encodeJson(input.payload), this.routeTransactionNow);
    }
    if (input.idempotencyKey) {
      const retainUntilMs = this.nowMs + IDEMPOTENCY_RETENTION_MS;
      if (!Number.isSafeInteger(retainUntilMs)) {
        throw new StateStoreError("state_corrupt", "invalid idempotency retention");
      }
      this.database.prepare(`
        INSERT INTO idempotency_keys(key, request_hash, job_id, created_at_ms, retain_until_ms)
        VALUES (?, ?, ?, ?, ?)
      `).run(input.idempotencyKey, input.requestHash, jobId, this.nowMs, retainUntilMs);
    }
    return {
      jobId, state, requestHash: input.requestHash,
      createdAt: this.routeTransactionNow, updatedAt: this.routeTransactionNow, created: true
    };
  }

  acquireLease(name: string, owner: string, ttlMs: number): Lease | undefined {
    this.assertActive();
    requireInputToken(name, "lease name");
    requireInputToken(owner, "lease owner");
    const expiresAtMs = this.leaseExpiry(ttlMs);
    const row = this.database.prepare("SELECT owner, fence, expires_at_ms FROM leases WHERE name = ?").get(name) as
      | { owner: string; fence: number; expires_at_ms: number | null }
      | undefined;
    if (!row) {
      this.database.prepare(`
        INSERT INTO leases(name, owner, fence, expires_at_ms, updated_at_ms) VALUES (?, ?, 1, ?, ?)
      `).run(name, owner, expiresAtMs, this.nowMs);
      return { name, owner, fence: 1, expiresAtMs };
    }
    if (!Number.isInteger(row.expires_at_ms)) throw new StateStoreError("state_corrupt", "invalid lease expiry");
    const previousExpiryMs = row.expires_at_ms as number;
    requireToken(row.owner, "lease owner");
    if (!Number.isInteger(row.fence) || row.fence < 1) throw new StateStoreError("state_corrupt", "invalid lease fence");
    if (previousExpiryMs > this.nowMs) return undefined;
    const fence = Number(row.fence) + 1;
    if (!Number.isSafeInteger(fence)) throw new StateStoreError("state_corrupt", "lease fence overflow");
    const updated = changes(this.database.prepare(`
      UPDATE leases SET owner = ?, fence = ?, expires_at_ms = ?, updated_at_ms = ?
      WHERE name = ? AND owner = ? AND fence = ? AND expires_at_ms = ? AND expires_at_ms <= ?
    `), owner, fence, expiresAtMs, this.nowMs, name, row.owner, row.fence, previousExpiryMs, this.nowMs);
    return updated === 1 ? { name, owner, fence, expiresAtMs } : undefined;
  }

  renewLease(lease: Lease, ttlMs: number): Lease | undefined {
    this.assertActive();
    const expiresAtMs = this.leaseExpiry(ttlMs);
    const updated = changes(this.database.prepare(`
      UPDATE leases SET expires_at_ms = ?, updated_at_ms = ?
      WHERE name = ? AND owner = ? AND fence = ? AND expires_at_ms = ? AND expires_at_ms > ?
    `), expiresAtMs, this.nowMs, lease.name, lease.owner, lease.fence, lease.expiresAtMs, this.nowMs);
    return updated === 1 ? { ...lease, expiresAtMs } : undefined;
  }

  releaseLease(lease: Lease): boolean {
    this.assertActive();
    return changes(this.database.prepare(`
      DELETE FROM leases WHERE name = ? AND owner = ? AND fence = ? AND expires_at_ms = ? AND expires_at_ms > ?
    `), lease.name, lease.owner, lease.fence, lease.expiresAtMs, this.nowMs) === 1;
  }

  assertLease(lease: Lease): void {
    this.assertActive();
    const row = this.database.prepare(`
      SELECT 1 FROM leases WHERE name = ? AND owner = ? AND fence = ? AND expires_at_ms = ? AND expires_at_ms > ?
    `).get(lease.name, lease.owner, lease.fence, lease.expiresAtMs, this.nowMs);
    if (!row) throw new StateStoreError("stale_lease");
  }

  onCommit(hook: () => void): void {
    this.assertActive();
    this.commitHooks.push(hook);
  }

  onRollback(hook: () => void): void {
    this.assertActive();
    this.rollbackHooks.push(hook);
  }

  finish(): void { this.active = false; }

  runCommitHooks(): void {
    for (const hook of this.commitHooks) hook();
  }

  runRollbackHooks(): void {
    for (const hook of this.rollbackHooks) hook();
  }

  private findIdempotencyRow(key: string): { request_hash: string; job_id: string } | undefined {
    const row = this.database.prepare(
      "SELECT request_hash, job_id FROM idempotency_keys WHERE key = ?"
    ).get(key) as { request_hash: string; job_id: string } | undefined;
    if (!row) return undefined;
    requireToken(row.request_hash, "idempotency requestHash");
    requireToken(row.job_id, "idempotency jobId");
    return row;
  }

  getJobRecord(jobId: string): JobRecord | undefined {
    const row = this.database.prepare(`
      SELECT job_id, state, request_hash, created_at, updated_at, operation_spec_json
      FROM jobs WHERE job_id = ?
    `).get(jobId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    decodeJsonObject(row.operation_spec_json, "operation spec");
    const state = requireToken(row.state, "job state");
    if (!JOB_STATES.has(state)) throw new StateStoreError("state_corrupt", "unknown job state");
    return freezeCopy({
      jobId: requireToken(row.job_id, "jobId"),
      state,
      requestHash: requireToken(row.request_hash, "requestHash"),
      createdAt: new Date(canonicalEpoch(requireToken(row.created_at, "job createdAt"), "job createdAt")).toISOString(),
      updatedAt: new Date(canonicalEpoch(requireToken(row.updated_at, "job updatedAt"), "job updatedAt")).toISOString()
    });
  }

  private leaseExpiry(ttlMs: number): number {
    const expiresAtMs = this.nowMs + ttlMs;
    if (!Number.isInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(expiresAtMs) ||
        expiresAtMs > 8_640_000_000_000_000) {
      throw new StateStoreError("invalid_lease_ttl");
    }
    return expiresAtMs;
  }

  private assertActive(): void {
    if (!this.active) throw new StateStoreError("transaction_closed");
  }
}

function publicTransactionFacade(transaction: StateTransactionImpl): StateTransaction {
  return Object.freeze(Object.assign(Object.create(null) as StateTransaction, {
    createIdempotentJob: (input: CreateJobInput) => transaction.createIdempotentJob(input),
    acquireLease: (name: string, owner: string, ttlMs: number) => transaction.acquireLease(name, owner, ttlMs),
    renewLease: (lease: Lease, ttlMs: number) => transaction.renewLease(lease, ttlMs),
    releaseLease: (lease: Lease) => transaction.releaseLease(lease),
    assertLease: (lease: Lease) => transaction.assertLease(lease),
    onCommit: (hook: () => void) => transaction.onCommit(hook),
    onRollback: (hook: () => void) => transaction.onRollback(hook)
  }));
}

function userVersion(database: DatabaseSyncType): number {
  const row = database.prepare("PRAGMA user_version").get() as { user_version: number };
  return Number(row.user_version);
}

export class StateStore {
  readonly leases: LeaseRepository;
  private inTransaction = false;
  private closed = false;

  private constructor(
    private readonly database: DatabaseSyncType,
    private readonly clock: () => Date,
    readonly databasePath: string
  ) {
    this.leases = new LeaseRepository(this);
  }

  /**
   * Opens the versioned state file, creating its schema on first use. A file
   * carrying another schema version belongs to a different Gateway release and
   * is refused rather than migrated.
   */
  static open(options: StateStoreOpenOptions): StateStore {
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs <= 0 || busyTimeoutMs > 60_000) {
      throw new RangeError("busyTimeoutMs must be an integer between 1 and 60000");
    }
    const databasePath = resolve(options.path);
    const parent = dirname(databasePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    const database = new DatabaseSync(databasePath);
    try {
      const clock = options.clock ?? (() => new Date());
      const now = clock();
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new StateStoreError("state_corrupt", "invalid store clock");
      chmodSync(databasePath, 0o600);
      database.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = ${busyTimeoutMs};
        PRAGMA secure_delete = ON;
        PRAGMA journal_mode = WAL;
      `);
      database.exec("BEGIN IMMEDIATE");
      try {
        const version = userVersion(database);
        if (version === 0) {
          const tables = database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number };
          if (Number(tables.n) !== 0) throw new StateStoreError("schema_version_mismatch", `${databasePath} is not a Gateway state file`);
          database.exec(SCHEMA_SQL);
          database.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
        } else if (version !== CURRENT_SCHEMA_VERSION) {
          throw new StateStoreError(
            "schema_version_mismatch",
            `${databasePath} has schema version ${version}; this Gateway expects ${CURRENT_SCHEMA_VERSION}`
          );
        }
        database.exec("COMMIT");
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch { /* keep the initialization error */ }
        throw error;
      }
      return new StateStore(database, clock, databasePath);
    } catch (error) {
      try { database.close(); } catch { /* retain the original initialization error */ }
      throw error;
    }
  }

  pragma(name: "journal_mode" | "foreign_keys" | "busy_timeout" | "secure_delete"): string | number {
    this.assertOpen();
    if (!ALLOWED_PRAGMAS.has(name)) throw new TypeError("unsupported pragma");
    const row = this.database.prepare(`PRAGMA ${name}`).get() as Record<string, string | number>;
    return Object.values(row)[0]!;
  }

  schemaVersion(): number {
    this.assertOpen();
    return userVersion(this.database);
  }

  transaction<T>(callback: (transaction: StateTransaction) => T): T {
    return this.runTransaction(transaction => callback(publicTransactionFacade(transaction)));
  }

  [JOB_STATE_ACCESS]<T>(callback: (access: JobStateAccess) => T): T {
    return this.runTransaction(transaction => callback({
      database: this.database,
      transaction: publicTransactionFacade(transaction),
      nowIso: transaction.routeTransactionNow,
      nowMs: transaction.nowMs
    }));
  }

  [SESSION_STATE_ACCESS]<T>(callback: (access: JobStateAccess) => T): T {
    return this.runTransaction(transaction => callback({
      database: this.database,
      transaction: publicTransactionFacade(transaction),
      nowIso: transaction.routeTransactionNow,
      nowMs: transaction.nowMs
    }));
  }

  [STATE_READ_ACCESS]<T>(callback: (access: StateReadAccess) => T): T {
    this.assertOpen();
    const nowMs = this.trustedNowMs();
    return callback({
      database: this.database,
      nowIso: new Date(nowMs).toISOString(),
      nowMs
    });
  }

  private runTransaction<T>(callback: (transaction: StateTransactionImpl) => T): T {
    this.assertOpen();
    if (this.inTransaction) throw new StateStoreError("nested_transaction");
    this.inTransaction = true;
    let transaction: StateTransactionImpl | undefined;
    let committed = false;
    let result!: T;
    try {
      this.database.exec("BEGIN IMMEDIATE");
      transaction = new StateTransactionImpl(this.database, this.trustedNowMs());
      result = callback(transaction);
      if (isPromiseLike(result)) throw new StateStoreError("async_transaction");
      this.database.exec("COMMIT");
      committed = true;
      transaction.finish();
    } catch (error) {
      if (!committed) {
        try { this.database.exec("ROLLBACK"); } catch { /* BEGIN may have failed */ }
        transaction?.finish();
        try { transaction?.runRollbackHooks(); } catch { /* preserve the pre-commit failure */ }
      }
      this.inTransaction = false;
      if (sqliteBusy(error)) throw new StateStoreError("database_busy", "database_busy", { cause: error });
      throw error;
    }

    try {
      transaction.runCommitHooks();
    } catch (error) {
      throw new StateStoreError("post_commit_failure", "post_commit_failure", { cause: error });
    } finally {
      this.inTransaction = false;
    }
    return result;
  }

  getJob(jobId: string): JobRecord | undefined {
    this.assertOpen();
    return this.runTransaction(transaction => transaction.getJobRecord(jobId));
  }

  checkpointTruncate(): WalCheckpointResult {
    this.assertOpen();
    if (this.inTransaction) throw new StateStoreError("nested_transaction");
    const previousBusyTimeout = this.pragma("busy_timeout");
    let row: { busy: number; log: number; checkpointed: number };
    try {
      this.database.exec("PRAGMA busy_timeout = 1");
      row = this.database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as typeof row;
    } finally {
      this.database.exec(`PRAGMA busy_timeout = ${previousBusyTimeout}`);
    }
    for (const value of [row.busy, row.log, row.checkpointed]) {
      if (!Number.isInteger(value) || value < 0) throw new StateStoreError("state_corrupt", "invalid checkpoint result");
    }
    return { busy: row.busy, logFrames: row.log, checkpointedFrames: row.checkpointed };
  }

  close(): void {
    if (this.closed) return;
    if (this.inTransaction) throw new StateStoreError("nested_transaction", "cannot close during transaction");
    let closeError: unknown;
    try {
      this.database.close();
    } catch (error) {
      closeError = error;
    }
    this.closed = true;
    if (closeError) throw closeError;
  }

  private trustedNowMs(): number {
    const now = this.clock();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()) || !Number.isInteger(now.getTime())) {
      throw new StateStoreError("state_corrupt", "invalid store clock");
    }
    return now.getTime();
  }

  private assertOpen(): void {
    if (this.closed) throw new StateStoreError("store_closed");
  }
}
