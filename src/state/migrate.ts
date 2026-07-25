import type { DatabaseSync } from "node:sqlite";

import { RouteDecisionSchema, RoutePlanSchema } from "../contracts/index.js";
import { isCompatibleOperationSpec } from "../jobs/operationRegistry.js";
import { routeBindingHash, type StoredRoutePlan } from "../routing/planStore.js";
import { migration001 } from "./migrations/001-v1.js";
import { migration002 } from "./migrations/002-harden-state.js";
import { migration003 } from "./migrations/003-close-binding-gaps.js";
import { migration004 } from "./migrations/004-plan-provenance.js";
import { migration005 } from "./migrations/005-durable-jobs.js";
import { migration006 } from "./migrations/006-sessions-events.js";
import { migration007 } from "./migrations/007-session-projections-event-receipts.js";
import { migration008 } from "./migrations/008-job-event-queue-cap.js";
import { migration009 } from "./migrations/009-policy-denial-observability.js";
import { CURRENT_SCHEMA_VERSION } from "./schema.js";

const IDEMPOTENCY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type MigrationErrorCode =
  | "schema_too_new"
  | "schema_unknown"
  | "migration_active_workers"
  | "migration_purge_incomplete"
  | "migration_busy"
  | "migration_cleanup_failed"
  | "legacy_binding_ambiguous"
  | "migration_failed";

export class MigrationError extends Error {
  constructor(readonly code: MigrationErrorCode, message: string = code, options?: ErrorOptions) {
    super(message, options);
    this.name = "MigrationError";
  }
}

const migrations = [
  migration001, migration002, migration003, migration004, migration005, migration006, migration007, migration008,
  migration009
] as const;
const APPLICATION_TABLES = [
  "route_plans", "route_plan_consumptions", "route_decisions", "jobs", "job_payloads",
  "idempotency_keys", "job_events", "job_event_receipts", "resource_locks", "sessions", "artifacts",
  "purge_audit", "leases", "policy_denial_daily"
] as const;

export interface MigrationOptions<TBackup = unknown> {
  beforeApply?: (currentVersion: number) => TBackup;
  afterApply?: (backup: TBackup) => void;
  validateState?: (version: number) => void;
}

interface LegacyBinding {
  routePlanId: string;
  routeDecisionId: string;
  jobId: string;
  idempotencyKey?: string;
  candidateId: string;
  bindingHash: string;
  requestHash: string;
  claimType: "durable" | "process_local";
  consumedAtMs: number;
  expiresAtMs: number;
  createdAtMs: number;
}

interface LegacyIdempotencyRetention {
  key: string;
  createdAtMs: number;
}

function tableExists(database: DatabaseSync, table: string): boolean {
  return Boolean(database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(table));
}

function columns(database: DatabaseSync, table: string): Set<string> {
  if (!tableExists(database, table)) return new Set();
  return new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name));
}

export function schemaVersion(database: DatabaseSync): number {
  if (!tableExists(database, "schema_migrations")) return 0;
  const row = database.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get() as
    | { version: number }
    | undefined;
  return Number(row?.version ?? 0);
}

function validateMigrationHistory(database: DatabaseSync): number {
  if (!tableExists(database, "schema_migrations")) {
    if (APPLICATION_TABLES.some(table => tableExists(database, table))) throw new MigrationError("schema_unknown");
    return 0;
  }
  const applied = (database.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>)
    .map(row => Number(row.version));
  const current = applied.at(-1) ?? 0;
  if (current > CURRENT_SCHEMA_VERSION) throw new MigrationError("schema_too_new");
  const known = new Set<number>(migrations.map(migration => migration.version));
  if (applied.some(version => !known.has(version))) throw new MigrationError("schema_unknown");
  const expected = migrations.filter(migration => migration.version <= current).map(migration => migration.version);
  if (applied.length !== expected.length || applied.some((version, index) => version !== expected[index])) {
    throw new MigrationError("schema_unknown");
  }
  return current;
}

