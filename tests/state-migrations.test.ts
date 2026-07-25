import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { CONTRACT_VERSION, type RouteDecision } from "../src/contracts/index.js";
import { immutableRequestHash } from "../src/jobs/idempotency.js";
import { OPERATION_SPEC_VERSION } from "../src/jobs/runtimeRevisions.js";
import { routeBindingHash, type StoredRoutePlan } from "../src/routing/planStore.js";
import type { RoutePlanConsumptionInput } from "../src/routing/types.js";
import { migrate, schemaVersion } from "../src/state/migrate.js";
import { migration001 } from "../src/state/migrations/001-v1.js";
import { CURRENT_SCHEMA_VERSION } from "../src/state/schema.js";
import { StateStore } from "../src/state/store.js";
import { createFixtureDirectory, inspectStateRows } from "../src/state/testing.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const NOW = "2026-07-11T00:00:00.000Z";

function rawDatabase(path: string): DatabaseSyncType {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return new DatabaseSync(path);
}

function createV1(path: string): DatabaseSyncType {
  const database = rawDatabase(path);
  database.exec(migration001.sql);
  database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (1, ?)").run(NOW);
  return database;
}

function legacyDecision(routeDecisionId: string): RouteDecision {
  return {
    contractVersion: CONTRACT_VERSION,
    routeDecisionId,
    provider: "codex",
    operationId: "codex.request",
    driverId: "codex.fixture",
    modelPolicy: "provider_default",
    requestedModel: null,
    actualModel: null,
    effort: null,
    contextTransferMode: "task_only",
    executionAccessProfile: {},
    gatewayPersistence: "durable",
    sideEffect: "read_only",
    revisions: { catalog: "catalog-1", router: "router-1", policy: "policy-1" },
    gatewayFallback: "disabled",
    nativeFallbackControl: "suppressed",
    maturity: "stable"
  };
}

