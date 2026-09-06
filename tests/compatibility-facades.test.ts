import { describe, expect, it, vi } from "vitest";

import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { callJobTool } from "../src/tools/jobTools.js";
import { callRequestTool } from "../src/tools/requestTools.js";
import {
  buildProviderSemanticTools,
  callProviderSemanticTool
} from "../src/tools/providerSemanticTools.js";
import type { CapabilityRegistry } from "../src/capabilities/registry.js";
import { SessionStore } from "../src/sessions/store.js";

function fakeService() {
  return {
    execute: vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-facade", state: "queued" }
    }))
  };
}

describe("v0 compatibility facades", () => {
  it("translates direct request names to the unified durable service", async () => {
    const service = fakeService();
    const runner = vi.fn();
    const result = await callRequestTool("codex_exec", { prompt: "fixture", cwd: process.cwd() }, {
      executionService: service as never,
      runner,
      persistenceResolution: {
        driverId: "codex.exec_review",
        driverRevision: "driver-v1",
        fingerprint: "fingerprint-v1",
        authenticatedAccount: null,
        policy: normalizeExecutionPolicy({ gatewayPersistenceMode: "durable" }, { provider: "codex" })
      }
    });

    expect(service.execute).toHaveBeenCalledTimes(1);
    expect(runner).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ ok: true, job: { jobId: "job-facade" } });
    expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
  });

  it("routes job_start through the same ExecutionService instead of creating a second job path", async () => {
    const service = fakeService();
    const result = await callJobTool("job_start", {
      toolName: "codex_exec",
      arguments: { prompt: "fixture", cwd: process.cwd() },
      idempotencyKey: "key-facade"
    }, { executionService: service as never });

    expect(service.execute).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({ ok: true, job: { jobId: "job-facade" } });
  });

  it("resolves compatibility continuation ids through the durable Gateway session", async () => {
    const service = fakeService();
    const sessionStore = new SessionStore({
      requireContinuable: vi.fn(() => ({
        gatewaySessionId: "gateway-codex-session",
        provider: "codex",
        providerFingerprint: "descriptor-codex",
        nativeConversationId: "native-codex-thread"
      }))
    } as never);
    await callRequestTool("codex_fork_session", {
      prompt: "fork", sessionId: "gateway-codex-session", cwd: process.cwd()
    }, {
      executionService: service as never,
      sessionStore,
      persistenceResolution: {
        driverId: "codex.exec_review",
        driverRevision: "driver-v1",
        fingerprint: "fingerprint-v1",
        authenticatedAccount: null,
        policy: normalizeExecutionPolicy({ gatewayPersistenceMode: "durable" }, { provider: "codex" })
      }
    });

    expect(service.execute).toHaveBeenCalledWith(expect.objectContaining({
      arguments: { prompt: "fork", sessionId: "native-codex-thread", cwd: process.cwd() },
      sessionBinding: expect.objectContaining({
        gatewaySessionId: "gateway-codex-session",
        nativeConversationId: "native-codex-thread"
      })
    }));
  });
});

function semanticRegistry(availability: "available" | "unavailable" = "available"): CapabilityRegistry {
  const descriptor = {
    contractVersion: "1.0" as const,
    provider: "codex" as const,
    operationId: "codex.review",
    maturity: "stable" as const,
    driverMaturity: "stable" as const,
    disposition: "exposed" as const,
    availability,
    inputSchemaVersion: "1.0",
    outputSchemaVersion: "1.0",
    sideEffect: "workspace_write" as const,
    driverIds: ["codex.exec_review"],
    evidence: []
  };
  return {
    get: (operationId: string) => operationId === descriptor.operationId ? descriptor : undefined,
    list: () => [descriptor],
    registeredOperations: () => [descriptor.operationId],
    availability: () => ({ available: availability === "available" })
  } as unknown as CapabilityRegistry;
}

function mediaSemanticRegistry(): CapabilityRegistry {
  const descriptor = {
    contractVersion: "1.0" as const,
    provider: "codex" as const,
    operationId: "codex.generate_image",
    maturity: "stable" as const,
    driverMaturity: "stable" as const,
    disposition: "exposed" as const,
    availability: "available" as const,
    inputSchemaVersion: "1.0",
    outputSchemaVersion: "1.0",
    sideEffect: "external_write" as const,
    driverIds: ["codex.exec_review"],
    evidence: []
  };
  return {
    get: (operationId: string) => operationId === descriptor.operationId ? descriptor : undefined,
    list: () => [descriptor],
    registeredOperations: () => [descriptor.operationId],
    availability: () => ({ available: true })
  } as unknown as CapabilityRegistry;
}

function agySemanticRegistry(exactModel: boolean): CapabilityRegistry {
  const descriptors = [{
    contractVersion: "1.0" as const,
    provider: "agy" as const,
    operationId: "agy.resume_session",
    maturity: "stable" as const,
    driverMaturity: "stable" as const,
    disposition: "exposed" as const,
    availability: "available" as const,
    inputSchemaVersion: "1.0",
    outputSchemaVersion: "1.0",
    sideEffect: "external_write" as const,
    driverIds: ["agy.headless"],
    evidence: []
  }, {
    contractVersion: "1.0" as const,
    provider: "agy" as const,
    operationId: "agy.exact_model",
    maturity: "experimental" as const,
    driverMaturity: "stable" as const,
    disposition: "exposed" as const,
    availability: "available" as const,
    inputSchemaVersion: "1.0",
    outputSchemaVersion: "1.0",
    sideEffect: "external_write" as const,
    driverIds: ["agy.headless"],
    evidence: []
  }];
  const registered = exactModel
    ? ["agy.resume_session", "agy.exact_model"]
    : ["agy.resume_session"];
  return {
    get: (operationId: string) => descriptors.find(item => item.operationId === operationId),
    list: () => descriptors,
    registeredOperations: () => registered,
    availability: () => ({ available: true })
  } as unknown as CapabilityRegistry;
}

