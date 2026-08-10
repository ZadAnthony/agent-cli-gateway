import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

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
import type { ProviderId } from "../src/types.js";
import {
  buildActiveProviderToolManifest,
  type ActiveProviderToolManifest
} from "../src/surface/toolContract.js";

const versions: Record<ProviderId, string> = {
  claude: CLAUDE_BASELINE_VERSION,
  codex: CODEX_BASELINE_VERSION,
  grok: GROK_BASELINE_VERSION,
  agy: AGY_BASELINE_VERSION
};

async function writeGrokXSearchTrace(
  root: string,
  invocation: { command: { argv: string[]; cwd: string } },
  frames: readonly unknown[]
): Promise<void> {
  const sessionIndex = invocation.command.argv.indexOf("--session-id");
  const sessionId = invocation.command.argv[sessionIndex + 1];
  if (sessionIndex < 0 || !sessionId) throw new Error("test invocation has no Grok session id");
  const directory = join(root, encodeURIComponent(await realpath(invocation.command.cwd)), sessionId);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "chat_history.jsonl"),
    `${frames.map(frame => JSON.stringify(frame)).join("\n")}\n`,
    "utf8"
  );
}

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
    expect(invocation.command.argv).toContain("--json-schema");
    expect(invocation.command.argv).toEqual(expect.arrayContaining(["--output-format", "json"]));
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
              version: "grok 0.2.111 (future)",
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

  it("does not let an empty Grok result mask missing native trace evidence", async () => {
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
    }, { processExecutor, grokXSearchTraceRoot: traceRoot });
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
    await writeGrokXSearchTrace(traceRoot, invocation, [{
      type: "backend_tool_call",
      kind: {
        tool_type: "x_search",
        name: "x_keyword_search",
        input: JSON.stringify({ query: "from:xai Grok", limit: 5, mode: "Latest" })
      }
    }]);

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

  it("does not let multiline business output mask a missing native X-search call", async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
    const processExecutor = vi.fn(async (command: { argv: string[]; cwd: string }) => {
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1];
      await writeGrokXSearchTrace(traceRoot, { command }, [{
        type: "assistant",
        content: "structured output without a native call"
      }]);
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
              version: "grok 0.2.111 (future)",
              sha256: "c".repeat(64)
            }
          }
        }
      } as DiscoverySnapshot)
    }, { processExecutor, grokXSearchTraceRoot: traceRoot });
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
          reason: "native_call_count_mismatch"
        }
      });
      expect(processExecutor).toHaveBeenCalledTimes(2);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it("does not parse malformed business JSON before proving the native X-search call", async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
    const processExecutor = vi.fn(async (command: { argv: string[]; cwd: string }) => {
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1];
      await writeGrokXSearchTrace(traceRoot, { command }, [{
        type: "assistant",
        content: "malformed business output without a native call"
      }]);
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
    }, { processExecutor, grokXSearchTraceRoot: traceRoot });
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
          reason: "native_call_count_mismatch"
        }
      });
      expect(processExecutor).toHaveBeenCalledTimes(2);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it("does not retry native X-search fan-out above the allowed maximum", async () => {
    const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
    let attempt = 0;
    const processExecutor = vi.fn(async (command: {
      argv: string[];
      cwd: string;
    }) => {
      attempt += 1;
      const sessionIndex = command.argv.indexOf("--session-id");
      const sessionId = command.argv[sessionIndex + 1];
      const nativeCall = {
        type: "backend_tool_call",
        kind: {
          tool_type: "x_search",
          name: "x_keyword_search",
          input: JSON.stringify({
            query: "from:xai Grok",
            limit: 5,
            mode: "Latest"
          })
        }
      };
      await writeGrokXSearchTrace(
        traceRoot,
        { command },
        attempt === 1
          ? [nativeCall, nativeCall, nativeCall, nativeCall]
          : [nativeCall]
      );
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
    }, { processExecutor, grokXSearchTraceRoot: traceRoot });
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
          reason: "native_call_count_exceeded"
        }
      });
      expect(processExecutor).toHaveBeenCalledTimes(1);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it.each([1, 999])(
    "retries one missing native X-search call with %ims remaining in the original timeout",
    async remainingMs => {
      const traceRoot = await mkdtemp(join(tmpdir(), "gateway-grok-assembly-trace-"));
      let attempt = 0;
      let clockReads = 0;
      const now = () => {
        clockReads += 1;
        return clockReads === 1 ? 10_000 : 11_000 - remainingMs;
      };
      const processExecutor = vi.fn(async (command: {
        argv: string[];
        cwd: string;
        timeoutMs: number;
      }) => {
        attempt += 1;
        const sessionIndex = command.argv.indexOf("--session-id");
        const sessionId = command.argv[sessionIndex + 1];
        await writeGrokXSearchTrace(
          traceRoot,
          { command },
          attempt === 1
            ? [{ type: "assistant", content: "first attempt omitted the native call" }]
            : [{
                type: "backend_tool_call",
                kind: {
                  tool_type: "x_search",
                  name: "x_keyword_search",
                  input: JSON.stringify({
                    query: "from:xai Grok",
                    limit: 5,
                    mode: "Latest"
                  })
                }
              }]
        );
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
      }, { processExecutor, grokXSearchTraceRoot: traceRoot, now });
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

        expect(processExecutor).toHaveBeenCalledTimes(2);
        expect(processExecutor.mock.calls[1]![0].timeoutMs)
          .toBe(remainingMs);
        expect(raw.nativeSessionId).not.toBe(firstSessionId);
        expect(normalized).toMatchObject({
          structured: {
            results: [{ text: "first line\nsecond line" }]
          },
          warnings: expect.arrayContaining([
            expect.objectContaining({ code: "grok_x_search_native_retry" })
          ])
        });
      } finally {
        await rm(traceRoot, { recursive: true, force: true });
      }
    }
  );

  it("rejects X-search output above the verified native-call capacity", async () => {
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
    }, { processExecutor, grokXSearchTraceRoot: traceRoot });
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
    await writeGrokXSearchTrace(traceRoot, invocation, [{
      type: "backend_tool_call",
      kind: {
        tool_type: "x_search",
        name: "x_keyword_search",
        input: JSON.stringify({ query: "from:xai Grok", limit: 1, mode: "Latest" })
      }
    }]);

    try {
      await expect(grok.execute(
        invocation,
        { emit() {} },
        new AbortController().signal
      )).rejects.toMatchObject({
        code: "protocol_incompatible",
        details: {
          stage: "output_parse",
          reason: "result_count_exceeds_verified_native_capacity"
        }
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
    try {
      const videoPath = join(directory, "result.mp4");
      await writeFile(videoPath, "fixture video");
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
        }),
        context("grok", false, {
          sideEffect: "external_write",
          sideEffectPolicy: "allow_external"
        })
      );

      const raw = await grok.execute(invocation, { emit() {} }, new AbortController().signal);
      await expect(grok.normalize(raw, "grok.generate_video")).resolves.toMatchObject({
        provider: "grok",
        structured: { path: videoPath, kind: "video" }
      });
    } finally {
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
      stateBaseDir: join(temporary, "state"),
      artifactBaseDir: join(temporary, "artifacts")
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
      // Default product surface hides advanced facades.
      expect(listed.tools.map(tool => tool.name)).not.toContain("claude_structured_request");
      expect(listed.tools.map(tool => tool.name)).not.toContain("codex_review");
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
    const config = normalizeGatewayConfig({
      version: 1,
      executionMode: "strict",
      // Full surface so this callthrough fixture can exercise advanced facades.
      tools: { surface: "full" },
      stateBaseDir: join(temporary, "state"),
      artifactBaseDir: join(temporary, "artifacts")
    });
    let snapshot: DiscoverySnapshot | undefined;
    const processExecutor = vi.fn(async (command: { executable: string; argv: readonly string[] }) => {
      if (command.executable === "claude") {
        const structured = command.argv.includes("--json-schema");
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true,
          stdout: [
            JSON.stringify({ type: "system", subtype: "init", model: "claude-fixture", session_id: "claude-session-1" }),
            JSON.stringify({
              type: "result", subtype: "success", is_error: false, result: "ok",
              session_id: "claude-session-1",
              ...(structured ? { structured_output: { answer: "fixture" } } : {})
            })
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
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
            })
          ].join("\n")
        };
      }
      if (command.executable === "grok") {
        return {
          exitCode: 0, signal: null, stderr: "", timedOut: false, cancelled: false,
          outputOverflow: false, terminationConfirmed: true,
          stdout: JSON.stringify({
            type: "result", text: "ok", sessionId: "grok-session-1", actualModel: "grok-fixture"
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
      async execute(input) {
        const fork = input.session.action === "fork";
        const structured = fork
          ? { thread: { id: "codex-forked-thread-1" }, model: input.requestedModel ?? "gpt-5.4" }
          : input.structuredSchema === undefined ? undefined : { answer: "fixture" };
        return {
          ...(fork ? {} : { text: structured === undefined ? "ok" : JSON.stringify(structured) }),
          ...(structured === undefined ? {} : { structured }),
          actualModel: input.requestedModel ?? "gpt-5.4",
          nativeSessionId: input.session.action === "fresh"
            ? "codex-thread-1"
            : fork ? "codex-forked-thread-1" : input.session.verifiedNativeThreadId!,
          events: [],
          warnings: []
        };
      }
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
    try {
      await runtime.startup();
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);

      const registry = CapabilityRegistry.catalog(snapshot, config);
      const registered = new Set(registry.registeredOperations());
      const stableExecutable = registry.list()
        .filter(descriptor => descriptor.maturity === "stable" && descriptor.disposition === "exposed")
        .filter(descriptor => isExecutableOperation(descriptor.operationId))
        .map(descriptor => descriptor.operationId);
      // Includes resume/media ops promoted onto the durable executable set.
      expect(stableExecutable.length).toBeGreaterThanOrEqual(8);
      expect(registry.get("grok.request")).toMatchObject({ sideEffect: "external_write" });
      // Core request ops must be product-callthrough on assembled drivers.
      for (const operationId of [
        "claude.request", "codex.request", "grok.request", "agy.request"
      ]) {
        const descriptor = registry.get(operationId)!;
        expect(descriptor).toBeDefined();
        expect(fixtureDrivers.some(driver =>
          driver.descriptor.provider === descriptor.provider &&
          driver.descriptor.operations.some(operation =>
            operation.operationId === operationId &&
            operation.maturity === descriptor.maturity &&
            operation.disposition === descriptor.disposition
          )
        )).toBe(true);
      }

      const listed = await client.listTools();
      const listedNames = new Set(listed.tools.map(tool => tool.name));
      const activeManifest = buildActiveProviderToolManifest(
        registry,
        config,
        operationId => stableExecutable.includes(operationId) &&
          // Only ops that the fixture drivers actually expose for this callthrough.
          fixtureDrivers.some(driver =>
            driver.descriptor.operations.some(op => op.operationId === operationId)
          )
      );
      expect(listed.tools.map(tool => tool.name).sort())
        .toEqual(activeManifest.listedTools.map(tool => tool.name));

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

      const byProvider = Object.fromEntries(fixtureDrivers.map(driver => [
        driver.descriptor.provider, driver
      ])) as Record<ProviderId, ProviderDriver>;
      runtime.sessionService!.create({
        gatewaySessionId: "gateway-agy-product-session",
        provider: "agy",
        nativeConversationId: "native-agy-product-conversation",
        nativeIdentityVerified: true,
        driverId: byProvider.agy.descriptor.driverId,
        workspaceIdentity: "workspace-agy-product",
        modelPolicy: "provider_default",
        requestedModel: null,
        actualModel: null,
        effort: null,
        executionAccessProfile: {
          workspaceScope: "workspace",
          memory: "native",
          sandboxStrength: "none",
          sideEffect: "external_write"
        },
        policyRevision: "fixture-policy",
        providerFingerprint: byProvider.agy.descriptor.evidence.descriptorHash,
        contextManifestId: "fixture-context",
        sensitivity: "internal",
        origin: "known_native"
      });

      const structuredSchema = JSON.stringify({
        type: "object",
        properties: { answer: { type: "string" } },
        required: ["answer"],
        additionalProperties: false
      });
      let codexGatewaySessionId: string | undefined;
      const executed: string[] = [];
      const ajv = new Ajv({ strict: false, allErrors: true });
      // Product-callthrough smoke: core request + resume facades (not every advanced op).
      const callthroughFacades = activeManifest.stableProviderFacades.filter(facade =>
        facade.operationId.endsWith(".request") || facade.operationId.endsWith(".resume_session")
      );
      for (const facade of callthroughFacades) {
        const operationId = facade.operationId;
        const descriptor = registry.get(operationId)!;
        expect(descriptor).toMatchObject({
          provider: facade.provider,
          driverIds: facade.driverIds,
          maturity: facade.maturity,
          disposition: facade.disposition,
          sideEffect: facade.sideEffect
        });
        let input: Record<string, unknown>;
        if (operationId === "claude.structured_request") {
          input = { prompt: "fixture structured request", jsonSchema: structuredSchema };
        } else if (operationId === "codex.review") {
          input = { uncommitted: true };
        } else if (operationId === "codex.fork_session") {
          if (!codexGatewaySessionId) throw new Error("Codex request did not create a Gateway session");
          input = { prompt: "fixture fork", sessionId: codexGatewaySessionId };
        } else if (operationId === "agy.resume_session") {
          input = { prompt: "fixture resume", conversation: "gateway-agy-product-session" };
        } else {
          input = { prompt: `fixture ${operationId}` };
        }
        const continuation = operationId === "codex.fork_session" || operationId === "agy.resume_session";
        const policy: Record<string, unknown> = {
          ...(descriptor.provider === "claude" || descriptor.provider === "codex"
            ? { writableRoots: [process.cwd()] }
            : {}),
          ...(continuation ? { continuationIntent: true } : {}),
          ...(descriptor.provider === "agy"
            ? { riskAcknowledgement: "host_privileged_native_memory" }
            : {})
        };
        const listedFacade = listed.tools.find(tool => tool.name === facade.name)!;
        const supportsSemanticPolicy = Object.hasOwn(
          listedFacade.inputSchema.properties ?? {},
          "responseMode"
        );
        const facadeInput = {
          ...input,
          idempotencyKey: `product-callthrough-${operationId}`,
          ...(supportsSemanticPolicy ? { responseMode: "async" as const, policy } : {})
        };
        expect(ajv.compile(listedFacade.inputSchema)(facadeInput)).toBe(true);
        const queued = await client.callTool({
          name: facade.name,
          arguments: {
            ...facadeInput
          }
        });
        if (queued.structuredContent?.ok !== true) {
          throw new Error(`product callthrough enqueue failed for ${operationId}: ${JSON.stringify(queued.structuredContent)}`);
        }
        expect(queued.structuredContent).toMatchObject({
          ok: true,
          operation: facade.name,
          provider: descriptor.provider,
          job: { jobId: expect.any(String), state: supportsSemanticPolicy ? "queued" : "succeeded" }
        });
        expect(queued.content).toEqual([{
          type: "text",
          text: JSON.stringify(queued.structuredContent)
        }]);
        expect(listedFacade.outputSchema).toBeDefined();
        expect(ajv.compile(listedFacade.outputSchema!)(queued.structuredContent)).toBe(true);
        const jobId = (queued.structuredContent?.job as { jobId: string }).jobId;
        const queuedJob = runtime.jobRepository!.get(jobId)!;
        expect(queuedJob.state).toBe(supportsSemanticPolicy ? "queued" : "succeeded");
        expect(queuedJob.operationSpec).toMatchObject({
          operationId,
          provider: descriptor.provider,
          driverId: expect.any(String)
        });
        expect(facade.driverIds).toContain(
          (queuedJob.operationSpec as { driverId: string }).driverId
        );
        const routeDecision = runtime.jobRepository!.executionEnvelope(jobId).routeDecision as {
          executionAccessProfile: { sideEffect: string; gatewayPersistenceMode: string };
        };
        expect(routeDecision.executionAccessProfile).toMatchObject({
          sideEffect: facade.sideEffect,
          gatewayPersistenceMode: "durable"
        });
        if (supportsSemanticPolicy) {
          try {
            await runtime.jobDispatcher!.scanOnce();
          } catch (error) {
            throw new Error(`product callthrough failed for ${operationId}`, { cause: error });
          }
        }
        const storedJob = runtime.jobRepository!.get(jobId);
        if (storedJob.state !== "succeeded") {
          throw new Error(`product callthrough job failed for ${operationId}: ${JSON.stringify(storedJob.result)}`);
        }
        expect(runtime.eventRepository!.list({ jobId, limit: 100 }).events
          .filter(event => event.kind === "completed")).toHaveLength(1);
        const result = await client.callTool({ name: "job_result", arguments: { jobId } });
        expect(result.structuredContent).toMatchObject({
          ok: true,
          value: { result: { ok: true } }
        });
        if (operationId === "codex.request") codexGatewaySessionId = jobId;
        executed.push(operationId);
      }
      expect(executed.sort()).toEqual(callthroughFacades.map(facade => facade.operationId).sort());
      expect(processExecutor).toHaveBeenCalled();
      expect(executed.length).toBeGreaterThanOrEqual(4);
    } finally {
      await client.close().catch(() => undefined);
      await runtime.close();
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
