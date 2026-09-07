import { randomUUID } from "node:crypto";
import {
  chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { CONTRACT_VERSION, RouteDecisionSchema } from "../contracts/index.js";
import { OPERATION_SPEC_VERSION } from "../jobs/runtimeRevisions.js";
import { CURRENT_SCHEMA_VERSION } from "./schema.js";

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SAFE_TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;
const SAFE_STATE = /^[a-z][a-z0-9_]{0,63}$/u;
const CLAIM_TYPES = new Set(["durable", "process_local", "legacy"]);
const JOB_STATES = new Set([
  "queued", "dispatching", "running", "waiting_for_approval", "cancelling",
  "succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"
]);
const PURGE_STATES = new Set(["not_required", "pending", "complete", "residual"]);
const GATEWAY_PERSISTENCE = new Set(["ephemeral", "durable"]);
const SIDE_EFFECTS = new Set(["read_only", "workspace_write", "external_write"]);
const NATIVE_FALLBACK = new Set(["suppressed", "verified_absent", "unknown"]);
const MATURITY = new Set(["stable", "experimental", "gated"]);
const TABLE_COLUMNS_V1: Record<string, readonly string[]> = {
  schema_migrations: ["version", "applied_at"],
  route_plans: ["route_plan_id", "payload_json", "expires_at", "consumed_at", "consumed_candidate_id", "consumed_binding_hash"],
  route_plan_consumptions: ["route_plan_id", "candidate_id", "binding_hash", "consumed_at"],
  route_decisions: ["route_decision_id", "route_plan_id", "payload_json", "created_at"],
  jobs: ["job_id", "state", "operation_spec_json", "request_hash", "route_decision_id", "fence", "lease_owner", "lease_expires_at", "spawn_intent_at", "created_at", "updated_at"],
  job_payloads: ["payload_id", "job_id", "payload_json", "sensitivity", "created_at"],
  idempotency_keys: ["key", "request_hash", "job_id"],
  job_events: ["job_id", "sequence", "event_json"],
  resource_locks: ["resource_type", "resource_key", "job_id", "fence", "quarantined"],
  sessions: ["gateway_session_id", "payload_json", "updated_at"],
  artifacts: ["manifest_id", "job_id", "manifest_json", "retention_class", "purge_state"],
  purge_audit: ["job_id", "state", "details_json", "updated_at"],
  leases: ["name", "owner", "fence", "expires_at", "updated_at"]
};
const TABLE_COLUMNS_V2: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V1,
  route_plan_consumptions: [...TABLE_COLUMNS_V1.route_plan_consumptions!, "claim_type", "request_hash", "consumed_at_ms", "expires_at_ms", "retain_until_ms"],
  route_decisions: [...TABLE_COLUMNS_V1.route_decisions!, "candidate_id", "binding_hash", "request_hash"],
  jobs: [...TABLE_COLUMNS_V1.jobs!, "candidate_id", "binding_hash"],
  idempotency_keys: [...TABLE_COLUMNS_V1.idempotency_keys!, "route_decision_id", "candidate_id", "binding_hash"],
  leases: [...TABLE_COLUMNS_V1.leases!, "expires_at_ms", "updated_at_ms"]
};
const TABLE_COLUMNS_V3: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V2,
  idempotency_keys: [...TABLE_COLUMNS_V2.idempotency_keys!, "created_at_ms", "retain_until_ms"]
};
const TABLE_COLUMNS_V4: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V3,
  route_plans: [...TABLE_COLUMNS_V3.route_plans!, "provenance"]
};
const TABLE_COLUMNS_V5: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V4,
  jobs: [...TABLE_COLUMNS_V4.jobs!, "dispatch_intent_at", "lease_kind", "lease_expires_at_ms",
    "process_identity_json", "terminal_result_json", "cancellation_requested_at", "termination_confirmed"]
};
const TABLE_COLUMNS_V6: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V5,
  jobs: [...TABLE_COLUMNS_V5.jobs!, "event_cursor"],
  job_events: [...TABLE_COLUMNS_V5.job_events!, "event_kind", "native_event_id", "observed_at"]
};
const TABLE_COLUMNS_V7: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V6,
  sessions: [...TABLE_COLUMNS_V6.sessions!, "provider", "workspace_identity", "state", "last_used_at"],
  job_event_receipts: ["job_id", "native_event_id", "event_json"]
};
const TABLE_COLUMNS_V8: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V7,
  jobs: [...TABLE_COLUMNS_V7.jobs!, "event_queue_cap"]
};
const TABLE_COLUMNS_V9: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V8,
  policy_denial_daily: [
    "day", "public_operation", "operation_id", "provider", "phase", "code", "reason",
    "route_mode", "response_mode", "count", "first_seen_at", "last_seen_at"
  ]
};

/** Two-phase routing left the schema: only the bound decision survives. */
const TABLE_COLUMNS_V10: Record<string, readonly string[]> = (() => {
  const { route_plans: _plans, route_plan_consumptions: _consumptions, ...rest } = TABLE_COLUMNS_V9;
  return {
    ...rest,
    route_decisions: ["route_decision_id", "payload_json", "created_at", "request_hash"],
    jobs: TABLE_COLUMNS_V9.jobs!.filter(column => column !== "candidate_id" && column !== "binding_hash"),
    idempotency_keys: TABLE_COLUMNS_V9.idempotency_keys!.filter(
      column => column !== "candidate_id" && column !== "binding_hash"
    ),
    policy_denial_daily: TABLE_COLUMNS_V9.policy_denial_daily!.filter(column => column !== "route_mode")
  };
})();

/** The sensitive/restricted tier left the product: payloads carry no class. */
const TABLE_COLUMNS_V11: Record<string, readonly string[]> = {
  ...TABLE_COLUMNS_V10,
  job_payloads: TABLE_COLUMNS_V10.job_payloads!.filter(column => column !== "sensitivity")
};

export type BackupErrorCode =
  | "backup_schema_mismatch"
  | "backup_invalid_metadata"
  | "backup_sanitization_failed"
  | "backup_io_failure";

export class BackupError extends Error {
  constructor(readonly code: BackupErrorCode, message: string = code, options?: ErrorOptions) {
    super(message, options);
    this.name = "BackupError";
  }
}

