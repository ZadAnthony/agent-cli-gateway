import { describe, expect, it, vi } from "vitest";
import Ajv from "ajv";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";

import { EventRepository } from "../src/events/repository.js";
import { JobRepository } from "../src/jobs/repository.js";
import { SessionRepository } from "../src/sessions/repository.js";
import { SessionService } from "../src/sessions/service.js";
import { openFixtureStateStore } from "../src/state/testing.js";
import { callJobTool, jobTools } from "../src/tools/jobTools.js";

function textPayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (!text) throw new Error("missing text payload");
  return JSON.parse(text) as Record<string, unknown>;
}

function canonicalSuccess(input: Record<string, unknown>) {
  return {
    contractVersion: "1.0" as const,
    requestId: input.requestId as string,
    operation: input.publicOperation as string,
    provider: input.route && typeof input.route === "object"
      ? (input.route as { provider: "claude" | "codex" | "grok" | "agy" }).provider
      : "codex" as const,
    ok: true as const,
    warnings: [],
    job: { jobId: "job-unified", state: "queued" }
  };
}

function createPublicJob(repository: JobRepository) {
  return repository.create({
    operationSpec: {
      version: 2,
      contractVersion: "1.0",
      stateSchemaVersion: 8,
      gatewayPackageVersion: "fixture",
      workerPackageVersion: "fixture",
      adapterId: "fixture",
      adapterRevision: "fixture",
      provider: "codex",
      operationId: "codex.exec",
      driverId: "fixture.driver",
      driverRevision: "fixture",
      catalogRevision: "fixture",
      routerRevision: "fixture",
      routeDecisionId: "fixture-route",
      contextManifestId: "fixture-context",
      policyRevision: "fixture-policy",
      executionConfigRevision: "fixture-config",
      executionCwd: process.cwd(),
      cwdIdentity: "fixture-cwd",
      payloadId: randomUUID(),
      argumentDigest: "fixture-arguments"
    },
    requestHash: "fixture-request",
    sensitivity: "public",
    payload: { toolName: "codex_exec", arguments: { prompt: "fixture" } }
  });
}

function workspaceIdentity(cwd: string): string {
  return `sha256:${createHash("sha256").update(cwd, "utf8").digest("hex")}`;
}

function createSessionBoundJob(repository: JobRepository, gatewaySessionId: string, cwd: string) {
  return repository.create({
    operationSpec: {
      version: 2,
      contractVersion: "1.0",
      stateSchemaVersion: 8,
      gatewayPackageVersion: "fixture",
      workerPackageVersion: "fixture",
      adapterId: "fixture",
      adapterRevision: "fixture",
      provider: "codex",
      operationId: "codex.exec",
      driverId: "fixture.driver",
      driverRevision: "fixture",
      catalogRevision: "fixture",
      routerRevision: "fixture",
      routeDecisionId: "fixture-route",
      contextManifestId: "fixture-context",
      policyRevision: "fixture-policy",
      executionConfigRevision: "fixture-config",
      executionCwd: cwd,
      cwdIdentity: "fixture-cwd",
      payloadId: randomUUID(),
      argumentDigest: "fixture-arguments"
    },
    requestHash: "fixture-native-resume-request",
    sensitivity: "public",
    payload: {
      toolName: "codex_exec",
      arguments: { prompt: "fixture" },
      sessionBinding: { gatewaySessionId }
    }
  });
}

