import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Ajv from "ajv";
import { describe, expect, it, vi } from "vitest";

import { CapabilityRegistry } from "../src/capabilities/registry.js";
import { defaultGatewayConfig, normalizeGatewayConfig } from "../src/config/schema.js";
import { fingerprint } from "../src/discovery/fingerprint.js";
import type { DiscoveryManager } from "../src/discovery/manager.js";
import type { DiscoverySnapshot, ProviderDiscovery } from "../src/discovery/types.js";
import { isExecutableOperation } from "../src/execution/service.js";
import { PROVIDER_ADAPTER_REVISION } from "../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { AGY_BASELINE_VERSION } from "../src/providers/drivers/agy/descriptor.js";
import {
  computeAgyModelCatalogProbeHash,
  parseAgyModelCatalog
} from "../src/providers/drivers/agy/normalize.js";
import {
  BUILT_IN_AGY_RELEASE_EVIDENCE,
  BUILT_IN_AGY_MODEL_CATALOG,
  createBuiltInExecutionDrivers,
  createBuiltInExecutionDriversForTest
} from "../src/providers/drivers/builtins.js";
import { CLAUDE_BASELINE_VERSION } from "../src/providers/drivers/claude/descriptor.js";
import { CODEX_BASELINE_VERSION } from "../src/providers/drivers/codex/descriptor.js";
import type { CodexAppServerTurnExecutor } from "../src/providers/drivers/codex/appServer.js";
import type { CodexControlExecutor } from "../src/providers/drivers/codex/exec.js";
import { GROK_BASELINE_VERSION } from "../src/providers/drivers/grok/descriptor.js";
import {
  GROK_COMPAT_X_SEARCH_BINARY_SHA256,
  GROK_COMPAT_X_SEARCH_VERSION
} from "../src/providers/drivers/grok/compatXSearch.js";
import {
  driverFailureProcessCloseConfirmed,
  throwDriverFailureWithConfirmedProcessClose,
  type DriverExecutionContext,
  type DriverSupportedBuild,
  type ProviderDriver
} from "../src/providers/drivers/types.js";
import { applyHardFilters } from "../src/routing/filters.js";
import type { RouterCandidateInput, RouterPlanInput } from "../src/routing/types.js";
import {
  createGatewayServer,
  createGatewayServerForTest,
  nativeToolRequirementsForOperation
} from "../src/server.js";
import {
  requestToolDefinitionForOperation,
  requestToolDefinitions
} from "../src/tools/requestTools.js";
import { agentTools } from "../src/tools/agentTools.js";
import type { ProviderId } from "../src/types.js";

const versions: Record<ProviderId, string> = {
  claude: CLAUDE_BASELINE_VERSION,
  codex: CODEX_BASELINE_VERSION,
  grok: GROK_BASELINE_VERSION,
  agy: AGY_BASELINE_VERSION
};

function discoveredProvider(provider: ProviderId, build: DriverSupportedBuild): ProviderDiscovery {
  const models = provider === "agy" ? parseAgyModelCatalog(BUILT_IN_AGY_MODEL_CATALOG) : [];
  return {
    provider,
    binary: "present",
    authentication: provider === "agy" ? "unknown" : "ready",
    catalog: models.length > 0 ? "ready" : "unavailable",
    requestedModel: "unknown",
    policy: "eligible",
    requestEligibility: provider === "agy" ? "unknown" : "eligible",
    binaryIdentity: {
      realpath: `/fixture/${provider}`,
      version: versions[provider],
      size: 1,
      mtimeMs: 1,
      sha256: build.binarySha256
    },
    fingerprints: {
      help: build.helpHash,
      protocol: build.protocolHash,
      schema: build.schemaHash,
      config: build.configHash,
      platform: fingerprint({ platform: "darwin", architecture: "arm64" }),
      adapter: fingerprint(PROVIDER_ADAPTER_REVISION)
    },
    models,
    evidence: provider === "agy" ? [{
      provider: "agy",
      probeId: "models",
      outcome: "success",
      networkDomain: "local",
      observedAt: "2026-07-09T00:00:00.000Z",
      fingerprint: computeAgyModelCatalogProbeHash(BUILT_IN_AGY_MODEL_CATALOG)
    }] : [],
    warnings: []
  };
}

function boundOperation(
  driver: ProviderDriver,
  operationId: string,
  arguments_: Record<string, unknown>,
  options: {
    executionCwd?: string;
    modelPolicy?: "exact" | "provider_default";
    requestedModel?: string | null;
    effort?: string | null;
    session?: {
      provider: ProviderId;
      providerFingerprint: string;
      nativeSessionId?: string;
      nativeConversationId?: string;
    };
  } = {}
): OperationSpec {
  return {
    contractVersion: "1.0",
    stateSchemaVersion: 8,
    version: 2,
    gatewayPackageVersion: "0.1.0",
    workerPackageVersion: "0.1.0",
    adapterId: "gateway.provider-cli",
    adapterRevision: "adapter-v1",
    operationId,
    provider: driver.descriptor.provider,
    driverId: driver.descriptor.driverId,
    driverRevision: driver.descriptor.revision,
    catalogRevision: "catalog-v1",
    routerRevision: "router-v1",
    routeDecisionId: "route-1",
    contextManifestId: "context-1",
    policyRevision: "policy-v1",
    executionConfigRevision: "execution-v1",
    executionCwd: options.executionCwd ?? "/tmp/gateway-builtins-workspace",
    cwdIdentity: "cwd-1",
    payloadId: "payload-1",
    argumentDigest: "arguments-1",
    executionBinding: {
      version: 1,
      arguments: arguments_,
      modelPolicy: options.modelPolicy ?? "provider_default",
      requestedModel: options.requestedModel ?? null,
      effort: options.effort ?? null,
      session: options.session ?? null
    }
  } as OperationSpec;
}

function context(provider: ProviderId, continuation = false, overrides: Record<string, unknown> = {}): DriverExecutionContext {
  const input = provider === "agy"
    ? {
        sideEffect: "external_write" as const,
        sideEffectPolicy: "allow_external" as const,
        riskAcknowledgement: "host_privileged_native_memory" as const,
        workspaceScope: "workspace" as const,
        ...overrides
      }
    : {
        sideEffect: "read_only" as const,
        sideEffectPolicy: "read_only" as const,
        workspaceScope: "workspace" as const,
        continuationIntent: continuation,
        memory: continuation ? "session_only" as const : "disabled" as const,
        ...overrides
      };
  return { policy: normalizeExecutionPolicy(input, { provider, continuation }) };
}

function fixtureCodexTurnExecutor(options: {
  actualModel?: () => string;
  nativeSessionId?: (input: Parameters<CodexAppServerTurnExecutor["execute"]>[0]) => string;
  text?: string;
  structured?: unknown;
} = {}): CodexAppServerTurnExecutor {
  return {
    async execute(input) {
      const fork = input.session.action === "fork";
      const actualModel = options.actualModel?.() ?? input.requestedModel ?? "codex-fixture";
      const nativeSessionId = options.nativeSessionId?.(input) ?? (
        input.session.action === "fresh" ? "codex-thread-1" : fork ? "codex-forked-thread-1" : input.session.verifiedNativeThreadId!
      );
      if (input.modelPolicy === "exact" && actualModel !== input.requestedModel) {
        throw new Error("model_binding_unverifiable: fixture executor rejected a different model");
      }
      if (input.session.action !== "fresh" && !fork && nativeSessionId !== input.session.verifiedNativeThreadId) {
        throw new Error("session_continuation_unavailable: fixture executor rejected a different thread");
      }
      return {
        ...(fork ? {} : { text: options.text ?? "ok" }),
        ...(fork ? { structured: options.structured ?? { thread: { id: nativeSessionId }, model: actualModel } } :
          options.structured === undefined ? {} : { structured: options.structured }),
        actualModel,
        ...(input.ephemeral ? {} : { nativeSessionId }),
        events: [],
        warnings: []
      };
    }
  };
}