export interface BackupOptions {
  now?: Date;
  canaries?: readonly string[];
}

function actualColumns(database: DatabaseSync, table: string): string[] {
  return (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name);
}

function validateCoreConstraints(database: DatabaseSync, version: number): void {
  const requiredPrimaryKeys: Record<string, readonly string[]> = {
    schema_migrations: ["version"],
    ...(version >= 10 ? {} : { route_plans: ["route_plan_id"], route_plan_consumptions: ["route_plan_id"] }),
    route_decisions: ["route_decision_id"], jobs: ["job_id"], job_payloads: ["payload_id"],
    idempotency_keys: ["key"], resource_locks: ["resource_type", "resource_key"],
    sessions: ["gateway_session_id"], artifacts: ["manifest_id"], purge_audit: ["job_id"], leases: ["name"],
    ...(version >= 7 ? { job_event_receipts: ["job_id", "native_event_id"] } : {}),
    ...(version >= 9 ? {
      policy_denial_daily: [
        "day", "public_operation", "operation_id", "provider", "phase", "code", "reason",
        ...(version >= 10 ? [] : ["route_mode"]), "response_mode"
      ]
    } : {})
  };
  for (const [table, expected] of Object.entries(requiredPrimaryKeys)) {
    const actual = (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; pk: number }>)
      .filter(column => column.pk > 0).sort((left, right) => left.pk - right.pk).map(column => column.name);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new BackupError("backup_schema_mismatch", `invalid primary key constraint: ${table}`);
    }
  }

  for (const [table, column] of [["artifacts", "purge_state"], ["purge_audit", "state"]] as const) {
    const definition = (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string; notnull: number;
    }>).find(item => item.name === column);
    if (!definition || definition.notnull !== 1) {
      throw new BackupError("backup_schema_mismatch", `missing NOT NULL constraint: ${table}.${column}`);
    }
  }

  const foreignKeys = [
    ["jobs", "route_decision_id", "route_decisions", "route_decision_id"],
    ["job_payloads", "job_id", "jobs", "job_id"],
    ["idempotency_keys", "job_id", "jobs", "job_id"],
    ["job_events", "job_id", "jobs", "job_id"],
    ...(version >= 7 ? [["job_event_receipts", "job_id", "jobs", "job_id"]] as const : []),
    ["resource_locks", "job_id", "jobs", "job_id"]
  ] as const;
  for (const [table, from, target, to] of foreignKeys) {
    const rows = database.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
      from: string; table: string; to: string;
    }>;
    if (!rows.some(row => row.from === from && row.table === target && row.to === to)) {
      throw new BackupError("backup_schema_mismatch", `missing foreign key constraint: ${table}.${from}`);
    }
  }

  if (version >= 2) {
    const expectedIndexes = [
      ...(version >= 10 ? [] : [["route_decisions", "route_decisions_one_per_plan", "route_plan_id"]] as const),
      ["jobs", "jobs_one_per_route_decision", "route_decision_id"],
      ["idempotency_keys", "idempotency_one_per_job", "job_id"]
    ] as const;
    for (const [table, name, column] of expectedIndexes) {
      const listed = database.prepare(`PRAGMA index_list(${table})`).all() as Array<{
        name: string; unique: number; partial: number;
      }>;
      const definition = listed.find(index => index.name === name);
      const columns = database.prepare(`PRAGMA index_info(${name})`).all() as Array<{ name: string }>;
      if (!definition || definition.unique !== 1 ||
          (name === "idempotency_one_per_job" ? definition.partial !== 0 : definition.partial !== 1) ||
          columns.length !== 1 || columns[0]?.name !== column) {
        throw new BackupError("backup_schema_mismatch", `invalid unique index constraint: ${name}`);
      }
    }
  }
  if (version >= 6) {
    const listed = database.prepare("PRAGMA index_list(job_events)").all() as Array<{
      name: string; unique: number; partial: number;
    }>;
    const nativeIdentity = listed.find(index => index.name === "job_events_native_identity");
    const columns = database.prepare("PRAGMA index_info(job_events_native_identity)").all() as Array<{ name: string }>;
    if (!nativeIdentity || nativeIdentity.unique !== 1 || nativeIdentity.partial !== 1 ||
        JSON.stringify(columns.map(column => column.name)) !== JSON.stringify(["job_id", "native_event_id"])) {
      throw new BackupError("backup_schema_mismatch", "invalid job event native identity index");
    }
  }
  if (version >= 7) {
    const listed = database.prepare("PRAGMA index_list(sessions)").all() as Array<{ name: string }>;
    const latest = listed.find(index => index.name === "sessions_latest_identity");
    const columns = database.prepare("PRAGMA index_info(sessions_latest_identity)").all() as Array<{ name: string }>;
    if (!latest || JSON.stringify(columns.map(column => column.name)) !== JSON.stringify([
      "provider", "workspace_identity", "state", "last_used_at", "gateway_session_id"
    ])) {
      throw new BackupError("backup_schema_mismatch", "invalid session latest identity index");
    }
  }
  if (version >= 9) {
    const listed = database.prepare("PRAGMA index_list(policy_denial_daily)").all() as Array<{
      name: string; unique: number; partial: number;
    }>;
    const recent = listed.find(index => index.name === "policy_denial_recent");
    const keyColumns = (database.prepare(
      "PRAGMA index_xinfo(policy_denial_recent)"
    ).all() as Array<{ name: string | null; desc: number; key: number }>)
      .filter(column => column.key === 1);
    if (!recent || recent.unique !== 0 || recent.partial !== 0 ||
        keyColumns.length !== 1 || keyColumns[0]?.name !== "last_seen_at" ||
        keyColumns[0]?.desc !== 1) {
      throw new BackupError("backup_schema_mismatch", "invalid policy denial recent index");
    }
  }
}