function refuseActiveWorkers(database: DatabaseSync, nowMs: number, nowIso: string): void {
  const jobColumns = columns(database, "jobs");
  if (!jobColumns.has("lease_owner")) return;
  if (jobColumns.has("lease_expires_at_ms")) {
    const rows = database.prepare(
      "SELECT lease_expires_at_ms AS expires FROM jobs WHERE lease_owner IS NOT NULL"
    ).all() as Array<{ expires: unknown }>;
    if (rows.some(row => typeof row.expires !== "number" || !Number.isInteger(row.expires) || row.expires > nowMs)) {
      throw new MigrationError("migration_active_workers");
    }
  } else if (jobColumns.has("lease_expires_at")) {
    const rows = database.prepare(
      "SELECT lease_expires_at AS expires FROM jobs WHERE lease_owner IS NOT NULL"
    ).all() as Array<{ expires: unknown }>;
    if (rows.some(row => typeof row.expires !== "string" || !Number.isFinite(Date.parse(row.expires)) ||
        new Date(Date.parse(row.expires)).toISOString() !== row.expires || row.expires > nowIso)) {
      throw new MigrationError("migration_active_workers");
    }
  }
}

function canonicalEpoch(value: unknown, context: string): number {
  if (typeof value !== "string") throw legacyAmbiguous(context);
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) throw legacyAmbiguous(context);
  return epoch;
}

function legacyAmbiguous(context: string): MigrationError {
  return new MigrationError("legacy_binding_ambiguous", `legacy binding is incomplete or ambiguous: ${context}`);
}

function parseStoredPlan(payload: unknown, routePlanId: string): StoredRoutePlan {
  try {
    if (typeof payload !== "string") throw new Error("not string");
    const record = JSON.parse(payload) as StoredRoutePlan;
    const plan = RoutePlanSchema.parse(record.plan);
    if (plan.routePlanId !== routePlanId || typeof record.requestHash !== "string" ||
        !record.candidateFactsHashes || typeof record.candidateFactsHashes !== "object") throw new Error("invalid");
    return { ...record, plan };
  } catch (error) {
    throw legacyAmbiguous(`${routePlanId}: malformed route plan (${error instanceof Error ? error.message : String(error)})`);
  }
}

