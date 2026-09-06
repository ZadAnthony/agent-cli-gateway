import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { RouteDecisionSchema } from "../src/contracts/index.js";
import { defaultGatewayConfig } from "../src/config/schema.js";
import { ExecutionService, type ExecutionCreateRequest } from "../src/execution/service.js";
import { JobRepository } from "../src/jobs/repository.js";
import { driverEnforcementMatrix } from "../src/policy/enforcementMatrix.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import type { BindingFacts, ExecutionCreateRequest as _ExecutionCreateRequest } from "../src/execution/service.js";
import { pruneBackups } from "../src/state/backup.js";
import { StateStore, StateStoreError, type CreateBoundJobInput } from "../src/state/store.js";
import {
  corruptJobOperationSpec,
  dropStateTable,
  fixtureBoundJob,
  fixtureJob,
  inspectStateRows,
  openFixtureStateStore,
  seedBackupCanaries
} from "../src/state/testing.js";

const REQUEST_HASH = "request-bound";

function bindingInput(suffix: string, idempotencyKey = `key-${suffix}`): CreateBoundJobInput {
  const input = fixtureBoundJob(suffix, REQUEST_HASH);
  return {
    ...input,
    decision: { ...input.decision, routeDecisionId: `decision-${suffix}` },
    job: { ...input.job, idempotencyKey }
  };
}

const backupConfig = defaultGatewayConfig();
const backupPolicy = normalizeExecutionPolicy({
  gatewayPersistenceMode: "durable",
  sideEffect: "read_only",
  memory: "disabled"
}, { provider: "codex" });

function backupBindingFacts(): BindingFacts {
  return {
    catalogRevision: "backup-catalog",
    policyRevision: "backup-policy",
    candidates: [{
      provider: "codex",
      operationId: "codex.request",
      driverId: "codex.exec_review",
      availability: "available",
      maturity: "stable",
      driverMaturity: "stable",
      disposition: "exposed",
      registered: true,
      authentication: "ready",
      requestedModelEligibility: "eligible",
      inputModalities: ["text"],
      operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace", networkDomains: [], tools: [] },
      policyDescriptor: driverEnforcementMatrix["codex.exec_review"].descriptor,
      nativeFallbackControl: "verified_absent",
      actualModelVerification: true
    }],
    enabledProviders: ["codex"],
    experimentalOperationOptIns: []
  };
}

