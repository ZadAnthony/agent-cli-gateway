import { describe, expect, it, vi } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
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
import type { BindingFacts } from "../src/execution/service.js";
import { inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";

const driverBinding = () => ({
  descriptorHash: "descriptor-task17",
  binarySha256: "binary-task17",
  discoveryRevision: "catalog-task17",
  evidenceHashes: ["evidence-task17"]
});

function request(label: string, overrides: Partial<ExecutionCreateRequest> = {}): ExecutionCreateRequest {
  const { arguments: overriddenArguments, ...rest } = overrides;
  return {
    requestId: `request-${label}`,
    publicOperation: "agent_run",
    responseMode: "async",
    route: { provider: "codex", operationId: "codex.request" },
    access: "workspace_write",
    modelPolicy: "provider_default",
    idempotencyKey: `key-${label}`,
    ...rest,
    // Every execution names its own task directory; the Gateway process
    // directory is no longer a fallback.
    arguments: { cwd: process.cwd(), ...(overriddenArguments ?? { prompt: "fixture" }) }
  };
}

function bindingFacts(): BindingFacts {
  return {
    candidates: [{
      provider: "codex",
      operationId: "codex.request",
      driverId: "codex.exec_review",
      availability: "available",
      authentication: "ready",
      requestedModelEligibility: "eligible",
      access: { fullAccess: false },
      nativeFallbackControl: "verified_absent",
      actualModelVerification: true
    }],
    enabledProviders: ["codex"]
  };
}

describe("ExecutionService", () => {
  it.each([false, true])("cancels only its synchronous queued job (already aborted: %s)", async alreadyAborted => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const controller = new AbortController();
      const service = new ExecutionService({ repository, bindingFacts, driverBinding, signal: controller.signal });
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
      const controller = new AbortController();
      const service = new ExecutionService({ repository, bindingFacts, driverBinding, signal: controller.signal });
      controller.abort();
      expect(await service.execute(request("manual"))).toMatchObject({ ok: true, job: { state: "queued" } });
      expect(repository.list()[0]?.state).toBe("queued");
    } finally { fixture.close(); }
  });

  it("awaits the detached handoff barrier before returning async acceptance", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      let release!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      const handoffJob = vi.fn(async () => { await barrier; });
      const service = new ExecutionService({ repository, bindingFacts, driverBinding, handoffJob });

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
      const order: string[] = [];
      const service = new ExecutionService({
        repository,
        bindingFacts,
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
      const waitForTerminal = vi.fn(async () => await new Promise<never>(() => undefined));
      const service = new ExecutionService({ repository, bindingFacts, driverBinding, waitForTerminal });

      await expect(service.execute(request("manual"))).resolves.toMatchObject({ ok: true, job: { state: "queued" } });
      expect(waitForTerminal).not.toHaveBeenCalled();
      expect(repository.list()).toHaveLength(1);
    } finally { fixture.close(); }
  });

  it("returns a canonical spawn_failed result when the awaited handoff terminalizes the job", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const service = new ExecutionService({
        repository,
        bindingFacts,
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
      const service = new ExecutionService({ repository, bindingFacts, driverBinding });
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
      const service = new ExecutionService({ repository, bindingFacts, driverBinding });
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

  it("binds the complete execution access, model, and effort into the context manifest", () => {
    const base = request("manual");
    const binding = driverBinding();
    const manifest = executionContextManifestId(base, process.cwd(), base.arguments, binding);

    expect(executionContextManifestId(
      { ...base, access: "read_only" }, process.cwd(), base.arguments, binding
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
      const config = normalizeGatewayConfig({ timeouts: { requestMs: 180_000 } });
      const service = new ExecutionService({ repository, bindingFacts, driverBinding, config });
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
    const hash = (binding: typeof before) =>
      executionContextManifestId(base, process.cwd(), base.arguments, binding);
    expect(hash(after)).toBe(hash(before));

    for (const changed of [
      { ...after, descriptorHash: "different-driver" },
      { ...after, binarySha256: "different-binary" },
      { ...after, binaryIdentity: { ...after.binaryIdentity, sha256: "different-binary" } },
      { ...after, binaryIdentity: { ...after.binaryIdentity, realpath: "/other/codex" } }
    ]) {
      expect(hash(changed)).not.toBe(hash(before));
    }
    expect(executionContextManifestId(
      { ...base, effort: "high" }, process.cwd(), base.arguments, after
    )).not.toBe(hash(before));
  });

  it("uses delegation defaults only for new sessions, with explicit model and effort taking precedence", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const config = normalizeGatewayConfig({
        version: 2, providers: { codex: { model: "delegate-default", effort: "medium" } }
      });
      const route = (input: ExecutionCreateRequest): BindingFacts => {
        const planned = bindingFacts();
        return {
          ...planned,
          candidates: planned.candidates.map(candidate => ({
            ...candidate,
            operationId: input.route.operationId
          }))
        };
      };
      const service = new ExecutionService({ repository, bindingFacts: route, driverBinding, config });
      const normal = service.createJob(request("manual"));
      expect(repository.executionEnvelope(normal.job.jobId).payload).toMatchObject({
        requestedModel: "delegate-default", effort: "medium", modelPolicy: "provider_default"
      });
      const explicit = service.createJob(request("manual", {
        idempotencyKey: "explicit-model", requestedModel: "chosen-model", effort: "high"
      }));
      expect(repository.executionEnvelope(explicit.job.jobId).payload).toMatchObject({
        requestedModel: "chosen-model", effort: "high"
      });
      const continuation = service.createJob(request("manual", {
        idempotencyKey: "continue-native-default", publicOperation: "agent_continue",
        route: { provider: "codex", operationId: "codex.resume_session" },
        arguments: { prompt: "continue", sessionId: "native-thread" },
        sessionBinding: {
          gatewaySessionId: "gateway-thread", provider: "codex",
          providerFingerprint: "descriptor-task17", nativeConversationId: "native-thread"
        }
      }));
      expect(repository.executionEnvelope(continuation.job.jobId).payload).toMatchObject({
        requestedModel: null, effort: null
      });
    } finally { fixture.close(); }
  });

  it.each(["manual", "auto"] as const)("binds %s through the same atomic durable job path", mode => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const service = new ExecutionService({ repository, bindingFacts, driverBinding });
      const created = service.createJob(request(mode));

      expect(created.job).toMatchObject({ state: "queued" });
      expect(created).toMatchObject({ provider: "codex", operationId: "codex.request" });
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("rejects arbitrary operation input before durable binding", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const service = new ExecutionService({ repository, bindingFacts, driverBinding });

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
      const forkRouting = (input: ExecutionCreateRequest): BindingFacts => {
        const planned = bindingFacts();
        return {
          ...planned,
          candidates: planned.candidates.map(candidate => ({
            ...candidate,
            operationId: input.route.operationId
          }))
        };
      };
      const service = new ExecutionService({ repository, bindingFacts: forkRouting, driverBinding });
      const continuation = request("manual", {
        publicOperation: "agent_fork",
        route: { provider: "codex", operationId: "codex.fork_session" },
        arguments: { prompt: "fork", sessionId: "native-thread" },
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

  it("replays the original idempotent job for a repeated named dispatch", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const service = new ExecutionService({ repository, bindingFacts, driverBinding });
      const first = service.createJob(request("named"));
      const replay = service.createJob(request("named"));
      expect(replay.job.jobId).toBe(first.job.jobId);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("revalidates current catalog and runtime facts before manual idempotent replay", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      // Route revisions were folded away; a driver rebind (descriptor hash
      // drift) is now what invalidates a replay against the current catalog.
      let descriptorHash = "descriptor-task17";
      const currentBinding = () => ({ ...driverBinding(), descriptorHash });
      const service = new ExecutionService({ repository, bindingFacts, driverBinding: currentBinding });
      service.createJob(request("manual"));
      descriptorHash = "descriptor-task17-drifted";

      expect(() => service.createJob(request("manual")))
        .toThrowError(expect.objectContaining({ code: "idempotency_conflict" }));
      expect(inspectStateRows(fixture.databasePath, "jobs")).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("persists the concrete reason from a real binding rejection", () => {
      const fixture = openFixtureStateStore();
      try {
        const unauthenticated = (): BindingFacts => {
          const planned = bindingFacts();
          return {
            ...planned,
            candidates: planned.candidates.map(candidate => ({
              ...candidate,
              authentication: "missing" as const
            }))
          };
        };
        const service = new ExecutionService({
          repository: new JobRepository(fixture.store),
            bindingFacts: unauthenticated,
          driverBinding
        });

        expect(() => service.createJob(request("unauthenticated"))).toThrowError(expect.objectContaining({
          code: "authentication_required",
          details: { reason: "authentication_required" }
        }));
        expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
      } finally {
        fixture.close();
      }
  });

  it("returns the bound provider failure and alternatives without executing fallback", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      let executions = 0;
      const service = new ExecutionService({
        repository,
        bindingFacts,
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
      const service = new ExecutionService({
        repository,
        bindingFacts,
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
      const service = new ExecutionService({
        repository,
        bindingFacts,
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

  it.each(["spawn_failure", "process_close_unconfirmed"] as const)(
    "preserves provider-process reason %s through worker, repository, and public result",
    async reason => {
      const fixture = openFixtureStateStore();
      try {
        const repository = new JobRepository(fixture.store);
        const service = new ExecutionService({
          repository,
            bindingFacts,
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

  it("surfaces already-sanitized stored structured output unchanged", async () => {
    // Field allowlisting, secret redaction, and link dedup all happen once,
    // at persist time (durableInvocation.ts / resultProjection.ts). What is
    // stored in structuredContent is already public-shaped; the terminal
    // read path (ExecutionService) must project it through as-is rather
    // than re-run that sanitization pass on already-sanitized data.
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const service = new ExecutionService({
        repository,
        bindingFacts,
        driverBinding,
        waitForTerminal: async job => {
          const claim = repository.claimQueued(job.jobId, "dispatcher-output")!;
          repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-output");
          return repository.complete(job.jobId, claim.fence, "worker-output", {
            structuredContent: {
              text: "public",
              structured: { text: "allowed" },
              files: [{ path: "/tmp/generated.png", mimeType: "image/png" }],
              links: ["https://example.com/result"]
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
    } finally {
      fixture.close();
    }
  });

  it("refuses a dispatch whose named operation has no verified driver", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new ExecutionService({
        repository: new JobRepository(fixture.store), bindingFacts, driverBinding
      });
      expect(() => service.createJob(request("unbound", {
        route: { provider: "codex", operationId: "codex.unknown_operation" }
      }))).toThrowError(expect.objectContaining({
        code: "capability_unavailable",
        details: { reason: "route_unavailable" }
      }));
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("refuses a dispatch to a provider other than the one the caller named", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new ExecutionService({
        repository: new JobRepository(fixture.store), bindingFacts, driverBinding
      });
      expect(() => service.createJob(request("other-provider", {
        route: { provider: "claude", operationId: "claude.request" }
      }))).toThrow(ExecutionServiceError);
      expect(inspectStateRows(fixture.databasePath, "jobs")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("returns a canonical timeout without cancelling the synchronous durable job", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const service = new ExecutionService({
        repository,
        bindingFacts,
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
      const service = new ExecutionService({
        repository,
        bindingFacts,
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
      const service = new ExecutionService({
        repository,
        bindingFacts,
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