function validateSchema(database: DatabaseSync, version: number): void {
  if (version === 0) {
    const applicationTable = Object.keys(TABLE_COLUMNS_V1).find(table => actualColumns(database, table).length > 0);
    if (applicationTable) throw new BackupError("backup_schema_mismatch", `unexpected v0 table: ${applicationTable}`);
    return;
  }
  const expected = version === 1
    ? TABLE_COLUMNS_V1
    : version === 2
      ? TABLE_COLUMNS_V2
      : version === 3
        ? TABLE_COLUMNS_V3
        : version === 4
          ? TABLE_COLUMNS_V4
          : version === 5
            ? TABLE_COLUMNS_V5
            : version === 6
              ? TABLE_COLUMNS_V6
              : version === 7
                ? TABLE_COLUMNS_V7
                : version === 8
                  ? TABLE_COLUMNS_V8
                  : version === 9
                    ? TABLE_COLUMNS_V9
                    : version === 10
                      ? TABLE_COLUMNS_V10
                      : version === 11
                        ? TABLE_COLUMNS_V11
                        : undefined;
  if (!expected) throw new BackupError("backup_schema_mismatch", `unsupported backup schema version: ${version}`);
  for (const [table, columns] of Object.entries(expected)) {
    const actual = actualColumns(database, table);
    if (actual.length === 0 || columns.some(column => !actual.includes(column))) {
      throw new BackupError("backup_schema_mismatch", `missing expected schema: ${table}`);
    }
  }
  validateCoreConstraints(database, version);
}

function rows(database: DatabaseSync, sql: string): Array<Record<string, unknown>> {
  return database.prepare(sql).all() as Array<Record<string, unknown>>;
}

function token(value: unknown, field: string, nullable = false): void {
  if (nullable && value === null) return;
  if (typeof value !== "string" || !SAFE_TOKEN.test(value)) {
    throw new BackupError("backup_invalid_metadata", `invalid ${field}`);
  }
}

function state(value: unknown, field: string): void {
  if (typeof value !== "string" || !SAFE_STATE.test(value)) {
    throw new BackupError("backup_invalid_metadata", `invalid ${field}`);
  }
}

function iso(value: unknown, field: string, nullable = false): void {
  if (nullable && value === null) return;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || new Date(Date.parse(value)).toISOString() !== value) {
    throw new BackupError("backup_invalid_metadata", `invalid ${field}`);
  }
}

function integer(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new BackupError("backup_invalid_metadata", `invalid ${field}`);
  }
}

function safeOperationToken(path: string): string {
  const value = `json_extract(operation_spec_json, '${path}')`;
  return `json_type(operation_spec_json, '${path}') = 'text' AND length(${value}) BETWEEN 1 AND 256 ` +
    `AND ${value} NOT GLOB '*[^A-Za-z0-9._:-]*'`;
}

function validateRows(exportValue: Record<string, unknown>): void {
  const migrations = exportValue.schemaMigrations as Array<Record<string, unknown>>;
  if (migrations.length !== exportValue.schemaVersion) {
    throw new BackupError("backup_invalid_metadata", "schema version/history mismatch");
  }
  migrations.forEach((row, index) => {
    integer(row.version, "migration version");
    if (row.version !== index + 1) throw new BackupError("backup_invalid_metadata", "non-contiguous migration history");
    iso(row.appliedAt, "migration appliedAt");
  });
  for (const row of exportValue.routePlans as Array<Record<string, unknown>>) {
    token(row.routePlanId, "routePlanId");
    token(row.consumedCandidateId, "consumedCandidateId", true);
    iso(row.expiresAt, "route plan expiresAt");
    iso(row.consumedAt, "route plan consumedAt", true);
    if ("provenance" in row && row.provenance !== null && row.provenance !== "gateway_router_v1" &&
        row.provenance !== "legacy_verified_v1") {
      throw new BackupError("backup_invalid_metadata", "invalid exported route plan provenance");
    }
  }
  for (const row of exportValue.routeConsumptions as Array<Record<string, unknown>>) {
    token(row.routePlanId, "consumption routePlanId");
    token(row.candidateId, "consumption candidateId");
    if ("bindingHash" in row) token(row.bindingHash, "consumption bindingHash");
    if ("requestHash" in row) token(row.requestHash, "consumption requestHash");
    if ("claimType" in row && (typeof row.claimType !== "string" || !CLAIM_TYPES.has(row.claimType))) {
      throw new BackupError("backup_invalid_metadata", "invalid claimType");
    }
    if ("consumedAtMs" in row) {
      integer(row.consumedAtMs, "consumedAtMs");
      integer(row.expiresAtMs, "expiresAtMs");
      integer(row.retainUntilMs, "retainUntilMs");
      if ((row.expiresAtMs as number) < (row.consumedAtMs as number) ||
          (row.retainUntilMs as number) < (row.expiresAtMs as number)) {
        throw new BackupError("backup_invalid_metadata", "invalid consumption epoch ordering");
      }
    } else {
      iso(row.consumedAt, "consumption consumedAt");
    }
  }
  for (const row of exportValue.routeDecisions as Array<Record<string, unknown>>) {
    token(row.routeDecisionId, "routeDecisionId");
    if ("routePlanId" in row) token(row.routePlanId, "routePlanId", true);
    if ("candidateId" in row) token(row.candidateId, "candidateId", true);
    if ("requestHash" in row) token(row.requestHash, "decision requestHash");
    if ("bindingHash" in row) token(row.bindingHash, "decision bindingHash");
    iso(row.createdAt, "decision createdAt");
  }
  for (const row of exportValue.jobs as Array<Record<string, unknown>>) {
    token(row.jobId, "jobId");
    token(row.routeDecisionId, "routeDecisionId", true);
    if ("candidateId" in row) token(row.candidateId, "candidateId", true);
    if (typeof row.state !== "string" || !JOB_STATES.has(row.state)) {
      throw new BackupError("backup_invalid_metadata", "invalid job state");
    }
    token(row.requestHash, "job requestHash");
    if ("bindingHash" in row) token(row.bindingHash, "job bindingHash", true);
    iso(row.spawnIntentAt, "spawnIntentAt", true);
    if ("dispatchIntentAt" in row) iso(row.dispatchIntentAt, "dispatchIntentAt", true);
    if ("leaseKind" in row && row.leaseKind !== null && row.leaseKind !== "dispatch" && row.leaseKind !== "worker") {
      throw new BackupError("backup_invalid_metadata", "invalid job leaseKind");
    }
    if ("leaseExpiresAtMs" in row && row.leaseExpiresAtMs !== null) integer(row.leaseExpiresAtMs, "leaseExpiresAtMs");
    if ("cancellationRequestedAt" in row) iso(row.cancellationRequestedAt, "cancellationRequestedAt", true);
    if ("terminationConfirmed" in row) {
      integer(row.terminationConfirmed, "terminationConfirmed");
      if (row.terminationConfirmed !== 0 && row.terminationConfirmed !== 1) {
        throw new BackupError("backup_invalid_metadata", "invalid terminationConfirmed");
      }
    }
    if ("operationVersion" in row) {
      const operationFields = [
        "operationContractVersion", "operationStateSchemaVersion", "operationVersion",
        "operationGatewayPackageVersion", "operationWorkerPackageVersion", "operationAdapterId",
        "operationAdapterRevision", "operationId", "operationProvider", "operationDriverId",
        "operationDriverRevision", "operationCatalogRevision", "operationRouterRevision",
        "operationPolicyRevision", "operationExecutionConfigRevision", "operationRouteDecisionId",
        "operationContextManifestId", "operationPayloadId", "operationArgumentDigest", "operationCwdIdentity"
      ] as const;
      if (row.operationVersion === null) {
        if (operationFields.some(field => row[field] !== null)) {
          throw new BackupError("backup_invalid_metadata", "partial operation projection");
        }
      } else {
        if (row.operationVersion !== OPERATION_SPEC_VERSION || row.operationContractVersion !== CONTRACT_VERSION ||
            row.operationStateSchemaVersion !== exportValue.schemaVersion) {
          throw new BackupError("backup_invalid_metadata", "invalid operation projection version");
        }
        for (const field of operationFields.filter(field => ![
          "operationStateSchemaVersion", "operationVersion"
        ].includes(field))) token(row[field], field);
      }
    }
    iso(row.createdAt, "job createdAt");
    iso(row.updatedAt, "job updatedAt");
    integer(row.fence, "job fence");
    if ("eventCursor" in row) integer(row.eventCursor, "job eventCursor");
  }
  for (const row of exportValue.resourceLocks as Array<Record<string, unknown>>) {
    state(row.resourceType, "resourceType");
    token(row.jobId, "lock jobId");
    integer(row.fence, "lock fence");
    integer(row.quarantined, "lock quarantined");
    if (row.quarantined !== 0 && row.quarantined !== 1) {
      throw new BackupError("backup_invalid_metadata", "invalid lock quarantine flag");
    }
  }
  for (const row of exportValue.artifacts as Array<Record<string, unknown>>) {
    token(row.manifestId, "manifestId");
    token(row.jobId, "jobId", true);
    state(row.retentionClass, "retentionClass");
    if (typeof row.purgeState !== "string" || !PURGE_STATES.has(row.purgeState)) {
      throw new BackupError("backup_invalid_metadata", "invalid artifact purgeState");
    }
  }
  for (const row of exportValue.purgeAudit as Array<Record<string, unknown>>) {
    token(row.jobId, "purge jobId");
    if (typeof row.state !== "string" || !PURGE_STATES.has(row.state)) {
      throw new BackupError("backup_invalid_metadata", "invalid purge state");
    }
    iso(row.updatedAt, "purge updatedAt");
  }
  for (const row of exportValue.policyDenials as Array<Record<string, unknown>>) {
    if (typeof row.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(row.day)) {
      throw new BackupError("backup_invalid_metadata", "invalid policy denial day");
    }
    for (const field of [
      "publicOperation", "operationId", "provider", "phase", "code", "reason", "responseMode"
    ] as const) token(row[field], `policy denial ${field}`);
    if ("routeMode" in row) token(row.routeMode, "policy denial routeMode");
    integer(row.count, "policy denial count");
    if ((row.count as number) < 1) throw new BackupError("backup_invalid_metadata", "invalid policy denial count");
    iso(row.firstSeenAt, "policy denial firstSeenAt");
    iso(row.lastSeenAt, "policy denial lastSeenAt");
  }
}

