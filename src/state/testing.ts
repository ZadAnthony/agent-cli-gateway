import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BoundDurableJobRequest } from "../jobs/types.js";
import { STATE_FILE_NAME } from "./schema.js";
import type { CreateJobInput } from "./store.js";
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
  const databasePath = join(directory, "state", STATE_FILE_NAME);
  let now = NOW;
  const store = StateStore.open({
    path: databasePath,
    clock: () => new Date(now)
  });
  return {
    directory: join(directory, "state"), databasePath,
    store,
    setNow: (value: string) => { now = value; },
    close: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

const STATE_TABLES = new Set([
  "jobs", "job_payloads", "idempotency_keys", "resource_locks", "sessions", "leases"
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
    ...overrides
  };
}

/** A complete binding for one fixture dispatch: the store owns nothing else. */
export function fixtureBoundJob(
  suffix: string,
  requestHash: string,
  overrides: Partial<BoundDurableJobRequest> = {}
): BoundDurableJobRequest {
  return {
    requestHash,
    job: {
      jobId: `job-${suffix}`,
      operationSpec: { version: 1, payloadRef: `payload-${suffix}` },
      requestHash,
      payload: { toolName: "fixture", arguments: {} },
      idempotencyKey: `idempotency-${suffix}`
    },
    ...overrides
  };
}