describe("durable job tools", () => {
  it("lists the public job tools without exposing the internal worker", () => {
    expect(jobTools.map(tool => tool.name)).toEqual([
      "job_start", "job_list", "job_wait", "job_status", "job_result", "job_cancel", "job_events"
    ]);
  });

  it("fails job_start closed without a durable service and creates no fallback row", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const create = vi.spyOn(repository, "create");
      const createBound = vi.spyOn(repository, "createBound");

      const result = await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "unavailable" },
        idempotencyKey: "no-service"
      }, {
        jobRepository: repository,
        resolveExecutionService: () => undefined
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        code: "capability_unavailable",
        artifact: null
      });
      expect(create).not.toHaveBeenCalled();
      expect(createBound).not.toHaveBeenCalled();
      expect(repository.list()).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("translates a unified job_start exactly once with idempotency and continuation binding", async () => {
    const execute = vi.fn(async input => canonicalSuccess(input as Record<string, unknown>));
    const requireContinuable = vi.fn(() => ({
      gatewaySessionId: "gateway-session",
      provider: "codex" as const,
      providerFingerprint: "fixture-fingerprint",
      nativeConversationId: "native-thread"
    }));

    const result = await callJobTool("job_start", {
      toolName: "codex_fork_session",
      arguments: { prompt: "fork", sessionId: "gateway-session" },
      idempotencyKey: "unified-continuation"
    }, {
      executionService: { execute } as never,
      sessionStore: {
        persistentService: () => ({ requireContinuable })
      } as never
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(requireContinuable).toHaveBeenCalledWith("gateway-session");
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      publicOperation: "job_start",
      responseMode: "async",
      route: { mode: "manual", provider: "codex", operationId: "codex.fork_session" },
      arguments: { prompt: "fork", sessionId: "native-thread" },
      sessionBinding: {
        gatewaySessionId: "gateway-session",
        provider: "codex",
        providerFingerprint: "fixture-fingerprint",
        nativeConversationId: "native-thread"
      },
      idempotencyKey: "unified-continuation"
    }));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      operation: "job_start",
      job: { jobId: "job-unified", state: "queued" }
    });
  });

  it("allows job_start without a caller idempotency key", async () => {
    const execute = vi.fn(async input => canonicalSuccess(input as Record<string, unknown>));
    const result = await callJobTool("job_start", {
      toolName: "codex_exec",
      arguments: { prompt: "fresh task" }
    }, { executionService: { execute } as never });

    expect(result.structuredContent).toMatchObject({ ok: true, operation: "job_start" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      route: { mode: "manual", provider: "codex", operationId: "codex.request" }
    });
    expect(execute.mock.calls[0]?.[0]).toHaveProperty("idempotencyKey", undefined);
  });

  it("rejects malformed job_start input before durable execution", async () => {
    const execute = vi.fn();
    const result = await callJobTool("job_start", {
      toolName: "codex_exec",
      arguments: { prompt: "fixture", argv: ["--raw"] },
      idempotencyKey: "strict-job-input"
    }, { executionService: { execute } as never });

    expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field", artifact: null });
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps stable list, status, result, events, and cancellation projections", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const events = new EventRepository(fixture.store);
      const job = createPublicJob(repository);
      events.append({
        jobId: job.jobId,
        kind: "warning",
        payload: { code: "fixture_warning", message: "fixture event" }
      });
      const executionService = { execute: vi.fn() } as never;

      const listed = await callJobTool("job_list", {}, { jobRepository: repository, executionService });
      expect(listed.structuredContent).toMatchObject({
        ok: true,
        value: { jobs: [expect.objectContaining({ jobId: job.jobId, state: "queued" })] }
      });

      const status = await callJobTool("job_status", { jobId: job.jobId }, { jobRepository: repository, executionService });
      expect(status.structuredContent).toMatchObject({
        ok: true,
        value: { job: expect.objectContaining({ jobId: job.jobId, state: "queued" }) }
      });

      const page = await callJobTool("job_events", { jobId: job.jobId }, { eventRepository: events, executionService });
      expect(page.structuredContent).toMatchObject({
        ok: true,
        value: {
          events: [expect.objectContaining({ jobId: job.jobId, kind: "warning" })],
          nextCursor: null
        }
      });

      const cancelled = await callJobTool("job_cancel", { jobId: job.jobId }, { jobRepository: repository, executionService });
      expect(cancelled.structuredContent).toMatchObject({
        ok: true,
        value: { job: expect.objectContaining({ jobId: job.jobId, state: "cancelled" }) }
      });

      const stored = await callJobTool("job_result", { jobId: job.jobId }, { jobRepository: repository, executionService });
      expect(stored.structuredContent).toMatchObject({
        ok: true,
        value: { job: expect.objectContaining({ jobId: job.jobId, state: "cancelled" }), result: null }
      });
    } finally {
      fixture.close();
    }
  });

  it("lists only the requested recent job window", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      for (let index = 0; index < 3; index += 1) createPublicJob(repository);
      const recent = vi.spyOn(repository, "listRecent");
      const options = { jobRepository: repository, executionService: { execute: vi.fn() } as never };
      const result = await callJobTool("job_list", { limit: 2 }, options);
      expect(recent).toHaveBeenLastCalledWith(2);
      expect((result.structuredContent?.value as { jobs: unknown[] }).jobs).toHaveLength(2);
      await callJobTool("job_list", {}, options);
      expect(recent).toHaveBeenLastCalledWith(100);
    } finally {
      fixture.close();
    }
  });

  it("waits only for bounded durable observation and projects terminal files, links, and session", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = createPublicJob(repository);
      const requestCancellation = vi.spyOn(repository, "requestCancellationById");
      const executionService = { execute: vi.fn() } as never;

      const immediate = await callJobTool("job_wait", { jobId: job.jobId, timeoutMs: 0 }, {
        jobRepository: repository,
        executionService
      });
      expect(immediate.structuredContent).toMatchObject({
        ok: true,
        value: { job: { jobId: job.jobId, state: "queued" }, result: null }
      });
      expect(requestCancellation).not.toHaveBeenCalled();

      const waiting = callJobTool("job_wait", { jobId: job.jobId, timeoutMs: 1_000 }, {
        jobRepository: repository,
        executionService
      });
      const dispatch = repository.claimQueued(job.jobId, "dispatcher-wait");
      const worker = repository.exchangeForWorkerLease(job.jobId, dispatch.fence, "worker-wait");
      repository.complete(job.jobId, worker.fence, "worker-wait", {
        structuredContent: {
          ok: true,
          text: "completed",
          files: [{ path: "output.md", mimeType: "text/markdown" }],
          links: ["https://example.test/output"],
          metadata: { session: { gatewaySessionId: "gateway-session" } }
        }
      });

      const waited = await waiting;
      const expectedResult = {
        ok: true,
        text: "completed",
        files: [{ path: "output.md", mimeType: "text/markdown" }],
        links: ["https://example.test/output"],
        session: { gatewaySessionId: "gateway-session" }
      };
      expect(waited.structuredContent).toMatchObject({
        ok: true,
        value: { job: { jobId: job.jobId, state: "succeeded" }, result: expectedResult }
      });
      expect(requestCancellation).not.toHaveBeenCalled();

      const result = await callJobTool("job_result", { jobId: job.jobId }, {
        jobRepository: repository,
        executionService
      });
      expect(result.structuredContent).toMatchObject({
        ok: true,
        value: { job: { jobId: job.jobId, state: "succeeded" }, result: expectedResult }
      });
    } finally {
      fixture.close();
    }
  });

  it("projects a verified native resume instruction for job_result and job_wait without changing the stored alias", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const sessions = new SessionService(new SessionRepository(fixture.store));
      const cwd = realpathSync.native(fixture.directory);
      const persisted = sessions.create({
        gatewaySessionId: "native-resume-alias",
        provider: "codex",
        driverId: "codex.exec_review",
        nativeConversationId: "native-codex-thread",
        nativeIdentityVerified: true,
        workspaceIdentity: workspaceIdentity(cwd),
        modelPolicy: "provider_default",
        requestedModel: null,
        actualModel: null,
        effort: null,
        executionAccessProfile: {},
        policyRevision: "fixture-policy",
        providerFingerprint: "fixture-fingerprint",
        origin: "gateway_created",
        sensitivity: "public"
      });
      const job = createSessionBoundJob(repository, persisted.gatewaySessionId, cwd);
      const dispatch = repository.claimQueued(job.jobId, "dispatcher-native-resume");
      const worker = repository.exchangeForWorkerLease(job.jobId, dispatch.fence, "worker-native-resume");
      repository.complete(job.jobId, worker.fence, "worker-native-resume", {
        structuredContent: {
          ok: true,
          text: "completed",
          metadata: { session: { gatewaySessionId: persisted.gatewaySessionId } }
        }
      });

      const expectedSession = {
        gatewaySessionId: persisted.gatewaySessionId,
        nativeResume: {
          id: "native-codex-thread",
          cwd,
          executable: "codex",
          argv: ["resume", "native-codex-thread"]
        }
      };
      const ajv = new Ajv({ strict: false });
      for (const name of ["job_result", "job_wait"]) {
        const result = await callJobTool(name, { jobId: job.jobId, ...(name === "job_wait" ? { timeoutMs: 0 } : {}) }, {
          jobRepository: repository,
          sessionService: sessions,
          executionService: { execute: vi.fn() } as never
        });
        expect(result.structuredContent).toMatchObject({
          ok: true,
          value: {
            job: { jobId: job.jobId, state: "succeeded" },
            result: { ok: true, text: "completed", session: expectedSession }
          }
        });
        expect(ajv.compile(jobTools.find(tool => tool.name === name)!.outputSchema!)(result.structuredContent)).toBe(true);
      }
      expect(sessions.get(persisted.gatewaySessionId)).toEqual(persisted);
    } finally {
      fixture.close();
    }
  });

  it("projects incompatible queued jobs with a canonical re-submit contract", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = createPublicJob(repository);
      const dispatch = repository.claimQueued(job.jobId, "dispatcher-incompatible");
      const worker = repository.exchangeForWorkerLease(job.jobId, dispatch.fence, "worker-incompatible");
      repository.incompatible(
        job.jobId,
        worker.fence,
        "worker-incompatible",
        "binding_manifest_mismatch"
      );

      const result = await callJobTool("job_result", { jobId: job.jobId }, {
        jobRepository: repository,
        executionService: { execute: vi.fn() } as never
      });

      expect(result.structuredContent).toMatchObject({
        ok: true,
        value: {
          job: { jobId: job.jobId, state: "incompatible" },
          result: {
            ok: false,
            code: "incompatible_job_version",
            retryable: false,
            details: { reason: "binding_manifest_mismatch" },
            guidance: expect.stringMatching(/Do not retry.*Re-submit/u)
          }
        }
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain("operation_incompatible");
    } finally {
      fixture.close();
    }
  });

  it("returns bounded failure diagnostics through the default result and wait tools", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = createPublicJob(repository);
      const dispatch = repository.claimQueued(job.jobId, "dispatcher-failure");
      const worker = repository.exchangeForWorkerLease(job.jobId, dispatch.fence, "worker-failure");
      repository.fail(job.jobId, worker.fence, "worker-failure", "protocol_incompatible", {
        stage: "output_parse", reason: "malformed_frame"
      });
      const ajv = new Ajv({ strict: false });
      for (const name of ["job_result", "job_wait"]) {
        const result = await callJobTool(name, { jobId: job.jobId }, {
          jobRepository: repository,
          executionService: { execute: vi.fn() } as never
        });
        expect(result.structuredContent).toMatchObject({
          ok: true,
          value: { result: {
            ok: false, code: "protocol_incompatible",
            message: "The provider returned output that Gateway could not read.",
            details: { stage: "output_parse", reason: "malformed_frame" }
          } }
        });
        expect(ajv.compile(jobTools.find(tool => tool.name === name)!.outputSchema!)(result.structuredContent)).toBe(true);
      }
    } finally {
      fixture.close();
    }
  });

  it("returns the stable unknown-job error", async () => {
    const fixture = openFixtureStateStore();
    try {
      const result = await callJobTool("job_status", { jobId: "missing" }, {
        jobRepository: new JobRepository(fixture.store),
        executionService: { execute: vi.fn() } as never
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field" });
    } finally {
      fixture.close();
    }
  });
});