function exportForVersion(database: DatabaseSync, version: number, now: Date): Record<string, unknown> {
  const isV2 = version >= 2;
  const bound = version >= 10;
  const exportValue: Record<string, unknown> = {
    format: "agent-cli-gateway-sanitized-state-v1",
    schemaVersion: version,
    exportedAt: now.toISOString(),
    schemaMigrations: version === 0 ? [] : rows(database,
      "SELECT version, applied_at AS appliedAt FROM schema_migrations ORDER BY version"),
    routePlans: version === 0 || bound ? [] : rows(database, version >= 4 ? `
      SELECT route_plan_id AS routePlanId, expires_at AS expiresAt, consumed_at AS consumedAt,
             consumed_candidate_id AS consumedCandidateId, provenance
      FROM route_plans ORDER BY route_plan_id
    ` : `
      SELECT route_plan_id AS routePlanId, expires_at AS expiresAt, consumed_at AS consumedAt,
             consumed_candidate_id AS consumedCandidateId
      FROM route_plans ORDER BY route_plan_id
    `),
    routeConsumptions: version === 0 || bound ? [] : rows(database, isV2 ? `
      SELECT route_plan_id AS routePlanId, claim_type AS claimType, candidate_id AS candidateId,
             binding_hash AS bindingHash, request_hash AS requestHash, consumed_at_ms AS consumedAtMs,
             expires_at_ms AS expiresAtMs, retain_until_ms AS retainUntilMs
      FROM route_plan_consumptions ORDER BY route_plan_id
    ` : `
      SELECT route_plan_id AS routePlanId, candidate_id AS candidateId, binding_hash AS bindingHash,
             consumed_at AS consumedAt
      FROM route_plan_consumptions ORDER BY route_plan_id
    `),
    routeDecisions: version === 0 ? [] : rows(database, bound ? `
      SELECT route_decision_id AS routeDecisionId, request_hash AS requestHash, created_at AS createdAt
      FROM route_decisions ORDER BY route_decision_id
    ` : isV2 ? `
      SELECT route_decision_id AS routeDecisionId, route_plan_id AS routePlanId,
             candidate_id AS candidateId, binding_hash AS bindingHash,
             request_hash AS requestHash, created_at AS createdAt
      FROM route_decisions ORDER BY route_decision_id
    ` : `
      SELECT route_decision_id AS routeDecisionId, route_plan_id AS routePlanId, created_at AS createdAt
      FROM route_decisions ORDER BY route_decision_id
    `),
    jobs: version === 0 ? [] : rows(database, version >= 5 ? `
      WITH job_export AS (
        SELECT *,
          CASE WHEN json_valid(operation_spec_json) THEN (
          json_type(operation_spec_json) = 'object'
          AND (SELECT count(*) FROM json_each(operation_spec_json)) = 21
          AND json_extract(operation_spec_json, '$.contractVersion') = '${CONTRACT_VERSION}'
          AND json_extract(operation_spec_json, '$.stateSchemaVersion') = ${version}
          AND json_extract(operation_spec_json, '$.version') = ${OPERATION_SPEC_VERSION}
          AND ${safeOperationToken("$.gatewayPackageVersion")}
          AND ${safeOperationToken("$.workerPackageVersion")}
          AND ${safeOperationToken("$.adapterId")}
          AND ${safeOperationToken("$.adapterRevision")}
          AND ${safeOperationToken("$.operationId")}
          AND ${safeOperationToken("$.provider")}
          AND ${safeOperationToken("$.driverId")}
          AND ${safeOperationToken("$.driverRevision")}
          AND ${safeOperationToken("$.catalogRevision")}
          AND ${safeOperationToken("$.routerRevision")}
          AND ${safeOperationToken("$.routeDecisionId")}
          AND ${safeOperationToken("$.contextManifestId")}
          AND ${safeOperationToken("$.policyRevision")}
          AND ${safeOperationToken("$.executionConfigRevision")}
          AND json_type(operation_spec_json, '$.executionCwd') = 'text'
          AND length(json_extract(operation_spec_json, '$.executionCwd')) > 0
          AND ${safeOperationToken("$.cwdIdentity")}
          AND ${safeOperationToken("$.payloadId")}
          AND ${safeOperationToken("$.argumentDigest")}
          ) ELSE 0 END AS valid_operation
        FROM jobs
      )
      SELECT job_id AS jobId, state, request_hash AS requestHash, route_decision_id AS routeDecisionId,
             ${bound ? "" : "candidate_id AS candidateId, binding_hash AS bindingHash,"} fence,
             ${version >= 6 ? "event_cursor AS eventCursor," : ""}
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.contractVersion') END AS operationContractVersion,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.stateSchemaVersion') END AS operationStateSchemaVersion,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.version') END AS operationVersion,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.gatewayPackageVersion') END AS operationGatewayPackageVersion,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.workerPackageVersion') END AS operationWorkerPackageVersion,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.adapterId') END AS operationAdapterId,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.adapterRevision') END AS operationAdapterRevision,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.operationId') END AS operationId,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.provider') END AS operationProvider,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.driverId') END AS operationDriverId,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.driverRevision') END AS operationDriverRevision,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.catalogRevision') END AS operationCatalogRevision,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.routerRevision') END AS operationRouterRevision,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.routeDecisionId') END AS operationRouteDecisionId,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.contextManifestId') END AS operationContextManifestId,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.policyRevision') END AS operationPolicyRevision,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.executionConfigRevision') END AS operationExecutionConfigRevision,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.cwdIdentity') END AS operationCwdIdentity,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.payloadId') END AS operationPayloadId,
             CASE WHEN valid_operation THEN json_extract(operation_spec_json, '$.argumentDigest') END AS operationArgumentDigest,
             dispatch_intent_at AS dispatchIntentAt, lease_kind AS leaseKind,
             lease_expires_at_ms AS leaseExpiresAtMs, spawn_intent_at AS spawnIntentAt,
             cancellation_requested_at AS cancellationRequestedAt,
             termination_confirmed AS terminationConfirmed,
             created_at AS createdAt, updated_at AS updatedAt
      FROM job_export ORDER BY job_id
    ` : isV2 ? `
      SELECT job_id AS jobId, state, request_hash AS requestHash, route_decision_id AS routeDecisionId,
             candidate_id AS candidateId, binding_hash AS bindingHash, fence, spawn_intent_at AS spawnIntentAt,
             created_at AS createdAt, updated_at AS updatedAt
      FROM jobs ORDER BY job_id
    ` : `
      SELECT job_id AS jobId, state, request_hash AS requestHash, route_decision_id AS routeDecisionId,
             fence, spawn_intent_at AS spawnIntentAt, created_at AS createdAt, updated_at AS updatedAt
      FROM jobs ORDER BY job_id
    `),
    resourceLocks: version === 0 ? [] : rows(database, `
      SELECT resource_type AS resourceType, job_id AS jobId, fence, quarantined
      FROM resource_locks ORDER BY resource_type, job_id
    `),
    artifacts: version === 0 ? [] : rows(database, `
      SELECT manifest_id AS manifestId, job_id AS jobId, retention_class AS retentionClass, purge_state AS purgeState
      FROM artifacts ORDER BY manifest_id
    `),
    purgeAudit: version === 0 ? [] : rows(database, `
      SELECT job_id AS jobId, state, updated_at AS updatedAt FROM purge_audit ORDER BY job_id
    `),
    policyDenials: version < 9 ? [] : rows(database, `
      SELECT day, public_operation AS publicOperation, operation_id AS operationId,
             provider, phase, code, reason, ${bound ? "" : "route_mode AS routeMode,"} response_mode AS responseMode,
             count, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
      FROM policy_denial_daily
      ORDER BY day, public_operation, operation_id, provider, phase, code, reason,
               ${bound ? "" : "route_mode,"} response_mode
    `)
  };
  validateRows(exportValue);
  return exportValue;
}