function createPopulatedV1(path: string, suffix = "legacy", withIdempotencyKey = true) {
  const database = createV1(path);
  const candidate = {
    candidateId: `candidate-${suffix}`,
    provider: "codex" as const,
    operationId: "codex.request",
    driverId: "codex.fixture",
    score: 1,
    explanation: ["legacy fixture"]
  };
  const record: StoredRoutePlan = {
    plan: {
      contractVersion: CONTRACT_VERSION,
      routePlanId: `route-plan-${suffix}`,
      gatewayPersistenceMode: "durable",
      planStorage: "durable",
      createdAt: NOW,
      expiresAt: "2026-07-11T00:05:00.000Z",
      revisions: { catalog: "catalog-1", router: "router-1", policy: "policy-1" },
      candidates: [candidate],
      rejected: []
    },
    requestHash: `request-${suffix}`,
    candidateFactsHashes: { [candidate.candidateId]: `facts-${suffix}` },
    consumedCandidateId: candidate.candidateId
  };
  const command: RoutePlanConsumptionInput = {
    routePlanId: record.plan.routePlanId,
    candidateId: candidate.candidateId,
    requestHash: record.requestHash,
    expectedRevisions: record.plan.revisions,
    currentCandidateFactsHash: record.candidateFactsHashes[candidate.candidateId]!
  };
  const bindingHash = routeBindingHash(command);
  const routeDecisionId = `legacy-decision-${suffix}`;
  const jobId = `legacy-job-${suffix}`;
  database.prepare(`
    INSERT INTO route_plans(
      route_plan_id, payload_json, expires_at, consumed_at, consumed_candidate_id, consumed_binding_hash
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(record.plan.routePlanId, JSON.stringify(record), record.plan.expiresAt, NOW, candidate.candidateId, bindingHash);
  database.prepare("INSERT INTO route_plan_consumptions VALUES (?, ?, ?, ?)")
    .run(record.plan.routePlanId, candidate.candidateId, bindingHash, NOW);
  database.prepare("INSERT INTO route_decisions VALUES (?, ?, ?, ?)")
    .run(routeDecisionId, record.plan.routePlanId, JSON.stringify(legacyDecision(routeDecisionId)), NOW);
  database.prepare(`
    INSERT INTO jobs(job_id, state, operation_spec_json, request_hash, route_decision_id, created_at, updated_at)
    VALUES (?, 'queued', '{}', ?, ?, ?, ?)
  `).run(jobId, record.requestHash, routeDecisionId, NOW, NOW);
  if (withIdempotencyKey) {
    database.prepare("INSERT INTO idempotency_keys VALUES (?, ?, ?)")
      .run(`legacy-key-${suffix}`, record.requestHash, jobId);
  }
  return { database, record, command, bindingHash, routeDecisionId, jobId };
}

function v8OperationSpec(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const executionCwd = process.cwd();
  return {
    contractVersion: CONTRACT_VERSION,
    stateSchemaVersion: 8,
    version: OPERATION_SPEC_VERSION,
    gatewayPackageVersion: "0.1.0",
    workerPackageVersion: "0.1.0",
    adapterId: "gateway.provider-cli",
    adapterRevision: "adapter-v1",
    operationId: "codex.request",
    provider: "codex",
    driverId: "codex.exec_review",
    driverRevision: "codex.exec_review-v1",
    catalogRevision: "catalog-v1",
    routerRevision: "router-v1",
    routeDecisionId: "decision-v8",
    contextManifestId: "context-v8",
    policyRevision: "policy-v1",
    executionConfigRevision: "execution-v1",
    executionCwd,
    cwdIdentity: immutableRequestHash(executionCwd),
    payloadId: "payload-v8",
    argumentDigest: "argument-v8",
    ...extra
  };
}

describe("StateStore migrations", () => {
  it("does not let an unpromoted purge prototype block the Task 10 initial-v1 migration", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    StateStore.open({ path, clock: () => new Date(NOW) }).close();
    const database = rawDatabase(path);
    database.prepare("INSERT INTO purge_audit VALUES ('legacy-prototype', 'pending', '{}', ?)").run(NOW);
    database.close();

    const migrated = StateStore.open({ path, clock: () => new Date(NOW) });
    try {
      expect(migrated.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
      expect(inspectStateRows(path, "purge_audit")).toEqual([
        expect.objectContaining({ job_id: "legacy-prototype", state: "pending" })
      ]);
    } finally {
      migrated.close();
    }
  });

  it("applies every forward migration exactly once", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    StateStore.open({ path }).close();
    StateStore.open({ path }).close();
    const database = rawDatabase(path);
    try {
      expect(schemaVersion(database)).toBe(CURRENT_SCHEMA_VERSION);
      expect(database.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get())
        .toEqual({ count: CURRENT_SCHEMA_VERSION });
    } finally {
      database.close();
    }
  });

  it("upgrades both v6 and the previously published-in-branch v7 shape", () => {
    for (const version of [6, 7]) {
      const path = join(createFixtureDirectory(), `state-v${version}.sqlite`);
      StateStore.open({ path, clock: () => new Date(NOW) }).close();
      const legacy = rawDatabase(path);
      legacy.prepare("DELETE FROM schema_migrations WHERE version > ?").run(version);
      legacy.exec("DROP TABLE policy_denial_daily");
      legacy.exec("ALTER TABLE jobs DROP COLUMN event_queue_cap");
      if (version === 6) {
        legacy.exec(`
          DROP TABLE job_event_receipts;
          DROP INDEX sessions_latest_identity;
          ALTER TABLE sessions DROP COLUMN provider;
          ALTER TABLE sessions DROP COLUMN workspace_identity;
          ALTER TABLE sessions DROP COLUMN state;
          ALTER TABLE sessions DROP COLUMN last_used_at;
        `);
      }
      legacy.close();

      const upgraded = StateStore.open({ path, clock: () => new Date(NOW) });
      try {
        expect(upgraded.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION);
        const inspected = rawDatabase(path);
        try {
          const columns = inspected.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
          expect(columns.map(column => column.name)).toContain("event_queue_cap");
          expect(inspected.prepare(
            "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'job_event_receipts'"
          ).get()).toEqual({ count: 1 });
        } finally {
          inspected.close();
        }
      } finally {
        upgraded.close();
      }
    }
  });

  it("upgrades only compatible populated v8 queued operation specs and preserves their backup projection", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state-v8.sqlite");
    StateStore.open({ path, clock: () => new Date(NOW) }).close();
    const legacy = rawDatabase(path);
    legacy.prepare("DELETE FROM schema_migrations WHERE version = 9").run();
    legacy.exec("DROP TABLE policy_denial_daily");
    legacy.prepare(`
      INSERT INTO jobs(job_id, state, operation_spec_json, request_hash, created_at, updated_at)
      VALUES (?, 'queued', ?, ?, ?, ?)
    `).run("valid-v8-job", JSON.stringify(v8OperationSpec()), "request-valid-v8", NOW, NOW);
    legacy.prepare(`
      INSERT INTO jobs(job_id, state, operation_spec_json, request_hash, created_at, updated_at)
      VALUES (?, 'queued', ?, ?, ?, ?)
    `).run(
      "unknown-v8-job",
      JSON.stringify(v8OperationSpec({ unexpectedField: "must-not-be-lifted" })),
      "request-unknown-v8",
      NOW,
      NOW
    );
    legacy.close();

    const upgraded = StateStore.open({ path, clock: () => new Date(NOW) });
    try {
      const rows = inspectStateRows(path, "jobs");
      const valid = JSON.parse(String(rows.find(row => row.job_id === "valid-v8-job")?.operation_spec_json));
      const unknown = JSON.parse(String(rows.find(row => row.job_id === "unknown-v8-job")?.operation_spec_json));
      expect(valid).toMatchObject({
        stateSchemaVersion: CURRENT_SCHEMA_VERSION,
        version: OPERATION_SPEC_VERSION,
        operationId: "codex.request",
        provider: "codex"
      });
      expect(unknown).toMatchObject({
        stateSchemaVersion: 8,
        unexpectedField: "must-not-be-lifted"
      });

      const backup = JSON.parse(readFileSync(
        upgraded.createSanitizedBackup(join(directory, "backup")),
        "utf8"
      )) as { jobs: Array<Record<string, unknown>> };
      expect(backup.jobs.find(job => job.jobId === "valid-v8-job")).toMatchObject({
        operationContractVersion: CONTRACT_VERSION,
        operationStateSchemaVersion: CURRENT_SCHEMA_VERSION,
        operationVersion: OPERATION_SPEC_VERSION,
        operationId: "codex.request",
        operationProvider: "codex",
        operationDriverId: "codex.exec_review"
      });
      expect(backup.jobs.find(job => job.jobId === "unknown-v8-job")).toMatchObject({
        operationVersion: null,
        operationId: null
      });
    } finally {
      upgraded.close();
    }
  });

  it("serializes two migrators and re-reads history after acquiring exclusion", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const first = createV1(path);
    const second = rawDatabase(path);
    second.exec("PRAGMA busy_timeout = 20");
    try {
      let contenderBlocked = false;
      expect(migrate(first, NOW, {
        beforeApply: version => {
          expect(version).toBe(1);
          try {
            migrate(second, NOW);
          } catch (error) {
            contenderBlocked = /busy|locked/i.test(error instanceof Error ? error.message : String(error));
          }
          return "backup";
        },
        afterApply: () => undefined
      })).toBe(CURRENT_SCHEMA_VERSION);
      expect(contenderBlocked).toBe(true);
      expect(migrate(second, NOW)).toBe(CURRENT_SCHEMA_VERSION);
      expect(second.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get())
        .toEqual({ count: CURRENT_SCHEMA_VERSION });
    } finally {
      first.close();
      second.close();
    }
  });

  it("holds exclusion across worker and purge refusal checks", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const migrator = createV1(path);
    const racer = rawDatabase(path);
    racer.exec("PRAGMA busy_timeout = 20");
    try {
      let workerBlocked = false;
      let purgeBlocked = false;
      migrate(migrator, NOW, {
        beforeApply: () => {
          try {
            racer.prepare(`
              INSERT INTO jobs(job_id, state, operation_spec_json, request_hash, lease_owner, lease_expires_at, created_at, updated_at)
              VALUES ('race-worker', 'running', '{}', 'h', 'owner', '2999-01-01T00:00:00.000Z', ?, ?)
            `).run(NOW, NOW);
          } catch (error) {
            workerBlocked = /busy|locked/i.test(error instanceof Error ? error.message : String(error));
          }
          try {
            racer.prepare("INSERT INTO artifacts VALUES ('race-artifact', NULL, '{}', 'default', 'pending')").run();
          } catch (error) {
            purgeBlocked = /busy|locked/i.test(error instanceof Error ? error.message : String(error));
          }
          return "backup";
        },
        afterApply: () => undefined
      });
      expect(workerBlocked).toBe(true);
      expect(purgeBlocked).toBe(true);
    } finally {
      migrator.close();
      racer.close();
    }
  });

  it("refuses active workers while preserving valid incomplete purge state", () => {
    const activePath = join(createFixtureDirectory(), "state.sqlite");
    const active = createV1(activePath);
    active.prepare(`
      INSERT INTO jobs(job_id, state, operation_spec_json, request_hash, lease_owner, lease_expires_at, created_at, updated_at)
      VALUES ('active', 'running', '{}', 'h', 'worker-1', '2999-01-01T00:00:00.000Z', ?, ?)
    `).run(NOW, NOW);
    active.close();
    expect(() => StateStore.open({ path: activePath, clock: () => new Date(NOW) }))
      .toThrowError(expect.objectContaining({ code: "migration_active_workers" }));

    for (const state of ["pending", "residual"] as const) {
      const path = join(createFixtureDirectory(), "state.sqlite");
      const database = createV1(path);
      database.prepare("INSERT INTO purge_audit VALUES ('job', ?, '{}', ?)").run(state, NOW);
      database.close();
      StateStore.open({ path, clock: () => new Date(NOW) }).close();
      expect(inspectStateRows(path, "purge_audit")[0]).toMatchObject({ state });
    }
  });

  it("preserves an artifact-only incomplete purge without blocking the jobs migration", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const database = createV1(path);
    database.prepare("INSERT INTO artifacts VALUES ('artifact', NULL, '{}', 'default', 'pending')").run();
    database.close();
    StateStore.open({ path, clock: () => new Date(NOW) }).close();
    expect(inspectStateRows(path, "artifacts")[0]).toMatchObject({ purge_state: "pending" });
  });

  it("reports backup cleanup failure after commit without implying rollback", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const database = createV1(path);
    try {
      expect(() => migrate(database, NOW, {
        beforeApply: () => "backup-path",
        afterApply: () => { throw new Error("unlink failed"); }
      })).toThrowError(expect.objectContaining({ code: "migration_cleanup_failed" }));
      expect(schemaVersion(database)).toBe(CURRENT_SCHEMA_VERSION);
      expect(() => database.exec("ROLLBACK")).toThrow();
    } finally {
      database.close();
    }
  });

  it("backfills an unambiguous populated v1 graph and preserves replay and backup", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const legacy = createPopulatedV1(path);
    legacy.database.close();
    const store = StateStore.open({ path, clock: () => new Date(NOW) });
    try {
      const marker = inspectStateRows(path, "route_plan_consumptions")[0];
      const decision = inspectStateRows(path, "route_decisions")[0];
      const job = inspectStateRows(path, "jobs")[0];
      const idempotency = inspectStateRows(path, "idempotency_keys")[0];
      for (const row of [marker, decision, job, idempotency]) {
        expect(row).toMatchObject({
          candidate_id: legacy.command.candidateId,
          binding_hash: legacy.bindingHash,
          request_hash: legacy.command.requestHash
        });
      }
      expect(marker).toMatchObject({ claim_type: "durable" });
      expect(inspectStateRows(path, "route_plans")[0]).toMatchObject({ provenance: "legacy_verified_v1" });
      let planTouched = false;
      const replay = store.transaction(tx => tx.bindRouteAndCreateJob({
        routePlanStore: {
          reserveForBinding: () => {
            planTouched = true;
            throw new Error("legacy replay must not consume");
          }
        },
        command: legacy.command,
        decision: {
          routeDecisionId: "ignored-replay-decision",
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
        job: { jobId: "ignored-replay-job", operationSpec: {}, idempotencyKey: "legacy-key-legacy" }
      }));
      expect(planTouched).toBe(false);
      expect(replay).toMatchObject({
        replayed: true,
        decision: { routeDecisionId: legacy.routeDecisionId },
        job: { jobId: legacy.jobId }
      });
      const backup = store.createSanitizedBackup(join(directory, "manual-backup"));
      expect(readFileSync(backup, "utf8")).toContain(legacy.jobId);
    } finally {
      store.close();
    }
  });

  it("refuses an ambiguous populated v1 binding graph with a typed error", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const legacy = createPopulatedV1(path, "ambiguous");
    legacy.database.prepare("DELETE FROM idempotency_keys WHERE job_id = ?").run(legacy.jobId);
    legacy.database.prepare("DELETE FROM jobs WHERE job_id = ?").run(legacy.jobId);
    legacy.database.prepare("DELETE FROM route_decisions WHERE route_decision_id = ?").run(legacy.routeDecisionId);
    legacy.database.close();
    expect(() => StateStore.open({ path, clock: () => new Date(NOW) }))
      .toThrowError(expect.objectContaining({ code: "legacy_binding_ambiguous" }));
    const inspected = rawDatabase(path);
    expect(schemaVersion(inspected)).toBe(1);
    inspected.close();
  });

  it("backfills an unambiguous legacy binding graph with no optional idempotency key", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const legacy = createPopulatedV1(path, "zero-key", false);
    legacy.database.close();
    const store = StateStore.open({ path, clock: () => new Date(NOW) });
    try {
      expect(inspectStateRows(path, "route_plan_consumptions")[0]).toMatchObject({
        candidate_id: legacy.command.candidateId,
        binding_hash: legacy.bindingHash,
        request_hash: legacy.command.requestHash,
        claim_type: "durable"
      });
      expect(inspectStateRows(path, "route_decisions")).toHaveLength(1);
      expect(inspectStateRows(path, "jobs")).toHaveLength(1);
      expect(inspectStateRows(path, "idempotency_keys")).toEqual([]);
      expect(readFileSync(store.createSanitizedBackup(join(directory, "backup")), "utf8"))
        .toContain(legacy.jobId);
    } finally {
      store.close();
    }
  });

  it("backfills and prunes retention for every legacy standalone idempotency key", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const database = createV1(path);
    database.prepare(`
      INSERT INTO jobs(job_id, state, operation_spec_json, request_hash, created_at, updated_at)
      VALUES ('standalone-job', 'queued', '{}', 'standalone-request', ?, ?)
    `).run(NOW, NOW);
    database.prepare("INSERT INTO idempotency_keys VALUES ('standalone-key', 'standalone-request', 'standalone-job')").run();
    database.close();

    let now = NOW;
    const store = StateStore.open({ path, clock: () => new Date(now) });
    try {
      expect(inspectStateRows(path, "idempotency_keys")[0]).toMatchObject({
        created_at_ms: Date.parse(NOW),
        retain_until_ms: Date.parse("2026-08-10T00:00:00.000Z")
      });
      now = "2026-08-11T00:00:00.000Z";
      expect(store.pruneRouteConsumptionMarkers(10)).toBe(0);
      expect(inspectStateRows(path, "idempotency_keys")).toEqual([]);
      expect(inspectStateRows(path, "jobs")).toHaveLength(1);
    } finally {
      store.close();
    }
    StateStore.open({ path, clock: () => new Date(now) }).close();
  });

  it("propagates automatic migration canaries and leaves v1 unmodified", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const legacy = createPopulatedV1(path, "CANARY_AUTO");
    legacy.database.close();
    expect(() => StateStore.open({
      path,
      clock: () => new Date(NOW),
      backupCanaries: ["CANARY_AUTO"]
    })).toThrowError(expect.objectContaining({ code: "backup_sanitization_failed" }));
    const inspected = rawDatabase(path);
    expect(schemaVersion(inspected)).toBe(1);
    inspected.close();
  });

  it("refuses malformed current schema columns, indexes, and semantic data", () => {
    const cases: Array<(database: DatabaseSyncType) => void> = [
      database => database.exec("ALTER TABLE leases DROP COLUMN updated_at_ms"),
      database => database.exec("DROP INDEX idempotency_one_per_job"),
      database => database.prepare("UPDATE jobs SET state = 'unknown_state'").run(),
      database => database.exec(`
        DROP INDEX route_decisions_one_per_plan;
        CREATE UNIQUE INDEX route_decisions_one_per_plan ON route_decisions(request_hash);
      `),
      database => database.exec(`
        DROP TABLE artifacts;
        CREATE TABLE artifacts(
          manifest_id TEXT PRIMARY KEY, job_id TEXT, manifest_json TEXT NOT NULL,
          retention_class TEXT NOT NULL, purge_state TEXT
        );
      `),
      database => database.exec(`
        DROP TABLE purge_audit;
        CREATE TABLE purge_audit(
          job_id TEXT PRIMARY KEY, state TEXT, details_json TEXT NOT NULL, updated_at TEXT NOT NULL
        );
      `),
      database => database.exec("DROP INDEX sessions_latest_identity"),
      database => database.exec("DROP INDEX policy_denial_recent"),
      database => database.exec(`
        DROP INDEX policy_denial_recent;
        CREATE INDEX policy_denial_recent ON policy_denial_daily(day);
      `),
      database => database.exec(`
        DROP TABLE job_event_receipts;
        CREATE TABLE job_event_receipts(
          job_id TEXT NOT NULL, native_event_id TEXT NOT NULL, event_json TEXT NOT NULL
        );
      `)
    ];
    for (const [index, corrupt] of cases.entries()) {
      const path = join(createFixtureDirectory(), "state.sqlite");
      const store = StateStore.open({ path, clock: () => new Date(NOW) });
      if (index === 2) store.transaction(tx => tx.createIdempotentJob({
        jobId: "job-current-data", operationSpec: {}, requestHash: "current-data"
      }));
      store.close();
      const database = rawDatabase(path);
      corrupt(database);
      database.close();
      expect(() => StateStore.open({ path, clock: () => new Date(NOW) }))
        .toThrowError(expect.objectContaining({ code: expect.stringMatching(/schema|metadata|corrupt/u) }));
    }
  });

  it("creates a private migration backup and deletes it after integrity passes", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const backupDirectory = join(directory, "backups");
    mkdirSync(backupDirectory, { mode: 0o700 });
    writeFileSync(join(backupDirectory, "state-2026-07-01T00-00-00-000Z.json"), "{}", { mode: 0o600 });
    const v1 = createV1(path);
    v1.close();

    const store = StateStore.open({ path, backupDirectory, clock: () => new Date(NOW) });
    try {
      expect(statSync(backupDirectory).mode & 0o777).toBe(0o700);
      expect(readdirSync(backupDirectory)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("refuses unknown and newer migration histories", () => {
    for (const [version, code] of [[-1, "schema_unknown"], [CURRENT_SCHEMA_VERSION + 1, "schema_too_new"]] as const) {
      const path = join(createFixtureDirectory(), "state.sqlite");
      const database = rawDatabase(path);
      database.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      database.prepare("INSERT INTO schema_migrations VALUES (?, ?)").run(version, NOW);
      database.close();
      expect(() => StateStore.open({ path })).toThrowError(expect.objectContaining({ code }));
    }
  });
});
