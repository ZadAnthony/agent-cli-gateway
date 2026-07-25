import { access, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { defaultGatewayConfig, normalizeGatewayConfig } from "../src/config/schema.js";
import { JobDispatcher } from "../src/jobs/dispatcher.js";
import { immutableRequestHash } from "../src/jobs/idempotency.js";
import { JobRepository } from "../src/jobs/repository.js";
import { JobWorker } from "../src/jobs/worker.js";
import { DriverRuntimeError } from "../src/providers/drivers/types.js";
import { JOB_STATE_ACCESS } from "../src/state/store.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";
import { callJobTool, jobTools } from "../src/tools/jobTools.js";

function textPayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (!text) throw new Error("missing text payload");
  return JSON.parse(text) as Record<string, unknown>;
}

describe("durable job tools", () => {
  it("lists the public job tools without exposing the internal worker", () => {
    expect(jobTools.map(tool => tool.name)).toEqual([
      "job_start", "job_list", "job_status", "job_result", "job_cancel", "job_events"
    ]);
  });

  it("delegates the v0 async facade to the unified execution service", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-unified", state: "queued" }
    }));
    const result = await callJobTool("job_start", {
      toolName: "codex_exec",
      arguments: { prompt: "unified" },
      idempotencyKey: "unified-job-start"
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
  });

  it("does not fall back to the legacy job path when the unified resolver is unavailable", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const result = await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "unavailable" },
        idempotencyKey: "unavailable-unified-job"
      }, {
        jobRepository: repository,
        resolveExecutionService: () => undefined
      });

      expect(result.structuredContent).toMatchObject({
        ok: false,
        code: "capability_unavailable",
        artifact: null
      });
      expect(repository.list()).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("rejects unknown Stable job fields before unified durable execution", async () => {
    const execute = vi.fn();
    const result = await callJobTool("job_start", {
      toolName: "codex_exec",
      arguments: { prompt: "fixture" },
      idempotencyKey: "strict-job-input",
      argv: ["--raw"]
    }, { executionService: { execute } as never });

    expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field", artifact: null });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects arbitrary provider fields nested in job_start arguments", async () => {
    const execute = vi.fn();
    const result = await callJobTool("job_start", {
      toolName: "codex_exec",
      arguments: { prompt: "fixture", argv: ["--raw"] },
      idempotencyKey: "strict-job-provider-input"
    }, { executionService: { execute } as never });

    expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field", artifact: null });
    expect(execute).not.toHaveBeenCalled();
  });

  it("commits, dispatches, and completes a job without an in-memory closure", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "grok_request",
        arguments: { prompt: "x" },
        idempotencyKey: "durable-tools-1"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));
      const jobId = String(started.jobId);
      expect(started).toMatchObject({ jobId, state: "queued" });

      let dispatchFence = 0;
      await new JobDispatcher(repository, async request => {
        dispatchFence = request.fence;
      }, { ownerId: "dispatcher-tools" }).scanOnce();
      expect(dispatchFence).toBeGreaterThan(0);

      const execute = vi.fn(async ({ payload }: { payload: unknown }) => ({ ok: true, payload }));
      await new JobWorker(repository, { ownerId: "worker-tools", execute }).run(jobId, dispatchFence);

      expect(execute).toHaveBeenCalledWith(expect.objectContaining({
        payload: { toolName: "grok_request", arguments: { prompt: "x" } }
      }));
      expect(textPayload(await callJobTool("job_status", { jobId }, { jobRepository: repository })))
        .toMatchObject({ jobId, state: "succeeded" });
      expect(textPayload(await callJobTool("job_result", { jobId }, { jobRepository: repository })))
        .toMatchObject({ jobId, state: "succeeded", result: { ok: true } });
    } finally {
      fixture.close();
    }
  });

  it("persists only structured sanitized worker failure diagnostics", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "fixture" },
        idempotencyKey: "structured-worker-failure"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));
      const jobId = String(started.jobId);
      const claim = repository.claimQueued(jobId, "diagnostic-dispatcher")!;

      const result = await new JobWorker(repository, {
        ownerId: "diagnostic-worker",
        execute: async () => {
          throw new DriverRuntimeError(
            "protocol_incompatible",
            "PRIVATE_PROVIDER_OUTPUT",
            {
              stage: "model_verification",
              reason: "unsupported_frame",
              privateDetail: "MUST_NOT_PERSIST"
            }
          );
        }
      }).run(jobId, claim.fence);

      expect(result).toMatchObject({
        state: "failed",
        result: {
          ok: false,
          code: "protocol_incompatible",
          details: { stage: "model_verification" }
        }
      });
      expect(JSON.stringify(result)).not.toContain("unsupported_frame");
      expect(JSON.stringify(result)).not.toContain("PRIVATE_PROVIDER_OUTPUT");
      expect(JSON.stringify(result)).not.toContain("MUST_NOT_PERSIST");
    } finally {
      fixture.close();
    }
  });

  it("persists only bounded runtime identity fields for strict drift diagnostics", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "grok_request",
        arguments: { prompt: "fixture" },
        idempotencyKey: "runtime-identity-failure"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));
      const jobId = String(started.jobId);
      const claim = repository.claimQueued(jobId, "runtime-identity-dispatcher")!;

      const result = await new JobWorker(repository, {
        ownerId: "runtime-identity-worker",
        execute: async () => {
          throw new DriverRuntimeError("capability_drift", "PRIVATE_PROVIDER_OUTPUT", {
            stage: "runtime_binding",
            reason: "runtime_identity_mismatch",
            identity: {
              mode: "strict",
              expectedVersion: "grok baseline",
              expectedSha256: "a".repeat(64),
              actualVersion: "grok future",
              actualSha256: "b".repeat(64),
              privateDetail: "MUST_NOT_PERSIST"
            },
            privateDetail: "MUST_NOT_PERSIST"
          });
        }
      }).run(jobId, claim.fence);

      expect(result).toMatchObject({
        state: "failed",
        result: {
          ok: false,
          code: "capability_drift",
          details: {
            stage: "runtime_binding",
            reason: "runtime_identity_mismatch",
            identity: {
              mode: "strict",
              expectedVersion: "grok baseline",
              actualVersion: "grok future"
            }
          }
        }
      });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_PROVIDER_OUTPUT");
      expect(JSON.stringify(result)).not.toContain("MUST_NOT_PERSIST");
    } finally {
      fixture.close();
    }
  });

  it("preserves bounded compatibility identity drift alongside the real failure stage", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "grok_request",
        arguments: { prompt: "fixture" },
        idempotencyKey: "compat-runtime-identity-failure"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));
      const jobId = String(started.jobId);
      const claim = repository.claimQueued(jobId, "compat-runtime-dispatcher")!;

      const result = await new JobWorker(repository, {
        ownerId: "compat-runtime-worker",
        execute: async () => {
          throw new DriverRuntimeError("capability_unavailable", "PRIVATE_OUTPUT", {
            stage: "output_parse",
            reason: "native_call_count_mismatch",
            identity: {
              mode: "compatibility",
              expectedVersion: "grok baseline",
              expectedSha256: "a".repeat(64),
              actualVersion: "grok future",
              actualSha256: "b".repeat(64)
            }
          });
        }
      }).run(jobId, claim.fence);

      expect(result).toMatchObject({
        state: "failed",
        result: {
          code: "capability_unavailable",
          details: {
            stage: "output_parse",
            reason: "native_call_count_mismatch",
            identity: {
              mode: "compatibility",
              expectedVersion: "grok baseline",
              actualVersion: "grok future"
            }
          }
        }
      });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_OUTPUT");
    } finally {
      fixture.close();
    }
  });

  it("rejects a failure reason paired with a non-parse stage", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "fixture" },
        idempotencyKey: "invalid-failure-diagnostic-pair"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));
      const jobId = String(started.jobId);
      const claim = repository.claimQueued(jobId, "diagnostic-dispatcher")!;
      repository.exchangeForWorkerLease(jobId, claim.fence, "diagnostic-worker");
      expect(() => repository.fail(
        jobId,
        claim.fence,
        "diagnostic-worker",
        "protocol_incompatible",
        { stage: "model_verification", reason: "unsupported_frame" }
      )).toThrow("invalid failure diagnostic");
      expect(repository.get(jobId)).toMatchObject({ state: "running" });
    } finally {
      fixture.close();
    }
  });

  it("sanitizes stored structured output before Stable job_result projection", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "fixture" },
        idempotencyKey: "sanitize-job-result"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));
      const jobId = String(started.jobId);
      const claim = repository.claimQueued(jobId, "sanitize-dispatcher")!;
      await new JobWorker(repository, {
        ownerId: "sanitize-worker",
        execute: async () => ({
          structuredContent: {
            text: "public",
            structured: { text: "allowed", token: "SECRET", reasoning: "PRIVATE" }
          }
        })
      }).run(jobId, claim.fence);

      const result = await callJobTool("job_result", { jobId }, {
        jobRepository: repository,
        executionService: { execute: vi.fn() } as never
      });
      expect(result.structuredContent).toMatchObject({
        ok: true,
        value: {
          result: { ok: false, text: "public", structured: { text: "allowed" } }
        }
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain("SECRET");
      expect(JSON.stringify(result.structuredContent)).not.toContain("PRIVATE");
    } finally {
      fixture.close();
    }
  });

  it("replays the original job for the same idempotency key and request", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const input = {
        toolName: "codex_exec",
        arguments: { prompt: "same" },
        idempotencyKey: "durable-replay"
      };
      const first = textPayload(await callJobTool("job_start", input, {
        jobRepository: repository,
        config: defaultGatewayConfig()
      }));
      const replay = textPayload(await callJobTool("job_start", input, {
        jobRepository: repository,
        config: defaultGatewayConfig()
      }));

      expect(replay.jobId).toBe(first.jobId);
      expect(repository.list()).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("uses canonical recursive hashing so reordered request objects replay the same job", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const first = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: {
          prompt: "same",
          sandboxMode: "workspace-write",
          images: ["fixture.png"]
        },
        idempotencyKey: "durable-canonical-replay"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));
      const replay = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: {
          images: ["fixture.png"],
          sandboxMode: "workspace-write",
          prompt: "same"
        },
        idempotencyKey: "durable-canonical-replay"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));

      expect(replay.jobId).toBe(first.jobId);
      expect(repository.list()).toHaveLength(1);
      expect(immutableRequestHash({ z: 1, nested: { b: 2, a: [1, 2] } }))
        .toBe(immutableRequestHash({ nested: { a: [1, 2], b: 2 }, z: 1 }));
      expect(immutableRequestHash({ values: [1, 2] }))
        .not.toBe(immutableRequestHash({ values: [2, 1] }));
    } finally {
      fixture.close();
    }
  });

  it("persists the complete immutable runtime contract and canonical provider plus cwd locks", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const config = normalizeGatewayConfig({
        version: 1,
        sideEffects: { policy: "allow_workspace", hostPrivilegedRouting: "trusted_workspace" }
      });
      for (const [toolName, provider] of [
        ["claude_request", "claude"],
        ["codex_exec", "codex"],
        ["grok_request", "grok"],
        ["agy_request", "agy"]
      ] as const) {
        const response = await callJobTool("job_start", {
          toolName,
          arguments: { prompt: `runtime contract ${provider}` },
          idempotencyKey: `runtime-contract-${provider}`
        }, {
          jobRepository: repository,
          config,
          ...(provider === "agy" ? {
            persistenceResolution: {
              driverId: "agy.headless" as const,
              driverRevision: "agy.headless-v1",
              fingerprint: "agy-test-fingerprint",
              authenticatedAccount: null,
              policy: normalizeExecutionPolicy({
                sensitivity: "internal",
                gatewayPersistenceMode: "durable",
                riskAcknowledgement: "host_privileged_native_memory"
              }, { provider: "agy" })
            }
          } : {})
        });
        expect(response.isError, JSON.stringify({ provider, response })).not.toBe(true);
        const started = textPayload(response);
        const job = repository.get(String(started.jobId));
        expect(job?.operationSpec).toMatchObject({
          version: 2,
          contractVersion: "1.0",
          stateSchemaVersion: expect.any(Number),
          gatewayPackageVersion: expect.any(String),
          workerPackageVersion: expect.any(String),
          adapterId: expect.any(String),
          adapterRevision: expect.any(String),
          driverId: expect.any(String),
          driverRevision: expect.any(String),
          catalogRevision: expect.any(String),
          routerRevision: expect.any(String),
          policyRevision: expect.any(String),
          executionConfigRevision: expect.stringMatching(/^[a-f0-9]{64}$/u),
          executionCwd: await realpath(process.cwd()),
          cwdIdentity: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
          routeDecisionId: expect.any(String),
          contextManifestId: expect.any(String),
          payloadId: expect.any(String),
          argumentDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u)
        });
        expect(repository.lockRequests(job!.jobId).map(lock => lock.type)).toEqual(["provider", "cwd"]);
      }
    } finally {
      fixture.close();
    }
  });

  it("canonicalizes cwd aliases and symlinks into one identity and materializes Codex workingDir", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-canonical-cwd-"));
    const alias = `${directory}-alias`;
    try {
      await symlink(directory, alias, "dir");
      const repository = new JobRepository(fixture.store);
      const paths = [directory, join(directory, "."), alias];
      const jobs = [];
      for (const [index, workingDir] of paths.entries()) {
        const started = textPayload(await callJobTool("job_start", {
          toolName: "codex_exec",
          arguments: { prompt: "canonical cwd", workingDir },
          idempotencyKey: `canonical-cwd-${index}`
        }, { jobRepository: repository, config: defaultGatewayConfig() }));
        jobs.push(repository.get(String(started.jobId))!);
      }
      const specs = jobs.map(job => job.operationSpec as Record<string, unknown>);
      expect(new Set(specs.map(spec => spec.cwdIdentity))).toHaveProperty("size", 1);
      expect(new Set(jobs.flatMap(job => repository.lockRequests(job.jobId))
        .filter(lock => lock.type === "cwd").map(lock => lock.key)))
        .toHaveProperty("size", 1);
      for (const job of jobs) {
        expect(specs[jobs.indexOf(job)]?.executionCwd).toBe(await realpath(directory));
        expect(repository.payload(job.jobId)).toMatchObject({
          toolName: "codex_exec",
          arguments: { workingDir: await realpath(directory) }
        });
      }
    } finally {
      fixture.close();
      await rm(alias, { force: true });
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a persisted cwd replaced by a symlink before locks or provider execution", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cwd-replacement-"));
    const original = join(directory, "original");
    const moved = join(directory, "moved");
    const replacementTarget = join(directory, "replacement-target");
    const marker = join(replacementTarget, "provider-marker");
    try {
      await Promise.all([mkdir(original), mkdir(replacementTarget)]);
      const config = defaultGatewayConfig();
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "cwd replacement", workingDir: original },
        idempotencyKey: "cwd-replacement"
      }, { jobRepository: repository, config }));
      const jobId = String(started.jobId);
      await rename(original, moved);
      await symlink(replacementTarget, original, "dir");
      const claim = repository.claimQueued(jobId, "dispatcher-cwd-replacement")!;
      const execute = vi.fn(async () => { await writeFile(marker, "spawned", "utf8"); });

      const result = await new JobWorker(repository, {
        ownerId: "worker-cwd-replacement", config, execute
      }).run(jobId, claim.fence);

      expect(result).toMatchObject({ state: "incompatible" });
      expect(result.spawnIntentAt).toBeUndefined();
      expect(repository.locksFor(jobId)).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("revalidates the persisted cwd at provider authorization after operation resolution", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cwd-authorization-"));
    const original = join(directory, "original");
    const moved = join(directory, "moved");
    const replacementTarget = join(directory, "replacement-target");
    const marker = join(replacementTarget, "provider-marker");
    let authorized: boolean | undefined;
    try {
      await Promise.all([mkdir(original), mkdir(replacementTarget)]);
      const config = defaultGatewayConfig();
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "late cwd replacement", workingDir: original },
        idempotencyKey: "late-cwd-replacement"
      }, { jobRepository: repository, config }));
      const jobId = String(started.jobId);
      const claim = repository.claimQueued(jobId, "dispatcher-late-cwd-replacement")!;

      const result = await new JobWorker(repository, {
        ownerId: "worker-late-cwd-replacement",
        config,
        execute: async context => {
          await rename(original, moved);
          await symlink(replacementTarget, original, "dir");
          authorized = await context.authorizeProviderSpawn();
          if (authorized) await writeFile(marker, "spawned", "utf8");
          throw new Error("synthetic provider stopped before spawn");
        }
      }).run(jobId, claim.fence);

      expect(authorized).toBe(false);
      expect(result).toMatchObject({ state: "orphan_process_unknown", quarantined: true });
      expect(result.processIdentity).toBeUndefined();
      expect(repository.locksFor(jobId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ jobId, quarantined: true })
      ]));
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("binds idempotency to the full execution config", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const input = {
        toolName: "codex_exec",
        arguments: { prompt: "config-bound replay" },
        idempotencyKey: "config-bound-replay"
      };
      const first = await callJobTool("job_start", input, {
        jobRepository: repository,
        config: normalizeGatewayConfig({ providers: { codex: { binary: "/runtime/codex-a" } } })
      });
      const drifted = await callJobTool("job_start", input, {
        jobRepository: repository,
        config: normalizeGatewayConfig({ providers: { codex: { binary: "/runtime/codex-b" } } })
      });
      expect(first.isError).not.toBe(true);
      expect(drifted.isError).toBe(true);
      expect(textPayload(drifted)).toMatchObject({ message: "idempotency_conflict" });
      expect(repository.list()).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it.each([
    "adapterId", "adapterRevision", "gatewayPackageVersion", "workerPackageVersion", "driverRevision",
    "catalogRevision", "routerRevision", "executionConfigRevision", "stateSchemaVersion"
  ] as const)(
    "rejects %s drift before locks or spawn intent",
    async field => {
      const fixture = openFixtureStateStore();
      try {
        const config = defaultGatewayConfig();
        const repository = new JobRepository(fixture.store);
        const started = textPayload(await callJobTool("job_start", {
          toolName: "codex_exec", arguments: { prompt: field }, idempotencyKey: `revision-drift-${field}`
        }, { jobRepository: repository, config }));
        const jobId = String(started.jobId);
        const job = repository.get(jobId)!;
        fixture.store[JOB_STATE_ACCESS](({ database }) => {
          database.prepare("UPDATE jobs SET operation_spec_json = ? WHERE job_id = ?")
            .run(JSON.stringify({ ...(job.operationSpec as object), [field]: "drifted-revision" }), jobId);
        });
        const claim = repository.claimQueued(jobId, `dispatcher-${field}`)!;
        const execute = vi.fn(async () => ({ impossible: true }));
        const result = await new JobWorker(repository, {
          ownerId: `worker-${field}`, config, execute
        }).run(jobId, claim.fence);
        expect(result).toMatchObject({ state: "incompatible" });
        expect(result.spawnIntentAt).toBeUndefined();
        expect(repository.locksFor(jobId)).toEqual([]);
        expect(execute).not.toHaveBeenCalled();
      } finally {
        fixture.close();
      }
    }
  );

  it.each(["missing", "duplicate", "wrong"] as const)(
    "rejects a %s cwd lock before provider spawn",
    async corruption => {
      const fixture = openFixtureStateStore();
      try {
        const config = defaultGatewayConfig();
        const repository = new JobRepository(fixture.store);
        const started = textPayload(await callJobTool("job_start", {
          toolName: "codex_exec", arguments: { prompt: corruption }, idempotencyKey: `cwd-lock-${corruption}`
        }, { jobRepository: repository, config }));
        const jobId = String(started.jobId);
        fixture.store[JOB_STATE_ACCESS](({ database }) => {
          const row = database.prepare("SELECT payload_json FROM job_payloads WHERE job_id = ?")
            .get(jobId) as { payload_json: string };
          const envelope = JSON.parse(row.payload_json) as { locks: Array<{ type: string; key: string }> };
          const cwd = envelope.locks.find(lock => lock.type === "cwd") ?? { type: "cwd", key: "missing-cwd" };
          envelope.locks = corruption === "missing"
            ? envelope.locks.filter(lock => lock.type !== "cwd")
            : corruption === "duplicate"
              ? [...envelope.locks, cwd]
              : envelope.locks.map(lock => lock.type === "cwd" ? { ...lock, key: "sha256:wrong-cwd" } : lock);
          database.prepare("UPDATE job_payloads SET payload_json = ? WHERE job_id = ?")
            .run(JSON.stringify(envelope), jobId);
        });
        const claim = repository.claimQueued(jobId, `dispatcher-cwd-${corruption}`)!;
        const execute = vi.fn(async () => ({ impossible: true }));
        const result = await new JobWorker(repository, {
          ownerId: `worker-cwd-${corruption}`, config, execute
        }).run(jobId, claim.fence);
        expect(result).toMatchObject({ state: "incompatible" });
        expect(result.spawnIntentAt).toBeUndefined();
        expect(execute).not.toHaveBeenCalled();
      } finally {
        fixture.close();
      }
    }
  );

  it.each([
    ["missing", undefined],
    ["corrupt", "sha256:corrupt-cwd-identity"]
  ] as const)("rejects a %s cwdIdentity before provider spawn", async (_label, cwdIdentity) => {
    const fixture = openFixtureStateStore();
    try {
      const config = defaultGatewayConfig();
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec", arguments: { prompt: "cwd identity" }, idempotencyKey: `cwd-identity-${_label}`
      }, { jobRepository: repository, config }));
      const jobId = String(started.jobId);
      const job = repository.get(jobId)!;
      const spec = { ...(job.operationSpec as Record<string, unknown>) };
      if (cwdIdentity === undefined) delete spec.cwdIdentity;
      else spec.cwdIdentity = cwdIdentity;
      fixture.store[JOB_STATE_ACCESS](({ database }) => {
        database.prepare("UPDATE jobs SET operation_spec_json = ? WHERE job_id = ?")
          .run(JSON.stringify(spec), jobId);
      });
      const claim = repository.claimQueued(jobId, `dispatcher-cwd-identity-${_label}`)!;
      const execute = vi.fn(async () => ({ impossible: true }));
      const result = await new JobWorker(repository, {
        ownerId: `worker-cwd-identity-${_label}`, config, execute
      }).run(jobId, claim.fence);
      expect(result).toMatchObject({ state: "incompatible" });
      expect(result.spawnIntentAt).toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("cancels atomically without a stale read-then-act fence window", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const started = textPayload(await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "cancel race" },
        idempotencyKey: "durable-cancel-race"
      }, { jobRepository: repository, config: defaultGatewayConfig() }));
      const jobId = String(started.jobId);
      const get = repository.get.bind(repository);
      let raced = false;
      vi.spyOn(repository, "get").mockImplementation(id => {
        const current = get(id);
        if (!raced && current?.state === "queued") {
          raced = true;
          repository.claimQueued(id, "dispatcher-cancel-race");
        }
        return current;
      });

      const result = await callJobTool("job_cancel", { jobId }, { jobRepository: repository });
      expect(result.isError).not.toBe(true);
      expect(textPayload(result).state).toMatch(/^(cancelled|cancelling)$/u);
      expect(get(jobId)?.state).toMatch(/^(cancelled|cancelling)$/u);
    } finally {
      fixture.close();
    }
  });

  it.each([
    ["sensitive", "auto"],
    ["restricted", "durable"]
  ] as const)("gates %s %s before any durable row is written", async (sensitivity, gatewayPersistenceMode) => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const result = await callJobTool("job_start", {
        toolName: "grok_request",
        arguments: { prompt: "x" },
        idempotencyKey: `gated-${sensitivity}`
      }, {
        jobRepository: repository,
        persistenceResolution: {
          driverId: "grok.headless",
          driverRevision: "driver-r1",
          fingerprint: "fingerprint-r1",
          authenticatedAccount: null,
          policy: normalizeExecutionPolicy({
            sensitivity,
            gatewayPersistenceMode,
            acknowledgeSensitiveStorage: true,
            acknowledgeProviderServiceRetention: true,
            providerLocalPersistencePolicy: "native",
            providerServiceRetentionPolicy: "accept_provider_terms"
          }, { provider: "grok" })
        }
      });

      expect(result.isError).toBe(true);
      expect(textPayload(result)).toMatchObject({
        ok: false,
        code: "capability_gated",
        details: { reason: "sensitive_execution_gated" }
      });
      for (const table of ["route_plans", "route_decisions", "jobs", "job_payloads", "idempotency_keys"]) {
        expect(inspectStateRows(fixture.databasePath, table)).toEqual([]);
      }
    } finally {
      fixture.close();
    }
  });

  it("gates sensitive work before canonical cwd filesystem access", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const result = await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "gated before cwd", workingDir: "/definitely/missing/gateway-sensitive-cwd" },
        idempotencyKey: "gated-before-cwd"
      }, {
        jobRepository: repository,
        persistenceResolution: {
          driverId: "codex.exec_review",
          driverRevision: "driver-r1",
          fingerprint: "fingerprint-r1",
          authenticatedAccount: null,
          policy: normalizeExecutionPolicy({
            sensitivity: "sensitive",
            gatewayPersistenceMode: "durable",
            acknowledgeSensitiveStorage: true,
            acknowledgeProviderServiceRetention: true,
            providerLocalPersistencePolicy: "native",
            providerServiceRetentionPolicy: "accept_provider_terms"
          }, { provider: "codex" })
        }
      });
      expect(result.isError).toBe(true);
      expect(textPayload(result)).toMatchObject({
        code: "capability_gated", details: { reason: "sensitive_execution_gated" }
      });
      expect(repository.list()).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("enforces registration and idempotency before queuing", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const unregistered = await callJobTool("job_start", {
        toolName: "grok_x_search", arguments: { query: "x" }, idempotencyKey: "unregistered"
      }, { jobRepository: repository });
      const noKey = await callJobTool("job_start", {
        toolName: "grok_request", arguments: { prompt: "x" }
      }, { jobRepository: repository });

      expect(unregistered.isError).toBe(true);
      expect(noKey.isError).toBe(true);
      expect(repository.list()).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("queues Codex imagegen work through the durable compatibility facade", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const result = await callJobTool("job_start", {
        toolName: "codex_generate_image",
        arguments: { prompt: "minimal logo", aspectRatio: "1:1" },
        idempotencyKey: "codex-image"
      }, { jobRepository: repository });

      expect(result.isError).not.toBe(true);
      expect(textPayload(result)).toMatchObject({
        state: "queued",
        operationSpec: { operationId: "codex.generate_image", provider: "codex" }
      });
      expect(repository.list()).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("queues experimental Grok X work only with the exact opt-in", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const result = await callJobTool("job_start", {
        toolName: "grok_x_search",
        arguments: { query: "x" },
        idempotencyKey: "experimental"
      }, {
        jobRepository: repository,
        config: normalizeGatewayConfig({ tools: { enabled: ["grok.x_search"], disabled: [] } })
      });
      expect(result.isError).not.toBe(true);
      expect(textPayload(result)).toMatchObject({
        state: "queued",
        operationSpec: { operationId: "grok.x_search", provider: "grok" }
      });
      expect(repository.list()).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it("returns a tool error for an unknown job", async () => {
    const fixture = openFixtureStateStore();
    try {
      const result = await callJobTool("job_status", { jobId: "missing" }, {
        jobRepository: new JobRepository(fixture.store)
      });
      expect(result.isError).toBe(true);
      expect(textPayload(result)).toMatchObject({ ok: false, code: "unsupported_field" });
    } finally {
      fixture.close();
    }
  });
});