function assertSanitized(contents: string, canaries: readonly string[]): void {
  const forbidden = ["payload_json", "operation_spec_json", "event_json", "manifest_json", "details_json"];
  const credential = /(?:^|[^A-Za-z0-9])(?:sk-(?:live|test)?|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-|Bearer\s+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/imu;
  if (credential.test(contents) || [...forbidden, ...canaries.filter(Boolean)].some(value => contents.includes(value))) {
    throw new BackupError("backup_sanitization_failed");
  }
}

function parseObject(text: unknown, field: string): Record<string, unknown> {
  if (typeof text !== "string") throw new BackupError("backup_invalid_metadata", `invalid ${field}`);
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("not object");
    return value as Record<string, unknown>;
  } catch (error) {
    throw new BackupError("backup_invalid_metadata", `invalid ${field}`, { cause: error });
  }
}

interface LegacyRoutePlan {
  routePlanId: string;
  expiresAt: string;
  revisions: unknown;
  candidates: Array<{ candidateId: string; provider: string; operationId: string; driverId: string }>;
}

/** Structural reader for the pre-v10 stored route plan. */
function legacyRoutePlan(value: unknown): LegacyRoutePlan | undefined {
  if (!value || Array.isArray(value) || typeof value !== "object") return undefined;
  const plan = value as Record<string, unknown>;
  if (typeof plan.routePlanId !== "string" || typeof plan.expiresAt !== "string" ||
      !plan.revisions || !Array.isArray(plan.candidates)) return undefined;
  const candidates: LegacyRoutePlan["candidates"] = [];
  for (const entry of plan.candidates) {
    if (!entry || Array.isArray(entry) || typeof entry !== "object") return undefined;
    const candidate = entry as Record<string, unknown>;
    if (["candidateId", "provider", "operationId", "driverId"].some(field => typeof candidate[field] !== "string")) {
      return undefined;
    }
    candidates.push(candidate as unknown as LegacyRoutePlan["candidates"][number]);
  }
  return { routePlanId: plan.routePlanId, expiresAt: plan.expiresAt, revisions: plan.revisions, candidates };
}

