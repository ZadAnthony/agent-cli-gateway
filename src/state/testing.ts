import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RouteDecision } from "../contracts/index.js";
import type { CreateBoundJobInput, CreateJobInput } from "./store.js";
import { StateStore } from "./store.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const NOW = "2026-07-11T00:00:00.000Z";

export function createFixtureDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-cli-gateway-state-"));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function openFixtureStateStore() {
  const directory = createFixtureDirectory();
  const databasePath = join(directory, "state", "state.sqlite");
  const backupDirectory = join(directory, "backups");
  let now = NOW;
  const store = StateStore.open({
    path: databasePath,
    backupDirectory,
    clock: () => new Date(now)
  });
  return {
    directory: join(directory, "state"), databasePath, backupDirectory,
    store,
    setNow: (value: string) => { now = value; },
    close: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

const STATE_TABLES = new Set([
  "route_decisions", "jobs", "job_payloads",
  "idempotency_keys", "job_events", "job_event_receipts", "resource_locks", "sessions", "artifacts",
  "purge_audit", "leases", "policy_denial_daily"
]);

function stateDatabase(databasePath: string): InstanceType<typeof DatabaseSync> {
  return new DatabaseSync(databasePath);
}

export function inspectStateRows(databasePath: string, table: string): Array<Record<string, unknown>> {
  if (!STATE_TABLES.has(table)) throw new TypeError("unknown state table");
  const database = stateDatabase(databasePath);
  try {
    return database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Array<Record<string, unknown>>;
  } finally {
    database.close();
  }
}

export function corruptJobOperationSpec(databasePath: string, jobId: string, payload: string): void {
  const database = stateDatabase(databasePath);
  try {
    database.prepare("UPDATE jobs SET operation_spec_json = ? WHERE job_id = ?").run(payload, jobId);
  } finally {
    database.close();
  }
}

export function dropStateTable(databasePath: string, table: string): void {
  if (!STATE_TABLES.has(table)) throw new TypeError("unknown state table");
  const database = stateDatabase(databasePath);
  try {
    database.exec(`DROP TABLE ${table}`);
  } finally {
    database.close();
  }
}

export function fixtureJob(
  suffix: string,
  requestHash: string,
  overrides: Partial<CreateJobInput> = {}
): CreateJobInput {
  return {
    jobId: `job-${suffix}`,
    operationSpec: { version: 1, payloadRef: `payload-${suffix}` },
    requestHash,
    createdAt: NOW,
    ...overrides
  };
}

export function seedBackupCanaries(databasePath: string): void {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare(
      "INSERT INTO job_events(job_id, sequence, event_json) VALUES (?, 1, ?)"
    ).run("job-backup", JSON.stringify({ output: "CANARY_PROVIDER_OUTPUT" }));
    database.prepare(
      "INSERT INTO artifacts(manifest_id, job_id, manifest_json, retention_class, purge_state) VALUES (?, ?, ?, ?, ?)"
    ).run("artifact-1", "job-backup", JSON.stringify({ body: "CANARY_ARTIFACT_BODY" }), "default", "not_required");
  } finally {
    database.close();
  }
}

/** A complete binding for one fixture dispatch: the store owns nothing else. */
export function fixtureRouteDecision(
  suffix: string,
  overrides: Partial<RouteDecision> = {}
): CreateBoundJobInput["decision"] {
  return {
    routeDecisionId: `route-decision-${suffix}`,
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
    nativeFallbackControl: "suppressed",
    maturity: "stable",
    ...overrides
  };
}

export function fixtureBoundJob(
  suffix: string,
  requestHash: string,
  overrides: Partial<CreateBoundJobInput> = {}
): CreateBoundJobInput {
  return {
    requestHash,
    decision: fixtureRouteDecision(suffix),
    job: {
      jobId: `job-${suffix}`,
      operationSpec: { version: 1, payloadRef: `payload-${suffix}` },
      idempotencyKey: `idempotency-${suffix}`
    },
    ...overrides
  };
}