function analyzeLegacyBindings(database: DatabaseSync, current: number): LegacyBinding[] {
  if (current === 0 || !tableExists(database, "route_plan_consumptions")) return [];
  const markerColumns = columns(database, "route_plan_consumptions");
  const markers = database.prepare(`
    SELECT route_plan_id, candidate_id, binding_hash, consumed_at${
      markerColumns.has("request_hash") ? ", request_hash, claim_type, expires_at_ms" : ""
    } FROM route_plan_consumptions
  `).all() as Array<Record<string, unknown>>;
  const boundDecisionCount = Number((database.prepare(
    "SELECT COUNT(*) AS count FROM route_decisions WHERE route_plan_id IS NOT NULL"
  ).get() as { count: number }).count);
  if (boundDecisionCount !== markers.length) throw legacyAmbiguous("marker/decision cardinality mismatch");

  return markers.map(marker => {
    const routePlanId = typeof marker.route_plan_id === "string" ? marker.route_plan_id : "unknown-plan";
    const planRow = database.prepare(
      "SELECT payload_json, expires_at FROM route_plans WHERE route_plan_id = ?"
    ).get(routePlanId) as { payload_json: string; expires_at: string } | undefined;
    let record: StoredRoutePlan | undefined;
    let claimType: "durable" | "process_local";
    let requestHash: string;
    let expiresAtMs: number;
    if (planRow) {
      record = parseStoredPlan(planRow.payload_json, routePlanId);
      claimType = "durable";
      requestHash = record.requestHash;
      expiresAtMs = canonicalEpoch(planRow.expires_at, `${routePlanId}: expiry`);
    } else if (current >= 2 && marker.claim_type === "process_local" &&
               typeof marker.request_hash === "string" && marker.request_hash !== "legacy-unknown" &&
               typeof marker.expires_at_ms === "number" && Number.isInteger(marker.expires_at_ms)) {
      claimType = "process_local";
      requestHash = marker.request_hash;
      expiresAtMs = marker.expires_at_ms;
    } else {
      throw legacyAmbiguous(`${routePlanId}: missing durable plan facts`);
    }
    const candidateId = typeof marker.candidate_id === "string" ? marker.candidate_id : "";
    const bindingHash = typeof marker.binding_hash === "string" ? marker.binding_hash : "";
    if (!candidateId || !bindingHash) throw legacyAmbiguous(`${routePlanId}: missing marker identity`);
    if (record) {
      const candidate = record.plan.candidates.find(item => item.candidateId === candidateId);
      const factsHash = record.candidateFactsHashes[candidateId];
      if (!candidate || !factsHash || routeBindingHash({
        routePlanId, candidateId, requestHash,
        expectedRevisions: record.plan.revisions,
        currentCandidateFactsHash: factsHash
      }) !== bindingHash) throw legacyAmbiguous(`${routePlanId}: marker does not match plan facts`);
    }
    const decisions = database.prepare(
      "SELECT route_decision_id, payload_json FROM route_decisions WHERE route_plan_id = ?"
    ).all(routePlanId) as Array<{ route_decision_id: string; payload_json: string }>;
    if (decisions.length !== 1) throw legacyAmbiguous(`${routePlanId}: expected one decision`);
    let decisionPayload: unknown;
    try {
      decisionPayload = JSON.parse(decisions[0]!.payload_json);
    } catch (error) {
      throw legacyAmbiguous(`${routePlanId}: malformed decision payload (${error instanceof Error ? error.message : String(error)})`);
    }
    const decision = RouteDecisionSchema.safeParse(decisionPayload);
    if (!decision.success || decision.data.routeDecisionId !== decisions[0]!.route_decision_id ||
        decision.data.gatewayFallback !== "disabled" ||
        (record && (
          decision.data.provider !== record.plan.candidates.find(item => item.candidateId === candidateId)?.provider ||
          decision.data.operationId !== record.plan.candidates.find(item => item.candidateId === candidateId)?.operationId ||
          decision.data.driverId !== record.plan.candidates.find(item => item.candidateId === candidateId)?.driverId ||
          JSON.stringify(decision.data.revisions) !== JSON.stringify(record.plan.revisions)
        ))) throw legacyAmbiguous(`${routePlanId}: non-canonical decision`);
    const jobs = database.prepare(
      "SELECT job_id, request_hash, created_at FROM jobs WHERE route_decision_id = ?"
    ).all(decision.data.routeDecisionId) as Array<{ job_id: string; request_hash: string; created_at: string }>;
    if (jobs.length !== 1 || jobs[0]!.request_hash !== requestHash) throw legacyAmbiguous(`${routePlanId}: expected one matching job`);
    const keyColumns = columns(database, "idempotency_keys");
    const keys = database.prepare(`
      SELECT key, request_hash${keyColumns.has("route_decision_id")
        ? ", route_decision_id, candidate_id, binding_hash"
        : ""}
      FROM idempotency_keys WHERE job_id = ?
    `).all(jobs[0]!.job_id) as Array<Record<string, unknown>>;
    const key = keys[0];
    const existingBinding = keyColumns.has("route_decision_id") && key
      ? [key.route_decision_id, key.candidate_id, key.binding_hash]
      : [];
    if (keys.length > 1 || (key && key.request_hash !== requestHash) ||
        (existingBinding.length > 0 && !(
          existingBinding.every(value => value === null) ||
          (key!.route_decision_id === decision.data.routeDecisionId && key!.candidate_id === candidateId &&
            key!.binding_hash === bindingHash)
        ))) {
      throw legacyAmbiguous(`${routePlanId}: inconsistent optional idempotency key`);
    }
    return {
      routePlanId,
      routeDecisionId: decision.data.routeDecisionId,
      jobId: jobs[0]!.job_id,
      ...(typeof key?.key === "string" ? { idempotencyKey: key.key } : {}),
      candidateId,
      bindingHash,
      requestHash,
      claimType,
      consumedAtMs: canonicalEpoch(marker.consumed_at, `${routePlanId}: consumed_at`),
      expiresAtMs,
      createdAtMs: canonicalEpoch(jobs[0]!.created_at, `${routePlanId}: job created_at`)
    };
  });
}