function v2BackupJob(repository: JobRepository, prompt: string) {
  const service = new ExecutionService({
    repository,
    config: backupConfig,
    bindingRevision: "backup-router",
    bindingFacts: () => backupBindingFacts(),
    driverBinding: () => ({
      descriptorHash: "backup-descriptor",
      discoveryRevision: "backup-discovery",
      evidenceHashes: ["backup-evidence"]
    })
  });
  return service.createJob({
    requestId: "backup-v2-operation",
    publicOperation: "agent_run",
    responseMode: "async",
    route: { provider: "codex", operationId: "codex.request" },
    arguments: { prompt, cwd: process.cwd() },
    policy: backupPolicy,
    modelPolicy: "provider_default",
    idempotencyKey: "backup-v2-operation"
  }).job;
}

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

  it("binds decision, job, and idempotency with one persisted request identity", () => {
    const fixture = openFixtureStateStore();
    try {
      const result = fixture.store.transaction(tx => tx.createBoundJob(bindingInput("atomic")));
      expect(result.replayed).toBe(false);
      expect(result.decision.routeDecisionId).toBe("decision-atomic");
      expect(result.job.jobId).toBe("job-atomic");

      const [decision] = inspectStateRows(fixture.databasePath, "route_decisions");
      const [job] = inspectStateRows(fixture.databasePath, "jobs");
      const [idempotency] = inspectStateRows(fixture.databasePath, "idempotency_keys");
      for (const row of [decision, job, idempotency]) {
        expect(row).toMatchObject({ request_hash: REQUEST_HASH });
      }
      expect(idempotency).toMatchObject({ route_decision_id: "decision-atomic", job_id: "job-atomic" });
      expect(job).toMatchObject({ route_decision_id: "decision-atomic" });
    } finally {
      fixture.close();
    }
  });

  it("refuses a job that names a decision without an idempotency key", () => {
    const fixture = openFixtureStateStore();
    try {
      expect(() => fixture.store.transaction(tx => {
        expect(tx).not.toHaveProperty("createRouteDecision");
        (tx.createIdempotentJob as (input: unknown) => unknown)({
          ...fixtureJob("mismatch", REQUEST_HASH),
          routeDecisionId: "decision-mismatch"
        });
      })).toThrowError(expect.objectContaining({ code: "route_binding_incomplete" }));
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "idempotency_keys")).toEqual([]);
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
          "acquireLease", "assertLease", "createBoundJob", "createIdempotentJob",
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

  it("replays the exact existing decision and job for a repeated idempotency key", () => {
    const fixture = openFixtureStateStore();
    try {
      const first = fixture.store.transaction(tx => tx.createBoundJob(bindingInput("first", "replay-key")));
      const replay = fixture.store.transaction(tx => tx.createBoundJob(bindingInput("ignored", "replay-key")));
      expect(replay.replayed).toBe(true);
      expect(replay.decision).toEqual(first.decision);
      expect({ ...replay.job, created: true }).toEqual(first.job);
      expect(replay.job.created).toBe(false);
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toHaveLength(1);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("rejects a repeated idempotency key that carries a different request", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(tx => tx.createBoundJob(bindingInput("original", "shared-key")));
      expect(() => fixture.store.transaction(tx => tx.createBoundJob({
        ...bindingInput("other", "shared-key"),
        requestHash: "request-other"
      }))).toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("does not expose an orphan route-decision primitive", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(tx => expect(tx).not.toHaveProperty("createRouteDecision"));
      expect(fixture.store.getRouteDecision("orphan")).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("stores the caller's binding as a canonical RouteDecision", () => {
    const fixture = openFixtureStateStore();
    try {
      const result = fixture.store.transaction(tx => tx.createBoundJob(bindingInput("canonical")));
      const parsed = RouteDecisionSchema.parse(result.decision.payload);
      expect(parsed).toMatchObject({
        routeDecisionId: "decision-canonical",
        provider: "codex",
        operationId: "codex.request",
        driverId: "codex.fixture",
        revisions: { catalog: "catalog-1", router: "router-1", policy: "policy-1" },
        gatewayFallback: "disabled"
      });
      expect(result.decision).toMatchObject({ requestHash: REQUEST_HASH });
    } finally {
      fixture.close();
    }
  });

  it("rejects derived and unknown route-decision fields supplied by the caller", () => {
    for (const [index, mutation] of [
      { gatewayFallback: "enabled" },
      { contractVersion: "9.9" },
      { candidateId: "candidate-other" },
      { routePlanId: "plan-other" }
    ].entries()) {
      const fixture = openFixtureStateStore();
      try {
        const input = bindingInput(`contradiction-${index}`) as CreateBoundJobInput & {
          decision: Record<string, unknown>;
        };
        Object.assign(input.decision, mutation);
        expect(() => fixture.store.transaction(tx => tx.createBoundJob(input)))
          .toThrowError(expect.objectContaining({ code: "route_binding_mismatch" }));
        expect(inspectStateRows(fixture.databasePath, "route_decisions")).toEqual([]);
      } finally {
        fixture.close();
      }
    }
  });

  it("rejects a route decision that does not satisfy the published contract", () => {
    const fixture = openFixtureStateStore();
    try {
      const input = bindingInput("invalid-decision") as CreateBoundJobInput & { decision: Record<string, unknown> };
      input.decision.maturity = "not-a-maturity";
      expect(() => fixture.store.transaction(tx => tx.createBoundJob(input)))
        .toThrowError(expect.objectContaining({ code: "invalid_json" }));
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toEqual([]);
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

  it("exports only validated sanitized control metadata", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(tx => tx.createIdempotentJob(fixtureJob("backup", "request-hash", {
        idempotencyKey: "secret-idempotency-key",
        operationSpec: { promptRef: "payload-1", secret: "CANARY_OPERATION_SECRET" },
        payload: { prompt: "CANARY_PROMPT", context: "CANARY_CONTEXT" }
      })));
      seedBackupCanaries(fixture.databasePath);
      fixture.store.leases.acquire("scanner", "CANARY_LEASE_SECRET", 1_000);

      const backupPath = fixture.store.createSanitizedBackup(fixture.backupDirectory, {
        now: new Date("2026-07-11T00:00:00Z")
      });
      const backup = readFileSync(backupPath, "utf8");
      expect(statSync(backupPath).mode & 0o777).toBe(0o600);
      expect(backup).toContain("job-backup");
      for (const forbidden of [
        "CANARY_OPERATION_SECRET", "CANARY_PROMPT", "CANARY_CONTEXT", "CANARY_PROVIDER_OUTPUT",
        "CANARY_ARTIFACT_BODY", "CANARY_LEASE_SECRET", "secret-idempotency-key", "operation_spec_json",
        "payload_json", "event_json", "manifest_json", "leaseOwner", "leases"
      ]) expect(backup).not.toContain(forbidden);
    } finally {
      fixture.close();
    }
  });

  it("exports the strict safe v2 OperationSpec projection and nulls a corrupt v2 spec", async () => {
    const fixture = openFixtureStateStore();
    const prompt = "BACKUP_V2_PROMPT_SECRET";
    try {
      const repository = new JobRepository(fixture.store);
      const job = v2BackupJob(repository, prompt);
      const jobId = job.jobId;
      const spec = repository.get(jobId)!.operationSpec as Record<string, unknown>;

      const backupPath = fixture.store.createSanitizedBackup(fixture.backupDirectory, {
        now: new Date("2026-07-11T00:00:00Z"),
        canaries: [prompt, String(spec.executionCwd)]
      });
      const backup = readFileSync(backupPath, "utf8");
      const exported = JSON.parse(backup) as { jobs: Array<Record<string, unknown>> };
      const row = exported.jobs.find(item => item.jobId === jobId);
      expect(row).toMatchObject({
        operationContractVersion: spec.contractVersion,
        operationStateSchemaVersion: spec.stateSchemaVersion,
        operationVersion: 2,
        operationGatewayPackageVersion: spec.gatewayPackageVersion,
        operationWorkerPackageVersion: spec.workerPackageVersion,
        operationAdapterId: spec.adapterId,
        operationAdapterRevision: spec.adapterRevision,
        operationId: spec.operationId,
        operationProvider: spec.provider,
        operationDriverId: spec.driverId,
        operationDriverRevision: spec.driverRevision,
        operationCatalogRevision: spec.catalogRevision,
        operationRouterRevision: spec.routerRevision,
        operationPolicyRevision: spec.policyRevision,
        operationExecutionConfigRevision: spec.executionConfigRevision,
        operationRouteDecisionId: spec.routeDecisionId,
        operationContextManifestId: spec.contextManifestId,
        operationPayloadId: spec.payloadId,
        operationArgumentDigest: spec.argumentDigest,
        operationCwdIdentity: spec.cwdIdentity
      });
      expect(row).not.toHaveProperty("operationExecutionCwd");
      for (const forbidden of [prompt, String(spec.executionCwd), "operation_spec_json", "payload_json"]) {
        expect(backup).not.toContain(forbidden);
      }

      const corrupt = { ...spec };
      delete corrupt.driverRevision;
      corruptJobOperationSpec(fixture.databasePath, jobId, JSON.stringify(corrupt));
      const corruptBackup = JSON.parse(readFileSync(
        fixture.store.createSanitizedBackup(fixture.backupDirectory, {
          now: new Date("2026-07-11T00:00:01Z")
        }),
        "utf8"
      )) as { jobs: Array<Record<string, unknown>> };
      expect(corruptBackup.jobs.find(item => item.jobId === jobId)).toMatchObject({
        operationVersion: null,
        operationDriverRevision: null,
        operationCwdIdentity: null
      });
    } finally {
      fixture.close();
    }
  });

  it("fails backup on missing schema or a detected canary without accepting a file", () => {
    const missing = openFixtureStateStore();
    try {
      dropStateTable(missing.databasePath, "sessions");
      expect(() => missing.store.createSanitizedBackup(missing.backupDirectory))
        .toThrowError(expect.objectContaining({ code: "backup_schema_mismatch" }));
    } finally {
      missing.close();
    }

    const canary = openFixtureStateStore();
    try {
      canary.store.transaction(tx => tx.createIdempotentJob(fixtureJob("CANARY_STABLE_ID", "hash")));
      const before = readdirSync(canary.backupDirectory, { recursive: false });
      expect(() => canary.store.createSanitizedBackup(canary.backupDirectory, {
        canaries: ["CANARY_STABLE_ID"]
      })).toThrowError(expect.objectContaining({ code: "backup_sanitization_failed" }));
      expect(readdirSync(canary.backupDirectory, { recursive: false })).toEqual(before);
    } finally {
      canary.close();
    }
  });

  it("rejects credential-shaped stable metadata without an explicit canary", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(tx => tx.createIdempotentJob(fixtureJob("sk-live-credential", "hash")));
      expect(() => fixture.store.createSanitizedBackup(fixture.backupDirectory))
        .toThrowError(expect.objectContaining({ code: "backup_sanitization_failed" }));
    } finally {
      fixture.close();
    }
  });

  it("prunes backups after the seven-day default", () => {
    const fixture = openFixtureStateStore();
    try {
      const old = join(fixture.backupDirectory, "state-2026-07-01T00-00-00-000Z.json");
      writeFileSync(old, "{}", { mode: 0o600 });
      chmodSync(old, 0o600);
      expect(pruneBackups(fixture.backupDirectory, new Date("2026-07-11T00:00:00Z"))).toContain(old);
      expect(() => statSync(old)).toThrow();
    } finally {
      fixture.close();
    }
  });

  it("does not recreate purge startup files or a backup directory for current schema state", () => {
    const fixture = openFixtureStateStore();
    let reopened: StateStore | undefined;
    try {
      fixture.store.close();
      rmSync(fixture.backupDirectory, { recursive: true, force: true });
      rmSync(join(fixture.directory, "purge-inspection.key"), { force: true });

      reopened = StateStore.open({
        path: fixture.databasePath,
        backupDirectory: fixture.backupDirectory,
        clock: () => new Date("2026-07-11T00:00:00.000Z")
      });

      expect(existsSync(fixture.backupDirectory)).toBe(false);
      expect(existsSync(join(fixture.directory, "purge-inspection.key"))).toBe(false);
    } finally {
      reopened?.close();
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
