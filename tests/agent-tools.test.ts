import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type { PersistentSession } from "../src/sessions/service.js";
import { agentTools, agentToolsForSurface, callAgentTool, operationFor } from "../src/tools/agentTools.js";

function workspaceIdentity(cwd: string): string {
  return `sha256:${createHash("sha256").update(cwd, "utf8").digest("hex")}`;
}

function continuableSession(
  provider: "claude" | "codex" | "grok" | "agy",
  nativeId = "verified-native-session",
  overrides: Partial<PersistentSession> = {}
): PersistentSession {
  return {
    version: 1,
    gatewaySessionId: "gateway-session",
    provider,
    driverId: "driver-task17",
    providerFingerprint: "descriptor-task17",
    nativeIdentityVerified: true,
    workspaceIdentity: workspaceIdentity(process.cwd()),
    modelPolicy: "provider_default",
    requestedModel: null,
    actualModel: null,
    effort: null,
    executionAccessProfile: { sideEffect: "workspace_write" },
    policyRevision: "policy-task17",
    origin: "gateway_created",
    state: "active",
    createdAt: "2026-09-05T00:00:00.000Z",
    lastUsedAt: "2026-09-05T00:01:00.000Z",
    ...(provider === "codex" || provider === "agy"
      ? { nativeConversationId: nativeId }
      : { nativeSessionId: nativeId }),
    ...overrides
  };
}

