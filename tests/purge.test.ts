import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ArtifactStore, type NormalizedArtifactManifest } from "../src/artifacts/store.js";
import { PurgeError, PurgeService } from "../src/persistence/purge.js";
import { fixtureJob, inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";
import { StateStore } from "../src/state/store.js";

const CANARY = "SENSITIVE_PURGE_CANARY";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const fixtures: Array<ReturnType<typeof openFixtureStateStore>> = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close();
});

async function seededFixture(suffix: string, gatewayOwnedRootKinds: readonly ("debug" | "residual")[] = []) {
  const fixture = openFixtureStateStore({ gatewayOwnedRootKinds });
  fixtures.push(fixture);
  const jobId = `job-purge-${suffix}`;
  fixture.store.transaction(transaction => transaction.createIdempotentJob(fixtureJob(`purge-${suffix}`, `hash-${suffix}`, {
    jobId,
    state: "succeeded",
    payload: { prompt: CANARY, context: `prefix-${CANARY}-suffix` },
    sensitivity: "sensitive"
  })));
  const database = new DatabaseSync(fixture.databasePath);
  try {
    database.prepare("INSERT INTO job_events(job_id, sequence, event_json) VALUES (?, 1, ?)")
      .run(jobId, JSON.stringify({ type: "output", text: CANARY }));
    database.prepare(`
      INSERT INTO artifacts(manifest_id, job_id, manifest_json, retention_class, purge_state)
      VALUES (?, ?, ?, 'sensitive', 'pending')
    `).run(`artifact-${suffix}`, jobId, JSON.stringify({ manifestId: `artifact-${suffix}` }));
  } finally {
    database.close();
  }

  const artifactStore = new ArtifactStore({ baseDir: join(fixture.directory, "artifacts") });
  const run = await artifactStore.createRun(`artifact-${suffix}`);
  const manifest: NormalizedArtifactManifest = {
    version: 1,
    manifestId: `artifact-${suffix}`,
    invocation: {
      provider: "grok", operation: "grok.request", driverRevision: "driver-r1",
      cwdIdentity: "sha256:cwd", policyRevisions: { catalog: "c1", router: "r1", policy: "p1" },
      argumentHashes: { prompt: "sha256:prompt" }
    },
    result: { ok: true, text: "public" }
  };
  await artifactStore.writeManifest(run, manifest);
  await writeFile(join(run.runDir, "sensitive-body.bin"), CANARY, { mode: 0o600 });

  return { fixture, jobId, artifactStore, run };
}

function service(
  input: Awaited<ReturnType<typeof seededFixture>>,
  store: StateStore = input.fixture.store,
  inspectionRoots = input.fixture.gatewayOwnedRoots
) {
  return new PurgeService({
    store,
    artifactStore: input.artifactStore,
    inspectionRoots,
    timeoutMs: 30,
    retryDelayMs: 2,
    owner: `purger-${input.jobId}`
  });
}