function validateSemanticState(database: DatabaseSync, version: number): void {
  const foreignKeyViolations = database.prepare("PRAGMA foreign_key_check").all();
  if (foreignKeyViolations.length > 0) throw new BackupError("backup_schema_mismatch", "foreign key violation");
  if (version === 0) return;

  for (const row of version >= 10 ? [] : rows(database, version >= 4
    ? "SELECT route_plan_id, payload_json, expires_at, consumed_at, provenance FROM route_plans"
    : "SELECT route_plan_id, payload_json, expires_at, consumed_at, NULL AS provenance FROM route_plans")) {
    const payload = parseObject(row.payload_json, "route plan payload");
    // Route plans are a pre-v10 shape that migration 010 drops. Validate the
    // stored record structurally; the Gateway no longer owns a plan contract.
    const parsed = legacyRoutePlan(payload.plan);
    if (!parsed || parsed.routePlanId !== row.route_plan_id || parsed.expiresAt !== row.expires_at ||
        typeof payload.requestHash !== "string" || !payload.candidateFactsHashes ||
        Array.isArray(payload.candidateFactsHashes) || typeof payload.candidateFactsHashes !== "object") {
      throw new BackupError("backup_invalid_metadata", "invalid route plan record");
    }
    if (payload.candidateSecurityFacts !== undefined) {
      const factsMap = payload.candidateSecurityFacts;
      if (!factsMap || Array.isArray(factsMap) || typeof factsMap !== "object" ||
          Object.keys(factsMap).length !== parsed.candidates.length) {
        throw new BackupError("backup_invalid_metadata", "invalid candidate security facts map");
      }
      for (const candidate of parsed.candidates) {
        const facts = (factsMap as Record<string, unknown>)[candidate.candidateId];
        if (!facts || Array.isArray(facts) || typeof facts !== "object") {
          throw new BackupError("backup_invalid_metadata", "missing candidate security facts");
        }
        const value = facts as Record<string, unknown>;
        if (Object.keys(value).length !== 4 || !GATEWAY_PERSISTENCE.has(String(value.gatewayPersistence)) ||
            !SIDE_EFFECTS.has(String(value.sideEffect)) || !NATIVE_FALLBACK.has(String(value.nativeFallbackControl)) ||
            !MATURITY.has(String(value.maturity))) {
          throw new BackupError("backup_invalid_metadata", "invalid candidate security facts");
        }
      }
    }
    if (version >= 4 && row.provenance !== null && row.provenance !== "gateway_router_v1" &&
        row.provenance !== "legacy_verified_v1") {
      throw new BackupError("backup_invalid_metadata", "invalid route plan provenance");
    }
    if (version >= 4 && row.consumed_at !== null && row.provenance === null) {
      throw new BackupError("backup_invalid_metadata", "consumed durable plan lacks provenance");
    }
  }
  for (const row of rows(database, "SELECT job_id, state, operation_spec_json FROM jobs")) {
    token(row.job_id, "jobId");
    if (typeof row.state !== "string" || !JOB_STATES.has(row.state)) {
      throw new BackupError("backup_invalid_metadata", "invalid job state");
    }
    parseObject(row.operation_spec_json, "operation spec");
  }
  if (version >= 8) {
    for (const row of rows(database, "SELECT event_queue_cap FROM jobs")) {
      if (row.event_queue_cap !== null && (!Number.isSafeInteger(row.event_queue_cap) ||
          Number(row.event_queue_cap) < 1 || Number(row.event_queue_cap) > 100_000)) {
        throw new BackupError("backup_invalid_metadata", "invalid event queue cap");
      }
    }
  }
  if (version >= 9) {
    for (const row of rows(database, `
      SELECT day, public_operation, operation_id, provider, phase, code, reason,
             ${version >= 10 ? "" : "route_mode,"} response_mode, count, first_seen_at, last_seen_at
      FROM policy_denial_daily
    `)) {
      if (typeof row.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(row.day)) {
        throw new BackupError("backup_invalid_metadata", "invalid policy denial day");
      }
      for (const field of [
        "public_operation", "operation_id", "provider", "phase", "code", "reason", "response_mode"
      ] as const) token(row[field], `policy denial ${field}`);
      if (version < 10) token(row.route_mode, "policy denial route_mode");
      if (!Number.isSafeInteger(row.count) || Number(row.count) < 1) {
        throw new BackupError("backup_invalid_metadata", "invalid policy denial count");
      }
      iso(row.first_seen_at, "policy denial first seen");
      iso(row.last_seen_at, "policy denial last seen");
    }
  }
  if (version >= 7) {
    for (const row of rows(database, `
      SELECT gateway_session_id, payload_json, provider, workspace_identity, state, last_used_at FROM sessions
    `)) {
      const payload = parseObject(row.payload_json, "session payload");
      if (payload.gatewaySessionId !== row.gateway_session_id || payload.provider !== row.provider ||
          payload.workspaceIdentity !== row.workspace_identity || payload.state !== row.state ||
          payload.lastUsedAt !== row.last_used_at) {
        throw new BackupError("backup_invalid_metadata", "session projection mismatch");
      }
    }
    for (const row of rows(database, "SELECT job_id, native_event_id, event_json FROM job_event_receipts")) {
      if (typeof row.native_event_id !== "string" || row.native_event_id.length < 1 ||
          row.native_event_id.length > 512 || /[\u0000-\u001f\u007f]/u.test(row.native_event_id)) {
        throw new BackupError("backup_invalid_metadata", "invalid native event receipt identity");
      }
      const event = parseObject(row.event_json, "native event receipt");
      if (event.version !== 1 || event.jobId !== row.job_id || !Number.isSafeInteger(event.sequence) ||
          typeof event.kind !== "string" || ![
            "status", "message_delta", "tool", "artifact", "warning", "error", "completed"
          ].includes(event.kind)) {
        throw new BackupError("backup_invalid_metadata", "invalid native event receipt");
      }
    }
  }
  if (version < 3) return;

  for (const row of rows(database, `
    SELECT i.key, i.request_hash, i.route_decision_id,
           ${version >= 10 ? "" : "i.candidate_id, i.binding_hash,"}
           i.created_at_ms, i.retain_until_ms, j.created_at AS job_created_at,
           j.request_hash AS job_request_hash
    FROM idempotency_keys i
    LEFT JOIN jobs j ON j.job_id = i.job_id
  `)) {
    token(row.key, "idempotency key");
    token(row.request_hash, "idempotency requestHash");
    const bindingValues = version >= 10
      ? [row.route_decision_id]
      : [row.route_decision_id, row.candidate_id, row.binding_hash];
    const allNull = bindingValues.every(value => value === null);
    const allStrings = bindingValues.every(value => typeof value === "string");
    const jobCreatedAt = typeof row.job_created_at === "string" ? Date.parse(row.job_created_at) : Number.NaN;
    if ((!allNull && !allStrings) || row.request_hash !== row.job_request_hash || !Number.isFinite(jobCreatedAt) ||
        typeof row.created_at_ms !== "number" || !Number.isInteger(row.created_at_ms) ||
        typeof row.retain_until_ms !== "number" || !Number.isInteger(row.retain_until_ms) ||
        row.created_at_ms !== jobCreatedAt || row.retain_until_ms <= row.created_at_ms) {
      throw new BackupError("backup_invalid_metadata", "invalid idempotency retention or binding");
    }
  }

  if (version >= 10) {
    // A bound job is one durable triple. Every decision must own exactly one
    // job and one idempotency key, all three carrying the same request hash.
    for (const row of rows(database, `
      SELECT d.route_decision_id, d.request_hash AS decision_request, d.payload_json AS decision_payload,
             j.job_id, j.request_hash AS job_request,
             i.job_id AS idem_job, i.request_hash AS idem_request, i.route_decision_id AS idem_decision
      FROM route_decisions d
      LEFT JOIN jobs j ON j.route_decision_id = d.route_decision_id
      LEFT JOIN idempotency_keys i ON i.job_id = j.job_id
    `)) {
      // A key is written with every new binding, but a job migrated from a
      // pre-v10 database may predate one; the decision/job pair still must agree.
      const hasIdempotency = row.idem_job !== null;
      const identity = hasIdempotency
        ? [row.decision_request, row.job_request, row.idem_request]
        : [row.decision_request, row.job_request];
      if (identity.some(value => typeof value !== "string") || new Set(identity).size !== 1 ||
          row.job_id === null ||
          (hasIdempotency && (row.job_id !== row.idem_job || row.idem_decision !== row.route_decision_id))) {
        throw new BackupError("backup_invalid_metadata", "inconsistent binding graph");
      }
      const decision = RouteDecisionSchema.safeParse(parseObject(row.decision_payload, "route decision payload"));
      if (!decision.success || decision.data.routeDecisionId !== row.route_decision_id ||
          decision.data.gatewayFallback !== "disabled") {
        throw new BackupError("backup_invalid_metadata", "invalid canonical route decision");
      }
    }
    return;
  }

  const markers = rows(database, `
    SELECT c.route_plan_id, c.candidate_id AS claim_candidate, c.binding_hash AS claim_binding,
           c.request_hash AS claim_request, c.claim_type, c.consumed_at_ms, c.expires_at_ms, c.retain_until_ms,
           d.route_decision_id, d.candidate_id AS decision_candidate, d.binding_hash AS decision_binding,
           d.request_hash AS decision_request, d.payload_json AS decision_payload,
           j.job_id, j.candidate_id AS job_candidate, j.binding_hash AS job_binding, j.request_hash AS job_request,
           i.candidate_id AS idem_candidate, i.binding_hash AS idem_binding, i.request_hash AS idem_request,
           i.job_id AS idem_job, i.route_decision_id AS idem_decision,
           i.created_at_ms AS idem_created_at_ms, i.retain_until_ms AS idem_retain_until_ms,
           rp.payload_json AS plan_payload
    FROM route_plan_consumptions c
    LEFT JOIN route_plans rp ON rp.route_plan_id = c.route_plan_id
    LEFT JOIN route_decisions d ON d.route_plan_id = c.route_plan_id
    LEFT JOIN jobs j ON j.route_decision_id = d.route_decision_id
    LEFT JOIN idempotency_keys i ON i.job_id = j.job_id
  `);
  for (const row of markers) {
    const requiredIdentity = [
      row.claim_candidate, row.decision_candidate, row.job_candidate,
      row.claim_binding, row.decision_binding, row.job_binding,
      row.claim_request, row.decision_request, row.job_request
    ];
    const hasIdempotency = row.idem_job !== null;
    const optionalIdentity = [row.idem_candidate, row.idem_binding, row.idem_request];
    const markerRetainUntilMs = typeof row.retain_until_ms === "number" ? row.retain_until_ms : Number.NaN;
    if (requiredIdentity.some(value => typeof value !== "string") ||
        new Set(requiredIdentity.slice(0, 3)).size !== 1 ||
        new Set(requiredIdentity.slice(3, 6)).size !== 1 ||
        new Set(requiredIdentity.slice(6, 9)).size !== 1 ||
        (hasIdempotency && (
          optionalIdentity.some(value => typeof value !== "string") ||
          row.claim_candidate !== row.idem_candidate || row.claim_binding !== row.idem_binding ||
          row.claim_request !== row.idem_request || row.job_id !== row.idem_job ||
          row.route_decision_id !== row.idem_decision ||
          typeof row.idem_created_at_ms !== "number" || typeof row.idem_retain_until_ms !== "number" ||
          row.idem_retain_until_ms < row.idem_created_at_ms || row.idem_retain_until_ms < markerRetainUntilMs
        )) ||
        (!hasIdempotency && (
          optionalIdentity.some(value => value !== null) || row.idem_decision !== null ||
          row.idem_created_at_ms !== null || row.idem_retain_until_ms !== null
        )) ||
        (row.claim_type !== "durable" && row.claim_type !== "process_local") ||
        typeof row.consumed_at_ms !== "number" || !Number.isInteger(row.consumed_at_ms) ||
        typeof row.expires_at_ms !== "number" || !Number.isInteger(row.expires_at_ms) ||
        typeof row.retain_until_ms !== "number" || !Number.isInteger(row.retain_until_ms) ||
        row.expires_at_ms < row.consumed_at_ms || row.retain_until_ms < row.expires_at_ms) {
      throw new BackupError("backup_invalid_metadata", "inconsistent binding graph");
    }
    const decision = RouteDecisionSchema.safeParse(parseObject(row.decision_payload, "route decision payload"));
    if (!decision.success || decision.data.routeDecisionId !== row.route_decision_id ||
        decision.data.gatewayFallback !== "disabled") {
      throw new BackupError("backup_invalid_metadata", "invalid canonical route decision");
    }
    if (row.claim_type === "durable") {
      const planPayload = parseObject(row.plan_payload, "bound route plan payload");
      const plan = legacyRoutePlan(planPayload.plan);
      const candidate = plan?.candidates.find(item => item.candidateId === row.claim_candidate);
      if (!plan || !candidate || decision.data.provider !== candidate.provider ||
          decision.data.operationId !== candidate.operationId || decision.data.driverId !== candidate.driverId ||
          JSON.stringify(decision.data.revisions) !== JSON.stringify(plan.revisions)) {
        throw new BackupError("backup_invalid_metadata", "invalid canonical durable route decision");
      }
      const securityFacts = planPayload.candidateSecurityFacts;
      if (securityFacts && !Array.isArray(securityFacts) && typeof securityFacts === "object") {
        const selected = (securityFacts as Record<string, unknown>)[String(row.claim_candidate)];
        if (!selected || Array.isArray(selected) || typeof selected !== "object") {
          throw new BackupError("backup_invalid_metadata", "missing candidate security facts");
        }
        const facts = selected as Record<string, unknown>;
        if (decision.data.gatewayPersistence !== facts.gatewayPersistence ||
            decision.data.sideEffect !== facts.sideEffect ||
            decision.data.nativeFallbackControl !== facts.nativeFallbackControl ||
            decision.data.maturity !== facts.maturity) {
          throw new BackupError("backup_invalid_metadata", "decision security facts mismatch");
        }
      }
    } else if (row.plan_payload !== null) {
      throw new BackupError("backup_invalid_metadata", "process-local claim unexpectedly has a durable plan");
    }
  }
  const boundDecisions = Number((database.prepare(
    "SELECT COUNT(*) AS count FROM route_decisions WHERE route_plan_id IS NOT NULL"
  ).get() as { count: number }).count);
  if (boundDecisions !== markers.length) throw new BackupError("backup_invalid_metadata", "orphan route decision");
}