describe("Stable Agent tools", () => {
  it("keeps the full compatibility schemas while advertising a compact default surface", () => {
    expect(agentTools.map(tool => tool.name)).toEqual([
      "agent_run", "agent_continue", "agent_fork", "agent_sessions", "agent_read"
    ]);
    expect(agentTools.every(tool => tool.outputSchema && tool.inputSchema.additionalProperties === false)).toBe(true);
    expect(agentTools.find(tool => tool.name === "agent_run")?.inputSchema.required).toEqual(["prompt", "cwd"]);
    expect(agentTools.find(tool => tool.name === "agent_continue")?.inputSchema.required)
      .toEqual(["prompt", "sessionId"]);

    const defaultTools = agentToolsForSurface("default");
    const run = defaultTools.find(tool => tool.name === "agent_run")!;
    const continueTool = defaultTools.find(tool => tool.name === "agent_continue")!;
    expect(run.inputSchema.required).toEqual(["provider", "prompt", "cwd"]);
    expect(run.inputSchema.properties).not.toHaveProperty("routingMode");
    expect(run.inputSchema.properties).not.toHaveProperty("modelPolicy");
    expect(run.inputSchema.properties.access).toMatchObject({
      enum: ["read_only", "workspace_write", "full_access"]
    });
    expect(run.inputSchema.properties.timeoutMs).toMatchObject({ type: "integer", minimum: 1 });
    expect(continueTool.inputSchema.required).toEqual(["sessionId", "prompt"]);
    expect(continueTool.inputSchema.properties).not.toHaveProperty("provider");
    expect(continueTool.inputSchema.properties.access).toMatchObject({
      enum: ["read_only", "workspace_write", "full_access"]
    });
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
      timeoutMs: 900_000,
      idempotencyKey: "key-agent",
      cwd: process.cwd(),
      ...(name === "agent_run" ? {} : { sessionId: "gateway-session" })
    }, {
      executionService: { execute } as never,
      sessionService: name === "agent_run" ? undefined : {
        requireContinuable: vi.fn(() => continuableSession(
          name === "agent_fork" ? "codex" : "claude",
          "native-session"
        ))
      } as never
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 900_000 }));
    expect(result.structuredContent).toMatchObject({ ok: true, operation: name });
  });

  it("refuses a fresh run that names no task directory", async () => {
    const execute = vi.fn();
    const result = await callAgentTool("agent_run", {
      prompt: "hello",
      provider: "codex",
      responseMode: "async"
    }, { executionService: { execute } as never });

    expect(execute).not.toHaveBeenCalled();
    const structured = result.structuredContent as { ok: boolean; phase: string; message: string };
    expect(structured.ok).toBe(false);
    expect(structured.phase).toBe("validation");
    expect(structured.message).toContain("cwd");
  });

  it("refuses a relative task directory because its reference point is invisible to the caller", async () => {
    const execute = vi.fn();
    const result = await callAgentTool("agent_run", {
      prompt: "hello",
      provider: "codex",
      cwd: ".",
      responseMode: "async"
    }, { executionService: { execute } as never });

    expect(execute).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ ok: false, phase: "validation" });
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
      cwd: process.cwd(),
      prompt: "hello",
      responseMode: "async",
      idempotencyKey: "auto-key"
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "auto" }
    }));
  });

  it("treats provider without routingMode as manual while keeping ordinary model selection provider-default", async () => {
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
      cwd: process.cwd(),
      prompt: "hello",
      provider: "codex",
      model: "o3",
      responseMode: "async",
      idempotencyKey: "manual-key"
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "codex", operationId: "codex.request" },
      modelPolicy: "provider_default",
      arguments: expect.objectContaining({ model: "o3" })
    }));
  });

  it("keeps legacy exact model binding available only when requested explicitly", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: "agent_run",
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-exact", state: "queued" }
    }));
    await callAgentTool("agent_run", {
      cwd: process.cwd(),
      prompt: "hello",
      provider: "codex",
      model: "o3",
      modelPolicy: "exact"
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      modelPolicy: "exact",
      requestedModel: "o3"
    }));
  });

  it("defaults delegated runs to async workspace writes without inventing writable-root containment", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-defaults", state: "queued" }
    }));

    await callAgentTool("agent_run", {
      provider: "codex",
      prompt: "edit the workspace",
      cwd: process.cwd()
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      responseMode: "async",
      policy: expect.objectContaining({
        sideEffect: "workspace_write",
        sideEffectPolicy: "allow_workspace",
        writableRoots: []
      }),
      arguments: expect.objectContaining({ cwd: process.cwd(), workingDir: process.cwd() })
    }));
  });

  it("maps explicit Agy full access to its native permission marker and clears prior roots", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "agy" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-agy-full", state: "queued" }
    }));

    await callAgentTool("agent_run", {
      provider: "agy",
      prompt: "complete this task",
      access: "full_access",
      cwd: process.cwd(),
      policy: { writableRoots: [process.cwd()] }
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "agy", operationId: "agy.request" },
      policy: expect.objectContaining({
        sideEffect: "external_write",
        sideEffectPolicy: "allow_external",
        nativePermissions: "full_access",
        writableRoots: []
      })
    }));
  });

  it("rejects full access unless Antigravity is explicitly selected", async () => {
    const execute = vi.fn();
    const result = await callAgentTool("agent_run", {
      cwd: process.cwd(),
      provider: "codex",
      prompt: "complete this task",
      access: "full_access"
    }, { executionService: { execute } as never });

    expect(result.structuredContent).toMatchObject({ ok: false });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["auto routing", { prompt: "complete this task", routingMode: "auto" }],
    ["manual Antigravity routing", { provider: "agy", prompt: "complete this task", routingMode: "manual" }]
  ])("rejects public nativePermissions injection for %s", async (_route, input) => {
    const execute = vi.fn();
    const result = await callAgentTool("agent_run", {
      cwd: process.cwd(),
      ...input,
      policy: {
        nativePermissions: "full_access",
        sideEffect: "external_write",
        sideEffectPolicy: "allow_external"
      }
    }, { executionService: { execute } as never });

    expect(result.structuredContent).toMatchObject({
      ok: false,
      code: "unsupported_field",
      message: expect.stringContaining('access: "full_access"')
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves an explicit legacy read-only policy unless access is supplied", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "claude" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-access", state: "queued" }
    }));

    await callAgentTool("agent_run", {
      cwd: process.cwd(),
      provider: "claude",
      prompt: "inspect",
      policy: { sideEffect: "read_only", sideEffectPolicy: "read_only" }
    }, { executionService: { execute } as never });
    await callAgentTool("agent_run", {
      cwd: process.cwd(),
      provider: "claude",
      prompt: "edit",
      access: "workspace_write",
      policy: { sideEffect: "read_only", sideEffectPolicy: "read_only" }
    }, { executionService: { execute } as never });

    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      policy: { sideEffect: "read_only", sideEffectPolicy: "read_only" }
    });
    expect(execute.mock.calls[1]?.[0]).toMatchObject({
      policy: { sideEffect: "workspace_write", sideEffectPolicy: "allow_workspace" }
    });
  });

  it("returns canonical validation errors for invalid policy", async () => {
    const execute = vi.fn();
    const invalidPolicy = await callAgentTool("agent_run", {
      cwd: process.cwd(),
      prompt: "fixture", policy: { gatewayPersistenceMode: "bogus" }
    }, { executionService: { execute } as never });

    expect(invalidPolicy.structuredContent).toMatchObject({ ok: false, code: "unsupported_field" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("inherits continuation cwd from the newest session job rather than ambient cwd", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "claude" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-history", state: "queued" }
    }));
    const listForSession = vi.fn(() => [{
      jobId: "job-origin",
      state: "succeeded",
      operationSpec: { executionCwd: process.cwd() }
    }]);

    await callAgentTool("agent_continue", {
      prompt: "continue",
      sessionId: "gateway-session"
    }, {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => continuableSession("claude")) } as never,
      jobRepository: { listForSession } as never
    });

    expect(listForSession).toHaveBeenCalledWith("gateway-session", 100);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      arguments: expect.objectContaining({ cwd: process.cwd(), sessionId: "verified-native-session" })
    }));
  });

  it("rejects a continuation into another cwd", async () => {
    const execute = vi.fn();
    const result = await callAgentTool("agent_continue", {
      prompt: "continue elsewhere",
      sessionId: "gateway-session",
      cwd: "/"
    }, {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => continuableSession("claude")) } as never
    });

    expect(result.structuredContent).toMatchObject({
      ok: false,
      code: "session_continuation_unavailable",
      message: expect.stringMatching(/Start a new session/u)
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("accepts the original cwd from legacy operation arguments when history is unavailable", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-legacy-cwd", state: "queued" }
    }));
    await callAgentTool("agent_continue", {
      prompt: "continue",
      sessionId: "gateway-session",
      arguments: { workingDir: process.cwd() }
    }, {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => continuableSession("codex")) } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      arguments: expect.objectContaining({ cwd: process.cwd(), workingDir: process.cwd() })
    }));
  });

  it("inherits omitted continuation settings without replacing a provider-default model preference", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-stored-preference", state: "queued" }
    }));
    const session = continuableSession("codex", "stored-thread", {
      modelPolicy: "provider_default",
      requestedModel: "stored-preferred-model",
      effort: "high",
      executionAccessProfile: {
        workspaceScope: "workspace_plus",
        memory: "disabled",
        sandboxStrength: "provider_policy",
        sideEffect: "read_only",
        writableRoots: [process.cwd(), "/tmp/stored-session-root"]
      }
    });

    await callAgentTool("agent_continue", {
      prompt: "continue",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd()
    }, {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => session) } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      modelPolicy: "provider_default",
      requestedModel: "stored-preferred-model",
      effort: "high",
      policy: expect.objectContaining({
        workspaceScope: "workspace_plus",
        requiredSandboxStrength: "provider_policy",
        writableRoots: [process.cwd(), "/tmp/stored-session-root"],
        sideEffect: "read_only",
        sideEffectPolicy: "read_only",
        // Stored memory describes the completed invocation. A continuation
        // selects the provider continuation default for this invocation.
        memory: "session_only"
      }),
      sessionBinding: expect.objectContaining({ gatewaySessionId: session.gatewaySessionId }),
      arguments: expect.objectContaining({ cwd: process.cwd(), workingDir: process.cwd(), sessionId: "stored-thread" })
    }));
    expect(execute.mock.calls[0]?.[0]?.arguments).not.toHaveProperty("model");
  });

  it("inherits a stored Agy full-access marker and clears it for an explicit downgrade", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "agy" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-agy-continue", state: "queued" }
    }));
    const session = continuableSession("agy", "agy-conversation", {
      executionAccessProfile: {
        workspaceScope: "workspace_plus",
        sandboxStrength: "provider_policy",
        sideEffect: "external_write",
        nativePermissions: "full_access",
        writableRoots: [process.cwd(), "/tmp/stored-session-root"]
      }
    });
    const options = {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => session) } as never
    };

    await callAgentTool("agent_continue", {
      prompt: "continue with the stored access",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd()
    }, options);
    await callAgentTool("agent_continue", {
      prompt: "continue with ordinary workspace access",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd(),
      access: "workspace_write"
    }, options);

    const inheritedPolicy = execute.mock.calls[0]?.[0]?.policy;
    expect(inheritedPolicy).toMatchObject({
      workspaceScope: "workspace_plus",
      requiredSandboxStrength: "provider_policy",
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external",
      nativePermissions: "full_access",
      writableRoots: []
    });
    const downgradedPolicy = execute.mock.calls[1]?.[0]?.policy;
    expect(downgradedPolicy).toMatchObject({
      workspaceScope: "workspace_plus",
      requiredSandboxStrength: "provider_policy",
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      writableRoots: [process.cwd(), "/tmp/stored-session-root"]
    });
    expect(downgradedPolicy).not.toHaveProperty("nativePermissions");
  });

  it("lets explicit Agy full access replace an unrecoverable legacy explicit-path root boundary", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "agy" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-agy-legacy-full", state: "queued" }
    }));
    const session = continuableSession("agy", "agy-legacy-conversation", {
      executionAccessProfile: {
        workspaceScope: "explicit_paths",
        sideEffect: "workspace_write"
      }
    });

    await callAgentTool("agent_continue", {
      prompt: "explicitly upgrade this continuation",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd(),
      access: "full_access"
    }, {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => session) } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      policy: expect.objectContaining({
        workspaceScope: "explicit_paths",
        sideEffect: "external_write",
        sideEffectPolicy: "allow_external",
        nativePermissions: "full_access",
        writableRoots: []
      })
    }));
  });

  it("retains an omitted exact continuation binding from the Gateway session", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "claude" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-stored-exact", state: "queued" }
    }));
    const session = continuableSession("claude", "stored-session", {
      modelPolicy: "exact",
      requestedModel: "stored-exact-model",
      effort: "high",
      executionAccessProfile: { sideEffect: "read_only" }
    });

    await callAgentTool("agent_continue", {
      prompt: "continue",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd()
    }, {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => session) } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      modelPolicy: "exact",
      requestedModel: "stored-exact-model",
      effort: "high",
      policy: expect.objectContaining({ sideEffect: "read_only", sideEffectPolicy: "read_only" })
    }));
  });

  it("lets explicit continuation settings replace stored selection, effort, and access", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-override", state: "queued" }
    }));
    const session = continuableSession("codex", "stored-thread", {
      modelPolicy: "exact",
      requestedModel: "stored-exact-model",
      effort: "high",
      executionAccessProfile: {
        workspaceScope: "workspace_plus",
        memory: "disabled",
        sandboxStrength: "provider_policy",
        sideEffect: "read_only",
        writableRoots: [process.cwd(), "/tmp/stored-session-root"]
      }
    });
    const options = {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => session) } as never
    };

    await callAgentTool("agent_continue", {
      prompt: "continue with a preference",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd(),
      model: "new-preferred-model",
      effort: "low",
      access: "workspace_write"
    }, options);
    await callAgentTool("agent_continue", {
      prompt: "continue with an exact model",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd(),
      requestedModel: "new-exact-model",
      modelPolicy: "exact",
      effort: "max",
      access: "read_only",
      policy: {
        workspaceScope: "workspace",
        requiredSandboxStrength: "none",
        writableRoots: [process.cwd()],
        memory: "disabled"
      }
    }, options);

    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      modelPolicy: "provider_default",
      effort: "low",
      policy: {
        workspaceScope: "workspace_plus",
        requiredSandboxStrength: "provider_policy",
        writableRoots: [process.cwd(), "/tmp/stored-session-root"],
        memory: "session_only",
        sideEffect: "workspace_write",
        sideEffectPolicy: "allow_workspace"
      },
      arguments: { model: "new-preferred-model" }
    });
    expect(execute.mock.calls[0]?.[0]).not.toHaveProperty("requestedModel");
    expect(execute.mock.calls[1]?.[0]).toMatchObject({
      modelPolicy: "exact",
      requestedModel: "new-exact-model",
      effort: "max",
      policy: {
        workspaceScope: "workspace",
        requiredSandboxStrength: "none",
        writableRoots: [process.cwd()],
        memory: "disabled",
        sideEffect: "read_only",
        sideEffectPolicy: "read_only"
      }
    });
  });

  it("requires recovery roots for legacy explicit-path workspace writes", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-legacy-roots", state: "queued" }
    }));
    const session = continuableSession("codex", "stored-thread", {
      executionAccessProfile: {
        workspaceScope: "explicit_paths",
        sandboxStrength: "provider_policy",
        sideEffect: "workspace_write"
      }
    });
    const options = {
      executionService: { execute } as never,
      sessionService: { requireContinuable: vi.fn(() => session) } as never
    };

    const missingRoots = await callAgentTool("agent_continue", {
      prompt: "continue",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd()
    }, options);
    await callAgentTool("agent_continue", {
      prompt: "inspect without a write boundary",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd(),
      access: "read_only"
    }, options);
    await callAgentTool("agent_continue", {
      prompt: "continue with recovered roots",
      sessionId: session.gatewaySessionId,
      cwd: process.cwd(),
      policy: { writableRoots: [process.cwd()] }
    }, options);

    expect(missingRoots.structuredContent).toMatchObject({
      ok: false,
      code: "session_continuation_unavailable",
      message: expect.stringMatching(/writable roots/u)
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      policy: {
        workspaceScope: "explicit_paths",
        writableRoots: [],
        sideEffect: "read_only",
        sideEffectPolicy: "read_only"
      }
    });
    expect(execute.mock.calls[1]?.[0]).toMatchObject({
      policy: {
        workspaceScope: "explicit_paths",
        requiredSandboxStrength: "provider_policy",
        writableRoots: [process.cwd()],
        sideEffect: "workspace_write",
        sideEffectPolicy: "allow_workspace"
      }
    });
  });

  it("lists sessions and returns bounded public job history with files and links", async () => {
    const session = {
      ...continuableSession("codex"),
      state: "active",
      nativeIdentityVerified: true,
      modelPolicy: "provider_default",
      requestedModel: null,
      actualModel: null,
      effort: null,
      executionAccessProfile: { sideEffect: "workspace_write" },
      origin: "gateway_created",
      createdAt: "2026-09-05T00:00:00.000Z",
      lastUsedAt: "2026-09-05T00:01:00.000Z"
    };
    const list = vi.fn(() => [session]);
    const get = vi.fn(() => session);
    const listForSession = vi.fn(() => [{
      jobId: "job-history",
      state: "succeeded",
      operationSpec: {
        provider: "codex",
        operationId: "codex.request",
        executionCwd: process.cwd()
      },
      createdAt: "2026-09-05T00:00:00.000Z",
      updatedAt: "2026-09-05T00:01:00.000Z",
      result: {
        structuredContent: {
          ok: true,
          text: "done",
          files: [{ path: "result.md", mimeType: "text/markdown" }],
          links: ["https://example.test/result"]
        }
      }
    }]);
    const options = {
      sessionService: { list, get, requireContinuable: vi.fn() } as never,
      jobRepository: { listForSession } as never,
      requestId: () => "request-read"
    };

    const sessions = await callAgentTool("agent_sessions", { provider: "codex", limit: 3 }, options);
    const read = await callAgentTool("agent_read", { sessionId: "gateway-session", limit: 2 }, options);

    expect(list).toHaveBeenCalledWith({ provider: "codex", limit: 3 });
    expect(sessions.structuredContent).toMatchObject({
      ok: true,
      value: { sessions: [expect.objectContaining({ gatewaySessionId: "gateway-session", provider: "codex" })] }
    });
    expect(listForSession).toHaveBeenCalledWith("gateway-session", 2);
    expect(read.structuredContent).toMatchObject({
      ok: true,
      value: {
        session: {
          gatewaySessionId: "gateway-session",
          nativeResume: {
            id: "verified-native-session", cwd: process.cwd(),
            executable: "codex", argv: ["resume", "verified-native-session"]
          }
        },
        jobs: [expect.objectContaining({
          jobId: "job-history",
          result: {
            ok: true,
            text: "done",
            files: [{ path: "result.md", mimeType: "text/markdown" }],
            links: ["https://example.test/result"]
          }
        })]
      }
    });
    expect(sessions.structuredContent).toMatchObject({
      value: { sessions: [expect.objectContaining({ nativeResume: expect.objectContaining({ id: "verified-native-session" }) })] }
    });
  });

  it("publishes a persisted Agy full-access profile as full_access", async () => {
    const session = continuableSession("agy", "agy-conversation", {
      executionAccessProfile: {
        sideEffect: "external_write",
        nativePermissions: "full_access"
      }
    });
    const result = await callAgentTool("agent_sessions", { provider: "agy" }, {
      sessionService: { list: vi.fn(() => [session]) } as never,
      requestId: () => "request-agy-session"
    });

    expect(result.structuredContent).toMatchObject({
      ok: true,
      value: { sessions: [expect.objectContaining({ access: "full_access" })] }
    });
  });

  it("returns the same native handoff with a synchronous task result", async () => {
    const session = continuableSession("grok", "native-grok-session");
    const execute = vi.fn(async () => ({
      contractVersion: "1.0" as const, requestId: "sync-native", operation: "agent_run",
      provider: "grok" as const, ok: true as const, warnings: [],
      job: { jobId: "sync-job", state: "succeeded" },
      value: { text: "completed", session: { gatewaySessionId: session.gatewaySessionId } }
    }));
    const response = await callAgentTool("agent_run", {
      provider: "grok", prompt: "finish", responseMode: "sync", cwd: process.cwd()
    }, {
      executionService: { execute } as never,
      sessionService: { get: vi.fn(() => session) } as never,
      jobRepository: { listForSession: () => [{
        operationSpec: { provider: "grok", executionCwd: process.cwd() }
      }] } as never
    });
    expect(response.structuredContent).toMatchObject({
      ok: true,
      value: { text: "completed", session: {
        gatewaySessionId: session.gatewaySessionId,
        nativeResume: {
          id: "native-grok-session", cwd: process.cwd(),
          executable: "grok", argv: ["--resume", "native-grok-session"]
        }
      } }
    });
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
      cwd: process.cwd(),
      responseMode: "async",
      idempotencyKey: "continue-exact"
    }, {
      executionService: { execute } as never,
      sessionService: {
        requireContinuable: vi.fn(() => continuableSession("claude"))
      } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "claude", operationId: "claude.resume_session" },
      arguments: {
        prompt: "continue", cwd: process.cwd(), sessionId: "verified-native-session"
      },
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
      cwd: process.cwd(),
      responseMode: "async",
      idempotencyKey: "continue-grok"
    }, {
      executionService: { execute } as never,
      sessionService: {
        requireContinuable: vi.fn(() => continuableSession("grok", "verified-grok-session"))
      } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "grok", operationId: "grok.resume_session" },
      arguments: {
        prompt: "continue", cwd: process.cwd(), sessionId: "verified-grok-session"
      }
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
      cwd: process.cwd(),
      responseMode: "async",
      idempotencyKey: "continue-agy"
    }, {
      executionService: { execute } as never,
      sessionService: {
        requireContinuable: vi.fn(() => continuableSession("agy", "verified-native-conversation"))
      } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      route: { mode: "manual", provider: "agy", operationId: "agy.resume_session" },
      arguments: {
        prompt: "continue", cwd: process.cwd(), conversation: "verified-native-conversation"
      }
    }));
  });
});