function analyzeLegacyIdempotencyRetention(database: DatabaseSync, current: number): LegacyIdempotencyRetention[] {
  if (current === 0 || !tableExists(database, "idempotency_keys")) return [];
  return (database.prepare(`
    SELECT i.key, i.request_hash AS key_request_hash, j.request_hash AS job_request_hash, j.created_at
    FROM idempotency_keys i
    LEFT JOIN jobs j ON j.job_id = i.job_id
  `).all() as Array<Record<string, unknown>>).map(row => {
    if (typeof row.key !== "string" || typeof row.key_request_hash !== "string" ||
        row.key_request_hash !== row.job_request_hash) {
      throw legacyAmbiguous("idempotency key does not match exactly one linked job");
    }
    return {
      key: row.key,
      createdAtMs: canonicalEpoch(row.created_at, `${row.key}: linked job created_at`)
    };
  });
}

function backfillLegacyBindings(database: DatabaseSync, bindings: readonly LegacyBinding[]): void {
  for (const binding of bindings) {
    const retainUntilMs = binding.createdAtMs + IDEMPOTENCY_RETENTION_MS;
    database.prepare(`
      UPDATE route_plan_consumptions
      SET claim_type = ?, request_hash = ?, consumed_at_ms = ?, expires_at_ms = ?, retain_until_ms = ?
      WHERE route_plan_id = ?
    `).run(
      binding.claimType, binding.requestHash, binding.consumedAtMs, binding.expiresAtMs,
      Math.max(binding.expiresAtMs, retainUntilMs), binding.routePlanId
    );
    database.prepare(`
      UPDATE route_decisions SET candidate_id = ?, binding_hash = ?, request_hash = ?
      WHERE route_decision_id = ?
    `).run(binding.candidateId, binding.bindingHash, binding.requestHash, binding.routeDecisionId);
    database.prepare(`
      UPDATE jobs SET candidate_id = ?, binding_hash = ? WHERE job_id = ?
    `).run(binding.candidateId, binding.bindingHash, binding.jobId);
    if (binding.idempotencyKey) {
      database.prepare(`
        UPDATE idempotency_keys
        SET route_decision_id = ?, candidate_id = ?, binding_hash = ?, created_at_ms = ?, retain_until_ms = ?
        WHERE key = ?
      `).run(
        binding.routeDecisionId, binding.candidateId, binding.bindingHash,
        binding.createdAtMs, Math.max(binding.expiresAtMs, retainUntilMs), binding.idempotencyKey
      );
    }
  }
}

function backfillLegacyIdempotencyRetention(
  database: DatabaseSync,
  rows: readonly LegacyIdempotencyRetention[]
): void {
  for (const row of rows) {
    database.prepare(`
      UPDATE idempotency_keys
      SET created_at_ms = COALESCE(created_at_ms, ?),
          retain_until_ms = COALESCE(retain_until_ms, ?)
      WHERE key = ?
    `).run(row.createdAtMs, row.createdAtMs + IDEMPOTENCY_RETENTION_MS, row.key);
  }
}

function backfillLegacyPlanProvenance(database: DatabaseSync, bindings: readonly LegacyBinding[]): void {
  for (const binding of bindings) {
    if (binding.claimType === "durable") {
      database.prepare(
        "UPDATE route_plans SET provenance = 'legacy_verified_v1' WHERE route_plan_id = ?"
      ).run(binding.routePlanId);
    }
  }
}

