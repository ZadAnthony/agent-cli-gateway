import { describe, expect, it, vi } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { driverEnforcementMatrix } from "../src/policy/enforcementMatrix.js";
import { JobRepository } from "../src/jobs/repository.js";
import { JobWorker } from "../src/jobs/worker.js";
import { DriverRuntimeError } from "../src/providers/drivers/types.js";
import {
  ExecutionService,
  ExecutionServiceError,
  executionContextManifestId,
  executionRequestHash,
  type ExecutionCreateRequest
} from "../src/execution/service.js";
import { createGatewayRouterAuthority } from "../src/routing/planStore.js";
import type { RouterPlanInput } from "../src/routing/types.js";
import { inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";

const policy = normalizeExecutionPolicy({ gatewayPersistenceMode: "durable" }, { provider: "codex" });
const driverBinding = () => ({
  descriptorHash: "descriptor-task17",
  binarySha256: "binary-task17",
  discoveryRevision: "catalog-task17",
  evidenceHashes: ["evidence-task17"]
});

function request(mode: "manual" | "agent" | "auto", overrides: Partial<ExecutionCreateRequest> = {}): ExecutionCreateRequest {
  const { arguments: overriddenArguments, ...rest } = overrides;
  return {
    requestId: `request-${mode}`,
    publicOperation: "agent_run",
    responseMode: "async",
    route: mode === "manual"
      ? { mode, provider: "codex", operationId: "codex.request" }
      : mode === "auto"
        ? { mode }
        : { mode, routePlanId: "pending", candidateId: "pending", requestHash: "pending" },
    policy,
    modelPolicy: "provider_default",
    idempotencyKey: `key-${mode}`,
    ...rest,
    // Every execution names its own task directory; the Gateway process
    // directory is no longer a fallback.
    arguments: { cwd: process.cwd(), ...(overriddenArguments ?? { prompt: "fixture" }) }
  };
}

function routing(input: ExecutionCreateRequest, requestHash: string): RouterPlanInput {
  return {
    requestHash,
    catalogRevision: "catalog-task17",
    policyRevision: "policy-task17",
    requestedPlanStorage: "process_local",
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
      actualModelVerification: true,
      uniqueCapabilityFit: 1,
      taskAffinity: input.publicOperation === "agent_run" ? 1 : 0.5,
      quality: 0.5,
      speed: 0.5
    }],
    policy: input.policy,
    requiredInputModalities: ["text"],
    modelPolicy: input.modelPolicy,
    ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
    preference: "balanced",
    originProvider: "codex",
    offloadPolicy: "allow_primary",
    allowedProviders: ["codex"],
    deniedProviders: [],
    experimentalOperationOptIns: []
  };
}

