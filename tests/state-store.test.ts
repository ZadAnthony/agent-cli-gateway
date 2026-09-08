import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { StateStore, StateStoreError } from "../src/state/store.js";
import {
  corruptJobOperationSpec,
  fixtureJob,
  inspectStateRows,
  openFixtureStateStore
} from "../src/state/testing.js";

describe("StateStore", () => {
  it("opens WAL with required safety pragmas and private permissions", () => {
    const fixture = openFixtureStateStore();
    try {
      expect(fixture.store.pragma("journal_mode")).toBe("wal");
      expect(fixture.store.pragma("foreign_keys")).toBe(1);
      expect(fixture.store.pragma("busy_timeout")).toBeGreaterThan(0);
      expect(fixture.store.pragma("secure_delete")).not.toBe(0);
      expect(statSync(fixture.directory).mode & 0o777).toBe(0o700);
      expect(statSync(fixture.databasePath).mode & 0o777).toBe(0o600);
    } finally {
      fixture.close();
    }
  });

  it("opens a fresh file at the current schema version and rejects a mismatched one on reopen", () => {
    const fixture = openFixtureStateStore();
    try {
      expect(fixture.store.schemaVersion()).toBe(12);
      fixture.store.close();

      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      const database = new DatabaseSync(fixture.databasePath);
      database.exec("PRAGMA user_version = 7");
      database.close();

      expect(() => StateStore.open({ path: fixture.databasePath }))
        .toThrowError(expect.objectContaining({ code: "schema_version_mismatch" }));
    } finally {
      try { fixture.close(); } catch { /* already closed above */ }
    }
  });

  it("refuses a pre-versioned state file that has tables but no user_version", () => {
    // 0.4.x 的 state.sqlite 用 schema_migrations 表记录版本，user_version 为 0；
    // 0.5.0 只能把它当作别的安装的文件拒绝，绝不能当作空文件建 schema。
    const fixture = openFixtureStateStore();
    try {
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      const legacyPath = join(fixture.directory, "legacy-state.sqlite");
      const database = new DatabaseSync(legacyPath);
      database.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY)");
      database.exec("INSERT INTO schema_migrations (version) VALUES (11)");
      database.close();

      expect(() => StateStore.open({ path: legacyPath }))
        .toThrowError(expect.objectContaining({ code: "schema_version_mismatch" }));
      const inspect = new DatabaseSync(legacyPath, { readOnly: true });
      const tables = inspect.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
      inspect.close();
      expect(tables.map(row => row.name)).toEqual(["schema_migrations"]);
    } finally {
      fixture.close();
    }
  });

  it("rolls back writes and rejects nested transactions", () => {
    const fixture = openFixtureStateStore();
    try {
      expect(() => fixture.store.transaction(tx => {
        tx.createIdempotentJob(fixtureJob("rollback", "hash-1"));
        throw new Error("stop");
      })).toThrow("stop");
      expect(fixture.store.getJob("job-rollback")).toBeUndefined();
      expect(() => fixture.store.transaction(() => fixture.store.transaction(() => undefined)))
        .toThrowError(expect.objectContaining({ code: "nested_transaction" }));
    } finally {
      fixture.close();
    }
  });

  it("commits a job, its payload, and its idempotency key atomically", () => {
    const fixture = openFixtureStateStore();
    try {
      const result = fixture.store.transaction(tx => tx.createIdempotentJob(fixtureJob("atomic", "request-bound", {
        idempotencyKey: "key-atomic",
        payload: { toolName: "fixture", arguments: {} }
      })));
      expect(result.created).toBe(true);
      expect(result.jobId).toBe("job-atomic");

      const [job] = inspectStateRows(fixture.databasePath, "jobs");
      const [payload] = inspectStateRows(fixture.databasePath, "job_payloads");
      const [idempotency] = inspectStateRows(fixture.databasePath, "idempotency_keys");
      expect(job).toMatchObject({ request_hash: "request-bound", job_id: "job-atomic" });
      expect(payload).toMatchObject({ job_id: "job-atomic" });
      expect(idempotency).toMatchObject({ request_hash: "request-bound", job_id: "job-atomic" });
    } finally {
      fixture.close();
    }
  });

  it("passes a frozen public facade with no runtime path to internal mutation", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(tx => {
        const reflected = Reflect.ownKeys(tx).sort();
        expect(Object.isFrozen(tx)).toBe(true);
        expect(Object.getPrototypeOf(tx)).toBeNull();
        expect(reflected).toEqual([
          "acquireLease", "assertLease", "createIdempotentJob",
          "onCommit", "onRollback", "releaseLease", "renewLease"
        ]);
        const unsafe = tx as any;
        for (const method of ["acceptBoundDecision", "insertJob", "validateCommit", "runCommitHooks"]) {
          expect(unsafe[method]).toBeUndefined();
          expect(() => unsafe[method]()).toThrow(TypeError);
          expect(Reflect.set(tx as object, method, () => undefined)).toBe(false);
        }
        const original = tx.createIdempotentJob;
        expect(Reflect.set(tx as object, "createIdempotentJob", () => ({ fabricated: true }))).toBe(false);
        expect(tx.createIdempotentJob).toBe(original);
        tx.createIdempotentJob(fixtureJob("facade", "facade-hash"));
      });
      expect(fixture.store.getJob("job-facade")?.jobId).toBe("job-facade");
    } finally {
      fixture.close();
    }
  });

  it("replays the exact existing job for a repeated idempotency key", () => {
    const fixture = openFixtureStateStore();
    try {
      const first = fixture.store.transaction(tx => tx.createIdempotentJob(
        fixtureJob("first", "replay-hash", { idempotencyKey: "replay-key" })
      ));
      const replay = fixture.store.transaction(tx => tx.createIdempotentJob(
        fixtureJob("ignored", "replay-hash", { idempotencyKey: "replay-key" })
      ));
      expect(replay.created).toBe(false);
      expect({ ...replay, created: true }).toEqual(first);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("rejects a repeated idempotency key that carries a different request", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(tx => tx.createIdempotentJob(
        fixtureJob("original", "hash-a", { idempotencyKey: "shared-key" })
      ));
      expect(() => fixture.store.transaction(tx => tx.createIdempotentJob(
        fixtureJob("other", "hash-b", { idempotencyKey: "shared-key" })
      ))).toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("does not roll back committed data or run rollback hooks when a commit hook throws", () => {
    const fixture = openFixtureStateStore();
    let rollbackHookRan = false;
    try {
      expect(() => fixture.store.transaction(tx => {
        tx.createIdempotentJob(fixtureJob("post-commit", "hash"));
        tx.onRollback(() => { rollbackHookRan = true; });
        tx.onCommit(() => { throw new Error("hook-failed"); });
      })).toThrowError(expect.objectContaining({ code: "post_commit_failure" }));
      expect(rollbackHookRan).toBe(false);
      expect(fixture.store.getJob("job-post-commit")?.jobId).toBe("job-post-commit");
    } finally {
      fixture.close();
    }
  });

  it("fails closed for async callbacks and invalidates the transaction object", async () => {
    const fixture = openFixtureStateStore();
    let delayed: Promise<void> | undefined;
    try {
      expect(() => fixture.store.transaction(tx => {
        delayed = Promise.resolve().then(() => {
          expect(() => tx.createIdempotentJob(fixtureJob("late-async", "h")))
            .toThrowError(expect.objectContaining({ code: "transaction_closed" }));
        });
        return delayed;
      })).toThrowError(expect.objectContaining({ code: "async_transaction" }));
      await delayed;
      expect(fixture.store.getJob("job-late-async")).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("rejects non-JSON values and a malformed persisted job spec", () => {
    const fixture = openFixtureStateStore();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    try {
      for (const operationSpec of [{ value: Number.NaN }, { value: Infinity }, { value: undefined }, cyclic]) {
        expect(() => fixture.store.transaction(tx => tx.createIdempotentJob({
          ...fixtureJob("invalid-json", "hash"), operationSpec
        }))).toThrowError(expect.objectContaining({ code: "invalid_json" }));
      }
      fixture.store.transaction(tx => tx.createIdempotentJob(fixtureJob("corrupt-job", "hash")));
      corruptJobOperationSpec(fixture.databasePath, "job-corrupt-job", "null");
      expect(() => fixture.store.getJob("job-corrupt-job"))
        .toThrowError(expect.objectContaining({ code: "state_corrupt" }));
    } finally {
      fixture.close();
    }
  });

  it("reports typed idempotency conflicts", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(tx => tx.createIdempotentJob(fixtureJob("first", "hash-1", { idempotencyKey: "same" })));
      expect(() => fixture.store.transaction(tx =>
        tx.createIdempotentJob(fixtureJob("second", "hash-2", { idempotencyKey: "same" }))))
        .toThrowError(expect.objectContaining<StateStoreError>({ code: "idempotency_conflict" }));
    } finally {
      fixture.close();
    }
  });
});
