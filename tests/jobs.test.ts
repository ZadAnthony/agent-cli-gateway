import { describe, expect, it, vi } from "vitest";

import { EventRepository } from "../src/events/repository.js";
import { JobRepository } from "../src/jobs/repository.js";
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
      payloadId: "fixture-payload",
      argumentDigest: "fixture-arguments"
    },
    requestHash: "fixture-request",
    sensitivity: "public",
    payload: { toolName: "codex_exec", arguments: { prompt: "fixture" } }
  });
}

describe("durable job tools", () => {
  it("lists the public job tools without exposing the internal worker", () => {
    expect(jobTools.map(tool => tool.name)).toEqual([
      "job_start", "job_list", "job_status", "job_result", "job_cancel", "job_events"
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