describe("ExecutionService", () => {
  it.each([false, true])("cancels only its synchronous queued job (already aborted: %s)", async alreadyAborted => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17", providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const controller = new AbortController();
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding, signal: controller.signal });
      const other = service.createJob(request("auto", { idempotencyKey: "other-job" })).job;
      if (alreadyAborted) controller.abort();
      const running = service.execute(request("manual", { responseMode: "sync" }));
      await Promise.resolve();
      controller.abort();
      expect(await running).toMatchObject({ ok: false, code: "cancelled" });
      expect(repository.list().filter(job => job.jobId !== other.jobId)).toEqual([
        expect.objectContaining({ state: "cancelled", terminationConfirmed: true })
      ]);
      expect(repository.get(other.jobId)?.state).toBe("queued");
      expect(inspectStateRows(fixture.databasePath, "resource_locks")).toEqual([]);
    } finally { fixture.close(); }
  });

  it("does not apply a one-shot signal to an asynchronous durable submission", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17", providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const controller = new AbortController();
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding, signal: controller.signal });
      controller.abort();
      expect(await service.execute(request("manual"))).toMatchObject({ ok: true, job: { state: "queued" } });
      expect(repository.list()[0]?.state).toBe("queued");
    } finally { fixture.close(); }
  });

  it("awaits the detached handoff barrier before returning async acceptance", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17", providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      let release!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      const handoffJob = vi.fn(async () => { await barrier; });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding, handoffJob });

      let settled = false;
      const accepted = service.execute(request("manual")).then(result => {
        settled = true;
        return result;
      });
      await Promise.resolve();
      expect(handoffJob).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);

      release();
      await expect(accepted).resolves.toMatchObject({ ok: true, job: { state: "queued" } });
    } finally { fixture.close(); }
  });

  it("hands off before the synchronous terminal observer", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17", providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const order: string[] = [];
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        handoffJob: async jobId => {
          order.push("handoff");
          const claim = repository.claimForHandoff(jobId, "dispatcher-service-sync")!;
          repository.exchangeForWorkerLease(jobId, claim.fence, "worker-service-sync");
          repository.complete(jobId, claim.fence, "worker-service-sync", {
            structuredContent: { ok: true, text: "handoff complete", warnings: [] }
          });
        },
        waitForTerminal: async job => {
          order.push("wait");
          return repository.get(job.jobId)!;
        }
      });

      await expect(service.execute(request("manual", { responseMode: "sync" }))).resolves.toMatchObject({
        ok: true, value: { text: "handoff complete" }
      });
      expect(order).toEqual(["handoff", "wait"]);
    } finally { fixture.close(); }
  });

  it("keeps fixture async submission nonblocking when no handoff hook is supplied", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17", providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const waitForTerminal = vi.fn(async () => await new Promise<never>(() => undefined));
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding, waitForTerminal });

      await expect(service.execute(request("manual"))).resolves.toMatchObject({ ok: true, job: { state: "queued" } });
      expect(waitForTerminal).not.toHaveBeenCalled();
      expect(repository.list()).toHaveLength(1);
    } finally { fixture.close(); }
  });

  it("returns a canonical spawn_failed result when the awaited handoff terminalizes the job", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17", providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        handoffJob: async jobId => {
          const claim = repository.claimForHandoff(jobId, "dispatcher-service-spawn-failure")!;
          const failed = repository.failDispatchSpawn(jobId, claim.fence, "dispatcher-service-spawn-failure");
          throw new ExecutionServiceError(
            "spawn_failed",
            "dispatch",
            "The detached job worker could not be started.",
            undefined,
            { jobId: failed.jobId, state: failed.state }
          );
        }
      });

      await expect(service.execute(request("manual"))).resolves.toMatchObject({
        ok: false,
        provider: "codex",
        code: "spawn_failed",
        phase: "dispatch",
        details: { jobId: expect.any(String), state: "failed" },
        artifact: null
      });
      expect(repository.list()).toEqual([expect.objectContaining({ state: "failed" })]);
    } finally { fixture.close(); }
  });

  it("allows the prompt-only synchronous read-only auto path without a caller idempotency key", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding });
      const created = service.createJob(request("auto", {
        responseMode: "sync",
        idempotencyKey: undefined
      }));
      expect(created.job.state).toBe("queued");
      expect(repository.list()).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("accepts asynchronous work without making callers manufacture idempotency keys", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding });
      const first = service.createJob(request("auto", {
        responseMode: "async",
        idempotencyKey: undefined
      }));
      const second = service.createJob(request("auto", {
        responseMode: "async",
        idempotencyKey: undefined
      }));
      expect(first.job.state).toBe("queued");
      expect(second.job.jobId).not.toBe(first.job.jobId);
    } finally {
      fixture.close();
    }
  });

  it("binds the complete execution policy, model, and effort into the context manifest", () => {
    const base = request("manual");
    const binding = driverBinding();
    const manifest = executionContextManifestId(base, process.cwd(), base.arguments, binding);
    const strongerPolicy = normalizeExecutionPolicy({
      gatewayPersistenceMode: "durable",
      requiredSandboxStrength: "provider_policy"
    }, { provider: "codex" });

    expect(executionContextManifestId(
      { ...base, policy: strongerPolicy }, process.cwd(), base.arguments, binding
    )).not.toBe(manifest);
    expect(executionContextManifestId(
      { ...base, modelPolicy: "exact", requestedModel: "fixture-model" },
      process.cwd(), base.arguments, binding
    )).not.toBe(manifest);
    expect(executionContextManifestId(
      { ...base, effort: "high" }, process.cwd(), base.arguments, binding
    )).not.toBe(manifest);
    expect(executionContextManifestId(
      { ...base, timeoutMs: 900_000 }, process.cwd(), base.arguments, binding
    )).not.toBe(manifest);
  });

  it("persists one resolved execution budget and treats timeout changes as idempotency conflicts", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17", providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const config = normalizeGatewayConfig({ timeouts: { requestMs: 180_000 } });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding, config });
      const defaultBudget = service.createJob(request("manual", { idempotencyKey: "budget-default" }));
      const explicitRequest = request("manual", { idempotencyKey: "budget-explicit", timeoutMs: 900_000 });
      const explicitBudget = service.createJob(explicitRequest);

      expect(repository.executionEnvelope(defaultBudget.job.jobId).payload).toMatchObject({
        executionLimits: { timeoutMs: 180_000 }
      });
      expect(repository.executionEnvelope(explicitBudget.job.jobId).payload).toMatchObject({
        executionLimits: { timeoutMs: 900_000 }
      });
      expect(executionRequestHash(explicitRequest)).not.toBe(executionRequestHash({ ...explicitRequest, timeoutMs: 900_001 }));
      expect((defaultBudget.job.operationSpec as { contextManifestId: string }).contextManifestId)
        .not.toBe((explicitBudget.job.operationSpec as { contextManifestId: string }).contextManifestId);
      expect(service.createJob(explicitRequest).job.jobId).toBe(explicitBudget.job.jobId);
      expect(() => service.createJob({ ...explicitRequest, timeoutMs: 900_001 }))
        .toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
    } finally {
      fixture.close();
    }
  });

  it("allows diagnostic probes to recover without rebinding a compatible job's executable", () => {
    const base = request("manual");
    const before = {
      ...driverBinding(),
      binaryIdentity: {
        realpath: "/fixture/codex", sha256: "binary-task17", version: "unknown", size: 100, mtimeMs: 1
      }
    };
    const after = {
      ...before,
      binaryIdentity: { ...before.binaryIdentity, version: "1.2.3", mtimeMs: 2 },
      discoveryRevision: "recovered-model-catalog",
      evidenceHashes: ["successful-version-probe", "refreshed-models"]
    };
    const hash = (binding: typeof before, mode: "strict" | "compatibility") =>
      executionContextManifestId(base, process.cwd(), base.arguments, binding, mode);
    expect(hash(after, "compatibility")).toBe(hash(before, "compatibility"));
    expect(hash(after, "strict")).not.toBe(hash(before, "strict"));

    for (const changed of [
      { ...after, descriptorHash: "different-driver" },
      { ...after, binarySha256: "different-binary" },
      { ...after, binaryIdentity: { ...after.binaryIdentity, sha256: "different-binary" } },
      { ...after, binaryIdentity: { ...after.binaryIdentity, realpath: "/other/codex" } }
    ]) {
      expect(hash(changed, "compatibility")).not.toBe(hash(before, "compatibility"));
    }
    expect(executionContextManifestId(
      { ...base, effort: "high" }, process.cwd(), base.arguments, after, "compatibility"
    )).not.toBe(hash(before, "compatibility"));
  });

  it("uses delegation defaults only for new sessions, with explicit model and effort taking precedence", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17", providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const config = normalizeGatewayConfig({
        version: 2, providers: { codex: { model: "delegate-default", effort: "medium" } }
      });
      const route = (input: ExecutionCreateRequest, hash: string): RouterPlanInput => {
        const planned = routing(input, hash);
        return {
          ...planned,
          candidates: planned.candidates.map(candidate => ({
            ...candidate,
            operationId: input.route.mode === "manual" ? input.route.operationId : candidate.operationId
          }))
        };
      };
      const service = new ExecutionService({ repository, ...authority, routing: route, driverBinding, config });
      const normal = service.createJob(request("manual"));
      expect(repository.executionEnvelope(normal.job.jobId).routeDecision).toMatchObject({
        requestedModel: "delegate-default", effort: "medium", modelPolicy: "provider_default"
      });
      const explicit = service.createJob(request("manual", {
        idempotencyKey: "explicit-model", requestedModel: "chosen-model", effort: "high"
      }));
      expect(repository.executionEnvelope(explicit.job.jobId).routeDecision).toMatchObject({
        requestedModel: "chosen-model", effort: "high"
      });
      const continuation = service.createJob(request("manual", {
        idempotencyKey: "continue-native-default", publicOperation: "agent_continue",
        route: { mode: "manual", provider: "codex", operationId: "codex.resume_session" },
        arguments: { prompt: "continue", sessionId: "native-thread" },
        sessionBinding: {
          gatewaySessionId: "gateway-thread", provider: "codex",
          providerFingerprint: "descriptor-task17", nativeConversationId: "native-thread"
        }
      }));
      expect(repository.executionEnvelope(continuation.job.jobId).routeDecision).toMatchObject({
        requestedModel: null, effort: null
      });
    } finally { fixture.close(); }
  });

  it.each(["manual", "auto"] as const)("binds %s through the same atomic durable job path", mode => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding });
      const created = service.createJob(request(mode));

      expect(created.job).toMatchObject({ state: "queued" });
      expect(created).toMatchObject({ provider: "codex", operationId: "codex.request" });
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toHaveLength(1);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("rejects arbitrary operation input before durable binding", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding });

      expect(() => service.createJob(request("manual", {
        arguments: { prompt: "fixture", argv: ["--raw"] }
      }))).toThrowError(expect.objectContaining({ code: "unsupported_field" }));
      expect(repository.list()).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("persists only a verified Gateway continuation binding and native provider identity", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const forkRouting = (input: ExecutionCreateRequest, hash: string): RouterPlanInput => {
        const planned = routing(input, hash);
        return {
          ...planned,
          candidates: planned.candidates.map(candidate => ({
            ...candidate,
            operationId: "codex.fork_session",
            operationRequirements: { ...candidate.operationRequirements, tools: [] }
          }))
        };
      };
      const service = new ExecutionService({ repository, ...authority, routing: forkRouting, driverBinding });
      const continuationPolicy = normalizeExecutionPolicy({
        gatewayPersistenceMode: "durable",
        continuationIntent: true,
        memory: "session_only"
      }, { provider: "codex", continuation: true });
      const continuation = request("manual", {
        publicOperation: "agent_fork",
        route: { mode: "manual", provider: "codex", operationId: "codex.fork_session" },
        arguments: { prompt: "fork", sessionId: "native-thread" },
        policy: continuationPolicy,
        sessionBinding: {
          gatewaySessionId: "gateway-thread",
          provider: "codex",
          providerFingerprint: "descriptor-task17",
          nativeConversationId: "native-thread"
        }
      });

      const created = service.createJob(continuation);
      expect(repository.executionEnvelope(created.job.jobId).payload).toMatchObject({
        arguments: { prompt: "fork", sessionId: "native-thread" },
        sessionBinding: { gatewaySessionId: "gateway-thread", nativeConversationId: "native-thread" }
      });
      expect(() => service.createJob({
        ...continuation,
        idempotencyKey: "fork-wrong-fingerprint",
        sessionBinding: { ...continuation.sessionBinding!, providerFingerprint: "different-driver" }
      })).toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
      expect(repository.list()).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("consumes an Agent-selected plan exactly once and replays the original idempotent job", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding });
      const base = request("agent");
      const hash = executionRequestHash(base);
      const plan = authority.router.plan(routing(base, hash));
      const selected = plan.candidates[0]!;
      const selectedRequest = request("agent", {
        route: { mode: "agent", routePlanId: plan.routePlanId, candidateId: selected.candidateId, requestHash: hash }
      });

      const first = service.createJob(selectedRequest);
      const replay = service.createJob(selectedRequest);
      expect(replay.job.jobId).toBe(first.job.jobId);
      expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toHaveLength(1);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("binds Agent idempotency to the exact plan and candidate identity", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding });
      const base = request("agent");
      const hash = executionRequestHash(base);
      const firstPlan = authority.router.plan(routing(base, hash));
      const secondPlan = authority.router.plan(routing(base, hash));
      service.createJob(request("agent", {
        route: {
          mode: "agent", routePlanId: firstPlan.routePlanId,
          candidateId: firstPlan.candidates[0]!.candidateId, requestHash: hash
        }
      }));

      expect(() => service.createJob(request("agent", {
        route: {
          mode: "agent", routePlanId: secondPlan.routePlanId,
          candidateId: secondPlan.candidates[0]!.candidateId, requestHash: hash
        }
      }))).toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
      expect(inspectStateRows(fixture.databasePath, "route_plan_consumptions")).toHaveLength(1);

      service.createJob(request("agent", {
        idempotencyKey: "key-agent-second-plan",
        route: {
          mode: "agent", routePlanId: secondPlan.routePlanId,
          candidateId: secondPlan.candidates[0]!.candidateId, requestHash: hash
        }
      }));
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(2);
    } finally {
      fixture.close();
    }
  });

  it("revalidates current catalog and runtime facts before manual idempotent replay", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      let catalogRevision = "catalog-task17";
      const currentRouting = (input: ExecutionCreateRequest, hash: string): RouterPlanInput => ({
        ...routing(input, hash), catalogRevision
      });
      const service = new ExecutionService({ repository, ...authority, routing: currentRouting, driverBinding });
      service.createJob(request("manual"));
      catalogRevision = "catalog-task17-drifted";

      expect(() => service.createJob(request("manual")))
        .toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it.each(["sensitive", "restricted"] as const)("gates %s before routing or durable side effects", sensitivity => {
    const fixture = openFixtureStateStore();
    try {
      const routingSpy = vi.fn(routing);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository: new JobRepository(fixture.store),
        ...authority,
        routing: routingSpy,
        driverBinding
      });
      expect(() => service.createJob(request("auto", {
        policy: normalizeExecutionPolicy({
          sensitivity,
          gatewayPersistenceMode: "durable",
          acknowledgeSensitiveStorage: true,
          acknowledgeProviderServiceRetention: true
        }, { provider: "codex" })
      }))).toThrowError(expect.objectContaining({ code: "capability_gated" }));
      expect(routingSpy).not.toHaveBeenCalled();
      for (const table of ["route_decisions", "jobs", "job_payloads", "idempotency_keys"]) {
        expect(inspectStateRows(fixture.databasePath, table)).toEqual([]);
      }
      expect(inspectStateRows(fixture.databasePath, "policy_denial_daily")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("keeps local denial observability fail-open and free of invocation content", () => {
    const fixture = openFixtureStateStore();
    try {
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const record = vi.fn(() => { throw new Error("diagnostics unavailable"); });
      const service = new ExecutionService({
        repository: new JobRepository(fixture.store),
        ...authority,
        routing,
        driverBinding,
        policyDenials: { record }
      });
      const denied = request("manual", {
        publicOperation: "grok_x_search",
        route: { mode: "manual", provider: "grok", operationId: "grok.x_search" },
        arguments: {
          query: "PRIVATE_QUERY_MUST_NOT_BE_OBSERVED",
          cwd: "/PRIVATE/CWD/MUST/NOT/BE/OBSERVED"
        },
        policy: normalizeExecutionPolicy({ gatewayPersistenceMode: "ephemeral" }, { provider: "grok" })
      });

      expect(() => service.createJob(denied))
        .toThrowError(expect.objectContaining({ code: "ephemeral_containment_unavailable" }));
      expect(record).toHaveBeenCalledOnce();
      expect(record.mock.calls[0]![0]).toMatchObject({
        publicOperation: "grok_x_search",
        operationId: "unknown"
      });
      expect(record.mock.calls[0]![0]).not.toHaveProperty("provider");
      const observed = JSON.stringify(record.mock.calls[0]![0]);
      expect(observed).not.toContain("PRIVATE_QUERY");
      expect(observed).not.toContain("PRIVATE/CWD");
      expect(observed).not.toContain(denied.requestId);
    } finally {
      fixture.close();
    }
  });

  it.each(["manual", "auto"] as const)(
    "persists the concrete reason from a real %s routing rejection",
    mode => {
      const fixture = openFixtureStateStore();
      try {
        const authority = createGatewayRouterAuthority({
          routerRevision: "router-task17",
          providerOrder: ["codex", "claude", "grok", "agy"],
          costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
        });
        const experimentalRouting = (input: ExecutionCreateRequest, requestHash: string): RouterPlanInput => {
          const planned = routing(input, requestHash);
          return {
            ...planned,
            candidates: planned.candidates.map(candidate => ({
              ...candidate,
              maturity: "experimental" as const
            })),
            experimentalOperationOptIns: []
          };
        };
        const service = new ExecutionService({
          repository: new JobRepository(fixture.store),
          ...authority,
          routing: experimentalRouting,
          driverBinding
        });

        expect(() => service.createJob(request(mode))).toThrowError(expect.objectContaining({
          code: "capability_gated",
          details: { reason: "experimental_opt_in_required" }
        }));
        expect(inspectStateRows(fixture.databasePath, "policy_denial_daily")).toEqual([
          expect.objectContaining({
            phase: "routing",
            code: "capability_gated",
            reason: "experimental_opt_in_required",
            route_mode: mode,
            count: 1
          })
        ]);
        expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
      } finally {
        fixture.close();
      }
    }
  );

  it("rejects external-process ephemeral work before routing, artifacts, or spawn", () => {
    const fixture = openFixtureStateStore();
    try {
      const routingSpy = vi.fn(routing);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository: new JobRepository(fixture.store), ...authority, routing: routingSpy, driverBinding
      });
      expect(() => service.createJob(request("manual", {
        policy: normalizeExecutionPolicy({ gatewayPersistenceMode: "ephemeral" }, { provider: "codex" })
      }))).toThrowError(expect.objectContaining({ code: "ephemeral_containment_unavailable", artifact: null }));
      expect(routingSpy).not.toHaveBeenCalled();
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "policy_denial_daily")).toEqual([
        expect.objectContaining({
          public_operation: "agent_run",
          operation_id: "unknown",
          provider: "unknown",
          phase: "persistence",
          code: "ephemeral_containment_unavailable",
          reason: "ephemeral_containment_unavailable",
          route_mode: "manual",
          response_mode: "async",
          count: 1
        })
      ]);
    } finally {
      fixture.close();
    }
  });

  it("returns the bound provider failure and alternatives without executing fallback", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      let executions = 0;
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        waitForTerminal: async job => {
          executions += 1;
          const claim = repository.claimQueued(job.jobId, "dispatcher-task17")!;
          repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-task17");
          return repository.fail(job.jobId, claim.fence, "worker-task17", "protocol_incompatible", {
            stage: "output_parse",
            reason: "unsupported_frame"
          });
        }
      });
      const result = await service.execute(request("auto", { responseMode: "sync" }));
      expect(result).toMatchObject({
        ok: false,
        provider: "codex",
        code: "protocol_incompatible",
        details: { reason: "unsupported_frame" }
      });
      expect(executions).toBe(1);
    } finally {
      fixture.close();
    }
  });

  it("projects bounded runtime identity diagnostics for strict binding failures", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        waitForTerminal: async job => {
          const claim = repository.claimQueued(job.jobId, "dispatcher-runtime-binding")!;
          repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-runtime-binding");
          return repository.fail(job.jobId, claim.fence, "worker-runtime-binding", "capability_drift", {
            stage: "runtime_binding",
            reason: "runtime_identity_mismatch",
            identity: {
              mode: "strict",
              expectedVersion: "grok 0.2.106 (baseline)",
              expectedSha256: "a".repeat(64),
              actualVersion: "grok 0.2.111 (future)",
              actualSha256: "b".repeat(64)
            }
          });
        }
      });

      const result = await service.execute(request("manual", { responseMode: "sync" }));

      expect(result).toMatchObject({
        ok: false,
        code: "capability_drift",
        message: expect.stringContaining("actual version=grok 0.2.111 (future)"),
        details: {
          jobId: expect.any(String),
          reason: "runtime_identity_mismatch",
          identity: {
            mode: "strict",
            expectedVersion: "grok 0.2.106 (baseline)",
            actualVersion: "grok 0.2.111 (future)"
          }
        }
      });
    } finally {
      fixture.close();
    }
  });

  it("projects compatibility identity drift alongside the actual execution failure", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        waitForTerminal: async job => {
          const claim = repository.claimQueued(job.jobId, "dispatcher-compat-runtime")!;
          repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-compat-runtime");
          return repository.fail(job.jobId, claim.fence, "worker-compat-runtime", "capability_unavailable", {
            stage: "output_parse",
            identity: {
              mode: "compatibility",
              expectedVersion: "grok baseline",
              expectedSha256: "a".repeat(64),
              actualVersion: "grok future",
              actualSha256: "b".repeat(64)
            }
          });
        }
      });

      await expect(service.execute(request("manual", { responseMode: "sync" }))).resolves.toMatchObject({
        ok: false,
        code: "capability_unavailable",
        details: {
          jobId: expect.any(String),
          reason: "output_parse",
          identity: {
            mode: "compatibility",
            expectedVersion: "grok baseline",
            actualVersion: "grok future"
          }
        }
      });
    } finally {
      fixture.close();
    }
  });

  it.each(["spawn_failure", "process_close_unconfirmed", "zdr_upload_url_required"] as const)(
    "preserves provider-process reason %s through worker, repository, and public result",
    async reason => {
      const fixture = openFixtureStateStore();
      try {
        const repository = new JobRepository(fixture.store);
        const authority = createGatewayRouterAuthority({
          routerRevision: "router-task17",
          providerOrder: ["codex", "claude", "grok", "agy"],
          costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
        });
        const service = new ExecutionService({
          repository,
          ...authority,
          routing,
          driverBinding,
          waitForTerminal: async job => {
            const claim = repository.claimQueued(job.jobId, `dispatcher-${reason}`)!;
            return new JobWorker(repository, {
              ownerId: `worker-${reason}`,
              execute: async () => {
                throw new DriverRuntimeError("provider_failure", "PRIVATE_PROVIDER_OUTPUT", {
                  stage: "provider_process",
                  reason,
                  identity: {
                    mode: "compatibility",
                    expectedVersion: "grok baseline",
                    expectedSha256: "a".repeat(64),
                    actualVersion: "grok future",
                    actualSha256: "b".repeat(64)
                  }
                });
              }
            }).run(job.jobId, claim.fence);
          }
        });

        const result = await service.execute(request("manual", { responseMode: "sync" }));

        expect(result).toMatchObject({
          ok: false,
          code: "provider_failure",
          details: {
            jobId: expect.any(String),
            reason,
            identity: {
              mode: "compatibility",
              expectedVersion: "grok baseline",
              actualVersion: "grok future"
            }
          }
        });
        expect(JSON.stringify(result)).not.toContain("PRIVATE_PROVIDER_OUTPUT");
        if (reason === "zdr_upload_url_required") {
          expect(result).toMatchObject({
            provider: "codex",
            operation: "agent_run",
            message: expect.stringContaining("bound codex execution")
          });
          expect(JSON.stringify(result)).not.toContain("output.upload_url");
        }
      } finally {
        fixture.close();
      }
    }
  );

  it("uses the actionable ZDR prerequisite message only for a bound Grok video failure", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const videoPolicy = normalizeExecutionPolicy({
        gatewayPersistenceMode: "durable",
        sideEffect: "external_write",
        sideEffectPolicy: "allow_external",
        workspaceScope: "workspace",
        ambientConfig: "native"
      }, { provider: "grok" });
      const videoRequest = request("manual", {
        requestId: "request-grok-video-zdr",
        publicOperation: "grok_generate_video",
        responseMode: "sync",
        route: { mode: "manual", provider: "grok", operationId: "grok.generate_video" },
        arguments: { prompt: "PRIVATE_USER_PROMPT", duration: 6 },
        policy: videoPolicy,
        idempotencyKey: "key-grok-video-zdr"
      });
      const videoRouting = (input: ExecutionCreateRequest, requestHash: string): RouterPlanInput => {
        const baseline = routing(input, requestHash);
        return {
          ...baseline,
          candidates: [{
            ...baseline.candidates[0]!,
            provider: "grok",
            operationId: "grok.generate_video",
            driverId: "grok.headless",
            actualModelVerification: false,
            operationRequirements: {
              sideEffect: "external_write",
              workspaceScope: "workspace",
              networkDomains: ["modelEgress", "agentToolEgress"],
              tools: []
            },
            policyDescriptor: driverEnforcementMatrix["grok.headless"].descriptor
          }],
          policy: input.policy,
          originProvider: "grok",
          allowedProviders: ["grok"]
        };
      };
      const service = new ExecutionService({
        repository,
        ...authority,
        routing: videoRouting,
        driverBinding,
        waitForTerminal: async job => {
          const claim = repository.claimQueued(job.jobId, "dispatcher-grok-video-zdr")!;
          return new JobWorker(repository, {
            ownerId: "worker-grok-video-zdr",
            execute: async () => {
              throw new DriverRuntimeError("provider_failure", "PRIVATE_PROVIDER_STDOUT", {
                stage: "provider_process",
                reason: "zdr_upload_url_required"
              });
            }
          }).run(job.jobId, claim.fence);
        }
      });

      const result = await service.execute(videoRequest);

      expect(result).toMatchObject({
        ok: false,
        provider: "grok",
        operation: "grok_generate_video",
        code: "provider_failure",
        message: expect.stringContaining("output.upload_url"),
        details: {
          state: "failed",
          reason: "zdr_upload_url_required"
        }
      });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_USER_PROMPT");
      expect(JSON.stringify(result)).not.toContain("PRIVATE_PROVIDER_STDOUT");
    } finally {
      fixture.close();
    }
  });

  it("projects stored structured output through the operation allowlist", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        waitForTerminal: async job => {
          const claim = repository.claimQueued(job.jobId, "dispatcher-output")!;
          repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-output");
          return repository.complete(job.jobId, claim.fence, "worker-output", {
            structuredContent: {
              text: "public",
              structured: { text: "allowed", token: "SECRET", reasoning: "PRIVATE" },
              files: [{ path: "/tmp/generated.png", mimeType: "image/png", token: "SECRET" }],
              links: ["https://example.com/result", "https://example.com/result"]
            }
          });
        }
      });
      const result = await service.execute(request("manual", { responseMode: "sync" }));

      expect(result).toMatchObject({
        ok: true,
        value: {
          text: "public", structured: { text: "allowed" },
          files: [{ path: "/tmp/generated.png", mimeType: "image/png" }],
          links: ["https://example.com/result"]
        }
      });
      expect(JSON.stringify(result)).not.toContain("SECRET");
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
    } finally {
      fixture.close();
    }
  });

  it("uses typed stale errors for invalid Agent plans", () => {
    const fixture = openFixtureStateStore();
    try {
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository: new JobRepository(fixture.store), ...authority, routing, driverBinding
      });
      expect(() => service.createJob(request("agent"))).toThrow(ExecutionServiceError);
    } finally {
      fixture.close();
    }
  });

  it("fails a consumed Agent plan atomically without a second job", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding });
      const base = request("agent");
      const hash = executionRequestHash(base);
      const plan = authority.router.plan(routing(base, hash));
      const candidate = plan.candidates[0]!;
      const selected = request("agent", {
        route: { mode: "agent", routePlanId: plan.routePlanId, candidateId: candidate.candidateId, requestHash: hash }
      });
      service.createJob(selected);

      expect(() => service.createJob({ ...selected, idempotencyKey: "second-consumption" }))
        .toThrowError(expect.objectContaining({ code: "route_plan_consumed" }));
      expect(repository.list()).toHaveLength(1);
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("fails an expired Agent plan atomically without durable execution rows", () => {
    const fixture = openFixtureStateStore();
    let now = "2026-07-11T00:00:00.000Z";
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" },
        clock: () => new Date(now)
      });
      const service = new ExecutionService({ repository, ...authority, routing, driverBinding });
      const base = request("agent");
      const hash = executionRequestHash(base);
      const plan = authority.router.plan(routing(base, hash));
      const candidate = plan.candidates[0]!;
      now = "2026-07-11T00:06:00.000Z";
      fixture.setNow(now);

      expect(() => service.createJob(request("agent", {
        route: { mode: "agent", routePlanId: plan.routePlanId, candidateId: candidate.candidateId, requestHash: hash }
      }))).toThrowError(expect.objectContaining({ code: "route_plan_expired" }));
      expect(repository.list()).toEqual([]);
      expect(inspectStateRows(fixture.databasePath, "route_decisions")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("returns a canonical timeout without cancelling the synchronous durable job", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        waitForTerminal: async () => {
          throw new ExecutionServiceError("timeout", "execution", "fixture timeout");
        }
      });

      await expect(service.execute(request("manual", { responseMode: "sync" }))).resolves.toMatchObject({
        ok: false,
        provider: "codex",
        code: "timeout",
        artifact: null,
        details: {
          jobId: expect.any(String),
          state: "queued",
          reason: "sync_wait_timeout"
        }
      });
      expect(repository.list()).toEqual([expect.objectContaining({ state: "queued" })]);
      expect(repository.list()[0]?.cancellationRequestedAt).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("uses a queued job's persisted execution budget after it starts running", async () => {
    vi.useFakeTimers();
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        config: normalizeGatewayConfig({
          version: 1,
          timeouts: { requestMs: 100, idleMs: 25 }
        })
      });
      let claim: ReturnType<JobRepository["claimQueued"]>;
      setTimeout(() => {
        const job = repository.list()[0]!;
        claim = repository.claimQueued(job.jobId, "dispatcher-budget");
        repository.exchangeForWorkerLease(job.jobId, claim!.fence, "worker-budget");
      }, 20);
      setTimeout(() => {
        const job = repository.list()[0]!;
        repository.complete(job.jobId, claim!.fence, "worker-budget", {
          structuredContent: { text: "completed after queue wait" }
        });
      }, 180);

      const pending = service.execute(request("manual", { responseMode: "sync", timeoutMs: 200 }));
      await vi.advanceTimersByTimeAsync(250);

      await expect(pending).resolves.toMatchObject({
        ok: true,
        value: { text: "completed after queue wait" }
      });
    } finally {
      vi.useRealTimers();
      fixture.close();
    }
  });

  it("bounds synchronous execution settlement by the execution budget plus polling slack", async () => {
    vi.useFakeTimers();
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const authority = createGatewayRouterAuthority({
        routerRevision: "router-task17",
        providerOrder: ["codex", "claude", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      });
      const service = new ExecutionService({
        repository,
        ...authority,
        routing,
        driverBinding,
        config: normalizeGatewayConfig({
          version: 1,
          timeouts: { requestMs: 50, idleMs: 30 }
        })
      });
      setTimeout(() => {
        const job = repository.list()[0]!;
        const claim = repository.claimQueued(job.jobId, "dispatcher-timeout")!;
        repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-timeout");
      }, 20);
      const startedAt = Date.now();
      let settledAt = 0;

      const pending = service.execute(request("manual", { responseMode: "sync" }))
        .then(result => {
          settledAt = Date.now();
          return result;
        });
      await vi.advanceTimersByTimeAsync(200);
      const result = await pending;
      const elapsedMs = settledAt - startedAt;

      expect(result).toMatchObject({
        ok: false,
        code: "timeout",
        details: {
          state: "running",
          reason: "execution_settlement_timeout"
        }
      });
      expect(elapsedMs).toBeGreaterThanOrEqual(80);
      expect(elapsedMs).toBeLessThanOrEqual(110);
    } finally {
      vi.useRealTimers();
      fixture.close();
    }
  });
});