describe("built-in execution driver assembly", () => {
  it("ships every stable v1 execution driver without caller injection", () => {
    const drivers = createBuiltInExecutionDrivers({
      config: normalizeGatewayConfig({ version: 1, executionMode: "strict" }),
      currentDiscovery: () => undefined
    });

    expect(drivers.map(driver => driver.descriptor.driverId)).toEqual([
      "claude.headless",
      "codex.exec_review",
      "grok.headless",
      "agy.headless"
    ]);
    expect(drivers.every(driver => driver.descriptor.supportedBuilds.length === 1)).toBe(true);
  });

  it("binds v2 output.maxBytes to the built-in process cap and reports overflow", async () => {
    const processExecutor = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: "output that exceeded the fixture cap",
      stderr: "",
      timedOut: false,
      cancelled: false,
      outputOverflow: true,
      terminationConfirmed: true
    }));
    const config = normalizeGatewayConfig({
      version: 2,
      executionMode: "compatibility",
      output: { maxBytes: 17 }
    });
    const agy = createBuiltInExecutionDriversForTest({
      config,
      currentDiscovery: () => undefined
    }, { processExecutor }).find(driver => driver.descriptor.provider === "agy")!;
    const invocation = await agy.prepare(
      boundOperation(agy, "agy.request", { prompt: "bounded output" }),
      context("agy")
    );

    await expect(agy.execute(invocation, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "output_overflow" });
    expect(processExecutor).toHaveBeenCalledWith(
      expect.objectContaining({ maxOutputBytes: 17 }),
      expect.any(AbortSignal),
      undefined
    );
  });

  it.each([
    { provider: "codex" as const, operationId: "codex.generate_image", args: { prompt: "fixture image" } },
    { provider: "grok" as const, operationId: "grok.generate_image", args: { prompt: "fixture image" } },
    { provider: "grok" as const, operationId: "grok.edit_image", args: { prompt: "fixture edit", image: "/tmp/input.png" } },
    { provider: "grok" as const, operationId: "grok.generate_video", args: { prompt: "fixture video", duration: 6 } }
  ])("keeps frozen request limits in $operationId without pre-spawn drift", async testCase => {
    const requestMs = 47_321;
    const config = normalizeGatewayConfig({
      version: 2,
      executionMode: "compatibility",
      timeouts: { requestMs },
      output: { maxBytes: 12_345 }
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config,
      currentDiscovery: () => undefined
    }, { processExecutor: vi.fn() });
    const driver = drivers.find(candidate => candidate.descriptor.provider === testCase.provider)!;
    const invocation = await driver.prepare(
      boundOperation(driver, testCase.operationId, testCase.args),
      context(testCase.provider, false, testCase.provider === "grok"
        ? { sideEffect: "external_write", sideEffectPolicy: "allow_external" }
        : {})
    );

    // InvocationRuntime compares both fields before execute()/spawn. Exact
    // equality here is therefore the causal no-drift proof for these paths.
    expect(invocation.command).toMatchObject({
      timeoutMs: requestMs,
      maxOutputBytes: config.output.maxBytes
    });
  });

  it("keeps the Antigravity release archive and extracted executable evidence distinct", () => {
    const agy = createBuiltInExecutionDrivers({
      config: normalizeGatewayConfig({ version: 1, executionMode: "strict" }),
      currentDiscovery: () => undefined
    }).find(driver => driver.descriptor.provider === "agy")!;

    expect(BUILT_IN_AGY_RELEASE_EVIDENCE).toEqual({
      sourceUrl: "https://github.com/google-antigravity/antigravity-cli/releases/tag/1.1.0",
      releaseArchiveSha256: "0697f826ec64072bda426522cf239bb5400d730e9205cd3a1a83912e965b8d9c",
      extractedBinarySha256: "e52c54d9340bee3dc529acc9539be8909a606102f8616975615f74415c3629c0"
    });
    expect(agy.descriptor.supportedBuilds[0]!.binarySha256)
      .toBe(BUILT_IN_AGY_RELEASE_EVIDENCE.extractedBinarySha256);
    expect(agy.descriptor.supportedBuilds[0]!.binarySha256)
      .not.toBe(BUILT_IN_AGY_RELEASE_EVIDENCE.releaseArchiveSha256);
  });

  it("verifies compatibility Codex exact models from the same native thread and fails closed on mismatch", async () => {
    const executionCwd = "/tmp/gateway-compat-exact-model";
    const requestedModel = "gpt-5.6-sol";
    let reportedModel = requestedModel;
    const processExecutor = vi.fn(async () => { throw new Error("Codex app-server seam should own this request"); });
    const fixtureExecutor = fixtureCodexTurnExecutor({
      actualModel: () => reportedModel,
      nativeSessionId: () => "codex-thread-exact-1",
      text: "verified response"
    });
    let capturedCodexTurn: Parameters<CodexAppServerTurnExecutor["execute"]>[0] | undefined;
    const codexAppServerTurnExecutor: CodexAppServerTurnExecutor = {
      async execute(turn, executionContext) {
        capturedCodexTurn = turn;
        return fixtureExecutor.execute(turn, executionContext);
      }
    };
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor, codexAppServerTurnExecutor });
    const codex = drivers.find(driver => driver.descriptor.provider === "codex")!;
    expect(codex.descriptor.access.supports.ambientConfig).toEqual(["native"]);
    expect(codex.descriptor.model).toEqual({
      nativeFallbackControl: "suppressed",
      actualModelVerification: true
    });

    const exactOperation = () => boundOperation(
      codex,
      "codex.request",
      { prompt: "return a fixed canary" },
      { executionCwd, modelPolicy: "exact", requestedModel, effort: "high" }
    );
    const invocation = await codex.prepare(exactOperation(), context("codex"));
    expect(invocation.command.argv).toEqual(["app-server"]);
    const raw = await codex.execute(invocation, { emit() {} }, new AbortController().signal);
    await expect(codex.normalize(raw, "codex.request")).resolves.toMatchObject({
      text: "verified response",
      actualModel: requestedModel,
      nativeSessionId: "codex-thread-exact-1",
      warnings: expect.arrayContaining([expect.objectContaining({ code: "compatibility_execution" })])
    });
    expect(capturedCodexTurn).toMatchObject({
      modelPolicy: "exact",
      requestedModel,
      effort: "high"
    });

    reportedModel = "gpt-5.4";
    const mismatch = await codex.prepare(exactOperation(), context("codex"));
    await expect(codex.execute(mismatch, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("model_binding_unverifiable");
    expect(processExecutor).not.toHaveBeenCalled();
  });

  it("verifies compatibility Claude exact models from provider-native stream output", async () => {
    const requestedModel = "claude-sonnet-5";
    let reportedModel = requestedModel;
    let reportSession = true;
    const processExecutor = vi.fn(async (command: { argv: string[] }) => {
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1];
      const session = reportSession ? { session_id: sessionId } : {};
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true,
        stdout: [
          JSON.stringify({
            type: "system",
            subtype: "init",
            ...session,
            model: reportedModel
          }),
          JSON.stringify({
            type: "assistant",
            ...session,
            message: {
              model: reportedModel,
              content: [{ type: "text", text: "verified Claude response" }]
            }
          }),
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            ...session,
            model: reportedModel,
            result: "verified Claude response"
          })
        ].join("\n")
      };
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor });
    const claude = drivers.find(driver => driver.descriptor.provider === "claude")!;
    expect(claude.descriptor.model).toEqual({
      nativeFallbackControl: "suppressed",
      actualModelVerification: true
    });

    const exactOperation = () => boundOperation(
      claude,
      "claude.request",
      { prompt: "return a fixed canary" },
      { modelPolicy: "exact", requestedModel, effort: "high" }
    );
    const invocation = await claude.prepare(exactOperation(), context("claude"));
    expect(invocation.command).toMatchObject({ expectedOutputFormat: "stream-json" });
    expect(invocation.command.argv).toEqual(expect.arrayContaining([
      "--verbose", "--output-format", "stream-json",
      "--model", requestedModel,
      "--effort", "high"
    ]));
    const raw = await claude.execute(invocation, { emit() {} }, new AbortController().signal);
    await expect(claude.normalize(raw, "claude.request")).resolves.toMatchObject({
      text: "verified Claude response",
      actualModel: requestedModel
    });

    reportedModel = "claude-sonnet-4-6";
    const mismatch = await claude.prepare(exactOperation(), context("claude"));
    await expect(claude.execute(mismatch, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("model_binding_unverifiable");

    reportedModel = requestedModel;
    reportSession = false;
    const missingSession = await claude.prepare(exactOperation(), context("claude"));
    await expect(claude.execute(missingSession, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("session_identity_mismatch");
  });

  it("uses the final native result for ordinary Claude compatibility calls", async () => {
    const processExecutor = vi.fn(async (command: { argv: string[] }) => {
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1];
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true,
        stdout: [
          JSON.stringify({
            type: "future_notification",
            payload: { private: "future_notification_private_payload" }
          }),
          JSON.stringify({
            type: "system",
            subtype: "hook_response",
            session_id: sessionId,
            stdout: "private_hook_stdout"
          }),
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: sessionId,
            result: "ordinary Claude response"
          })
        ].join("\n")
      };
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor });
    const claude = drivers.find(driver => driver.descriptor.provider === "claude")!;
    const invocation = await claude.prepare(
      boundOperation(claude, "claude.request", { prompt: "return a fixed canary" }),
      context("claude")
    );

    const raw = await claude.execute(invocation, { emit() {} }, new AbortController().signal);
    await expect(claude.normalize(raw, "claude.request")).resolves.toMatchObject({
      text: "ordinary Claude response"
    });
    expect(JSON.stringify(raw)).not.toMatch(/future_notification_private_payload|private_hook_stdout/u);
  });

  it("projects current Grok structured envelopes without exposing native private fields", async () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: { answer: { type: "string" } },
      required: ["answer"]
    };
    const processExecutor = vi.fn(async (command: { argv: readonly string[] }) => {
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1]!;
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true,
        stdout: JSON.stringify({
          text: JSON.stringify({ answer: "gateway-schema-ok" }),
          stopReason: "end_turn",
          sessionId,
          requestId: "private-request-id",
          usage: { private_usage_should_not_surface: 1 },
          num_turns: 1,
          total_cost_usd: 0.001,
          modelUsage: { "grok-4.6-build": { private_usage_should_not_surface: 1 } },
          structuredOutput: { answer: "gateway-schema-ok" }
        })
      };
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(grok, "grok.request", {
        prompt: "return the schema fixture",
        jsonSchema: JSON.stringify(schema),
        disableWebSearch: true
      }),
      context("grok")
    );

    expect(invocation.command).toMatchObject({ expectedOutputFormat: "json" });
    expect(invocation.command.argv).toEqual(expect.arrayContaining([
      "--output-format", "json",
      "--json-schema", JSON.stringify(schema),
      "--disable-web-search",
      "--session-id"
    ]));

    const raw = await grok.execute(invocation, { emit() {} }, new AbortController().signal);
    const normalized = await grok.normalize(raw, "grok.request");
    const nativeSessionId = invocation.command.argv[invocation.command.argv.indexOf("--session-id") + 1]!;
    expect(normalized).toMatchObject({
      text: JSON.stringify({ answer: "gateway-schema-ok" }),
      structured: { answer: "gateway-schema-ok" },
      nativeSessionId,
      actualModel: "grok-4.6-build"
    });
    expect(JSON.stringify({ raw, normalized })).not.toMatch(/private-request-id|private_usage_should_not_surface/u);
  });

  it.each([
    ["missing", undefined],
    ["invalid", { answer: 42 }]
  ] as const)("fails closed when Grok's promised structuredOutput is %s", async (_label, structuredOutput) => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: { answer: { type: "string" } },
      required: ["answer"]
    };
    const processExecutor = vi.fn(async (command: { argv: readonly string[] }) => {
      const sessionId = command.argv[command.argv.indexOf("--session-id") + 1]!;
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true,
        stdout: JSON.stringify({
          text: "schema response",
          stopReason: "end_turn",
          sessionId,
          ...(structuredOutput === undefined ? {} : { structuredOutput })
        })
      };
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(grok, "grok.request", { prompt: "schema", jsonSchema: JSON.stringify(schema) }),
      context("grok")
    );

    await expect(grok.execute(invocation, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "provider_failure", details: { stage: "output_parse" } });
  });

  it("does not publish guessed Grok session ids and rejects a conflicting terminal id", async () => {
    let reportedSessionId: string | undefined;
    const processExecutor = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stderr: "",
      timedOut: false,
      cancelled: false,
      outputOverflow: false,
      terminationConfirmed: true,
      stdout: JSON.stringify({ type: "result", text: "usable Grok text", ...(reportedSessionId ? { sessionId: reportedSessionId } : {}) })
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;

    const missing = await grok.prepare(
      boundOperation(grok, "grok.request", { prompt: "ordinary response" }),
      context("grok")
    );
    const missingRaw = await grok.execute(missing, { emit() {} }, new AbortController().signal);
    await expect(grok.normalize(missingRaw, "grok.request")).resolves.toMatchObject({ text: "usable Grok text" });
    expect(await grok.normalize(missingRaw, "grok.request")).not.toHaveProperty("nativeSessionId");

    reportedSessionId = "different-grok-native-session";
    const mismatch = await grok.prepare(
      boundOperation(grok, "grok.request", { prompt: "ordinary response" }),
      context("grok")
    );
    await expect(grok.execute(mismatch, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("session_identity_mismatch");
  });

  it.each(["grok", "agy"] as const)("rejects a nonzero compatibility $provider exit despite partial text", async provider => {
    const processExecutor = vi.fn(async () => ({
      exitCode: 1,
      signal: null,
      stderr: "native CLI failed after partial output",
      timedOut: false,
      cancelled: false,
      outputOverflow: false,
      terminationConfirmed: true,
      stdout: provider === "grok"
        ? JSON.stringify({ type: "result", text: "valid-looking partial Grok answer" })
        : "valid-looking partial Agy answer"
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor });
    const driver = drivers.find(candidate => candidate.descriptor.provider === provider)!;
    const invocation = await driver.prepare(
      boundOperation(driver, `${provider}.request`, { prompt: "fixture" }),
      context(provider)
    );

    await expect(driver.execute(invocation, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "provider_failure", details: { stage: "provider_process" } });
  });

  it("gives each fresh Grok media invocation its own native session directory", async () => {
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor: vi.fn() });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const mediaContext = context("grok", false, {
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external"
    });
    const first = await grok.prepare(
      boundOperation(grok, "grok.generate_image", { prompt: "first fixture" }),
      mediaContext
    );
    const second = await grok.prepare(
      boundOperation(grok, "grok.generate_image", { prompt: "second fixture" }),
      mediaContext
    );
    const firstId = first.command.argv[first.command.argv.indexOf("--session-id") + 1]!;
    const secondId = second.command.argv[second.command.argv.indexOf("--session-id") + 1]!;

    expect(first.command.argv).toEqual(expect.arrayContaining(["--session-id", firstId]));
    expect(second.command.argv).toEqual(expect.arrayContaining(["--session-id", secondId]));
    expect(firstId).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu);
    expect(secondId).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu);
    expect(secondId).not.toBe(firstId);
  });

  it("forwards provider-default model preferences and effort through native workspace-write controls", async () => {
    let capturedCodexTurn: Parameters<CodexAppServerTurnExecutor["execute"]>[0] | undefined;
    const codexAppServerTurnExecutor: CodexAppServerTurnExecutor = {
      async execute(turn) {
        capturedCodexTurn = turn;
        return {
          text: "codex fixture response",
          actualModel: "provider-selected-codex-model",
          nativeSessionId: "codex-thread-write-1",
          events: [],
          warnings: []
        };
      }
    };
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 2, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor: vi.fn(), codexAppServerTurnExecutor });
    const byProvider = Object.fromEntries(drivers.map(driver => [driver.descriptor.provider, driver])) as Record<ProviderId, ProviderDriver>;
    const writeContext = (provider: ProviderId) => context(provider, false, {
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace"
    });

    const claude = await byProvider.claude.prepare(
      boundOperation(byProvider.claude, "claude.request", { prompt: "write the requested change" }, {
        requestedModel: "claude-sonnet-5", effort: "high"
      }),
      writeContext("claude")
    );
    expect(claude.command.argv).toEqual(expect.arrayContaining([
      "--model", "claude-sonnet-5", "--effort", "high", "--permission-mode", "acceptEdits"
    ]));

    const grok = await byProvider.grok.prepare(
      boundOperation(byProvider.grok, "grok.request", { prompt: "write the requested change" }, {
        requestedModel: "grok-4.5", effort: "high"
      }),
      writeContext("grok")
    );
    expect(grok.command.argv).toEqual(expect.arrayContaining([
      "--model", "grok-4.5", "--reasoning-effort", "high", "--permission-mode", "acceptEdits"
    ]));
    expect(grok.command.argv).not.toContain("--no-subagents");
    expect(grok.command.argv).not.toContain("--disallowed-tools");
    expect(grok.command.argv).not.toContain("MCPTool(*)");
    expect(grok.command.argv).not.toContain("bypassPermissions");

    const agy = await byProvider.agy.prepare(
      boundOperation(byProvider.agy, "agy.request", { prompt: "write the requested change" }, {
        requestedModel: "Gemini 3.5 Flash (High)", effort: "high"
      }),
      writeContext("agy")
    );
    expect(agy.command.argv).toEqual(expect.arrayContaining([
      "--model", "Gemini 3.5 Flash (High)", "--effort", "high", "--mode", "accept-edits"
    ]));
    expect(agy.command.argv).not.toContain("--dangerously-skip-permissions");

    const codex = byProvider.codex;
    const codexInvocation = await codex.prepare(
      boundOperation(codex, "codex.request", { prompt: "write the requested change" }, {
        requestedModel: "gpt-5.6-sol", effort: "high"
      }),
      writeContext("codex")
    );
    await codex.execute(codexInvocation, { emit() {} }, new AbortController().signal);
    expect(capturedCodexTurn).toMatchObject({
      modelPolicy: "provider_default",
      requestedModel: "gpt-5.6-sol",
      effort: "high",
      sandbox: expect.objectContaining({ mode: "workspace_write" })
    });
  });

  it("carries explicit Agy full access through fresh and resumed compatibility commands", async () => {
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 2, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor: vi.fn() });
    const agy = drivers.find(driver => driver.descriptor.provider === "agy")!;
    const fullContext = (continuation: boolean) => context("agy", continuation, {
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external",
      nativePermissions: "full_access",
      writableRoots: []
    });

    const fresh = await agy.prepare(
      boundOperation(agy, "agy.request", { prompt: "complete the requested change" }, {
        requestedModel: "Gemini 3.5 Flash (High)", effort: "high"
      }),
      fullContext(false)
    );
    const resumed = await agy.prepare(
      boundOperation(agy, "agy.resume_session", { prompt: "continue the requested change" }, {
        requestedModel: "Gemini 3.5 Flash (High)",
        effort: "high",
        session: {
          provider: "agy",
          providerFingerprint: agy.descriptor.evidence.descriptorHash,
          nativeConversationId: "agy-conversation-1"
        }
      }),
      fullContext(true)
    );

    for (const invocation of [fresh, resumed]) {
      expect(invocation.command.cwd).toBe("/tmp/gateway-builtins-workspace");
      expect(invocation.command.argv).toEqual(expect.arrayContaining([
        "--model", "Gemini 3.5 Flash (High)",
        "--effort", "high",
        "--mode", "accept-edits",
        "--dangerously-skip-permissions",
        "--log-file"
      ]));
    }
    expect(resumed.command.argv).toEqual(expect.arrayContaining(["--conversation", "agy-conversation-1"]));
  });

  it("binds compatibility Grok X search to the sole native x_search tool", async () => {
    const processExecutor = vi.fn();
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => ({
        providers: {
          grok: {
            binaryIdentity: {
              version: GROK_COMPAT_X_SEARCH_VERSION,
              sha256: GROK_COMPAT_X_SEARCH_BINARY_SHA256
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;

    expect(grok.descriptor.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        operationId: "grok.x_search",
        maturity: "experimental",
        disposition: "exposed"
      })
    ]));

    const invocation = await grok.prepare(
      boundOperation(grok, "grok.x_search", { query: "from:xai Grok", limit: 5 }),
      context("grok")
    );
    expect(invocation.command.argv).toEqual(expect.arrayContaining([
      "--tools", "x_search",
      "--no-memory",
      "--no-subagents",
      "--deny", "MCPTool(*)"
    ]));
    // Native output constraints can short-circuit x_search; this path asks
    // for the schema in its prompt and validates the returned JSON locally.
    expect(invocation.command.argv).not.toContain("--json-schema");
    expect(invocation.command.argv).toEqual(expect.arrayContaining(["--output-format", "json"]));
    expect(invocation.command.argv).not.toContain("--model");
    expect(invocation.command.argv).not.toContain("--permission-mode");
    expect(invocation.command.argv).not.toContain("web_search");
    expect(processExecutor).not.toHaveBeenCalled();
  });

  it("runs product Grok X search from the Gateway-owned isolated context", async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), "gateway-grok-state-"));
    const callerWorkspace = await mkdtemp(join(tmpdir(), "gateway-grok-workspace-"));
    try {
      const drivers = createBuiltInExecutionDrivers({
        config: normalizeGatewayConfig({
          version: 1,
          executionMode: "compatibility",
          stateBaseDir: stateRoot
        }),
        currentDiscovery: () => ({
          providers: {
            grok: {
              binaryIdentity: {
                version: GROK_COMPAT_X_SEARCH_VERSION,
                sha256: GROK_COMPAT_X_SEARCH_BINARY_SHA256
              }
            }
          }
        } as DiscoverySnapshot)
      });
      const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
      const invocation = await grok.prepare(
        boundOperation(
          grok,
          "grok.x_search",
          { query: "from:xai Grok", limit: 5 },
          { executionCwd: callerWorkspace }
        ),
        context("grok")
      );

      expect(invocation.command.cwd).toBe(
        await realpath(join(stateRoot, "grok-x-search-context"))
      );
      expect(invocation.command.cwd).not.toBe(callerWorkspace);
    } finally {
      await rm(stateRoot, { recursive: true, force: true });
      await rm(callerWorkspace, { recursive: true, force: true });
    }
  });

  it("fails product Grok X search closed when a relative state root is nested in the caller workspace", async () => {
    const callerWorkspace = await mkdtemp(join(process.cwd(), "gateway-grok-workspace-"));
    const relativeStateRoot = join(relative(process.cwd(), callerWorkspace), "state");
    try {
      const drivers = createBuiltInExecutionDrivers({
        config: normalizeGatewayConfig({
          version: 1,
          executionMode: "compatibility",
          stateBaseDir: relativeStateRoot
        }),
        currentDiscovery: () => ({
          providers: {
            grok: {
              binaryIdentity: {
                version: GROK_COMPAT_X_SEARCH_VERSION,
                sha256: GROK_COMPAT_X_SEARCH_BINARY_SHA256
              }
            }
          }
        } as DiscoverySnapshot)
      });
      const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;

      await expect(grok.prepare(
        boundOperation(
          grok,
          "grok.x_search",
          { query: "from:xai Grok", limit: 5 },
          { executionCwd: callerWorkspace }
        ),
        context("grok")
      )).rejects.toMatchObject({
        code: "capability_unavailable",
        details: { reason: "isolation_context_invalid" }
      });
    } finally {
      await rm(callerWorkspace, { recursive: true, force: true });
    }
  });

  it("allows a drifted Grok runtime to reach per-request X-search verification in compatibility mode", async () => {
    const processExecutor = vi.fn();
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => ({
        providers: {
          grok: {
            binaryIdentity: {
              version: "grok 0.2.118",
              sha256: "c".repeat(64)
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;

    await expect(grok.prepare(
      boundOperation(grok, "grok.x_search", { query: "from:xai Grok", limit: 5 }),
      context("grok")
    )).resolves.toMatchObject({
      command: {
        argv: expect.arrayContaining(["--tools", "x_search"])
      }
    });
    expect(processExecutor).not.toHaveBeenCalled();
  });

  it("rejects an empty structured X result", async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
    const processExecutor = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stderr: "",
      stdout: JSON.stringify({ query: "from:xai Grok", results: [] }),
      timedOut: false,
      cancelled: false,
      outputOverflow: false,
      terminationConfirmed: true
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => ({
        providers: {
          grok: {
            binaryIdentity: {
              version: "grok 0.2.111 (future)",
              sha256: "c".repeat(64)
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(
        grok,
        "grok.x_search",
        { query: "from:xai Grok", limit: 5 },
        { executionCwd: traceRoot }
      ),
      context("grok")
    );
    try {
      await expect(grok.execute(
        invocation,
        { emit() {} },
        new AbortController().signal
      )).rejects.toMatchObject({
        code: "capability_unavailable",
        details: {
          stage: "output_parse",
          reason: "no_x_sources",
          identity: {
            actualVersion: "grok 0.2.111 (future)",
            actualSha256: "c".repeat(64)
          }
        }
      });
      expect(processExecutor).toHaveBeenCalledTimes(1);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it("accepts valid structured X output without a provider trace", async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
    const processExecutor = vi.fn(async (command: { argv: string[]; cwd: string }) => {
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1];
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify({
          text: JSON.stringify({
            query: "from:xai Grok",
            results: [{
              text: "first line\nsecond line",
              url: "https://x.com/xai/status/123"
            }]
          }),
          stopReason: "EndTurn",
          sessionId
        }),
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true
      };
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => ({
        providers: {
          grok: {
            binaryIdentity: {
              version: "grok 0.2.118",
              sha256: "c".repeat(64)
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(
        grok,
        "grok.x_search",
        { query: "from:xai Grok", limit: 5 },
        { executionCwd: traceRoot }
      ),
      context("grok")
    );
    expect(invocation.command.argv[invocation.command.argv.indexOf("-p") + 1])
      .not.toContain("fan-out");

    try {
      const raw = await grok.execute(
        invocation,
        { emit() {} },
        new AbortController().signal
      );
      const normalized = await grok.normalize(raw, "grok.x_search");
      const expectedSessionId = invocation.command.argv[
        invocation.command.argv.indexOf("--session-id") + 1
      ];

      expect(normalized).toMatchObject({
        structured: {
          query: "from:xai Grok",
          results: [{ text: "first line\nsecond line", url: "https://x.com/xai/status/123" }]
        },
        warnings: expect.arrayContaining([
          expect.objectContaining({ code: "grok_x_search_runtime_identity_drift" }),
          expect.objectContaining({ code: "grok_x_search_experimental" })
        ])
      });
      expect(raw.nativeSessionId).toBe(expectedSessionId);
      expect(normalized.nativeSessionId).toBe(expectedSessionId);
      expect(processExecutor).toHaveBeenCalledTimes(1);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it("rejects malformed business JSON even without a provider trace", async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
    const processExecutor = vi.fn(async (command: { argv: string[]; cwd: string }) => {
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1];
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify({
          text: "not-json",
          stopReason: "EndTurn",
          sessionId
        }),
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true
      };
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => ({
        providers: {
          grok: {
            binaryIdentity: {
              version: "grok 0.2.111 (future)",
              sha256: "c".repeat(64)
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(
        grok,
        "grok.x_search",
        { query: "from:xai Grok", limit: 5 },
        { executionCwd: traceRoot }
      ),
      context("grok")
    );

    try {
      await expect(grok.execute(
        invocation,
        { emit() {} },
        new AbortController().signal
      )).rejects.toMatchObject({
        code: "protocol_incompatible",
        details: {
          stage: "output_parse",
          reason: "grok_contract_violation"
        }
      });
      expect(processExecutor).toHaveBeenCalledTimes(1);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it("does not treat provider-private fan-out as a compatibility success gate", async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
    const processExecutor = vi.fn(async (command: {
      argv: string[];
      cwd: string;
    }) => {
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1];
      return {
        exitCode: 0,
        signal: null,
        stderr: "",
        stdout: JSON.stringify({
          text: JSON.stringify({
            query: "from:xai Grok",
            results: [{
              text: "a valid result if a forbidden retry were attempted",
              url: "https://x.com/xai/status/123"
            }]
          }),
          stopReason: "EndTurn",
          sessionId
        }),
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true
      };
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => ({
        providers: {
          grok: {
            binaryIdentity: {
              version: "grok 0.2.111 (future)",
              sha256: "c".repeat(64)
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(
        grok,
        "grok.x_search",
        { query: "from:xai Grok", limit: 5 },
        { executionCwd: traceRoot }
      ),
      context("grok")
    );
    expect(invocation.command.argv[invocation.command.argv.indexOf("-p") + 1])
      .not.toContain("fan-out");

    try {
      const raw = await grok.execute(
        invocation,
        { emit() {} },
        new AbortController().signal
      );
      const normalized = await grok.normalize(raw, "grok.x_search");

      expect(normalized.structured).toMatchObject({
        results: [{ url: "https://x.com/xai/status/123" }]
      });
      expect(processExecutor).toHaveBeenCalledTimes(1);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it("does not re-execute a successful X-search request without a provider trace", async () => {
      const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
      const processExecutor = vi.fn(async (command: {
        argv: string[];
        cwd: string;
      }) => {
        const sessionIndex = command.argv.indexOf("--session-id");
        const sessionId = command.argv[sessionIndex + 1];
        return {
          exitCode: 0,
          signal: null,
          stderr: "",
          stdout: JSON.stringify({
            text: JSON.stringify({
              query: "from:xai Grok",
              results: [{
                text: "first line\nsecond line",
                url: "https://x.com/xai/status/123"
              }]
            }),
            stopReason: "EndTurn",
            sessionId
          }),
          timedOut: false,
          cancelled: false,
          outputOverflow: false,
          terminationConfirmed: true
        };
      });
      const drivers = createBuiltInExecutionDriversForTest({
        config: normalizeGatewayConfig({
          version: 1,
          executionMode: "compatibility",
          timeouts: { requestMs: 1_000 }
        }),
        currentDiscovery: () => ({
          providers: {
            grok: {
              binaryIdentity: {
                version: "grok 0.2.111 (future)",
                sha256: "c".repeat(64)
              }
            }
          }
        } as DiscoverySnapshot)
      }, { processExecutor });
      const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
      const invocation = await grok.prepare(
        boundOperation(
          grok,
          "grok.x_search",
          { query: "from:xai Grok", limit: 5 },
          { executionCwd: traceRoot }
        ),
        context("grok")
      );
      const firstSessionIndex = invocation.command.argv.indexOf("--session-id");
      const firstSessionId = invocation.command.argv[firstSessionIndex + 1];

      try {
        const raw = await grok.execute(
          invocation,
          { emit() {} },
          new AbortController().signal
        );
        const normalized = await grok.normalize(raw, "grok.x_search");

        expect(processExecutor).toHaveBeenCalledTimes(1);
        expect(raw.nativeSessionId).toBe(firstSessionId);
        expect(normalized).toMatchObject({
          structured: {
            results: [{ text: "first line\nsecond line" }]
          }
        });
        expect(normalized.warnings).not.toEqual(expect.arrayContaining([
          expect.objectContaining({ code: "grok_x_search_native_retry" })
        ]));
      } finally {
        await rm(traceRoot, { recursive: true, force: true });
      }
  });

  it("accepts X-search output up to the requested result limit without trace-derived capacity", async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
    const processExecutor = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stderr: "",
      stdout: JSON.stringify({
        query: "from:xai Grok",
        results: [
          { text: "first", url: "https://x.com/xai/status/123" },
          { text: "second", url: "https://x.com/xai/status/124" }
        ]
      }),
      timedOut: false,
      cancelled: false,
      outputOverflow: false,
      terminationConfirmed: true
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => ({
        providers: {
          grok: {
            binaryIdentity: {
              version: GROK_COMPAT_X_SEARCH_VERSION,
              sha256: GROK_COMPAT_X_SEARCH_BINARY_SHA256
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(
        grok,
        "grok.x_search",
        { query: "from:xai Grok", limit: 20 },
        { executionCwd: traceRoot }
      ),
      context("grok")
    );
    try {
      const raw = await grok.execute(
        invocation,
        { emit() {} },
        new AbortController().signal
      );
      const normalized = await grok.normalize(raw, "grok.x_search");

      expect(normalized.structured).toMatchObject({
        results: [
          { url: "https://x.com/xai/status/123" },
          { url: "https://x.com/xai/status/124" }
        ]
      });
      expect(processExecutor).toHaveBeenCalledTimes(1);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: "spawn failure",
      processExecutor: vi.fn(async () => {
        throw new Error("synthetic spawn failure");
      }),
      reason: "spawn_failure"
    },
    {
      label: "unconfirmed process close",
      processExecutor: vi.fn(async () => ({
        exitCode: null,
        signal: null,
        stderr: "",
        stdout: "",
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: false
      })),
      reason: "process_close_unconfirmed"
    }
  ])("preserves bounded drift identity on $label", async ({ processExecutor, reason }) => {
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => ({
        providers: {
          grok: {
            binaryIdentity: {
              version: "grok 0.2.111 (future)",
              sha256: "c".repeat(64)
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(grok, "grok.x_search", { query: "from:xai Grok", limit: 5 }),
      context("grok")
    );

    await expect(grok.execute(
      invocation,
      { emit() {} },
      new AbortController().signal
    )).rejects.toMatchObject({
      code: "provider_failure",
      details: {
        stage: "provider_process",
        reason,
        identity: {
          actualVersion: "grok 0.2.111 (future)",
          actualSha256: "c".repeat(64)
        }
      }
    });
  });

  it.each([
    {
      label: "streaming JSON",
      stdout: JSON.stringify({
        type: "tool_result",
        tool_name: "image_to_video",
        status: "failed",
        error: "image_to_video failed with HTTP 400: Zero Data Retention teams must provide output.upload_url for video generation.",
        private_output: "PRIVATE_STREAM_OUTPUT"
      }),
      stderr: ""
    },
    {
      label: "plain text",
      stdout: "",
      stderr: [
        "image_to_video failed with HTTP 400: Zero Data Retention teams must provide output.upload_url for video generation.",
        "PRIVATE_TEXT_OUTPUT"
      ].join("\n")
    }
  ])("classifies Grok video ZDR prerequisites before media path recovery for $label", async output => {
    const processExecutor = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: output.stdout,
      stderr: output.stderr,
      timedOut: false,
      cancelled: false,
      outputOverflow: false,
      terminationConfirmed: true
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(grok, "grok.generate_video", {
        prompt: "PRIVATE_USER_PROMPT",
        duration: 6
      }),
      context("grok", false, {
        sideEffect: "external_write",
        sideEffectPolicy: "allow_external"
      })
    );

    let failure: unknown;
    try {
      await grok.execute(invocation, { emit() {} }, new AbortController().signal);
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      code: "provider_failure",
      details: {
        stage: "provider_process",
        reason: "zdr_upload_url_required"
      }
    });
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("output.upload_url");
    const publicFailure = JSON.stringify({
      message: (failure as Error).message,
      details: (failure as { details?: unknown }).details
    });
    expect(publicFailure).not.toContain("PRIVATE_USER_PROMPT");
    expect(publicFailure).not.toContain("PRIVATE_STREAM_OUTPUT");
    expect(publicFailure).not.toContain("PRIVATE_TEXT_OUTPUT");
  });

  it.each([
    {
      label: "prompt text echoed as a text frame",
      prompt: "Zero Data Retention teams must provide output.upload_url for video generation.",
      stdout: JSON.stringify({
        type: "text",
        data: "Zero Data Retention teams must provide output.upload_url for video generation."
      })
    },
    {
      label: "complete failure phrase emitted as ordinary assistant text",
      prompt: "repeat this fixture",
      stdout: JSON.stringify({
        type: "assistant",
        text: "image_to_video failed with HTTP 400: Zero Data Retention teams must provide output.upload_url for video generation."
      })
    },
    {
      label: "malformed tool frame containing the complete failure phrase",
      prompt: "fixture",
      stdout: "{\"type\":\"tool_result\",\"tool_name\":\"image_to_video\",\"status\":\"failed\",\"error\":\"image_to_video failed with HTTP 400: Zero Data Retention teams must provide output.upload_url for video generation.\""
    }
  ])("does not classify Grok video ZDR prerequisites from $label", async testCase => {
    const processExecutor = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stdout: testCase.stdout,
      stderr: "",
      timedOut: false,
      cancelled: false,
      outputOverflow: false,
      terminationConfirmed: true
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor });
    const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
    const invocation = await grok.prepare(
      boundOperation(grok, "grok.generate_video", {
        prompt: testCase.prompt,
        duration: 6
      }),
      context("grok", false, {
        sideEffect: "external_write",
        sideEffectPolicy: "allow_external"
      })
    );

    let failure: unknown;
    try {
      await grok.execute(invocation, { emit() {} }, new AbortController().signal);
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      code: "provider_failure",
      details: { stage: "output_parse" }
    });
    expect((failure as { details?: Record<string, unknown> }).details)
      .not.toHaveProperty("reason", "zdr_upload_url_required");
  });

  it("keeps a recovered Grok video path successful when assistant text echoes the ZDR phrase", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-grok-video-echo-"));
    let grokSessionDirectory: string | undefined;
    try {
      const executionCwd = await realpath(directory);
      let videoPath = "";
      const processExecutor = vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          type: "text",
          data: [
            "image_to_video failed with HTTP 400: Zero Data Retention teams must provide output.upload_url for video generation.",
            videoPath
          ].join("\n")
        }),
        stderr: "",
        timedOut: false,
        cancelled: false,
        outputOverflow: false,
        terminationConfirmed: true
      }));
      const drivers = createBuiltInExecutionDriversForTest({
        config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
        currentDiscovery: () => undefined
      }, { processExecutor });
      const grok = drivers.find(driver => driver.descriptor.provider === "grok")!;
      const invocation = await grok.prepare(
        boundOperation(grok, "grok.generate_video", {
          prompt: "Zero Data Retention teams must provide output.upload_url for video generation.",
          duration: 6
        }, { executionCwd }),
        context("grok", false, {
          sideEffect: "external_write",
          sideEffectPolicy: "allow_external"
        })
      );
      const sessionId = invocation.command.argv[invocation.command.argv.indexOf("--session-id") + 1]!;
      grokSessionDirectory = join(
        homedir(), ".grok", "sessions", encodeURIComponent(executionCwd), sessionId
      );
      videoPath = join(grokSessionDirectory, "videos", "result.mp4");
      await mkdir(dirname(videoPath), { recursive: true });
      await writeFile(videoPath, "fixture video");

      const raw = await grok.execute(invocation, { emit() {} }, new AbortController().signal);
      await expect(grok.normalize(raw, "grok.generate_video")).resolves.toMatchObject({
        provider: "grok",
        structured: { path: videoPath, kind: "video" }
      });
    } finally {
      if (grokSessionDirectory) await rm(grokSessionDirectory, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed when a compatibility Codex continuation changes thread identity", async () => {
    const processExecutor = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stderr: "",
      timedOut: false,
      cancelled: false,
      outputOverflow: false,
      terminationConfirmed: true,
      stdout: [
        JSON.stringify({ type: "thread.started", thread_id: "different-thread" }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "item-1", type: "agent_message", text: "must not escape" }
        }),
        JSON.stringify({ type: "turn.completed" })
      ].join("\n")
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, {
      processExecutor,
      codexAppServerTurnExecutor: fixtureCodexTurnExecutor({
        nativeSessionId: () => "different-thread"
      })
    });
    const codex = drivers.find(driver => driver.descriptor.provider === "codex")!;
    const operation = boundOperation(
      codex,
      "codex.resume_session",
      { prompt: "continue" },
      {
        session: {
          provider: "codex",
          providerFingerprint: "fixture",
          nativeConversationId: "bound-thread"
        }
      }
    );
    const invocation = await codex.prepare(operation, context("codex", true));
    await expect(codex.execute(invocation, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("session_continuation_unavailable");
  });

  it("does not claim a confirmed close when compatibility fork cleanup is unconfirmed", async () => {
    const controlFailure = Object.assign(new Error("Codex app-server cleanup was not confirmed"), {
      code: "provider_failure"
    });
    const codexAppServerTurnExecutor: CodexAppServerTurnExecutor = {
      async execute() { throw controlFailure; }
    };
    const processExecutor = vi.fn(async () => { throw new Error("fork must not use the process runner"); });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor, codexAppServerTurnExecutor });
    const codex = drivers.find(driver => driver.descriptor.provider === "codex")!;
    const invocation = await codex.prepare(boundOperation(
      codex,
      "codex.fork_session",
      {},
      {
        session: {
          provider: "codex",
          providerFingerprint: "fixture",
          nativeConversationId: "source-thread"
        }
      }
    ), context("codex", true));
    const failure = await codex.execute(invocation, { emit() {} }, new AbortController().signal)
      .then(() => undefined, error => error as unknown);
    expect(failure).toBe(controlFailure);
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(false);
    expect(processExecutor).not.toHaveBeenCalled();
  });

  it("validates compatibility Codex prompt text during prepare", async () => {
    const execute = vi.fn(async input => ({
      text: "done",
      actualModel: "codex-fixture",
      events: [],
      warnings: []
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, {
      codexAppServerTurnExecutor: { execute },
      processExecutor: vi.fn(async () => { throw new Error("app-server seam owns Codex text turns"); })
    });
    const codex = drivers.find(driver => driver.descriptor.provider === "codex")!;
    const multiline = "line one\nline two\r\nline three\tindented";
    const invocation = await codex.prepare(
      boundOperation(codex, "codex.request", { prompt: multiline }),
      context("codex")
    );
    await expect(codex.execute(invocation, { emit() {} }, new AbortController().signal))
      .resolves.toMatchObject({ actualModel: "codex-fixture" });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ prompt: multiline }), expect.any(Object));

    await expect(codex.prepare(
      boundOperation(codex, "codex.request", { prompt: "unsafe\u0000prompt" }),
      context("codex")
    )).rejects.toMatchObject({ code: "protocol_incompatible" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("preserves the confirmed close when Codex event persistence fails after execution", async () => {
    const processExecutor = vi.fn(async () => { throw new Error("Codex app-server seam should own this request"); });
    const codexAppServerTurnExecutor: CodexAppServerTurnExecutor = {
      async execute() {
        return {
          text: "done",
          actualModel: "codex-fixture",
          events: [{
            kind: "message_delta",
            observedAt: "2026-08-10T00:00:00.000Z",
            payload: { text: "done" }
          }],
          warnings: []
        };
      }
    };
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, { processExecutor, codexAppServerTurnExecutor });
    const codex = drivers.find(driver => driver.descriptor.provider === "codex")!;
    const invocation = await codex.prepare(
      boundOperation(codex, "codex.request", { prompt: "fixture" }),
      context("codex")
    );
    const persistenceFailure = new Error("event persistence failed");
    const failure = await codex.execute(invocation, {
      emit() { throw persistenceFailure; }
    }, new AbortController().signal).then(() => undefined, error => error as unknown);
    expect(failure).toBe(persistenceFailure);
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(true);
    expect(processExecutor).not.toHaveBeenCalled();
  });

  it("preserves typed compatibility Codex lifecycle diagnostics through the confirmed-close wrapper", async () => {
    const processExecutor = vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      stderr: "",
      timedOut: false,
      cancelled: false,
      outputOverflow: false,
      terminationConfirmed: true,
      stdout: JSON.stringify({
        type: "item.completed",
        item: { id: "future-1", type: "future_item", value: "must not be answer text" }
      })
    }));
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "compatibility" }),
      currentDiscovery: () => undefined
    }, {
      processExecutor,
      codexAppServerTurnExecutor: {
        async execute() {
          const failure = Object.assign(new Error("native turn schema drifted"), {
            code: "protocol_incompatible",
            details: { stage: "output_parse", reason: "unsupported_item_type" }
          });
          throwDriverFailureWithConfirmedProcessClose(failure);
        }
      }
    });
    const codex = drivers.find(driver => driver.descriptor.provider === "codex")!;
    const invocation = await codex.prepare(
      boundOperation(codex, "codex.request", { prompt: "fixture" }, {}),
      context("codex", false, { ambientConfig: "isolated" })
    );
    expect(invocation.command.argv).toEqual(["app-server"]);
    const failure = await codex.execute(invocation, { emit() {} }, new AbortController().signal)
      .then(() => undefined, error => error as unknown);
    expect(failure).toMatchObject({
      code: "protocol_incompatible",
      details: { stage: "output_parse", reason: "unsupported_item_type" }
    });
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(true);
  });

  it("requires native web_search only for real search operations and filters it symmetrically", () => {
    expect(nativeToolRequirementsForOperation("claude.request")).toEqual([]);
    expect(nativeToolRequirementsForOperation("codex.request")).toEqual([]);
    expect(nativeToolRequirementsForOperation("codex.review")).toEqual([]);
    expect(nativeToolRequirementsForOperation("grok.request")).toEqual([]);
    expect(nativeToolRequirementsForOperation("codex.web_search")).toEqual(["web_search"]);
    expect(nativeToolRequirementsForOperation("grok.web_search")).toEqual(["web_search"]);
    expect(nativeToolRequirementsForOperation("grok.x_search")).toEqual(["x_search"]);

    const codex = createBuiltInExecutionDrivers({
      config: normalizeGatewayConfig({ version: 1, executionMode: "strict" }),
      currentDiscovery: () => undefined
    }).find(driver => driver.descriptor.provider === "codex")!;
    const candidate: RouterCandidateInput = {
      provider: "codex",
      operationId: "codex.web_search",
      driverId: codex.descriptor.driverId,
      availability: "available",
      maturity: "stable",
      driverMaturity: "stable",
      disposition: "exposed",
      registered: true,
      authentication: "ready",
      requestedModelEligibility: "eligible",
      inputModalities: ["text"],
      operationRequirements: {
        sideEffect: "read_only",
        workspaceScope: "none",
        networkDomains: ["agentToolEgress"],
        tools: nativeToolRequirementsForOperation("codex.web_search")
      },
      policyDescriptor: codex.descriptor.access,
      nativeFallbackControl: codex.descriptor.model.nativeFallbackControl,
      actualModelVerification: codex.descriptor.model.actualModelVerification,
      uniqueCapabilityFit: 1,
      taskAffinity: 1,
      quality: 1,
      speed: 1
    };
    const input: RouterPlanInput = {
      requestHash: "native-search-filter",
      catalogRevision: "catalog-v1",
      policyRevision: "policy-v1",
      requestedPlanStorage: "process_local",
      candidates: [candidate],
      policy: normalizeExecutionPolicy({}, { provider: "codex" }),
      requiredInputModalities: ["text"],
      modelPolicy: "provider_default",
      preference: "balanced",
      offloadPolicy: "allow_primary",
      allowedProviders: ["codex"],
      deniedProviders: [],
      experimentalOperationOptIns: []
    };

    expect(applyHardFilters(candidate, input)).toEqual({ eligible: true });
    const missingNativeTool: RouterCandidateInput = {
      ...candidate,
      policyDescriptor: {
        ...candidate.policyDescriptor,
        supports: { ...candidate.policyDescriptor.supports, knownTools: [] }
      }
    };
    expect(applyHardFilters(missingNativeTool, input)).toMatchObject({
      eligible: false,
      rejection: { code: "policy_denied", operationId: "codex.web_search" }
    });
  });

  it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
    "activates exact packaged drivers in a zero-injection Gateway runtime",
    async () => {
    const temporary = await mkdtemp(join(tmpdir(), "gateway-builtins-"));
    const config = normalizeGatewayConfig({
      version: 1,
      executionMode: "strict",
      tools: { surface: "full" },
      stateBaseDir: join(temporary, "state")
    });
    let snapshot: DiscoverySnapshot | undefined;
    const drivers = createBuiltInExecutionDrivers({ config, currentDiscovery: () => snapshot });
    snapshot = {
      revision: "built-in-exact-snapshot",
      observedAt: "2026-07-09T00:00:00.000Z",
      providers: Object.fromEntries(drivers.map(driver => [
        driver.descriptor.provider,
        discoveredProvider(driver.descriptor.provider, driver.descriptor.supportedBuilds[0])
      ])) as DiscoverySnapshot["providers"]
    };
    const discovery = {
      startup: async () => snapshot!,
      refresh: async () => snapshot!,
      current: () => snapshot,
      invalidate: () => undefined
    } as unknown as DiscoveryManager;
    const gateway = createGatewayServer({ config, discovery });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "built-in-assembly-test", version: "1" });
    try {
      await gateway.startup();
      await Promise.all([gateway.server.connect(serverTransport), client.connect(clientTransport)]);
      const listed = await client.listTools();
      expect(listed.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        "agent_run",
        "agent_continue",
        "claude_request",
        "codex_exec",
        "agy_request",
        "agy_resume_conversation"
      ]));
      expect(listed.tools.map(tool => tool.name)).toContain("claude_structured_request");
      expect(listed.tools.map(tool => tool.name)).toContain("codex_review");
    } finally {
      await client.close().catch(() => undefined);
      await gateway.close();
      await rm(temporary, { recursive: true, force: true });
    }
    }
  );

  it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
    "routes the complete Stable executable set through the product MCP facade and product-owned built-ins",
    async () => {
    const temporary = await mkdtemp(join(tmpdir(), "gateway-builtins-product-callthrough-"));
    const fixtureRoot = await realpath(temporary);
    const codexImagePath = join(fixtureRoot, "codex-generated.png");
    const grokSourceImagePath = join(fixtureRoot, "grok-source.png");
    await Promise.all([
      writeFile(codexImagePath, "fixture codex image"),
      writeFile(grokSourceImagePath, "fixture grok source image")
    ]);
    const config = normalizeGatewayConfig({
      version: 1,
      executionMode: "strict",
      // Full surface so this callthrough fixture can exercise advanced facades.
      tools: { surface: "full" },
      stateBaseDir: join(temporary, "state")
    });
    let snapshot: DiscoverySnapshot | undefined;
    let freshCodexThread = 0;
    let freshGrokSession = 0;
    const grokMediaPaths = new Map<string, string>();
    const grokMediaSessionDirectories = new Set<string>();
    const grokMediaFixturePath = async (
      cwd: string,
      sessionId: string,
      operationId: "grok.generate_image" | "grok.edit_image" | "grok.generate_video"
    ): Promise<string> => {
      const relativeMediaPath = operationId === "grok.generate_video"
        ? join("videos", "fixture.mp4")
        : operationId === "grok.edit_image"
          ? join("images", "fixture-edited.png")
          : join("images", "fixture-generated.png");
      const sessionDirectory = join(
        homedir(), ".grok", "sessions", encodeURIComponent(await realpath(cwd)), sessionId
      );
      const mediaPath = join(sessionDirectory, relativeMediaPath);
      await mkdir(dirname(mediaPath), { recursive: true });
      await writeFile(mediaPath, `fixture ${operationId}`);
      grokMediaPaths.set(operationId, mediaPath);
      grokMediaSessionDirectories.add(sessionDirectory);
      return mediaPath;
    };
    const grokMediaExpectation = (
      operationId: "grok.generate_image" | "grok.edit_image" | "grok.generate_video",
      kind: "image" | "video"
    ) => ({
      get path(): string {
        const path = grokMediaPaths.get(operationId);
        if (!path) throw new Error(`missing Grok media fixture for ${operationId}`);
        return path;
      },
      kind
    });
    const processExecutor = vi.fn(async (command: { executable: string; argv: readonly string[]; cwd: string }) => {
      if (command.executable === "claude") {
        const structured = command.argv.includes("--json-schema");
        const sessionFlag = command.argv.includes("--resume") ? "--resume" : "--session-id";
        const sessionId = command.argv[command.argv.indexOf(sessionFlag) + 1] ?? "claude-session-1";
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true,
          stdout: [
            JSON.stringify({ type: "system", subtype: "init", model: "claude-fixture", session_id: sessionId }),
            JSON.stringify({
              type: "result", subtype: "success", is_error: false, result: "ok",
              session_id: sessionId,
              ...(structured ? { structured_output: { answer: "fixture" } } : {})
            })
          ].join("\n")
        };
      }
      if (command.executable === "codex") {
        const resumeIndex = command.argv.indexOf("resume");
        const threadId = resumeIndex === -1
          ? `codex-fresh-thread-${++freshCodexThread}`
          : command.argv[resumeIndex + 1]!;
        const mediaPath = command.argv.some(argument => argument.includes("$imagegen"))
          ? codexImagePath
          : "ok";
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true,
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: threadId }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({ type: "item.completed", item: { id: "item-1", type: "agent_message", text: mediaPath } }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
            })
          ].join("\n")
        };
      }
      if (command.executable === "grok") {
        const resumeIndex = command.argv.indexOf("--resume");
        const captureIndex = command.argv.indexOf("--session-id");
        const sessionId = resumeIndex === -1
          ? command.argv[captureIndex + 1] ?? `grok-fresh-session-${++freshGrokSession}`
          : command.argv[resumeIndex + 1]!;
        const mediaPrompt = command.argv.find(argument =>
          argument.includes("image_gen tool") ||
          argument.includes("image_edit tool") ||
          argument.includes("image_to_video")
        );
        const mediaOperationId = mediaPrompt?.includes("image_edit tool")
          ? "grok.edit_image" as const
          : mediaPrompt?.includes("image_to_video")
            ? "grok.generate_video" as const
            : mediaPrompt?.includes("image_gen tool")
              ? "grok.generate_image" as const
              : undefined;
        const mediaPath = mediaOperationId
          ? await grokMediaFixturePath(command.cwd, sessionId, mediaOperationId)
          : undefined;
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true,
          stdout: mediaPath
            ? JSON.stringify({ type: "text", data: mediaPath })
            : JSON.stringify({
              type: "result", text: "ok", sessionId, actualModel: "grok-fixture"
            })
        };
      }
      if (command.executable === "agy") {
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true, stdout: "Antigravity fixture response."
        };
      }
      throw new Error(`unexpected executable ${command.executable}`);
    });
    const codexControlExecutor: CodexControlExecutor = {
      call: vi.fn(async (method: string, _params: Readonly<Record<string, unknown>>) => {
        if (method === "account/read") return {
          account: { type: "chatgpt", email: null, planType: "plus" }, requiresOpenaiAuth: true
        };
        if (method === "model/list") return {
          data: [{
            id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4", description: "fixture",
            isDefault: true, hidden: false, defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "fixture" }]
          }], nextCursor: null
        };
        throw new Error(`unexpected control method ${method}`);
      })
    };
    const codexAppServerTurnExecutor: CodexAppServerTurnExecutor = {
      execute: vi.fn(async input => {
        const fork = input.session.action === "fork";
        const structured = fork
          ? { thread: { id: "codex-forked-thread-1" }, model: input.requestedModel ?? "gpt-5.4" }
          : input.structuredSchema === undefined ? undefined : { answer: "fixture" };
        return {
          ...(fork ? {} : { text: structured === undefined ? "ok" : JSON.stringify(structured) }),
          ...(structured === undefined ? {} : { structured }),
          actualModel: input.requestedModel ?? "gpt-5.4",
          ...(input.ephemeral ? {} : {
            nativeSessionId: input.session.action === "fresh"
              ? "codex-thread-1"
              : fork ? "codex-forked-thread-1" : input.session.verifiedNativeThreadId!
          }),
          events: [],
          warnings: []
        };
      })
    };
    const fixtureDrivers = createBuiltInExecutionDriversForTest({
      config,
      currentDiscovery: () => snapshot
    }, { processExecutor, codexControlExecutor, codexAppServerTurnExecutor });
    snapshot = {
      revision: "built-in-product-callthrough-snapshot",
      observedAt: "2026-07-14T00:00:00.000Z",
      providers: Object.fromEntries(fixtureDrivers.map(driver => [
        driver.descriptor.provider,
        discoveredProvider(driver.descriptor.provider, driver.descriptor.supportedBuilds[0]!)
      ])) as DiscoverySnapshot["providers"]
    };
    const discovery = {
      startup: async () => snapshot!,
      refresh: async () => snapshot!,
      current: () => snapshot,
      invalidate: () => undefined
    } as unknown as DiscoveryManager;
    const runtime = createGatewayServerForTest(
      { config, discovery },
      { processExecutor, codexControlExecutor, codexAppServerTurnExecutor }
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "built-in-product-callthrough", version: "1" });
    let compatibilityRuntime: typeof runtime | undefined;
    let compatibilityClient: Client | undefined;
    try {
      await runtime.startup();
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);

      const registry = CapabilityRegistry.catalog(snapshot, config);
      const registered = new Set(registry.registeredOperations());
      const listed = await client.listTools();
      const listedNames = new Set(listed.tools.map(tool => tool.name));

      // Strict owns structured/review/native-fork; the product-default
      // compatibility driver owns the public media path. Keep both real
      // product assemblies so every stable executable operation is exercised.
      const compatibilityConfig = normalizeGatewayConfig({
        version: 1,
        executionMode: "compatibility",
        tools: { surface: "full" },
        stateBaseDir: join(temporary, "compatibility-state")
      });
      let compatibilitySnapshot: DiscoverySnapshot | undefined;
      const compatibilityFixtureDrivers = createBuiltInExecutionDriversForTest({
        config: compatibilityConfig,
        currentDiscovery: () => compatibilitySnapshot
      }, { processExecutor, codexControlExecutor, codexAppServerTurnExecutor });
      compatibilitySnapshot = {
        revision: "built-in-product-callthrough-compatibility-snapshot",
        observedAt: "2026-07-14T00:00:00.000Z",
        providers: Object.fromEntries(compatibilityFixtureDrivers.map(driver => [
          driver.descriptor.provider,
          discoveredProvider(driver.descriptor.provider, driver.descriptor.supportedBuilds[0]!)
        ])) as DiscoverySnapshot["providers"]
      };
      const compatibilityDiscovery = {
        startup: async () => compatibilitySnapshot!,
        refresh: async () => compatibilitySnapshot!,
        current: () => compatibilitySnapshot,
        invalidate: () => undefined
      } as unknown as DiscoveryManager;
      compatibilityRuntime = createGatewayServerForTest(
        { config: compatibilityConfig, discovery: compatibilityDiscovery },
        { processExecutor, codexControlExecutor, codexAppServerTurnExecutor }
      );
      const [compatibilityClientTransport, compatibilityServerTransport] = InMemoryTransport.createLinkedPair();
      compatibilityClient = new Client({ name: "built-in-product-callthrough-compatibility", version: "1" });
      await compatibilityRuntime.startup();
      await Promise.all([
        compatibilityRuntime.server.connect(compatibilityServerTransport),
        compatibilityClient.connect(compatibilityClientTransport)
      ]);
      const compatibilityRegistry = CapabilityRegistry.catalog(compatibilitySnapshot, compatibilityConfig);
      const compatibilityListed = await compatibilityClient.listTools();

      const codexTool = listed.tools.find(tool => tool.name === "codex_exec")!;
      expect(codexTool.inputSchema.properties).toHaveProperty("workingDir");
      expect(codexTool.inputSchema.properties).not.toHaveProperty("images");
      expect(codexTool.inputSchema.properties).not.toHaveProperty("sandboxMode");
      expect(codexTool.inputSchema.properties).not.toHaveProperty("outputSchema");
      expect(codexTool.inputSchema.properties).not.toHaveProperty("addDir");
      for (const name of ["agy_request", "agy_resume_conversation"] as const) {
        expect(listed.tools.find(tool => tool.name === name)!.inputSchema.properties)
          .not.toHaveProperty("addDir");
      }

      const catalogResult = await client.callTool({ name: "capability_catalog", arguments: {} });
      const catalog = (catalogResult.structuredContent?.value as {
        capabilities: Array<{
          operationId: string;
          maturity: string;
          disposition: string;
          registered: boolean;
          callable: boolean;
        }>;
      }).capabilities;
      const catalogByOperation = new Map(catalog.map(item => [item.operationId, item]));
      expect(catalogByOperation.get("codex.image_input")).toMatchObject({
        maturity: "stable",
        disposition: "catalog_only",
        registered: false,
        callable: false
      });
      const stableCatalogOnly = registry.list().filter(descriptor =>
        descriptor.maturity === "stable" && descriptor.disposition === "catalog_only"
      );
      expect(stableCatalogOnly.length).toBeGreaterThan(0);
      for (const descriptor of stableCatalogOnly) {
        expect(catalogByOperation.get(descriptor.operationId)).toMatchObject({
          maturity: "stable", disposition: "catalog_only", registered: false, callable: false
        });
        const unavailable = await client.callTool({
          name: "provider_native_invoke",
          arguments: {
            operationId: descriptor.operationId,
            inputSchemaVersion: descriptor.inputSchemaVersion,
            input: {},
            responseMode: "async"
          }
        });
        expect(unavailable.structuredContent).toMatchObject({ ok: false, code: "capability_unavailable" });
      }

      const gatedRequestDefinitions = requestToolDefinitions.filter(definition =>
        registry.get(definition.operationId)?.maturity === "gated"
      );
      for (const definition of gatedRequestDefinitions) {
        expect(listedNames).not.toContain(definition.name);
        expect(registered).not.toContain(definition.operationId);
      }
      expect(listedNames.has("grok_x_search")).toBe(false);
      expect(runtime.jobRepository?.list()).toEqual([]);

      const strictByProvider = Object.fromEntries(fixtureDrivers.map(driver => [
        driver.descriptor.provider, driver
      ])) as Record<ProviderId, ProviderDriver>;
      const compatibilityByProvider = Object.fromEntries(compatibilityFixtureDrivers.map(driver => [
        driver.descriptor.provider, driver
      ])) as Record<ProviderId, ProviderDriver>;
      const compatRuntime = compatibilityRuntime;
      const compatClient = compatibilityClient;
      if (!compatRuntime || !compatClient) throw new Error("Compatibility callthrough fixture did not start");

      type FixtureSessionAccess = {
        workspaceScope: "workspace";
        memory: "native" | "session_only";
        sandboxStrength: "none" | "provider_policy";
        sideEffect: "workspace_write" | "external_write";
      };
      const productWorkspace = await realpath(process.cwd());
      const seedContinuableSession = (
        targetRuntime: typeof runtime,
        drivers: Record<ProviderId, ProviderDriver>,
        provider: ProviderId,
        gatewaySessionId: string,
        nativeIdentity: string,
        executionAccessProfile: FixtureSessionAccess
      ) => targetRuntime.sessionService!.create({
        gatewaySessionId,
        provider,
        ...(provider === "codex" || provider === "agy"
          ? { nativeConversationId: nativeIdentity }
          : { nativeSessionId: nativeIdentity }),
        nativeIdentityVerified: true,
        driverId: drivers[provider].descriptor.driverId,
        workspaceIdentity: `sha256:${createHash("sha256").update(productWorkspace, "utf8").digest("hex")}`,
        modelPolicy: "provider_default",
        requestedModel: null,
        actualModel: null,
        effort: null,
        executionAccessProfile,
        policyRevision: "fixture-policy",
        providerFingerprint: drivers[provider].descriptor.evidence.descriptorHash,
        contextManifestId: "fixture-context",
        sensitivity: "internal",
        origin: "known_native"
      });
      const workspaceSessionAccess = {
        workspaceScope: "workspace",
        memory: "session_only",
        sandboxStrength: "provider_policy",
        sideEffect: "workspace_write"
      } as const;
      const grokSessionAccess = {
        workspaceScope: "workspace",
        memory: "session_only",
        sandboxStrength: "provider_policy",
        sideEffect: "external_write"
      } as const;
      const agySessionAccess = {
        workspaceScope: "workspace",
        memory: "native",
        sandboxStrength: "none",
        sideEffect: "external_write"
      } as const;
      seedContinuableSession(
        runtime,
        strictByProvider,
        "codex",
        "gateway-codex-product-session",
        "codex-thread-1",
        workspaceSessionAccess
      );
      seedContinuableSession(
        compatRuntime,
        compatibilityByProvider,
        "claude",
        "gateway-claude-product-session",
        "claude-session-1",
        workspaceSessionAccess
      );
      seedContinuableSession(
        compatRuntime,
        compatibilityByProvider,
        "codex",
        "gateway-codex-product-session",
        "codex-thread-1",
        workspaceSessionAccess
      );
      seedContinuableSession(
        compatRuntime,
        compatibilityByProvider,
        "grok",
        "gateway-grok-product-session",
        "grok-session-1",
        grokSessionAccess
      );
      seedContinuableSession(
        compatRuntime,
        compatibilityByProvider,
        "agy",
        "gateway-agy-product-session",
        "native-agy-product-conversation",
        agySessionAccess
      );
      expect(compatRuntime.jobRepository?.list()).toEqual([]);

      const structuredSchema = JSON.stringify({
        type: "object",
        properties: { answer: { type: "string" } },
        required: ["answer"],
        additionalProperties: false
      });
      // This matrix is intentionally test-owned. Do not derive its expected
      // coverage from tool definitions, registry entries, or fixture drivers.
      const stableOperationMatrix = [
        {
          operationId: "claude.request", provider: "claude", lane: "compatibility",
          facade: "claude_request", definition: "request",
          input: { prompt: "fixture Claude request" },
          catalogSideEffect: "workspace_write", routeSideEffect: "workspace_write",
          schemaRequired: ["prompt"], schemaProperties: ["prompt", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "claude", argvContains: ["-p", "--output-format"] }
        },
        {
          operationId: "claude.structured_request", provider: "claude", lane: "strict",
          facade: "claude_structured_request", definition: "request",
          input: {
            prompt: "fixture Claude structured request", jsonSchema: structuredSchema,
            policy: { writableRoots: [process.cwd()] }
          },
          catalogSideEffect: "workspace_write", routeSideEffect: "workspace_write",
          schemaRequired: ["prompt", "jsonSchema"],
          schemaProperties: ["prompt", "jsonSchema", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "claude", argvContains: ["--json-schema"] },
          expectedStructured: { answer: "fixture" }
        },
        {
          operationId: "claude.resume_session", provider: "claude", lane: "compatibility",
          facade: "agent_continue", definition: "agent",
          input: {
            prompt: "fixture Claude continuation", sessionId: "gateway-claude-product-session",
            provider: "claude", routingMode: "manual", cwd: productWorkspace
          },
          catalogSideEffect: "read_only", routeSideEffect: "workspace_write",
          schemaRequired: ["prompt", "sessionId"],
          schemaProperties: ["prompt", "sessionId", "provider", "routingMode", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "claude", argvContains: ["--resume", "claude-session-1"] }
        },
        {
          operationId: "codex.request", provider: "codex", lane: "compatibility",
          facade: "codex_exec", definition: "request",
          input: { prompt: "fixture Codex request" },
          catalogSideEffect: "workspace_write", routeSideEffect: "workspace_write",
          schemaRequired: ["prompt"], schemaProperties: ["prompt", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "app_server", sessionAction: "fresh" }
        },
        {
          operationId: "codex.resume_session", provider: "codex", lane: "compatibility",
          facade: "agent_continue", definition: "agent",
          input: {
            prompt: "fixture Codex continuation", sessionId: "gateway-codex-product-session",
            provider: "codex", routingMode: "manual", cwd: productWorkspace
          },
          catalogSideEffect: "read_only", routeSideEffect: "workspace_write",
          schemaRequired: ["prompt", "sessionId"],
          schemaProperties: ["prompt", "sessionId", "provider", "routingMode", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "app_server", sessionAction: "resume" }
        },
        {
          operationId: "codex.fork_session", provider: "codex", lane: "strict",
          facade: "codex_fork_session", definition: "request",
          input: {
            prompt: "fixture Codex fork", sessionId: "gateway-codex-product-session",
            policy: { writableRoots: [process.cwd()], continuationIntent: true }
          },
          catalogSideEffect: "workspace_write", routeSideEffect: "workspace_write",
          schemaRequired: ["prompt", "sessionId"],
          schemaProperties: ["prompt", "sessionId", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "app_server", sessionAction: "fork" }
        },
        {
          operationId: "codex.review", provider: "codex", lane: "strict",
          facade: "codex_review", definition: "request",
          input: { uncommitted: true, policy: { writableRoots: [process.cwd()] } },
          catalogSideEffect: "workspace_write", routeSideEffect: "workspace_write",
          schemaRequired: [], schemaProperties: ["uncommitted", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "codex", argvContains: ["review", "--uncommitted"] }
        },
        {
          operationId: "codex.generate_image", provider: "codex", lane: "compatibility",
          facade: "codex_generate_image", definition: "request",
          input: {
            prompt: "fixture Codex image", aspectRatio: "1:1", workingDir: temporary
          },
          catalogSideEffect: "external_write", routeSideEffect: "external_write",
          schemaRequired: ["prompt", "idempotencyKey"],
          schemaProperties: ["prompt", "aspectRatio", "workingDir", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "codex", argvContains: ["$imagegen"] },
          expectedMedia: { path: codexImagePath, kind: "image" }
        },
        {
          operationId: "grok.request", provider: "grok", lane: "compatibility",
          facade: "grok_request", definition: "request",
          input: { prompt: "fixture Grok request" },
          catalogSideEffect: "external_write", routeSideEffect: "external_write",
          schemaRequired: ["prompt"], schemaProperties: ["prompt", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "grok", argvContains: ["-p", "--output-format"] }
        },
        {
          operationId: "grok.resume_session", provider: "grok", lane: "compatibility",
          facade: "agent_continue", definition: "agent",
          input: {
            prompt: "fixture Grok continuation", sessionId: "gateway-grok-product-session",
            provider: "grok", routingMode: "manual", cwd: productWorkspace
          },
          catalogSideEffect: "read_only", routeSideEffect: "external_write",
          schemaRequired: ["prompt", "sessionId"],
          schemaProperties: ["prompt", "sessionId", "provider", "routingMode", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "grok", argvContains: ["--resume", "grok-session-1"] }
        },
        {
          operationId: "grok.generate_image", provider: "grok", lane: "compatibility",
          facade: "grok_generate_image", definition: "request",
          input: { prompt: "fixture Grok image", aspectRatio: "1:1" },
          catalogSideEffect: "external_write", routeSideEffect: "external_write",
          schemaRequired: ["prompt", "idempotencyKey"],
          schemaProperties: ["prompt", "aspectRatio", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "grok", argvContains: ["image_gen tool", "--always-approve"] },
          expectedMedia: grokMediaExpectation("grok.generate_image", "image")
        },
        {
          operationId: "grok.edit_image", provider: "grok", lane: "compatibility",
          facade: "grok_edit_image", definition: "request",
          input: { prompt: "fixture Grok edit", image: grokSourceImagePath },
          catalogSideEffect: "external_write", routeSideEffect: "external_write",
          schemaRequired: ["prompt", "image", "idempotencyKey"],
          schemaProperties: ["prompt", "image", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "grok", argvContains: ["image_edit tool"] },
          expectedMedia: grokMediaExpectation("grok.edit_image", "image")
        },
        {
          operationId: "grok.generate_video", provider: "grok", lane: "compatibility",
          facade: "grok_generate_video", definition: "request",
          input: { prompt: "fixture Grok video", image: grokSourceImagePath, duration: 6 },
          catalogSideEffect: "external_write", routeSideEffect: "external_write",
          schemaRequired: ["prompt", "idempotencyKey"],
          schemaProperties: ["prompt", "image", "duration", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "grok", argvContains: ["image_to_video"] },
          expectedMedia: grokMediaExpectation("grok.generate_video", "video")
        },
        {
          operationId: "agy.request", provider: "agy", lane: "compatibility",
          facade: "agy_request", definition: "request",
          input: {
            prompt: "fixture Antigravity request",
            policy: { riskAcknowledgement: "host_privileged_native_memory" }
          },
          catalogSideEffect: "external_write", routeSideEffect: "external_write",
          schemaRequired: ["prompt"], schemaProperties: ["prompt", "responseMode", "idempotencyKey", "policy"],
          execution: { kind: "process", executable: "agy", argvContains: ["--print"] }
        },
        {
          operationId: "agy.resume_session", provider: "agy", lane: "compatibility",
          facade: "agy_resume_conversation", definition: "request",
          input: {
            prompt: "fixture Antigravity continuation", conversation: "gateway-agy-product-session",
            policy: {
              continuationIntent: true,
              riskAcknowledgement: "host_privileged_native_memory"
            }
          },
          catalogSideEffect: "external_write", routeSideEffect: "external_write",
          schemaRequired: ["prompt", "conversation"],
          schemaProperties: ["prompt", "conversation", "responseMode", "idempotencyKey", "policy"],
          execution: {
            kind: "process", executable: "agy",
            argvContains: ["--conversation", "native-agy-product-conversation"]
          }
        }
      ] as const;
      const expectedStableOperationIds = [
        "claude.request",
        "claude.structured_request",
        "claude.resume_session",
        "codex.request",
        "codex.resume_session",
        "codex.fork_session",
        "codex.review",
        "codex.generate_image",
        "grok.request",
        "grok.resume_session",
        "grok.generate_image",
        "grok.edit_image",
        "grok.generate_video",
        "agy.request",
        "agy.resume_session"
      ] as const;
      const sortedExpectedStableOperationIds = [...expectedStableOperationIds].sort();
      const stableExecutableIds = (source: CapabilityRegistry) => source.list()
        .filter(descriptor => descriptor.maturity === "stable" && descriptor.disposition === "exposed")
        .filter(descriptor => isExecutableOperation(descriptor.operationId))
        .map(descriptor => descriptor.operationId)
        .sort();
      expect([...new Set(stableOperationMatrix.map(testCase => testCase.operationId))]).toHaveLength(
        stableOperationMatrix.length
      );
      expect(stableOperationMatrix.map(testCase => testCase.operationId).sort())
        .toEqual(sortedExpectedStableOperationIds);
      expect(stableExecutableIds(registry)).toEqual(sortedExpectedStableOperationIds);
      expect(stableExecutableIds(compatibilityRegistry)).toEqual(sortedExpectedStableOperationIds);

      const lanes = {
        strict: { registry, fixtureDrivers, runtime, client, listed },
        compatibility: {
          registry: compatibilityRegistry,
          fixtureDrivers: compatibilityFixtureDrivers,
          runtime: compatRuntime,
          client: compatClient,
          listed: compatibilityListed
        }
      };
      const executed: string[] = [];
      const processExecuted: string[] = [];
      const controlExecuted: string[] = [];
      const appServerExecuted: string[] = [];
      const ajv = new Ajv({ strict: false, allErrors: true });
      for (const testCase of stableOperationMatrix) {
        const lane = lanes[testCase.lane];
        const descriptor = lane.registry.get(testCase.operationId);
        expect(descriptor).toMatchObject({
          provider: testCase.provider,
          maturity: "stable",
          disposition: "exposed",
          sideEffect: testCase.catalogSideEffect
        });
        const fixtureDriver = lane.fixtureDrivers.find(driver =>
          driver.descriptor.provider === testCase.provider &&
          driver.descriptor.operations.some(operation =>
            operation.operationId === testCase.operationId &&
            operation.maturity === "stable" &&
            operation.disposition === "exposed"
          )
        );
        expect(fixtureDriver).toBeDefined();

        const facadeInput: Record<string, unknown> = {
          ...testCase.input,
          idempotencyKey: `product-callthrough-${testCase.operationId}`,
          responseMode: "async"
        };
        // Every dispatch names its own task directory; cases that already pin
        // one through workingDir keep it.
        if (facadeInput.cwd === undefined && facadeInput.workingDir === undefined) {
          facadeInput.cwd = process.cwd();
        }
        if (testCase.definition === "request") {
          const definition = requestToolDefinitionForOperation(testCase.operationId);
          expect(definition).toMatchObject({
            name: testCase.facade,
            operationId: testCase.operationId,
            provider: testCase.provider
          });
          const definitionInput = { ...testCase.input } as Record<string, unknown>;
          delete definitionInput.policy;
          expect(ajv.compile(definition!.inputSchema)(definitionInput)).toBe(true);
        } else {
          const definition = agentTools.find(tool => tool.name === testCase.facade);
          expect(definition).toBeDefined();
          expect(ajv.compile(definition!.inputSchema)(facadeInput)).toBe(true);
        }

        const listedFacade = lane.listed.tools.find(tool => tool.name === testCase.facade);
        expect(listedFacade).toBeDefined();
        const listedProperties = listedFacade!.inputSchema.properties ?? {};
        for (const property of testCase.schemaProperties) {
          expect(listedProperties).toHaveProperty(property);
        }
        expect(listedFacade!.inputSchema.required ?? []).toEqual(
          expect.arrayContaining(testCase.schemaRequired)
        );
        expect(ajv.compile(listedFacade!.inputSchema)(facadeInput)).toBe(true);

        const processCallsBefore = processExecutor.mock.calls.length;
        const controlCallsBefore = codexControlExecutor.call.mock.calls.length;
        const appServerCallsBefore = vi.mocked(codexAppServerTurnExecutor.execute).mock.calls.length;
        const queued = await lane.client.callTool({
          name: testCase.facade,
          arguments: facadeInput
        });
        if (queued.structuredContent?.ok !== true) {
          throw new Error(
            `product callthrough enqueue failed for ${testCase.operationId}: ${JSON.stringify(queued.structuredContent)}`
          );
        }
        expect(queued.structuredContent).toMatchObject({
          ok: true,
          operation: testCase.facade,
          provider: testCase.provider,
          job: { jobId: expect.any(String), state: "queued" }
        });
        expect(queued.content).toEqual([{
          type: "text",
          text: JSON.stringify(queued.structuredContent)
        }]);
        expect(listedFacade!.outputSchema).toBeDefined();
        expect(ajv.compile(listedFacade!.outputSchema!)(queued.structuredContent)).toBe(true);

        const jobId = (queued.structuredContent?.job as { jobId: string }).jobId;
        const queuedJob = lane.runtime.jobRepository!.get(jobId)!;
        expect(queuedJob.state).toBe("queued");
        expect(queuedJob.operationSpec).toMatchObject({
          operationId: testCase.operationId,
          provider: testCase.provider,
          driverId: fixtureDriver!.descriptor.driverId
        });
        expect(descriptor!.driverIds).toContain(fixtureDriver!.descriptor.driverId);
        const routeDecision = lane.runtime.jobRepository!.executionEnvelope(jobId).routeDecision as {
          executionAccessProfile: { sideEffect: string; gatewayPersistenceMode: string };
        };
        expect(routeDecision.executionAccessProfile, testCase.operationId).toMatchObject({
          sideEffect: testCase.routeSideEffect,
          gatewayPersistenceMode: "durable"
        });

        try {
          await lane.runtime.jobDispatcher!.scanOnce();
        } catch (error) {
          throw new Error(`product callthrough failed for ${testCase.operationId}`, { cause: error });
        }
        const storedJob = lane.runtime.jobRepository!.get(jobId)!;
        if (storedJob.state !== "succeeded") {
          throw new Error(
            `product callthrough job failed for ${testCase.operationId}: ${JSON.stringify({
              result: storedJob.result,
              error: storedJob.error,
              events: lane.runtime.eventRepository!.list({ jobId, limit: 100 }).events,
              appServerCalls: vi.mocked(codexAppServerTurnExecutor.execute).mock.calls.slice(appServerCallsBefore)
            })}`
          );
        }
        expect(lane.runtime.eventRepository!.list({ jobId, limit: 100 }).events
          .filter(event => event.kind === "completed")).toHaveLength(1);

        if (testCase.execution.kind === "process") {
          const calls = processExecutor.mock.calls.slice(processCallsBefore);
          expect(calls).toHaveLength(1);
          const command = calls[0]![0] as { executable: string; argv: readonly string[] };
          expect(command.executable).toBe(testCase.execution.executable);
          for (const fragment of testCase.execution.argvContains) {
            expect(command.argv.some(argument => argument.includes(fragment))).toBe(true);
          }
          processExecuted.push(testCase.operationId);
        } else if (testCase.execution.kind === "control") {
          const calls = codexControlExecutor.call.mock.calls.slice(controlCallsBefore);
          expect(calls).toHaveLength(1);
          expect(calls[0]![0]).toBe(testCase.execution.method);
          expect(calls[0]![1]).toEqual(testCase.execution.params);
          controlExecuted.push(testCase.operationId);
        } else {
          const calls = vi.mocked(codexAppServerTurnExecutor.execute).mock.calls.slice(appServerCallsBefore);
          expect(calls).toHaveLength(1);
          expect(calls[0]![0]).toMatchObject({
            operationId: testCase.operationId,
            session: { action: testCase.execution.sessionAction }
          });
          appServerExecuted.push(testCase.operationId);
        }

        const result = await lane.client.callTool({ name: "job_result", arguments: { jobId } });
        expect(result.structuredContent).toMatchObject({
          ok: true,
          value: {
            job: { jobId, state: "succeeded", operationId: testCase.operationId },
            result: { ok: true }
          }
        });
        if ("expectedStructured" in testCase) {
          expect(result.structuredContent).toMatchObject({
            value: { result: { structured: testCase.expectedStructured } }
          });
        }
        if ("expectedMedia" in testCase) {
          expect(result.structuredContent).toMatchObject({
            value: { result: { text: testCase.expectedMedia.path, structured: testCase.expectedMedia } }
          });
        }
        if (testCase.operationId === "codex.fork_session") {
          const forkedSessionId = ((result.structuredContent?.value as {
            result: { session: { gatewaySessionId: string } };
          }).result.session.gatewaySessionId);
          expect(forkedSessionId).not.toBe(jobId);
          expect(runtime.sessionService!.get(forkedSessionId)).toMatchObject({
            gatewaySessionId: forkedSessionId,
            nativeConversationId: "codex-forked-thread-1"
          });
          expect(runtime.sessionService!.requireContinuable(forkedSessionId)).toMatchObject({
            gatewaySessionId: forkedSessionId,
            nativeConversationId: "codex-forked-thread-1",
            state: "active"
          });
          expect(runtime.sessionService!.requireContinuable("gateway-codex-product-session")).toMatchObject({
            gatewaySessionId: "gateway-codex-product-session",
            nativeConversationId: "codex-thread-1",
            state: "active"
          });
        }
        executed.push(testCase.operationId);
      }
      expect(executed.sort()).toEqual(sortedExpectedStableOperationIds);
      expect(processExecuted.sort()).toEqual(stableOperationMatrix
        .filter(testCase => testCase.execution.kind === "process")
        .map(testCase => testCase.operationId)
        .sort());
      expect(controlExecuted).toEqual([]);
      expect(appServerExecuted.sort()).toEqual([
        "codex.fork_session",
        "codex.request",
        "codex.resume_session"
      ]);
    } finally {
      await compatibilityClient?.close().catch(() => undefined);
      await compatibilityRuntime?.close();
      await client.close().catch(() => undefined);
      await runtime.close();
      await Promise.all([...grokMediaSessionDirectories].map(directory =>
        rm(directory, { recursive: true, force: true })
      ));
      await rm(temporary, { recursive: true, force: true });
    }
    }
  );

  it("calls through product-owned built-ins and binds continuation, search, paths, and extra directories", async () => {
    const run = vi.fn(async (command: { executable: string; argv: readonly string[] }) => {
      const resumed = command.argv[command.argv.indexOf("--resume") + 1];
      if (command.executable === "claude") {
        const sessionId = command.argv.includes("--resume") ? resumed : "claude-session-1";
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true,
          stdout: [
            JSON.stringify({ type: "system", subtype: "init", model: "claude-fixture", session_id: sessionId }),
            JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sessionId })
          ].join("\n")
        };
      }
      if (command.executable === "codex") {
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true,
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "codex-thread-1" }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({ type: "item.completed", item: { id: "item-1", type: "agent_message", text: "ok" } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } })
          ].join("\n")
        };
      }
      if (command.executable === "grok") {
        const sessionId = command.argv.includes("--resume") ? resumed : "grok-session-1";
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true,
          stdout: JSON.stringify({ type: "result", text: "ok", sessionId, actualModel: "grok-fixture" })
        };
      }
      return {
        exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
        outputOverflow: false, terminationConfirmed: true, stdout: "Antigravity fixture response."
      };
    });
    const drivers = createBuiltInExecutionDriversForTest({
      config: normalizeGatewayConfig({ version: 1, executionMode: "strict" }),
      currentDiscovery: () => undefined
    }, { processExecutor: run, codexAppServerTurnExecutor: fixtureCodexTurnExecutor() });
    const byProvider = Object.fromEntries(drivers.map(driver => [driver.descriptor.provider, driver])) as Record<ProviderId, ProviderDriver>;

    for (const provider of ["claude", "codex", "grok", "agy"] as const) {
      const driver = byProvider[provider];
      const prepared = await driver.prepare(
        boundOperation(driver, `${provider}.request`, { prompt: "fixture prompt" }),
        context(provider)
      );
      const raw = await driver.execute(prepared, { emit() {} }, new AbortController().signal);
      await expect(driver.normalize(raw, `${provider}.request`)).resolves.toMatchObject({ provider, text: expect.any(String) });
    }
    expect(run).toHaveBeenCalledTimes(3);

    const claudeSession = {
      provider: "claude" as const,
      providerFingerprint: "f".repeat(64),
      nativeSessionId: "claude-native-1"
    };
    for (const operationId of ["claude.resume_session", "claude.continue_session", "claude.fork_session"] as const) {
      const prepared = await byProvider.claude.prepare(
        boundOperation(byProvider.claude, operationId, { prompt: "continue" }, { session: claudeSession }),
        context("claude", true)
      );
      expect(prepared.command.argv).toContain("--resume");
      expect(prepared.command.argv).toContain("claude-native-1");
      expect(prepared.command.argv.includes("--fork-session")).toBe(operationId === "claude.fork_session");
    }

    const codexSearch = await byProvider.codex.prepare(
      boundOperation(byProvider.codex, "codex.web_search", { prompt: "search" }),
      context("codex", false, { network: { agentToolEgress: "allow" } })
    );
    expect(codexSearch.command.argv).toEqual(["app-server"]);
    const codexReview = await byProvider.codex.prepare(
      boundOperation(byProvider.codex, "codex.review", { prompt: "review" }),
      context("codex")
    );
    expect(codexReview.command.argv.slice(0, 3)).toEqual(["exec", "--json", "review"]);
    await expect(byProvider.codex.prepare(
      boundOperation(byProvider.codex, "codex.structured_request", {
        prompt: "structured",
        jsonSchema: JSON.stringify({ type: "object", additionalProperties: false, properties: { answer: { type: "string" } }, required: ["answer"] })
      }),
      context("codex")
    )).resolves.toMatchObject({ command: { argv: ["app-server"] } });

    const executionCwd = "/tmp/gateway-image-execution-cwd";
    expect(process.cwd()).not.toBe(executionCwd);
    const codexImages = await byProvider.codex.prepare(
      boundOperation(byProvider.codex, "codex.image_input", { prompt: "inspect", images: ["images/a.png", "./images/b.png"] }, { executionCwd }),
      context("codex")
    );
    expect(codexImages.command.argv).toEqual(["app-server"]);
    for (const images of [[""], ["images/a.png", "./images/a.png"]]) {
      await expect(byProvider.codex.prepare(
        boundOperation(byProvider.codex, "codex.image_input", { prompt: "inspect", images }, { executionCwd }),
        context("codex")
      )).rejects.toThrow("capability_unavailable");
    }

    const grokSession = {
      provider: "grok" as const,
      providerFingerprint: "e".repeat(64),
      nativeSessionId: "grok-native-1"
    };
    for (const operationId of ["grok.resume_session", "grok.continue_session"] as const) {
      const prepared = await byProvider.grok.prepare(
        boundOperation(byProvider.grok, operationId, { prompt: "continue" }, { session: grokSession }),
        context("grok", true)
      );
      expect(prepared.command.argv).toEqual(expect.arrayContaining(["--resume", "grok-native-1"]));
    }
    const grokStructured = await byProvider.grok.prepare(
      boundOperation(byProvider.grok, "grok.structured_request", {
        prompt: "structured",
        jsonSchema: JSON.stringify({ type: "object", additionalProperties: false, properties: { answer: { type: "string" } }, required: ["answer"] })
      }),
      context("grok")
    );
    expect(grokStructured.command.argv).toContain("--json-schema");

    const agySession = {
      provider: "agy" as const,
      providerFingerprint: byProvider.agy.descriptor.evidence.descriptorHash,
      nativeConversationId: "agy-conversation-1"
    };
    const agyResume = await byProvider.agy.prepare(
      boundOperation(byProvider.agy, "agy.resume_session", { prompt: "continue" }, { session: agySession }),
      context("agy", true)
    );
    expect(agyResume.command.argv).toEqual(expect.arrayContaining(["--conversation", "agy-conversation-1"]));
    const agyWorkspace = await byProvider.agy.prepare(
      boundOperation(byProvider.agy, "agy.workspace", { prompt: "workspace", addDir: ["../shared"] }, { executionCwd }),
      context("agy", false, { workspaceScope: "workspace_plus" })
    );
    expect(agyWorkspace.command.argv).toEqual(expect.arrayContaining(["--add-dir", "/tmp/shared"]));
  });
});
