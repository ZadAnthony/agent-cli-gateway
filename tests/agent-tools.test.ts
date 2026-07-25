import { describe, expect, it, vi } from "vitest";

import { agentTools, callAgentTool, operationFor } from "../src/tools/agentTools.js";

describe("Stable Agent tools", () => {
  it("declares schemas for run, continue, and fork with optional routingMode", () => {
    expect(agentTools.map(tool => tool.name)).toEqual(["agent_run", "agent_continue", "agent_fork"]);
    expect(agentTools.every(tool => tool.outputSchema && tool.inputSchema.additionalProperties === false)).toBe(true);
    expect(agentTools.find(tool => tool.name === "agent_run")?.inputSchema.required).toEqual(["prompt"]);
    expect(agentTools.find(tool => tool.name === "agent_continue")?.inputSchema.required)
      .toEqual(["prompt", "sessionId"]);
  });

  it("maps multi-turn operations by provider", () => {
    expect(operationFor("agent_continue", "claude")).toBe("claude.resume_session");
    expect(operationFor("agent_continue", "codex")).toBe("codex.resume_session");
    expect(operationFor("agent_continue", "agy")).toBe("agy.resume_session");
    expect(operationFor("agent_continue", "grok")).toBe("grok.resume_session");
    expect(operationFor("agent_fork", "codex")).toBe("codex.fork_session");
    expect(operationFor("agent_run", "claude")).toBe("claude.request");
  });

  it.each(["agent_run", "agent_continue", "agent_fork"])("dispatches %s through ExecutionService", async name => {
    const execute = vi.fn(async () => ({
      contractVersion: "1.0" as const,
      requestId: "request-agent",
      operation: name,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-agent", state: "queued" }
    }));
    const result = await callAgentTool(name, {
      prompt: "fixture",
      responseMode: "async",
      idempotencyKey: "key-agent",
      ...(name === "agent_run" ? {} : { sessionId: "verified-session" })
    }, {
      executionService: { execute } as never,
      sessionService: name === "agent_run" ? undefined : {
        requireContinuable: vi.fn(() => ({
          gatewaySessionId: "verified-session",
          provider: name === "agent_fork" ? "codex" : "claude",
          providerFingerprint: "descriptor-task17",
          nativeSessionId: name === "agent_fork" ? undefined : "native-session",
          nativeConversationId: name === "agent_fork" ? "native-session" : undefined
        }))
      } as never
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({ ok: true, operation: name });
  });

  it("defaults routingMode to auto when omitted", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: "agent_run",
      ok: true as const,
      warnings: [],
      job: { jobId: "job-auto", state: "queued" }
    }));
    await callAgentTool("agent_run", {
      prompt: "hello",
      responseMode: "async",
      idempotencyKey: "auto-key"
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "auto" }
    }));
  });

  it("treats provider without routingMode as manual", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: "agent_run",
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-manual", state: "queued" }
    }));
    await callAgentTool("agent_run", {
      prompt: "hello",
      provider: "codex",
      model: "o3",
      responseMode: "async",
      idempotencyKey: "manual-key"
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "codex", operationId: "codex.request" },
      modelPolicy: "exact",
      requestedModel: "o3"
    }));
  });

  it("returns canonical validation errors for invalid policy", async () => {
    const execute = vi.fn();
    const invalidPolicy = await callAgentTool("agent_run", {
      prompt: "fixture", policy: { gatewayPersistenceMode: "bogus" }
    }, { executionService: { execute } as never });

    expect(invalidPolicy.structuredContent).toMatchObject({ ok: false, code: "unsupported_field" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("binds continuation to the session provider resume operation", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "claude" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-continue", state: "queued" }
    }));
    await callAgentTool("agent_continue", {
      prompt: "continue",
      sessionId: "gateway-session",
      responseMode: "async",
      idempotencyKey: "continue-exact"
    }, {
      executionService: { execute } as never,
      sessionService: {
        requireContinuable: vi.fn(() => ({
          gatewaySessionId: "gateway-session",
          provider: "claude",
          providerFingerprint: "descriptor-task17",
          nativeSessionId: "verified-native-session"
        }))
      } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "claude", operationId: "claude.resume_session" },
      arguments: { prompt: "continue", sessionId: "verified-native-session" },
      sessionBinding: expect.objectContaining({
        gatewaySessionId: "gateway-session",
        nativeSessionId: "verified-native-session"
      })
    }));
  });

  it("binds Grok continuation to resume + sessionId", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "grok" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-continue-grok", state: "queued" }
    }));
    await callAgentTool("agent_continue", {
      prompt: "continue",
      sessionId: "gateway-session",
      responseMode: "async",
      idempotencyKey: "continue-grok"
    }, {
      executionService: { execute } as never,
      sessionService: {
        requireContinuable: vi.fn(() => ({
          gatewaySessionId: "gateway-session",
          provider: "grok",
          providerFingerprint: "descriptor-task17",
          nativeSessionId: "verified-grok-session"
        }))
      } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "grok", operationId: "grok.resume_session" },
      arguments: { prompt: "continue", sessionId: "verified-grok-session" }
    }));
  });

  it("binds Antigravity continuation to resume + conversation", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "agy" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-continue-agy", state: "queued" }
    }));
    await callAgentTool("agent_continue", {
      prompt: "continue",
      sessionId: "gateway-session",
      provider: "agy",
      responseMode: "async",
      idempotencyKey: "continue-agy"
    }, {
      executionService: { execute } as never,
      sessionService: {
        requireContinuable: vi.fn(() => ({
          gatewaySessionId: "gateway-session",
          provider: "agy",
          providerFingerprint: "descriptor-task17",
          nativeConversationId: "verified-native-conversation"
        }))
      } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "agy", operationId: "agy.resume_session" },
      arguments: { prompt: "continue", conversation: "verified-native-conversation" }
    }));
  });
});
