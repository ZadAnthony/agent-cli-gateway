import { describe, expect, it, vi } from "vitest";

import {
  callRequestTool,
  requestToolDefinitions
} from "../src/tools/requestTools.js";

describe("request compatibility facades", () => {
  it("keeps the supported request facade definitions", () => {
    const names = requestToolDefinitions.map(definition => definition.name);
    expect(names).toEqual(expect.arrayContaining([
      "claude_request", "codex_exec", "grok_request", "agy_request"
    ]));
  });

  it.each([
    ["claude_request", "claude", { prompt: "fixture", cwd: process.cwd() }],
    ["codex_exec", "codex", { prompt: "fixture", cwd: process.cwd() }],
    ["grok_request", "grok", { prompt: "fixture", cwd: process.cwd() }],
    ["agy_request", "agy", { prompt: "fixture" }]
  ] as const)("fails closed without a durable service for %s", async (name, provider, args) => {
    const legacyRunner = vi.fn();
    const persistentService = vi.fn();
    const result = await callRequestTool(name, args, {
      // These are intentionally legacy-only seams. The facade must not invoke
      // them when no durable service exists.
      runner: legacyRunner,
      sessionStore: { persistentService }
    } as never);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      provider,
      code: "capability_unavailable",
      artifact: null
    });
    expect(legacyRunner).not.toHaveBeenCalled();
    expect(persistentService).not.toHaveBeenCalled();
  });

  it("fails closed when a configured durable resolver is temporarily unavailable", async () => {
    const execute = vi.fn();
    const result = await callRequestTool("codex_exec", { prompt: "fixture", cwd: process.cwd() }, {
      resolveExecutionService: () => undefined
    });

    expect(result.structuredContent).toMatchObject({
      ok: false,
      provider: "codex",
      code: "capability_unavailable",
      artifact: null
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("translates a valid facade request once to the durable execution service and passes through its result", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "claude" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-facade", state: "queued" }
    }));

    const result = await callRequestTool("claude_request", {
      prompt: "translate once",
      model: "fixture-model",
      cwd: process.cwd(),
      idempotencyKey: "facade-translation"
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      publicOperation: "claude_request",
      responseMode: "sync",
      route: { mode: "manual", provider: "claude", operationId: "claude.request" },
      arguments: { prompt: "translate once", model: "fixture-model", cwd: process.cwd() },
      modelPolicy: "provider_default",
      requestedModel: "fixture-model",
      idempotencyKey: "facade-translation"
    }));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      provider: "claude",
      job: { jobId: "job-facade", state: "queued" }
    });
  });

  it("rejects unknown compatibility fields before durable execution", async () => {
    const execute = vi.fn();
    const result = await callRequestTool("claude_request", {
      prompt: "fixture",
      argv: ["--raw"]
    }, { executionService: { execute } as never });

    expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field", artifact: null });
    expect(execute).not.toHaveBeenCalled();
  });
});