describe("PurgeService", () => {
  it("rejects omitted or duplicate roots against authoritative StateStore configuration", async () => {
    const input = await seededFixture("root-contract");
    expect(() => service(input, input.fixture.store, [])).toThrowError("authoritative inspection roots");
    expect(() => service(input, input.fixture.store, [
      ...input.fixture.gatewayOwnedRoots,
      input.fixture.gatewayOwnedRoots[0]!
    ])).toThrowError("authoritative inspection roots");
  });

  it("uses configured Gateway roots without caller self-certification", async () => {
    const input = await seededFixture("derived-material", ["debug"]);
    const root = input.fixture.gatewayOwnedRoots.find(item => item.kind === "debug")!.path;
    await writeFile(join(root, "copy.txt"), CANARY, { mode: 0o600 });

    await expect(service(input).purge(input.jobId))
      .rejects.toEqual(expect.objectContaining({ code: "purge_residual", purgeState: "residual" }));
  });

  it("fails closed when a configured root drifts to a symlink", async () => {
    const input = await seededFixture("root-drift", ["residual"]);
    const root = input.fixture.gatewayOwnedRoots.find(item => item.kind === "residual")!.path;
    const moved = `${root}-moved`;
    await rm(root, { recursive: true });
    await mkdir(moved, { mode: 0o700 });
    await symlink(moved, root);

    expect(() => service(input)).toThrowError("authoritative inspection roots");
  });

  it("fails closed when a configured root is replaced at the same canonical path", async () => {
    const input = await seededFixture("root-inode-drift", ["debug"]);
    const root = input.fixture.gatewayOwnedRoots.find(item => item.kind === "debug")!.path;
    await rm(root, { recursive: true });
    await mkdir(root, { mode: 0o700 });

    expect(() => service(input)).toThrowError("authoritative inspection roots");
  });

  it("survives restart after data deletion and still detects a configured residual copy", async () => {
    const input = await seededFixture("restart-proof", ["residual"]);
    const reader = new DatabaseSync(input.fixture.databasePath);
    reader.exec("BEGIN");
    reader.prepare("SELECT payload_json FROM job_payloads WHERE job_id = ?").get(input.jobId);
    await expect(service(input).purge(input.jobId)).rejects.toMatchObject({
      code: "purge_incomplete",
      purgeState: "pending"
    });
    const pending = inspectStateRows(input.fixture.databasePath, "purge_audit")[0]!;
    const keyPath = join(input.fixture.directory, "purge-inspection.key");
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(keyPath)).not.toContain(Buffer.from(CANARY));
    expect(String(pending.details_json)).not.toContain(CANARY);
    expect(JSON.parse(String(pending.details_json))).toMatchObject({
      phase: "checkpoint",
      proofVersion: 1,
      proofs: expect.arrayContaining([
        expect.objectContaining({ byteLength: expect.any(Number), digest: expect.any(String) })
      ])
    });

    reader.exec("ROLLBACK");
    reader.close();
    input.fixture.store.close();
    const residualRoot = input.fixture.gatewayOwnedRoots.find(item => item.kind === "residual")!.path;
    const copy = join(residualRoot, "post-delete.copy");
    await writeFile(copy, CANARY, { mode: 0o600 });
    const reopened = StateStore.open({
      path: input.fixture.databasePath,
      backupDirectory: input.fixture.backupDirectory,
      gatewayOwnedRoots: input.fixture.gatewayOwnedRoots.filter(item => item.kind !== "backup"),
      clock: () => new Date("2026-07-11T00:00:00.000Z")
    });
    try {
      const restarted = service(input, reopened);
      await expect(restarted.purge(input.jobId)).rejects.toMatchObject({
        code: "purge_residual",
        purgeState: "residual"
      });
      await rm(copy);
      await expect(restarted.purge(input.jobId)).resolves.toMatchObject({ purgeState: "complete" });
      expect(JSON.parse(String(inspectStateRows(input.fixture.databasePath, "purge_audit")[0]!.details_json)))
        .toEqual({ phase: "complete" });
    } finally {
      reopened.close();
    }
  });

  it("fails closed when a sensitive job has no non-empty inspection material", () => {
    const fixture = openFixtureStateStore();
    fixtures.push(fixture);
    fixture.store.transaction(transaction => transaction.createIdempotentJob(fixtureJob("empty-material", "hash-empty", {
      jobId: "job-purge-empty-material",
      state: "succeeded",
      payload: {},
      sensitivity: "sensitive"
    })));
    const lease = fixture.store.leases.acquire("purge:job-purge-empty-material", "empty-material", 1_000)!;
    expect(() => fixture.store.beginSensitivePurge("job-purge-empty-material", lease))
      .toThrowError(expect.objectContaining({ code: "purge_invalid" }));
    fixture.store.leases.release(lease);
  });

  it("keeps transient artifact removal failures pending and succeeds on retry", async () => {
    const input = await seededFixture("remove-retry");
    const original = input.artifactStore.removeManifest.bind(input.artifactStore);
    let attempts = 0;
    input.artifactStore.removeManifest = async manifestId => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient I/O");
      await original(manifestId);
    };
    const purge = service(input);

    await expect(purge.purge(input.jobId)).rejects.toEqual(expect.objectContaining({
      code: "purge_incomplete", purgeState: "pending"
    }));
    expect(input.fixture.store.getSensitivePurgeState(input.jobId)).toBe("pending");
    await expect(purge.purge(input.jobId)).resolves.toMatchObject({ purgeState: "complete" });
  });

  it("retries transient checkpoint I/O without marking a residual", async () => {
    const input = await seededFixture("checkpoint-retry");
    const original = input.fixture.store.checkpointTruncate.bind(input.fixture.store);
    let attempts = 0;
    input.fixture.store.checkpointTruncate = () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient checkpoint I/O");
      return original();
    };

    await expect(service(input).purge(input.jobId)).resolves.toMatchObject({ purgeState: "complete" });
    expect(attempts).toBeGreaterThan(1);
    expect(input.fixture.store.getSensitivePurgeState(input.jobId)).toBe("complete");
  });

  it("exposes an atomic terminal-commit contract for marking purge pending", () => {
    const fixture = openFixtureStateStore();
    fixtures.push(fixture);
    fixture.store.transaction(transaction => {
      transaction.createIdempotentJob(fixtureJob("terminal-pending", "hash-terminal", {
        jobId: "job-terminal-pending",
        state: "succeeded",
        payload: { prompt: CANARY },
        sensitivity: "sensitive"
      }));
      transaction.markSensitivePurgePending("job-terminal-pending");
    });

    expect(fixture.store.getSensitivePurgeState("job-terminal-pending")).toBe("pending");
  });

  it("durably transitions pending to complete after deleting all sensitive Gateway material", async () => {
    const input = await seededFixture("complete");
    const result = await service(input).purge(input.jobId);

    expect(result).toEqual({ jobId: input.jobId, purgeState: "complete" });
    expect(inspectStateRows(input.fixture.databasePath, "job_payloads")).toEqual([]);
    expect(inspectStateRows(input.fixture.databasePath, "job_events")).toEqual([]);
    expect(inspectStateRows(input.fixture.databasePath, "artifacts")).toEqual([
      expect.objectContaining({ manifest_json: "{}", purge_state: "complete" })
    ]);
    expect(inspectStateRows(input.fixture.databasePath, "purge_audit")).toEqual([
      expect.objectContaining({ job_id: input.jobId, state: "complete" })
    ]);
    await expect(stat(input.run.runDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(input.fixture.databasePath)).not.toContain(Buffer.from(CANARY));
    await expect(sidecarSize(`${input.fixture.databasePath}-wal`)).resolves.toBe(0);
    await expect(sidecarSize(`${input.fixture.databasePath}-shm`)).resolves.toBeGreaterThanOrEqual(0);
  });

  it("returns typed purge_incomplete and remains pending while a reader blocks truncation", async () => {
    const input = await seededFixture("reader");
    const reader = new DatabaseSync(input.fixture.databasePath);
    reader.exec("BEGIN");
    reader.prepare("SELECT payload_json FROM job_payloads WHERE job_id = ?").get(input.jobId);
    try {
      await expect(service(input).purge(input.jobId)).rejects.toEqual(expect.objectContaining({
        name: "PurgeError", code: "purge_incomplete", purgeState: "pending"
      }));
      expect(inspectStateRows(input.fixture.databasePath, "purge_audit")).toEqual([
        expect.objectContaining({ state: "pending" })
      ]);
      expect(await sidecarSize(`${input.fixture.databasePath}-wal`)).toBeGreaterThan(0);
    } finally {
      reader.exec("ROLLBACK");
      reader.close();
    }

    await expect(service(input).purge(input.jobId)).resolves.toMatchObject({ purgeState: "complete" });
  });

  it.each(["backup", "debug", "residual"] as const)("marks a proven %s copy residual and never claims complete", async kind => {
    const input = await seededFixture(kind, kind === "backup" ? [] : [kind]);
    const root = input.fixture.gatewayOwnedRoots.find(item => item.kind === kind)!.path;
    const copy = join(root, `${kind}.copy`);
    await writeFile(copy, CANARY, { mode: 0o600 });
    const purge = service(input);

    await expect(purge.purge(input.jobId)).rejects.toEqual(expect.objectContaining({
      code: "purge_residual", purgeState: "residual"
    }));
    expect(inspectStateRows(input.fixture.databasePath, "purge_audit")).toEqual([
      expect.objectContaining({ state: "residual" })
    ]);

    await rm(copy);
    await expect(purge.purge(input.jobId)).resolves.toMatchObject({ purgeState: "complete" });
  });

  it("treats WAL, SHM, copied sidecars, and temporary copies as residual inspection material", async () => {
    const input = await seededFixture("sidecars");
    const copiedSidecar = join(input.fixture.backupDirectory, "state.sqlite-wal.backup");
    await writeFile(copiedSidecar, CANARY, { mode: 0o600 });
    await expect(service(input).purge(input.jobId))
      .rejects.toEqual(expect.objectContaining({ code: "purge_residual" }));
    await rm(copiedSidecar);
  });

  it("is idempotent after complete and does not recreate sensitive material", async () => {
    const input = await seededFixture("idempotent");
    const purge = service(input);
    await purge.purge(input.jobId);
    await expect(purge.purge(input.jobId)).resolves.toEqual({ jobId: input.jobId, purgeState: "complete" });
    expect(inspectStateRows(input.fixture.databasePath, "job_payloads")).toEqual([]);
  });

  it("fails closed under purge lease contention and succeeds on retry", async () => {
    const input = await seededFixture("concurrent");
    const held = input.fixture.store.leases.acquire(`purge:${input.jobId}`, "other-purger", 1_000);
    expect(held).toBeDefined();
    await expect(service(input).purge(input.jobId)).rejects.toEqual(expect.objectContaining({
      code: "purge_incomplete", purgeState: "pending"
    }));
    expect(input.fixture.store.leases.release(held!)).toBe(true);
    await expect(service(input).purge(input.jobId)).resolves.toMatchObject({ purgeState: "complete" });
  });

  it("cannot mark complete through the generic setter or while sensitive rows remain", async () => {
    const input = await seededFixture("guarded-complete");
    const lease = input.fixture.store.leases.acquire(`purge:${input.jobId}`, "guard-test", 1_000)!;
    input.fixture.store.beginSensitivePurge(input.jobId, lease);
    expect(() => input.fixture.store.setSensitivePurgeState(input.jobId, "complete", lease))
      .toThrowError(expect.objectContaining({ code: "purge_invalid" }));
    expect(() => input.fixture.store.completeSensitivePurge(input.jobId, lease))
      .toThrowError(expect.objectContaining({ code: "purge_invalid" }));
    expect(input.fixture.store.leases.release(lease)).toBe(true);
  });

  it("refuses to start a sensitive purge for nonterminal or nonsensitive jobs", () => {
    const fixture = openFixtureStateStore();
    fixtures.push(fixture);
    fixture.store.transaction(transaction => {
      transaction.createIdempotentJob(fixtureJob("running", "hash-running", {
        jobId: "job-purge-running", state: "running", payload: { prompt: CANARY }, sensitivity: "sensitive"
      }));
      transaction.createIdempotentJob(fixtureJob("internal", "hash-internal", {
        jobId: "job-purge-internal", state: "succeeded", payload: { prompt: "public" }, sensitivity: "internal"
      }));
    });
    for (const jobId of ["job-purge-running", "job-purge-internal"]) {
      const lease = fixture.store.leases.acquire(`purge:${jobId}`, `guard-${jobId}`, 1_000)!;
      expect(() => fixture.store.beginSensitivePurge(jobId, lease))
        .toThrowError(expect.objectContaining({ code: "purge_invalid" }));
      expect(fixture.store.leases.release(lease)).toBe(true);
    }
  });

  it("exports a typed timeout/residual error", () => {
    expect(PurgeError).toBeTypeOf("function");
  });
});

async function sidecarSize(path: string): Promise<number> {
  try { return (await stat(path)).size; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}