function upgradeV8OperationSpecs(database: DatabaseSync): void {
  const candidates = database.prepare(
    "SELECT job_id, operation_spec_json FROM jobs"
  ).all() as Array<{ job_id: string; operation_spec_json: string }>;
  const update = database.prepare(
    "UPDATE jobs SET operation_spec_json = ? WHERE job_id = ? AND operation_spec_json = ?"
  );
  for (const row of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(row.operation_spec_json);
    } catch {
      continue;
    }
    if (!value || Array.isArray(value) || typeof value !== "object" ||
        (value as Record<string, unknown>).stateSchemaVersion !== 8) {
      continue;
    }
    const upgraded = { ...(value as Record<string, unknown>), stateSchemaVersion: CURRENT_SCHEMA_VERSION };
    if (!isCompatibleOperationSpec(upgraded)) continue;
    update.run(JSON.stringify(upgraded), row.job_id, row.operation_spec_json);
  }
}

function isBusy(error: unknown): boolean {
  return error instanceof Error && /SQLITE_BUSY|database is locked/i.test(error.message);
}

function isBackupError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && "code" in error &&
    typeof (error as { code?: unknown }).code === "string" &&
    (error as { code: string }).code.startsWith("backup_");
}

export function migrate<TBackup = unknown>(
  database: DatabaseSync,
  now = new Date().toISOString(),
  options: MigrationOptions<TBackup> = {}
): number {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs) || new Date(nowMs).toISOString() !== now) {
    throw new MigrationError("migration_failed", "migration clock must be canonical UTC");
  }
  let transactionOpen = false;
  let committed = false;
  let backup: TBackup | undefined;
  try {
    database.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    const current = validateMigrationHistory(database);
    if (current === CURRENT_SCHEMA_VERSION) {
      options.validateState?.(current);
      database.exec("COMMIT");
      committed = true;
      transactionOpen = false;
      return current;
    }
    const pending = migrations.filter(migration => migration.version > current);
    if (pending.some(migration => !migration.activeWorkerCompatible)) refuseActiveWorkers(database, nowMs, now);
    // Initial-v1 migrations and public/internal durable execution are independent
    // of the unpromoted strict-purge prototype. A future promotion may restore a
    // version-scoped purge gate; Task 10 must preserve legacy rows without waiting.
    const legacyBindings = current >= 1 && current <= 3 ? analyzeLegacyBindings(database, current) : [];
    const legacyIdempotency = current === 1 || current === 2
      ? analyzeLegacyIdempotencyRetention(database, current)
      : [];
    backup = options.beforeApply?.(current);
    for (const migration of pending) {
      database.exec(migration.sql);
      database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)")
        .run(migration.version, now);
      if (migration.version === 3) {
        backfillLegacyBindings(database, legacyBindings);
        backfillLegacyIdempotencyRetention(database, legacyIdempotency);
      }
      if (migration.version === 4) backfillLegacyPlanProvenance(database, legacyBindings);
      if (current === 8 && migration.version === 9) upgradeV8OperationSpecs(database);
    }
    options.validateState?.(CURRENT_SCHEMA_VERSION);
    const integrity = database.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
    if (integrity?.integrity_check !== "ok") throw new Error("sqlite_integrity_check_failed");
    database.exec("COMMIT");
    committed = true;
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen && !committed) {
      try { database.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    }
    if (error instanceof MigrationError || isBackupError(error)) throw error;
    if (isBusy(error)) throw new MigrationError("migration_busy", "migration_busy", { cause: error });
    throw new MigrationError("migration_failed", "migration_failed", { cause: error });
  }
  if (backup !== undefined && options.afterApply) {
    try { options.afterApply(backup); } catch (error) {
      throw new MigrationError("migration_cleanup_failed", "migration_cleanup_failed", { cause: error });
    }
  }
  return CURRENT_SCHEMA_VERSION;
}