export function validateStateDatabase(database: DatabaseSync, version: number): void {
  validateSchema(database, version);
  const exportValue = exportForVersion(database, version, new Date(0));
  validateSemanticState(database, version);
  assertSanitized(JSON.stringify(exportValue), []);
}

export function createSanitizedBackupFromDatabase(
  database: DatabaseSync,
  version: number,
  directory: string,
  options: BackupOptions = {}
): string {
  const now = options.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new BackupError("backup_invalid_metadata", "invalid backup time");
  let temporaryPath: string | undefined;
  try {
    validateStateDatabase(database, version);
    const exportValue = exportForVersion(database, version, now);
    const contents = `${JSON.stringify(exportValue, null, 2)}\n`;
    assertSanitized(contents, options.canaries ?? []);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const timestamp = now.toISOString().replaceAll(":", "-").replace(".", "-");
    const suffix = randomUUID();
    const finalPath = join(directory, `state-${timestamp}-${suffix}.json`);
    temporaryPath = `${finalPath}.tmp`;
    writeFileSync(temporaryPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(temporaryPath, 0o600);
    const verified = readFileSync(temporaryPath, "utf8");
    if (verified !== contents) throw new BackupError("backup_io_failure", "backup verification mismatch");
    assertSanitized(verified, options.canaries ?? []);
    renameSync(temporaryPath, finalPath);
    temporaryPath = undefined;
    return finalPath;
  } catch (error) {
    if (temporaryPath) {
      try { unlinkSync(temporaryPath); } catch { /* best effort for rejected temporary export */ }
    }
    if (error instanceof BackupError) throw error;
    throw new BackupError("backup_io_failure", "backup_io_failure", { cause: error });
  }
}

function timestampFromName(name: string): number | undefined {
  const match = /^state-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-\d{3})?Z(?:-[0-9a-f-]+)?\.json$/.exec(name);
  if (!match) return undefined;
  return Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
}

export function pruneBackups(directory: string, now = new Date(), retentionMs = DEFAULT_RETENTION_MS): string[] {
  if (!Number.isInteger(retentionMs) || retentionMs < 0) throw new RangeError("retentionMs must be non-negative");
  let names: string[];
  try { names = readdirSync(directory); } catch { return []; }
  const removed: string[] = [];
  for (const name of names) {
    const path = join(directory, name);
    if (!statSync(path).isFile()) continue;
    const createdAt = timestampFromName(name);
    if (createdAt === undefined || now.getTime() - createdAt <= retentionMs) continue;
    unlinkSync(path);
    removed.push(path);
  }
  return removed;
}

export function inspectBackupForCanaries(path: string, canaries: readonly string[]): string[] {
  const contents = readFileSync(path, "utf8");
  return canaries.filter(canary => contents.includes(canary));
}

export { DEFAULT_RETENTION_MS };
