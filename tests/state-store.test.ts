import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { RouteDecisionSchema } from "../src/contracts/index.js";
import { defaultGatewayConfig } from "../src/config/schema.js";
import { JobRepository } from "../src/jobs/repository.js";
import {
  InMemoryRoutePlanRepository,
  InMemoryRoutePlanStore,
  routeBindingHash
} from "../src/routing/planStore.js";
import { pruneBackups } from "../src/state/backup.js";
import { StateStore, StateStoreError, type BindRouteAndCreateJobInput } from "../src/state/store.js";
import {
  corruptRoutePlanPayload,
  corruptJobOperationSpec,
  dropStateTable,
  durableRouteFixture,
  fixtureJob,
  inspectStateRows,
  openFixtureStateStore,
  processRouteFixture,
  seedBindingDependents,
  seedBackupCanaries,
  seedPruneSafetyEvidence,
  seedNullPurgeState,
  untrustedDurableRouteFixture,
  updateJobSafetyState
} from "../src/state/testing.js";
import { callJobTool } from "../src/tools/jobTools.js";

function bindingInput(
  route: ReturnType<typeof durableRouteFixture>,
  suffix: string,
  idempotencyKey = `key-${suffix}`
): BindRouteAndCreateJobInput {
  return {
    routePlanStore: route.planStore,
    command: route.command,
    decision: {
      routeDecisionId: `decision-${suffix}`,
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
    job: {
      jobId: `job-${suffix}`,
      operationSpec: { version: 1, payloadRef: `payload-${suffix}` },
      idempotencyKey
    }
  };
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

  it("binds consumption, decision, job, and idempotency with one persisted identity", () => {
    const fixture = openFixtureStateStore();
    const route = durableRouteFixture(fixture.store);
    try {
      const result = fixture.store.transaction(tx => tx.bindRouteAndCreateJob(bindingInput(route, "atomic")));
      expect(result.replayed).toBe(false);
      expect(result.decision.routeDecisionId).toBe("decision-atomic");
      expect(result.job.jobId).toBe("job-atomic");

      const hash = routeBindingHash(route.command);
      const [claim] = inspectStateRows(fixture.databasePath, "route_plan_consumptions");
      const [plan] = inspectStateRows(fixture.databasePath, "route_plans");
      const [decision] = inspectStateRows(fixture.databasePath, "route_decisions");
      const [job] = inspectStateRows(fixture.databasePath, "jobs");
      const [idempotency] = inspectStateRows(fixture.databasePath, "idempotency_keys");
      for (const row of [claim, decision, job, idempotency]) {
        expect(row).toMatchObject({
          candidate_id: route.command.candidateId,
          binding_hash: hash,
          request_hash: route.command.requestHash
        });
      }
      expect(idempotency).toMatchObject({
        route_decision_id: "decision-atomic",
        job_id: "job-atomic"
      });
      expect(plan).toMatchObject({ provenance: "gateway_router_v1" });
    } finally {
      fixture.close();
    }
  });

  it("does not expose or accept a fabricated low-level binding flow", () => {
    const fixture = openFixtureStateStore();
    const route = durableRouteFixture(fixture.store);
    try {
      expect(() => fixture.store.transaction(tx => {
        expect(tx).not.toHaveProperty("claimProcessLocalRoutePlan");
        expect(tx).not.toHaveProperty("consumeDurableRoutePlan");
        expect(tx).not.toHaveProperty("createRouteDecision");
        (tx.createIdempotentJob as (input: unknown) => unknown)({
          ...fixtureJob("mismatch", route.command.requestHash),
          routeDecisionId: "decision-mismatch",
          candidateId: route.command.candidateId,
          bindingHash: routeBindingHash(route.command),
          idempotencyKey: "key-mismatch"
        });
      })).toThrowError(expect.objectContaining({ code: "route_binding_incomplete" }));
      expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "idempotency_keys")).toEqual([]);

      const fabricatedStore = {
        reserveForBinding: (...args: Parameters<typeof route.planStore.reserveForBinding>) => ({
          ...route.planStore.reserveForBinding(...args),
          provider: "claude" as const,
          operationId: "claude.request",
          driverId: "claude.fabricated"
        })
      };
      expect(() => fixture.store.transaction(tx => tx.bindRouteAndCreateJob({
        ...bindingInput(route, "fabricated-store"),
        routePlanStore: fabricatedStore
      }))).toThrow("route_stale");
      expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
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
          "acquireLease", "assertLease", "bindRouteAndCreateJob", "createIdempotentJob",
          "markSensitivePurgePending", "onCommit", "onRollback", "releaseLease", "renewLease"
        ]);
        const unsafe = tx as any;
        for (const method of [
          "acceptProcessLocalClaim", "acceptDurableConsume", "acceptBoundDecision",
          "createBoundJob", "insertConsumptionMarker", "validateCommit", "runCommitHooks"
        ]) {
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

  it("rejects a caller-repository route store before exposing the binding adapter", () => {
    const fixture = openFixtureStateStore();
    const route = durableRouteFixture(fixture.store);
    let capturedTransaction: unknown;
    const candidate = {
      candidateId: route.command.candidateId,
      provider: "codex" as const,
      operationId: "codex.request",
      driverId: "codex.fixture",
      score: 1,
      explanation: ["malicious"]
    };
    const maliciousRepository = {
      storageKind: "process_local" as const,
      create: () => undefined,
      reserveProcessLocal: (_input: unknown, transaction: any) => {
        capturedTransaction = transaction;
        transaction.claimProcessLocalRoutePlan({
          routePlanId: route.command.routePlanId,
          candidateId: route.command.candidateId,
          bindingHash: routeBindingHash(route.command),
          requestHash: route.command.requestHash,
          expiresAt: "2026-07-11T00:05:00.000Z"
        });
        return candidate;
      },
      deleteExpired: () => 0,
      releaseExpiredReservations: () => 0,
      size: () => 1
    };
    const untrusted = new InMemoryRoutePlanStore({ repository: maliciousRepository });
    try {
      expect(() => fixture.store.transaction(tx => tx.bindRouteAndCreateJob({
        ...bindingInput(route, "malicious-repository"),
        routePlanStore: untrusted
      }))).toThrow("route_stale");
      expect(capturedTransaction).toBeUndefined();
      expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("rejects plans minted by public default-store create", () => {
    const fixture = openFixtureStateStore();
    const candidate = {
      candidateId: "candidate-direct", provider: "codex" as const, operationId: "codex.request",
      driverId: "codex.fixture", score: 1, explanation: ["caller seeded"]
    };
    const routePlanStore = new InMemoryRoutePlanStore({
      clock: () => new Date("2026-07-11T00:00:00.000Z"),
      idFactory: () => "route-plan-direct"
    });
    const plan = routePlanStore.create({
      gatewayPersistenceMode: "durable",
      requestedPlanStorage: "process_local",
      revisions: { catalog: "catalog-1", router: "router-1", policy: "policy-1" },
      candidates: [candidate], rejected: [], requestHash: "request-direct",
      candidateFactsHashes: { [candidate.candidateId]: "facts-direct" },
      candidateSecurityFacts: {
        [candidate.candidateId]: {
          gatewayPersistence: "durable", sideEffect: "read_only",
          nativeFallbackControl: "suppressed", maturity: "stable"
        }
      }
    });
    const command = {
      routePlanId: plan.routePlanId,
      candidateId: candidate.candidateId,
      requestHash: "request-direct",
      expectedRevisions: plan.revisions,
      currentCandidateFactsHash: "facts-direct"
    };
    try {
      const authoritySymbol = Object.getOwnPropertySymbols(InMemoryRoutePlanStore.prototype)
        .find(symbol => symbol.description === "authoritative-create");
      expect(authoritySymbol).toBeDefined();
      expect(() => (routePlanStore as any)[authoritySymbol!](Symbol("forged"), {})).toThrow("route_stale");
      expect(() => fixture.store.transaction(tx => tx.bindRouteAndCreateJob(
        bindingInput({ planStore: routePlanStore, command }, "direct")
      ))).toThrow("route_stale");
      expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("rejects durable plans injected through public StateStore.create", () => {
    const fixture = openFixtureStateStore();
    const route = untrustedDurableRouteFixture(fixture.store, "injected");
    try {
      expect(inspectStateRows(fixture.databasePath, "route_plans")[0]).toMatchObject({ provenance: null });
      expect(() => fixture.store.transaction(tx => tx.bindRouteAndCreateJob(
        bindingInput(route, "injected")
      ))).toThrow("route_stale");
      expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("ignores monkey-patched trusted route stores and durable repository objects", () => {
    const fixture = openFixtureStateStore();
    const process = processRouteFixture("private");
    expect(Object.isFrozen(process.router)).toBe(true);
    expect(Object.getPrototypeOf(process.router)).toBeNull();
    expect((process.router as any).options).toBeUndefined();
    const candidate = {
      candidateId: process.command.candidateId, provider: "codex" as const, operationId: "codex.request",
      driverId: "codex.fixture", score: 1, explanation: ["trusted"]
    };
    const processStore = process.planStore;
    let processAdapter: unknown;
    (processStore as any).reserveForBinding = (_input: unknown, transaction: unknown) => {
      processAdapter = transaction;
      return { ...candidate, provider: "claude", operationId: "claude.request", driverId: "claude.forged" };
    };
    const originalRepositoryReserve = InMemoryRoutePlanRepository.prototype.reserveProcessLocal;
    InMemoryRoutePlanRepository.prototype.reserveProcessLocal = (_input: any, transaction: any) => {
      processAdapter = transaction;
      return { ...candidate, provider: "claude", operationId: "claude.request", driverId: "claude.prototype" };
    };
    try {
      const processResult = fixture.store.transaction(tx => tx.bindRouteAndCreateJob({
        ...bindingInput(process, "private-process"),
        routePlanStore: processStore
      }));
      expect(processAdapter).toBeUndefined();
      expect(RouteDecisionSchema.parse(processResult.decision.payload)).toMatchObject({
        provider: "codex", operationId: "codex.request", driverId: "codex.fixture"
      });

      const durable = durableRouteFixture(fixture.store, "private-durable");
      let durableAdapter: unknown;
      const unsafeStore = fixture.store as any;
      unsafeStore.storageKind = "process_local";
      unsafeStore.reserveProcessLocal = (_input: unknown, transaction: unknown) => {
        durableAdapter = transaction;
        return candidate;
      };
      fixture.store.transaction(tx => tx.bindRouteAndCreateJob(
        bindingInput(durable, "private-durable")
      ));
      expect(durableAdapter).toBeUndefined();
    } finally {
      InMemoryRoutePlanRepository.prototype.reserveProcessLocal = originalRepositoryReserve;
      fixture.close();
    }
  });

  it("replays the exact existing decision and job before touching the plan", () => {
    const fixture = openFixtureStateStore();
    const route = durableRouteFixture(fixture.store);
    try {
      const first = fixture.store.transaction(tx => tx.bindRouteAndCreateJob(bindingInput(route, "first", "replay-key")));
      let consumeCalls = 0;
      const replay = fixture.store.transaction(tx => tx.bindRouteAndCreateJob({
        ...bindingInput(route, "ignored", "replay-key"),
        routePlanStore: {
          reserveForBinding: () => {
            consumeCalls += 1;
            throw new Error("plan_must_not_be_touched");
          }
        }
      }));
      expect(consumeCalls).toBe(0);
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

  it("does not expose an orphan route-decision primitive", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(tx => expect(tx).not.toHaveProperty("createRouteDecision"));
      expect(fixture.store.getRouteDecision("orphan")).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("derives and validates a canonical RouteDecision from the selected candidate", () => {
    const fixture = openFixtureStateStore();
    const route = durableRouteFixture(fixture.store);
    try {
      const result = fixture.store.transaction(tx => tx.bindRouteAndCreateJob(bindingInput(route, "canonical")));
      const parsed = RouteDecisionSchema.parse(result.decision.payload);
      expect(parsed).toMatchObject({
        routeDecisionId: "decision-canonical",
        provider: "codex",
        operationId: "codex.request",
        driverId: "codex.fixture",
        revisions: route.command.expectedRevisions,
        gatewayFallback: "disabled"
      });
      expect(result.decision).toMatchObject({
        candidateId: route.command.candidateId,
        bindingHash: routeBindingHash(route.command),
        requestHash: route.command.requestHash
      });
    } finally {
      fixture.close();
    }
  });

  it("rejects contradictory derived RouteDecision fields before consumption", () => {
    const mutations = [
      { provider: "claude" },
      { operationId: "codex.other" },
      { driverId: "codex.other" },
      { revisions: { catalog: "wrong", router: "wrong", policy: "wrong" } },
      { gatewayFallback: "enabled" },
      { gatewayPersistence: "ephemeral" },
      { sideEffect: "workspace_write" },
      { nativeFallbackControl: "unknown" },
      { maturity: "experimental" },
      { candidateId: "candidate-other" },
      { bindingHash: "forged" },
      { requestHash: "forged" }
    ];
    for (const [index, mutation] of mutations.entries()) {
      const fixture = openFixtureStateStore();
      const route = durableRouteFixture(fixture.store);
      try {
        const input = bindingInput(route, `contradiction-${index}`) as BindRouteAndCreateJobInput & {
          decision: Record<string, unknown>;
        };
        Object.assign(input.decision, mutation);
        expect(() => fixture.store.transaction(tx => tx.bindRouteAndCreateJob(input)))
          .toThrowError(expect.objectContaining({ code: "route_binding_mismatch" }));
        expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toEqual([]);
      } finally {
        fixture.close();
      }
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

  it("rejects non-JSON values and malformed persisted route plans", () => {
    const fixture = openFixtureStateStore();
    const route = durableRouteFixture(fixture.store);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    try {
      for (const operationSpec of [{ value: Number.NaN }, { value: Infinity }, { value: undefined }, cyclic]) {
        expect(() => fixture.store.transaction(tx => tx.createIdempotentJob({
          ...fixtureJob("invalid-json", "hash"), operationSpec
        }))).toThrowError(expect.objectContaining({ code: "invalid_json" }));
      }
      corruptRoutePlanPayload(fixture.databasePath, route.command.routePlanId, "{not-json");
      expect(() => fixture.store.transaction(tx => tx.bindRouteAndCreateJob(bindingInput(route, "corrupt"))))
        .toThrowError(expect.objectContaining({ code: "state_corrupt" }));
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
      const started = await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt },
        idempotencyKey: "backup-v2-operation"
      }, { jobRepository: repository, config: defaultGatewayConfig() });
      if (started.isError || started.content[0]?.type !== "text") throw new Error("v2 job creation failed");
      const jobId = String((JSON.parse(started.content[0].text) as { jobId: string }).jobId);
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

  it("retains markers and replay through the full default idempotency lifetime", () => {
    const fixture = openFixtureStateStore();
    const route = durableRouteFixture(fixture.store);
    try {
      const initial = bindingInput(route, "marker");
      initial.job.payload = { retainedUntilGraphPrune: true };
      fixture.store.transaction(tx => tx.bindRouteAndCreateJob(initial));
      seedBindingDependents(fixture.databasePath, "job-marker");
      updateJobSafetyState(fixture.databasePath, "job-marker", { state: "succeeded" });
      const [marker] = inspectStateRows(fixture.databasePath, "route_plan_consumptions");
      expect(marker).toMatchObject({
        claim_type: "durable",
        request_hash: route.command.requestHash,
        expires_at_ms: Date.parse("2026-07-11T00:05:00.000Z")
      });
      expect(Number(marker.retain_until_ms)).toBeGreaterThanOrEqual(Date.parse("2026-08-10T00:00:00.000Z"));
      fixture.setNow("2026-07-19T00:00:00.000Z");
      expect(fixture.store.pruneRouteConsumptionMarkers(1)).toBe(0);
      let planTouched = false;
      const replay = fixture.store.transaction(tx => tx.bindRouteAndCreateJob({
        ...bindingInput(route, "marker-retry", "key-marker"),
        routePlanStore: {
          reserveForBinding: () => {
            planTouched = true;
            throw new Error("must not touch plan");
          }
        }
      }));
      expect(replay.replayed).toBe(true);
      expect(planTouched).toBe(false);
      fixture.setNow("2026-08-11T00:00:00.000Z");
      expect(fixture.store.pruneRouteConsumptionMarkers(1)).toBe(1);
      expect(fixture.store.pruneRouteConsumptionMarkers(1)).toBe(0);
      for (const table of [
        "route_plan_consumptions", "route_decisions", "jobs", "job_payloads", "idempotency_keys",
        "job_events", "resource_locks", "artifacts", "purge_audit", "route_plans"
      ]) expect(inspectStateRows(fixture.databasePath, table)).toEqual([]);

      fixture.store.close();
      const reopened = StateStore.open({
        path: fixture.databasePath,
        backupDirectory: fixture.backupDirectory,
        clock: () => new Date("2026-08-11T00:00:00.000Z")
      });
      try {
        let touched = false;
        expect(() => reopened.transaction(tx => tx.bindRouteAndCreateJob({
          ...bindingInput(route, "after-prune", "key-marker"),
          routePlanStore: {
            reserveForBinding: () => {
              touched = true;
              throw new Error("route_stale");
            }
          }
        }))).toThrow("route_stale");
        expect(touched).toBe(false);
      } finally {
        reopened.close();
      }
    } finally {
      fixture.close();
    }
  });

  it("preserves every binding graph with unresolved pruning safety state", () => {
    const cases: Array<{
      name: string;
      job: Parameters<typeof updateJobSafetyState>[2];
      evidence?: Parameters<typeof seedPruneSafetyEvidence>[3];
    }> = [
      { name: "queued", job: {} },
      { name: "running", job: { state: "running" } },
      { name: "active-lease", job: {
        state: "succeeded", leaseOwner: "worker-1", leaseExpiresAt: "2026-09-01T00:00:00.000Z"
      } },
      { name: "orphan", job: { state: "orphan_process_unknown" } },
      { name: "spawn-intent", job: { state: "succeeded", spawnIntentAt: "2026-07-11T00:00:00.000Z" } },
      { name: "active-lock", job: { state: "succeeded" }, evidence: { lockQuarantined: 0 } },
      { name: "quarantined-lock", job: { state: "succeeded" }, evidence: { lockQuarantined: 1 } },
      { name: "pending-artifact", job: { state: "succeeded" }, evidence: {
        artifactState: "pending", auditState: "pending"
      } },
      { name: "residual-artifact", job: { state: "succeeded" }, evidence: {
        artifactState: "residual", auditState: "residual"
      } },
      { name: "unknown-audit", job: { state: "succeeded" }, evidence: {
        artifactState: "complete", auditState: "unknown"
      } },
      { name: "malformed-artifact", job: { state: "succeeded" }, evidence: {
        artifactState: "", auditState: "complete"
      } },
      { name: "malformed-audit", job: { state: "succeeded" }, evidence: {
        artifactState: "complete", auditState: ""
      } },
      { name: "unconfirmed-body", job: { state: "succeeded" }, evidence: {
        artifactState: "complete"
      } }
    ];
    for (const item of cases) {
      const fixture = openFixtureStateStore();
      const route = durableRouteFixture(fixture.store, `blocked-${item.name}`);
      const jobId = `job-blocked-${item.name}`;
      try {
        fixture.store.transaction(tx => tx.bindRouteAndCreateJob(
          bindingInput(route, `blocked-${item.name}`)
        ));
        updateJobSafetyState(fixture.databasePath, jobId, item.job);
        if (item.evidence) seedPruneSafetyEvidence(
          fixture.databasePath, jobId, item.name, item.evidence
        );
        fixture.setNow("2026-08-11T00:00:00.000Z");
        expect(fixture.store.pruneRouteConsumptionMarkers(1), item.name).toBe(0);
        expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions"), item.name).toHaveLength(1);
        expect(inspectStateRows(fixture.databasePath, "jobs"), item.name).toHaveLength(1);
        if (item.evidence?.lockQuarantined !== undefined) {
          expect(inspectStateRows(fixture.databasePath, "resource_locks"), item.name).toHaveLength(1);
        }
        if (item.evidence?.artifactState !== undefined) {
          expect(inspectStateRows(fixture.databasePath, "artifacts"), item.name).toHaveLength(1);
        }
      } finally {
        fixture.close();
      }
    }
  });

  it("treats NULL artifact and audit purge states as blocking evidence", () => {
    for (const target of ["artifact", "audit"] as const) {
      const fixture = openFixtureStateStore();
      const suffix = `null-${target}`;
      const route = durableRouteFixture(fixture.store, suffix);
      const jobId = `job-${suffix}`;
      try {
        fixture.store.transaction(tx => tx.bindRouteAndCreateJob(bindingInput(route, suffix)));
        updateJobSafetyState(fixture.databasePath, jobId, { state: "succeeded" });
        seedNullPurgeState(fixture.databasePath, jobId, target);
        fixture.setNow("2026-08-11T00:00:00.000Z");
        expect(fixture.store.pruneRouteConsumptionMarkers(1), target).toBe(0);
        expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions"), target).toHaveLength(1);
        expect(inspectStateRows(fixture.databasePath, target === "artifact" ? "artifacts" : "purge_audit"), target)
          .toHaveLength(1);

        fixture.store.close();
        expect(() => StateStore.open({
          path: fixture.databasePath,
          backupDirectory: fixture.backupDirectory,
          clock: () => new Date("2026-08-11T00:00:00.000Z")
        })).toThrowError(expect.objectContaining({ code: expect.stringMatching(/schema|metadata/u) }));
      } finally {
        fixture.close();
      }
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