describe("provider semantic and native facades", () => {
  it("registers only exact available semantic operations plus the cataloged native entrypoint", () => {
    expect(buildProviderSemanticTools(semanticRegistry()).map(tool => tool.name))
      .toEqual(["provider_native_invoke", "codex_review"]);
    expect(buildProviderSemanticTools(semanticRegistry("unavailable")).map(tool => tool.name))
      .toEqual(["provider_native_invoke"]);
  });

  it("rejects arbitrary native argv before the execution service", async () => {
    const service = fakeService();
    const result = await callProviderSemanticTool("provider_native_invoke", {
      operationId: "codex.review",
      inputSchemaVersion: "1.0",
      input: { prompt: "review" },
      argv: ["exec", "--dangerously-bypass"]
    }, { capabilities: semanticRegistry(), executionService: service as never });

    expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field", artifact: null });
    expect(service.execute).not.toHaveBeenCalled();
  });

  it("strips semantic routing metadata and delegates the exact adapter input once", async () => {
    const service = fakeService();
    const result = await callProviderSemanticTool("codex_review", {
      prompt: "review",
      responseMode: "async",
      idempotencyKey: "semantic-review",
      policy: { writableRoots: [process.cwd()] }
    }, { capabilities: semanticRegistry(), executionService: service as never });

    expect(service.execute).toHaveBeenCalledWith(expect.objectContaining({
      responseMode: "async",
      idempotencyKey: "semantic-review",
      arguments: { prompt: "review" }
    }));
    expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
  });

  it("returns canonical errors instead of rejecting invalid semantic policy", async () => {
    const service = fakeService();
    const result = await callProviderSemanticTool("codex_review", {
      prompt: "review",
      policy: { gatewayPersistenceMode: "bogus" }
    }, { capabilities: semanticRegistry(), executionService: service as never });

    expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field", artifact: null });
    expect(service.execute).not.toHaveBeenCalled();
    expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
  });

  it("requires media idempotency in ListTools and preserves the external-write floor", async () => {
    const capabilities = mediaSemanticRegistry();
    const mediaTool = buildProviderSemanticTools(capabilities)
      .find(tool => tool.name === "codex_generate_image")!;
    expect(mediaTool.inputSchema.required).toEqual(expect.arrayContaining(["prompt", "idempotencyKey"]));
    expect(mediaTool.inputSchema.properties).not.toHaveProperty("model");
    expect(mediaTool.inputSchema.properties).not.toHaveProperty("effort");

    const service = fakeService();
    for (const [name, args] of [
      ["codex_generate_image", {
        prompt: "fixture",
        aspectRatio: "1:1",
        idempotencyKey: "named-media",
        policy: { sideEffect: "read_only", sideEffectPolicy: "read_only" }
      }],
      ["provider_native_invoke", {
        operationId: "codex.generate_image",
        inputSchemaVersion: "1.0",
        input: { prompt: "fixture" },
        idempotencyKey: "native-media",
        policy: { sideEffect: "read_only", sideEffectPolicy: "read_only" }
      }]
    ] as const) {
      const result = await callProviderSemanticTool(name, args, {
        capabilities,
        executionService: service as never,
        executionMode: "compatibility"
      });
      expect(result.structuredContent).toMatchObject({ ok: true });
    }

    for (const call of service.execute.mock.calls) {
      expect(call[0]).toMatchObject({
        policy: { sideEffect: "external_write", sideEffectPolicy: "allow_external" }
      });
    }
  });

  it("forwards an Antigravity request model as a provider-default preference", async () => {
    const capabilities = {
      get: (operationId: string) => operationId === "agy.request"
        ? {
            contractVersion: "1.0",
            provider: "agy",
            operationId: "agy.request",
            maturity: "stable",
            driverMaturity: "stable",
            disposition: "exposed",
            availability: "available",
            inputSchemaVersion: "1.0",
            outputSchemaVersion: "1.0",
            sideEffect: "external_write",
            driverIds: ["agy.headless"],
            evidence: []
          }
        : undefined,
      list: () => [],
      registeredOperations: () => ["agy.request"],
      availability: () => ({ available: true })
    } as unknown as CapabilityRegistry;
    const requestTool = buildProviderSemanticTools(capabilities)
      .find(tool => tool.name === "agy_request")!;
    expect(requestTool.inputSchema.properties).toHaveProperty("model");

    const service = fakeService();
    const result = await callProviderSemanticTool("agy_request", {
      prompt: "hello",
      model: "Gemini fixture"
    }, {
      capabilities,
      executionService: service as never,
      executionMode: "compatibility"
    });

    expect(result.structuredContent).toMatchObject({ ok: true });
    expect(service.execute).toHaveBeenCalledWith(expect.objectContaining({
      modelPolicy: "provider_default",
      requestedModel: "Gemini fixture"
    }));
  });
});
