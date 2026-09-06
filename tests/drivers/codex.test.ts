import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { DiscoverySnapshot, ProviderDiscovery } from "../../src/discovery/types.js";
import { fingerprint } from "../../src/discovery/fingerprint.js";
import type { OperationSpec } from "../../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { ProtocolError } from "../../src/protocol/framing.js";
import { CodexProvider, codexOperationDescriptors } from "../../src/providers/codex.js";
import {
  CODEX_APP_SERVER_NATIVE_SURFACE_HASH,
  CODEX_BASELINE_VERSION,
  COMPAT_CODEX_APP_SERVER_0146,
  STRICT_CODEX_APP_SERVER_01425,
  computeCodexAppServerSchemaHash,
  computeCodexDescriptorHash,
  createCodexAppServerDescriptor,
  type CodexAppServerProtocolProfile,
  type CodexAppServerAcceptedEvidence
} from "../../src/providers/drivers/codex/descriptor.js";
import {
  CODEX_APP_SERVER_METHODS,
  CODEX_PUBLIC_NOTIFICATIONS,
  createCodexAppServerTurnExecutor,
  createCodexNativeControlProbe,
  type CodexAppServerTurnExecutor,
  type CodexAppServerClient
} from "../../src/providers/drivers/codex/appServer.js";
import {
  CodexDriverError,
  normalizeCodexAppServerResult,
  normalizeCodexAppServerTurnNotification
} from "../../src/providers/drivers/codex/normalize.js";
import { DriverRegistry } from "../../src/providers/drivers/registry.js";
import {
  driverFailureProcessCloseConfirmed,
  throwDriverFailureWithConfirmedProcessClose
} from "../../src/providers/drivers/types.js";

const fixturePath = (name: string): string => fileURLToPath(new URL(`../fixtures/codex/${name}`, import.meta.url));
const hash = (label: string): string => fingerprint({ fixture: label });
const OFFICIAL_APP_SERVER_SCHEMA_SHA256 = "d1845e128b48a3ad9c106144900c371a9c76e554ca00641801ab4557fe5c0fb9";
const OFFICIAL_APP_SERVER_V2_SCHEMA_SHA256 = "649c3e451a81a9adc326f42b71024592f605727afb8d608d9af39c1133d7c271";

const methods = [
  "account/read", "model/list", "thread/start", "thread/resume",
  "thread/fork", "turn/start", "turn/interrupt"
] as const;
const notifications = [
  "thread/started", "turn/started", "turn/completed", "item/agentMessage/delta", "error"
] as const;


function appEvidence(overrides: Partial<CodexAppServerAcceptedEvidence> = {}): CodexAppServerAcceptedEvidence {
  const schemaHash = computeCodexAppServerSchemaHash(
    OFFICIAL_APP_SERVER_SCHEMA_SHA256,
    OFFICIAL_APP_SERVER_V2_SCHEMA_SHA256
  );
  return {
    version: CODEX_BASELINE_VERSION,
    observedAt: "2026-07-13T00:00:00.000Z",
    platform: "darwin",
    architecture: "arm64",
    binarySha256: hash("codex-binary"),
    adapterRevision: "adapter-v1",
    adapterHash: hash("adapter"),
    platformHash: hash("platform"),
    helpHash: hash("app-help"),
    protocolHash: hash("app-protocol"),
    schemaHash,
    configHash: hash("app-config"),
    nativeSurfaceHash: CODEX_APP_SERVER_NATIVE_SURFACE_HASH,
    generatedSchemaHash: OFFICIAL_APP_SERVER_SCHEMA_SHA256,
    generatedV2SchemaHash: OFFICIAL_APP_SERVER_V2_SCHEMA_SHA256,
    methods,
    publicNotifications: notifications,
    ...overrides
  };
}

function unavailableProvider(provider: ProviderDiscovery["provider"]): ProviderDiscovery {
  return {
    provider,
    binary: "missing",
    authentication: "unknown",
    catalog: "unknown",
    requestedModel: "unknown",
    policy: "eligible",
    requestEligibility: "blocked",
    fingerprints: {},
    models: [],
    evidence: [],
    warnings: []
  };
}

function snapshot(evidence: CodexExecReviewAcceptedEvidence | CodexAppServerAcceptedEvidence): DiscoverySnapshot {
  return {
    revision: hash("snapshot"),
    observedAt: evidence.observedAt,
    providers: {
      claude: unavailableProvider("claude"),
      codex: {
        provider: "codex",
        binary: "present",
        authentication: "ready",
        catalog: "ready",
        requestedModel: "eligible",
        policy: "eligible",
        requestEligibility: "eligible",
        binaryIdentity: {
          realpath: "/fixture/codex",
          version: evidence.version,
          size: 1,
          mtimeMs: 1,
          sha256: evidence.binarySha256
        },
        fingerprints: {
          help: evidence.helpHash,
          protocol: evidence.protocolHash,
          schema: evidence.schemaHash,
          config: evidence.configHash,
          platform: evidence.platformHash,
          adapter: evidence.adapterHash
        },
        models: [
          { provider: "codex", id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true },
          { provider: "codex", id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex" }
        ],
        evidence: [],
        warnings: []
      },
      grok: unavailableProvider("grok"),
      agy: unavailableProvider("agy")
    }
  };
}

function operation(operationId = "codex.request", driverId = "codex.exec_review"): OperationSpec {
  return {
    contractVersion: "1.0",
    stateSchemaVersion: 8,
    version: 2,
    gatewayPackageVersion: "0.1.0",
    workerPackageVersion: "0.1.0",
    adapterId: "gateway.provider-cli",
    adapterRevision: "adapter-v1",
    operationId,
    provider: "codex",
    driverId,
    driverRevision: driverId === "codex.app_server" ? "codex.app_server-v1" : "codex.exec_review-v1",
    catalogRevision: "catalog-v1",
    routerRevision: "router-v1",
    routeDecisionId: "route-decision-1",
    contextManifestId: "context-manifest-1",
    policyRevision: "policy-v1",
    executionConfigRevision: "execution-config-v1",
    executionCwd: "/fixture/workspace",
    cwdIdentity: hash("cwd"),
    payloadId: "payload-1",
    argumentDigest: hash("arguments")
  };
}

function input(overrides: Partial<CodexExecInput> = {}): CodexExecInput {
  return {
    operationId: "codex.request",
    prompt: "fixture prompt",
    modelPolicy: "exact",
    requestedModel: "gpt-5.4",
    session: { action: "fresh", requireCapture: false },
    sandboxMode: "read-only",
    ...overrides
  };
}

const successfulExecutor = (stdout: string): CodexProcessExecutor => ({
  async run() {
    return { exitCode: 0, signal: null, stdout, timedOut: false, cancelled: false, outputOverflow: false };
  }
});
const modelCatalogResolver = async (): Promise<readonly string[]> => ["gpt-5.4", "gpt-5.3-codex"];
const controlExecutor = {
  async call(method: string, params: Readonly<Record<string, unknown>>) {
    if (method === "account/read") return {
          account: { type: "chatgpt", email: null, planType: "plus" },
          requiresOpenaiAuth: true
        };
    if (method === "model/list") return {
          data: [{
            id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4",
            description: "Fixture model", isDefault: true, hidden: false,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }]
          }],
          nextCursor: null
        };
    if (method === "thread/resume" || method === "thread/fork") return {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: "/fixture/workspace",
      model: "gpt-5.4",
      modelProvider: "openai",
      sandbox: { type: "readOnly", networkAccess: false },
      thread: {
        id: method === "thread/fork" ? "forked-thread" : params.threadId,
        sessionId: "fixture-session", preview: "fixture", modelProvider: "openai",
        createdAt: 1783879200, updatedAt: 1783879200, status: { type: "idle" },
        ephemeral: false, source: "appServer", cliVersion: "0.142.5",
        cwd: "/fixture/workspace", turns: []
      }
    };
    throw new Error(`unexpected control method ${method}`);
  }
};

function successfulTurnExecutor(
  overrides: Partial<Awaited<ReturnType<CodexAppServerTurnExecutor["execute"]>>> = {}
): CodexAppServerTurnExecutor {
  return {
    async execute(input) {
      const fork = input.session.action === "fork";
      const structured = fork
        ? { thread: { id: "forked-thread" }, model: input.requestedModel ?? "unknown" }
        : input.structuredSchema === undefined ? undefined : { answer: "yes" };
      return Object.freeze({
        ...(fork ? {} : { text: structured === undefined ? "done" : JSON.stringify(structured) }),
        ...(structured === undefined ? {} : { structured }),
        actualModel: input.requestedModel ?? "unknown",
        nativeSessionId: input.session.action === "fresh"
          ? "thread-1"
          : fork ? "forked-thread" : input.session.verifiedNativeThreadId!,
        events: Object.freeze([]),
        warnings: Object.freeze([]),
        ...overrides
      });
    }
  };
}

type TestCodexDriverOptions = Omit<CodexExecReviewDriverOptions, "appServerTurnExecutor"> & {
  appServerTurnExecutor?: CodexAppServerTurnExecutor;
};

function createCodexExecReviewDriver(options: TestCodexDriverOptions) {
  return createRawCodexExecReviewDriver({
    ...options,
    appServerTurnExecutor: options.appServerTurnExecutor ?? successfulTurnExecutor()
  });
}
type HandshakeClient = CodexAppServerClient & {
  notify(method: string, params?: unknown): void;
};

interface TurnLifecycleScript {
  readonly actualModel?: string;
  readonly threadId?: string;
  readonly resumedThreadId?: string;
  readonly forkedThreadId?: string;
  readonly threadStartedId?: string;
  readonly responseCwd?: string;
  readonly responseEphemeral?: boolean;
  readonly turnId?: string;
  readonly text?: string;
  readonly frames?: readonly { method: string; params?: unknown }[];
  readonly workspaceRoots?: readonly string[];
  readonly terminationConfirmed?: boolean;
  readonly emitThreadStarted?: boolean;
  readonly userAgent?: string;
  readonly turnStartError?: unknown;
  readonly postTerminalFrame?: { readonly method: string; readonly params?: unknown };
  readonly drainClose?: boolean;
  readonly closeDelayMs?: number;
}

function turnLifecycleClient(
  script: TurnLifecycleScript,
  calls: Array<{ method: string; params: unknown }>,
  close: ReturnType<typeof vi.fn>,
  profile: CodexAppServerProtocolProfile
): HandshakeClient {
  let handler: ((notification: { method: string; params?: unknown }) => void | Promise<void>) | undefined;
  const threadId = script.threadId ?? "thread-1";
  const turnId = script.turnId ?? "turn-1";
  const actualModel = script.actualModel ?? "gpt-5.4";
  const thread = (ephemeral: boolean, sandbox: unknown) => ({
    id: threadId, sessionId: "fixture-session", preview: "", modelProvider: "openai",
    createdAt: 1783879200, updatedAt: 1783879200, status: { type: "idle" },
    ephemeral, source: "appServer", cliVersion: "0.146.0", cwd: "/fixture/workspace", turns: [],
    sandbox
  });
  const emit = (frame: { method: string; params?: unknown }) => { void handler?.(frame); };
  return {
    async initialize() {
      const profileVersion = profile.version.cli.value.slice("codex-cli ".length);
      return {
        userAgent: script.userAgent ?? (profile.version.cli.match === "prefix"
          ? `agent-cli-gateway/${profileVersion}0 (Mac OS fixture; arm64) dumb (agent-cli-gateway; 1.0)`
          : `codex_app_server/${profileVersion}`),
        codexHome: "/fixture/codex-home",
        platformFamily: "unix", platformOs: "macos"
      };
    },
    notify() {},
    async request(method, params) {
      calls.push({ method, params });
      if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
        const input = params as { ephemeral?: boolean; sandbox?: string; threadId?: string };
        const sandbox = input.sandbox === "workspace-write"
          ? { type: "workspaceWrite", networkAccess: false, writableRoots: script.workspaceRoots ?? [] }
          : { type: "readOnly", networkAccess: false };
        const responseThreadId = method === "thread/resume"
          ? script.resumedThreadId ?? input.threadId!
          : method === "thread/fork" ? script.forkedThreadId ?? "forked-thread" : threadId;
        const responseCwd = script.responseCwd ?? "/fixture/workspace";
        const responseEphemeral = script.responseEphemeral ?? Boolean(input.ephemeral);
        const responseThread = {
          ...thread(responseEphemeral, sandbox),
          id: responseThreadId,
          cwd: responseCwd
        };
        if (script.emitThreadStarted !== false) {
          emit({ method: "thread/started", params: {
            thread: { ...responseThread, id: script.threadStartedId ?? responseThreadId }
          } });
        }
        if (method === "thread/fork") for (const frame of script.frames ?? []) emit(frame);
        return {
          approvalPolicy: "never", approvalsReviewer: "user", cwd: responseCwd,
          model: actualModel, modelProvider: "openai", sandbox, thread: responseThread
        };
      }
      if (method === "turn/start") {
        if (script.turnStartError !== undefined) throw script.turnStartError;
        const frames = script.frames ?? [
          { method: "turn/started", params: { threadId, turn: { id: turnId, items: [], status: "inProgress" } } },
          { method: "item/agentMessage/delta", params: { itemId: "message-1", threadId, turnId, delta: script.text ?? "done" } },
          { method: "turn/completed", params: { threadId, turn: { id: turnId, items: [], status: "completed" } } }
        ];
        for (const frame of frames) emit(frame);
        if (script.postTerminalFrame) setImmediate(() => emit(script.postTerminalFrame!));
        return { turn: { id: turnId, items: [], status: "inProgress" } };
      }
      throw new Error(`unexpected turn lifecycle method ${method}`);
    },
    onNotification(next) { handler = next; return () => { handler = undefined; }; },
    async close() {
      await close();
      if (script.closeDelayMs !== undefined) {
        await new Promise<void>(resolve => setTimeout(resolve, script.closeDelayMs));
      }
      if (script.drainClose) await new Promise<void>(resolve => setImmediate(resolve));
    },
    terminationConfirmed() { return script.terminationConfirmed ?? true; }
  };
}

function lifecycleTurnExecutor(
  script: TurnLifecycleScript = {},
  profile: CodexAppServerProtocolProfile = STRICT_CODEX_APP_SERVER_01425,
  knownSecrets: readonly string[] = []
): { executor: CodexAppServerTurnExecutor; calls: Array<{ method: string; params: unknown }>; close: ReturnType<typeof vi.fn> } {
  const calls: Array<{ method: string; params: unknown }> = [];
  const close = vi.fn(async () => {});
  const executor = createCodexAppServerTurnExecutor({
    evidence: appEvidence(),
    clientFactory: () => turnLifecycleClient(script, calls, close, profile),
    profile,
    knownSecrets
  });
  return { executor, calls, close };
}

function appTurnInput(
  overrides: Partial<Parameters<CodexAppServerTurnExecutor["execute"]>[0]> = {}
): Parameters<CodexAppServerTurnExecutor["execute"]>[0] {
  return {
    operationId: "codex.request",
    prompt: "fixture prompt",
    modelPolicy: "exact",
    requestedModel: "gpt-5.4",
    sandbox: { mode: "read_only", networkAccess: false },
    session: { action: "fresh" },
    ephemeral: true,
    ...overrides
  };
}

function appTurnContext(signal = new AbortController().signal) {
  return {
    executable: "codex", cwd: "/fixture/workspace", requestTimeoutMs: 25,
    maxOutputBytes: 1_000_000, signal
  };
}

describe("Codex exact descriptors", () => {


  it("binds app-server evidence to the exact generated 0.142.5 schema bundle, not method names", () => {
    const evidence = {
      ...appEvidence(),
      schemaHash: computeCodexAppServerSchemaHash(
        OFFICIAL_APP_SERVER_SCHEMA_SHA256,
        OFFICIAL_APP_SERVER_V2_SCHEMA_SHA256
      ),
      generatedSchemaHash: OFFICIAL_APP_SERVER_SCHEMA_SHA256,
      generatedV2SchemaHash: OFFICIAL_APP_SERVER_V2_SCHEMA_SHA256
    } as unknown as CodexAppServerAcceptedEvidence;
    expect(createCodexAppServerDescriptor(evidence).supportedBuilds[0]?.schemaHash)
      .toBe(evidence.schemaHash);
  });

});

describe("Codex exec/review", () => {







  it("normalizes redacted multiline app-server deltas while rejecting unsafe or oversized text", () => {
    const notification = (delta: string) => normalizeCodexAppServerTurnNotification(
      "item/agentMessage/delta",
      { itemId: "message-1", threadId: "thread-1", turnId: "turn-1", delta },
      "2026-07-13T01:00:00.000Z",
      ["gateway-secret"]
    );
    expect(notification("first\nsecond\r\nthird\tgateway-secret")).toMatchObject({
      kind: "message_delta",
      text: "first\nsecond\r\nthird\t[REDACTED]",
      event: { kind: "message_delta", payload: { text: "first\nsecond\r\nthird\t[REDACTED]" } }
    });
    expect(() => notification("unsafe\u000bcontrol"))
      .toThrowError(expect.objectContaining({ code: "protocol_incompatible" }));
    expect(() => notification("x".repeat(1024 * 1024 + 1)))
      .toThrowError(expect.objectContaining({ code: "protocol_incompatible" }));
  });














});

describe("Codex app-server subset", () => {
  it("exposes exactly seven request methods and the evidence-bound public notifications", () => {
    expect(CODEX_APP_SERVER_METHODS).toEqual(methods);
    expect(CODEX_PUBLIC_NOTIFICATIONS).toEqual(notifications);
    expect(codexOperationDescriptors.find(item => item.operationId === "codex.app_server_driver")?.driverIds)
      .toEqual(["codex.app_server"]);
    expect(codexOperationDescriptors.find(item => item.operationId === "codex.mcp_server")).toMatchObject({
      maturity: "gated",
      disposition: "catalog_only"
    });
  });

  it("runs one app-server lifecycle with same-thread model proof, schema, image, and web-search config", async () => {
    const schema = {
      type: "object", additionalProperties: false,
      properties: { answer: { type: "string" } }, required: ["answer"]
    };
    const lifecycle = lifecycleTurnExecutor({
      text: JSON.stringify({ answer: "yes" }),
      frames: [
        { method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "inProgress" } } },
        { method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { id: "web-1", type: "webSearch" } } },
        { method: "item/agentMessage/delta", params: { itemId: "message-1", threadId: "thread-1", turnId: "turn-1", delta: JSON.stringify({ answer: "yes" }) } },
        { method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "completed" } } }
      ]
    }, COMPAT_CODEX_APP_SERVER_0146);
    const result = await lifecycle.executor.execute(appTurnInput({
      operationId: "codex.structured_request", structuredSchema: schema, webSearch: true,
      images: [{ type: "localImage", path: "/fixture/workspace/image.png", detail: "high" }]
    }), appTurnContext());

    expect(result).toMatchObject({
      text: JSON.stringify({ answer: "yes" }), structured: { answer: "yes" },
      actualModel: "gpt-5.4"
    });
    expect(result.nativeSessionId).toBeUndefined();
    expect(lifecycle.calls.map(call => call.method)).toEqual(["thread/start", "turn/start"]);
    expect(lifecycle.calls).not.toContainEqual(expect.objectContaining({ method: "thread/resume" }));
    expect(lifecycle.calls[0]?.params).toMatchObject({
      cwd: "/fixture/workspace", approvalPolicy: "never", sandbox: "read-only", ephemeral: true,
      model: "gpt-5.4", config: { web_search: "live" }
    });
    expect(lifecycle.calls[1]?.params).toMatchObject({
      threadId: "thread-1", outputSchema: schema,
      input: expect.arrayContaining([{ type: "localImage", path: "/fixture/workspace/image.png", detail: "high" }])
    });
    expect(lifecycle.close).toHaveBeenCalledOnce();

    const durable = lifecycleTurnExecutor({}, COMPAT_CODEX_APP_SERVER_0146);
    await expect(durable.executor.execute(appTurnInput({ ephemeral: false }), appTurnContext()))
      .resolves.toMatchObject({ nativeSessionId: "thread-1" });
  });

  it("keeps multiline redacted deltas through the complete app-server turn lifecycle", async () => {
    const prompt = "first prompt line\nsecond prompt line\r\nthird prompt line\tindented";
    const lifecycle = lifecycleTurnExecutor(
      { text: "first\nsecond\r\nthird\tgateway-secret" },
      COMPAT_CODEX_APP_SERVER_0146,
      ["gateway-secret"]
    );
    await expect(lifecycle.executor.execute(appTurnInput({ prompt }), appTurnContext())).resolves.toMatchObject({
      text: "first\nsecond\r\nthird\t[REDACTED]"
    });
    expect(lifecycle.calls[1]?.params).toMatchObject({
      input: expect.arrayContaining([{ type: "text", text: prompt }])
    });
    expect(lifecycle.close).toHaveBeenCalledOnce();
  });

  it("rejects unsafe prompt controls before constructing an app-server client", async () => {
    const clientFactory = vi.fn(() => { throw new Error("invalid prompt must not construct a client"); });
    const executor = createCodexAppServerTurnExecutor({
      evidence: appEvidence(),
      clientFactory,
      profile: COMPAT_CODEX_APP_SERVER_0146
    });
    await expect(executor.execute(appTurnInput({ prompt: "unsafe\u0000prompt" }), appTurnContext()))
      .rejects.toMatchObject({ code: "protocol_incompatible" });
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("validates and wires compatibility effort only to turn/start, preserving provider rejection", async () => {
    const lifecycle = lifecycleTurnExecutor({}, COMPAT_CODEX_APP_SERVER_0146);
    await expect(lifecycle.executor.execute(appTurnInput({ effort: "high" }), appTurnContext()))
      .resolves.toMatchObject({ text: "done" });
    expect(lifecycle.calls[0]?.params).not.toHaveProperty("effort");
    expect(lifecycle.calls[1]?.params).toMatchObject({ effort: "high" });

    const invalid = lifecycleTurnExecutor({}, COMPAT_CODEX_APP_SERVER_0146);
    await expect(invalid.executor.execute(appTurnInput({ effort: "" }), appTurnContext()))
      .rejects.toMatchObject({ code: "protocol_incompatible" });
    expect(invalid.calls).toEqual([]);

    const rejected = lifecycleTurnExecutor({
      turnStartError: new CodexDriverError("provider_failure", "provider rejected requested effort")
    }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(rejected.executor.execute(appTurnInput({ effort: "high" }), appTurnContext()))
      .rejects.toMatchObject({ code: "provider_failure", message: expect.stringContaining("provider rejected requested effort") });
    expect(rejected.calls[1]?.params).toMatchObject({ effort: "high" });
  });

  it("fails closed for a post-terminal delta delivered during transport cleanup drain", async () => {
    const lifecycle = lifecycleTurnExecutor({
      drainClose: true,
      postTerminalFrame: {
        method: "item/agentMessage/delta",
        params: { itemId: "late-message", threadId: "thread-1", turnId: "turn-1", delta: "late" }
      }
    }, COMPAT_CODEX_APP_SERVER_0146);
    const failure = await lifecycle.executor.execute(appTurnInput(), appTurnContext())
      .then(() => undefined, error => error as unknown);
    expect(failure).toMatchObject({ code: "protocol_incompatible" });
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(true);
    expect(lifecycle.close).toHaveBeenCalledOnce();
  });

  it("gates strict optional features before constructing an app-server client", async () => {
    const cases = [
      appTurnInput({ structuredSchema: { type: "object", properties: {}, additionalProperties: false } }),
      appTurnInput({ images: [{ type: "localImage", path: "/fixture/workspace/image.png" }] }),
      appTurnInput({ sandbox: { mode: "workspace_write", networkAccess: false, writableRoots: ["/fixture/workspace"] } }),
      appTurnInput({ webSearch: true })
    ];
    for (const input of cases) {
      const clientFactory = vi.fn(() => { throw new Error("strict gates must run before client creation"); });
      const executor = createCodexAppServerTurnExecutor({
        evidence: appEvidence(),
        clientFactory,
        profile: STRICT_CODEX_APP_SERVER_01425
      });
      await expect(executor.execute(input, appTurnContext())).rejects.toMatchObject({ code: "capability_gated" });
      expect(clientFactory).not.toHaveBeenCalled();
    }
  });

  it.each([
    "codex_app_server/0.142.5",
    "other-client/0.153.4 (Mac OS fixture; arm64)",
    "agent-cli-gateway/not-a-semver (Mac OS fixture; arm64) dumb (agent-cli-gateway; 1.0)"
  ])("rejects compatibility user agent %s before thread/start", async userAgent => {
    const lifecycle = lifecycleTurnExecutor({ userAgent }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(lifecycle.executor.execute(appTurnInput(), appTurnContext()))
      .rejects.toMatchObject({ code: "capability_drift" });
    expect(lifecycle.calls).toEqual([]);
    expect(lifecycle.close).toHaveBeenCalledOnce();
  });

  it("accepts a newer compatibility client semver and validates the actual turn RPC", async () => {
    const lifecycle = lifecycleTurnExecutor({
      userAgent: "agent-cli-gateway/0.153.4 (Mac OS fixture; arm64) dumb (agent-cli-gateway; 1.0)"
    }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(lifecycle.executor.execute(appTurnInput({ ephemeral: false }), appTurnContext())).resolves.toMatchObject({
      text: "done",
      actualModel: "gpt-5.4",
      nativeSessionId: "thread-1"
    });
    expect(lifecycle.calls.map(call => call.method)).toEqual(["thread/start", "turn/start"]);
  });

  it("retains strict app-server release equality", async () => {
    const lifecycle = lifecycleTurnExecutor({
      userAgent: "codex_app_server/0.153.4"
    }, STRICT_CODEX_APP_SERVER_01425);
    await expect(lifecycle.executor.execute(appTurnInput(), appTurnContext()))
      .rejects.toMatchObject({ code: "capability_drift" });
    expect(lifecycle.calls).toEqual([]);
  });

  it("proves exact model and continuation identity inside the app-server executor", async () => {
    const wrongModel = lifecycleTurnExecutor({ actualModel: "gpt-5.3-codex" });
    await expect(wrongModel.executor.execute(appTurnInput(), appTurnContext()))
      .rejects.toMatchObject({ code: "model_binding_unverifiable" });
    expect(wrongModel.calls.map(call => call.method)).toEqual(["thread/start"]);

    const wrongThread = lifecycleTurnExecutor({ resumedThreadId: "different-thread" });
    await expect(wrongThread.executor.execute(appTurnInput({
      ephemeral: false,
      session: { action: "resume", verifiedNativeThreadId: "bound-thread" }
    }), appTurnContext())).rejects.toMatchObject({ code: "session_continuation_unavailable" });
    expect(wrongThread.calls.map(call => call.method)).toEqual(["thread/resume"]);
  });

  it("keeps the fork contract inside one profile-bound lifecycle", async () => {
    const forkInput = () => appTurnInput({
      operationId: "codex.fork_session",
      prompt: undefined,
      sandbox: { mode: "read_only", networkAccess: false },
      session: { action: "fork", verifiedNativeThreadId: "source-thread" },
      ephemeral: false
    });
    for (const profile of [STRICT_CODEX_APP_SERVER_01425, COMPAT_CODEX_APP_SERVER_0146] as const) {
      const success = lifecycleTurnExecutor({}, profile);
      await expect(success.executor.execute(forkInput(), appTurnContext())).resolves.toMatchObject({
        actualModel: "gpt-5.4", nativeSessionId: "forked-thread", structured: { nativeSessionId: "forked-thread" }
      });
      expect(success.calls).toEqual([{ method: "thread/fork", params: {
        threadId: "source-thread",
        model: "gpt-5.4",
        cwd: "/fixture/workspace",
        approvalPolicy: "never",
        sandbox: profile.wire.readOnly.threadSandbox,
        ephemeral: false
      } }]);

      const cases: Array<{ name: string; script: TurnLifecycleScript; code: string }> = [
        { name: "model", script: { actualModel: "gpt-5.3-codex" }, code: "model_binding_unverifiable" },
        { name: "identity", script: { threadStartedId: "wrong-fork" }, code: "protocol_incompatible" },
        { name: "cwd", script: { responseCwd: "/outside" }, code: "capability_drift" },
        { name: "ephemeral", script: { responseEphemeral: true }, code: "capability_drift" }
      ];
      for (const testCase of cases) {
        const lifecycle = lifecycleTurnExecutor(testCase.script, profile);
        const failure = await lifecycle.executor.execute(forkInput(), appTurnContext())
          .then(() => undefined, error => error as unknown);
        expect(failure, `${profile.id} ${testCase.name}`).toMatchObject({ code: testCase.code });
        expect(driverFailureProcessCloseConfirmed(failure), `${profile.id} ${testCase.name}`).toBe(true);
        expect(lifecycle.calls.map(call => call.method), `${profile.id} ${testCase.name}`).toEqual(["thread/fork"]);
      }
    }
  });

  it("ignores only an additive notification payload in compatibility mode and rejects it in strict mode", async () => {
    const additive = { method: "remoteControl/status/changed" } as { method: string; params?: unknown };
    Object.defineProperty(additive, "params", {
      enumerable: true,
      get() { throw new Error("additive payload must not be read"); }
    });
    const frames = [
      additive,
      { method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "inProgress" } } },
      { method: "item/agentMessage/delta", params: { itemId: "message-1", threadId: "thread-1", turnId: "turn-1", delta: "done" } },
      { method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "completed" } } }
    ];
    const compatible = lifecycleTurnExecutor({ frames }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(compatible.executor.execute(appTurnInput(), appTurnContext())).resolves.toMatchObject({
      text: "done",
      warnings: [{ code: "codex_app_server_additive_notification_ignored" }]
    });
    expect(compatible.close).toHaveBeenCalledOnce();

    const strict = lifecycleTurnExecutor({ frames }, STRICT_CODEX_APP_SERVER_01425);
    const failure = await strict.executor.execute(appTurnInput(), appTurnContext())
      .then(() => undefined, error => error as unknown);
    expect(failure).toMatchObject({ code: "protocol_incompatible" });
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(true);
    expect(strict.close).toHaveBeenCalledOnce();

    const forkInput = appTurnInput({
      operationId: "codex.fork_session",
      prompt: undefined,
      sandbox: { mode: "read_only", networkAccess: false },
      session: { action: "fork", verifiedNativeThreadId: "source-thread" },
      ephemeral: false
    });
    const compatibleFork = lifecycleTurnExecutor({ frames: [additive] }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(compatibleFork.executor.execute(forkInput, appTurnContext())).resolves.toMatchObject({
      nativeSessionId: "forked-thread",
      warnings: [{ code: "codex_app_server_additive_notification_ignored" }]
    });
    expect(compatibleFork.calls.map(call => call.method)).toEqual(["thread/fork"]);

    const strictFork = lifecycleTurnExecutor({ frames: [additive] }, STRICT_CODEX_APP_SERVER_01425);
    await expect(strictFork.executor.execute(forkInput, appTurnContext())).rejects.toMatchObject({
      code: "protocol_incompatible"
    });
  });

  it("accepts a completed compatibility workspace-write turn without a settings notification and validates one when emitted", async () => {
    const roots = ["/fixture/workspace", "/fixture/write-root"];
    const frames = [
      { method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "inProgress" } } },
      {
        method: "thread/settings/updated",
        params: {
          threadId: "thread-1",
          threadSettings: {
            cwd: "/fixture/workspace", approvalPolicy: "never", model: "gpt-5.4",
            sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: roots }
          }
        }
      },
      { method: "item/agentMessage/delta", params: { itemId: "message-1", threadId: "thread-1", turnId: "turn-1", delta: "done" } },
      { method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "completed" } } }
    ];

    const withoutSettings = lifecycleTurnExecutor({
      frames: frames.filter(frame => frame.method !== "thread/settings/updated"),
      workspaceRoots: roots
    }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(withoutSettings.executor.execute(appTurnInput({
      sandbox: { mode: "workspace_write", networkAccess: false, writableRoots: roots }
    }), appTurnContext())).resolves.toMatchObject({ text: "done" });
    expect(withoutSettings.calls[1]?.params).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: roots }
    });

    const lifecycle = lifecycleTurnExecutor({ frames, workspaceRoots: roots }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(lifecycle.executor.execute(appTurnInput({
      sandbox: { mode: "workspace_write", networkAccess: false, writableRoots: roots }
    }), appTurnContext())).resolves.toMatchObject({ text: "done" });
    expect(lifecycle.calls[1]?.params).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: roots }
    });

    const mismatched = lifecycleTurnExecutor({
      frames: frames.map(frame => frame.method === "thread/settings/updated"
        ? {
            ...frame,
            params: {
              ...(frame.params as Record<string, unknown>),
              threadSettings: {
                ...((frame.params as { threadSettings: Record<string, unknown> }).threadSettings),
                sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: ["/fixture/other"] }
              }
            }
          }
        : frame),
      workspaceRoots: roots
    }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(mismatched.executor.execute(appTurnInput({
      sandbox: { mode: "workspace_write", networkAccess: false, writableRoots: roots }
    }), appTurnContext())).rejects.toThrow("capability_drift");

    const lateModelMismatch = lifecycleTurnExecutor({
      frames: frames.map(frame => frame.method === "thread/settings/updated"
        ? {
            ...frame,
            params: {
              ...(frame.params as Record<string, unknown>),
              threadSettings: {
                ...((frame.params as { threadSettings: Record<string, unknown> }).threadSettings),
                model: "gpt-5.3-codex"
              }
            }
          }
        : frame),
      workspaceRoots: roots
    }, COMPAT_CODEX_APP_SERVER_0146);
    await expect(lateModelMismatch.executor.execute(appTurnInput({
      sandbox: { mode: "workspace_write", networkAccess: false, writableRoots: roots }
    }), appTurnContext())).rejects.toThrow("capability_drift");
  });

  it("fails closed on error, missing terminal, wrong identities, trailing output, output cap, and empty/invalid structured output", async () => {
    const cases: Array<{
      name: string;
      script: TurnLifecycleScript;
      input?: Parameters<CodexAppServerTurnExecutor["execute"]>[0];
      context?: ReturnType<typeof appTurnContext>;
      profile?: CodexAppServerProtocolProfile;
      code: string;
    }> = [
      {
        name: "error notification",
        script: { frames: [{ method: "error", params: { threadId: "thread-1", turnId: "turn-1", error: { message: "native failed" }, willRetry: false } }] },
        code: "provider_failure"
      },
      { name: "missing terminal", script: { frames: [] }, context: { ...appTurnContext(), requestTimeoutMs: 5 }, code: "timeout" },
      {
        name: "wrong thread",
        script: { frames: [{ method: "turn/started", params: { threadId: "wrong-thread", turn: { id: "turn-1", items: [], status: "inProgress" } } }] },
        code: "session_continuation_unavailable"
      },
      {
        name: "trailing delta",
        script: { frames: [
          { method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "inProgress" } } },
          { method: "item/agentMessage/delta", params: { itemId: "message-1", threadId: "thread-1", turnId: "turn-1", delta: "done" } },
          { method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "completed" } } },
          { method: "item/agentMessage/delta", params: { itemId: "message-2", threadId: "thread-1", turnId: "turn-1", delta: "late" } }
        ] },
        code: "protocol_incompatible"
      },
      {
        name: "output cap",
        script: { frames: [
          { method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "inProgress" } } },
          { method: "item/agentMessage/delta", params: { itemId: "message-1", threadId: "thread-1", turnId: "turn-1", delta: "overflow" } }
        ] },
        context: { ...appTurnContext(), maxOutputBytes: 3 }, code: "output_overflow"
      },
      {
        name: "retained event cap",
        script: { frames: [
          { method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "inProgress" } } }
        ] },
        context: { ...appTurnContext(), maxOutputBytes: 1 }, code: "output_overflow"
      },
      {
        name: "empty output",
        script: { frames: [
          { method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "inProgress" } } },
          { method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", items: [], status: "completed" } } }
        ] },
        code: "provider_failure"
      },
      {
        name: "structured schema",
        script: { text: JSON.stringify({ different: true }) },
        input: appTurnInput({
          operationId: "codex.structured_request",
          structuredSchema: { type: "object", additionalProperties: false, properties: { answer: { type: "string" } }, required: ["answer"] }
        }),
        profile: COMPAT_CODEX_APP_SERVER_0146,
        code: "structured_output_invalid"
      }
    ];
    for (const testCase of cases) {
      const lifecycle = lifecycleTurnExecutor(testCase.script, testCase.profile);
      const failure = await lifecycle.executor.execute(testCase.input ?? appTurnInput(), testCase.context ?? appTurnContext())
        .then(() => undefined, error => error as unknown);
      expect(failure, testCase.name).toMatchObject({ code: testCase.code });
      expect(driverFailureProcessCloseConfirmed(failure), testCase.name).toBe(true);
      expect(lifecycle.close, testCase.name).toHaveBeenCalledOnce();
    }
  });

  it("fails closed when cancellation or cleanup confirmation prevents a settled lifecycle", async () => {
    const controller = new AbortController();
    const cancelled = lifecycleTurnExecutor({ frames: [] });
    const pending = cancelled.executor.execute(appTurnInput(), appTurnContext(controller.signal));
    setTimeout(() => controller.abort(), 0);
    const cancelFailure = await pending.then(() => undefined, error => error as unknown);
    expect(cancelFailure).toMatchObject({ code: "cancelled" });
    expect(driverFailureProcessCloseConfirmed(cancelFailure)).toBe(true);
    expect(cancelled.close).toHaveBeenCalledOnce();

    const unconfirmed = lifecycleTurnExecutor({ terminationConfirmed: false });
    const cleanupFailure = await unconfirmed.executor.execute(appTurnInput(), appTurnContext())
      .then(() => undefined, error => error as unknown);
    expect(cleanupFailure).toMatchObject({ code: "provider_failure" });
    expect(driverFailureProcessCloseConfirmed(cleanupFailure)).toBe(false);
    expect(unconfirmed.close).toHaveBeenCalledOnce();

    const unconfirmedFork = lifecycleTurnExecutor({ terminationConfirmed: false });
    const forkFailure = await unconfirmedFork.executor.execute(appTurnInput({
      operationId: "codex.fork_session",
      prompt: undefined,
      sandbox: { mode: "read_only", networkAccess: false },
      session: { action: "fork", verifiedNativeThreadId: "source-thread" },
      ephemeral: false
    }), appTurnContext()).then(() => undefined, error => error as unknown);
    expect(forkFailure).toMatchObject({ code: "provider_failure" });
    expect(driverFailureProcessCloseConfirmed(forkFailure)).toBe(false);
    expect(unconfirmedFork.close).toHaveBeenCalledOnce();
  });

  it("does not clip a valid transport close at the JSON-RPC shutdown budget", async () => {
    vi.useFakeTimers();
    try {
      const lifecycle = lifecycleTurnExecutor({ closeDelayMs: 2_100 });
      const pending = lifecycle.executor.execute(appTurnInput(), appTurnContext());
      await vi.advanceTimersByTimeAsync(2_100);
      await expect(pending).resolves.toMatchObject({ text: "done" });
      expect(lifecycle.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses one deadline across initialize, thread, turn, and terminal phases", async () => {
    let monotonic = 0;
    const calls: string[] = [];
    const close = vi.fn(async () => {});
    const client: CodexAppServerClient = {
      async initialize() {
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos"
        };
      },
      notify() {},
      async request(method) {
        calls.push(method);
        if (method !== "thread/start") throw new Error("turn/start must not receive a fresh phase timeout");
        monotonic = 11;
        return {
          approvalPolicy: "never", approvalsReviewer: "user", cwd: "/fixture/workspace",
          model: "gpt-5.4", modelProvider: "openai",
          sandbox: { type: "readOnly", networkAccess: false },
          thread: {
            id: "thread-1", sessionId: "fixture-session", preview: "", modelProvider: "openai",
            createdAt: 1783879200, updatedAt: 1783879200, status: { type: "idle" },
            ephemeral: false, source: "appServer", cliVersion: "0.142.5", cwd: "/fixture/workspace", turns: []
          }
        };
      },
      onNotification() { return () => {}; },
      close,
      terminationConfirmed() { return true; }
    };
    const executor = createCodexAppServerTurnExecutor({
      evidence: appEvidence(),
      clientFactory: () => client,
      profile: STRICT_CODEX_APP_SERVER_01425,
      monotonicNow: () => monotonic
    });
    await expect(executor.execute(appTurnInput({ ephemeral: false }), {
      ...appTurnContext(), requestTimeoutMs: 10
    })).rejects.toMatchObject({ code: "timeout" });
    expect(calls).toEqual(["thread/start"]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not reset the operation deadline before a fork request", async () => {
    let monotonic = 0;
    const calls: string[] = [];
    const close = vi.fn(async () => {});
    const client: CodexAppServerClient = {
      async initialize() {
        monotonic = 11;
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos"
        };
      },
      notify() {},
      async request(method) { calls.push(method); throw new Error("fork must not receive a fresh phase deadline"); },
      onNotification() { return () => {}; },
      close,
      terminationConfirmed() { return true; }
    };
    const executor = createCodexAppServerTurnExecutor({
      evidence: appEvidence(),
      clientFactory: () => client,
      profile: STRICT_CODEX_APP_SERVER_01425,
      monotonicNow: () => monotonic
    });
    await expect(executor.execute(appTurnInput({
      operationId: "codex.fork_session",
      prompt: undefined,
      sandbox: { mode: "read_only", networkAccess: false },
      session: { action: "fork", verifiedNativeThreadId: "source-thread" },
      ephemeral: false
    }), { ...appTurnContext(), requestTimeoutMs: 10 })).rejects.toMatchObject({ code: "timeout" });
    expect(calls).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("backs production discovery with the shared app-server lifecycle and bounded model pagination", async () => {
    const close = vi.fn(async () => {});
    const requests: Array<{ method: string; params: unknown }> = [];
    const initializeRequests: unknown[] = [];
    const rawModel = (id: string, isDefault: boolean) => ({
      id,
      model: id,
      displayName: id.toUpperCase(),
      description: "Fixture model",
      isDefault,
      hidden: false,
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }]
    });
    const client: HandshakeClient = {
      async initialize(params) {
        initializeRequests.push(params);
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos"
        };
      },
      notify() {},
      async request(method, params) {
        requests.push({ method, params });
        if (method === "model/list") {
          const cursor = (params as { cursor?: string }).cursor;
          return cursor
            ? { data: [rawModel("gpt-5.6-sol", false)], nextCursor: null }
            : { data: [rawModel("gpt-default", true)], nextCursor: "page-2" };
        }
        throw new Error("unexpected request");
      },
      onNotification() { return () => {}; },
      close,
      terminationConfirmed() { return true; }
    };
    const probe = createCodexNativeControlProbe({
      executable: "codex",
      cwd: "/fixture/workspace",
      clientFactory: () => client,
      now: () => new Date("2026-07-22T00:00:00.000Z")
    });

    const evidence = await probe.probe("codex", "model/list");

    expect(evidence).toMatchObject({
      provider: "codex", probeId: "model/list", outcome: "success",
      metadata: {
        models: [
          { id: "gpt-default", isDefault: true },
          { id: "gpt-5.6-sol", isDefault: false }
        ]
      }
    });
    expect(requests).toEqual([
      { method: "model/list", params: { includeHidden: false, limit: 1_000 } },
      { method: "model/list", params: { includeHidden: false, limit: 1_000, cursor: "page-2" } }
    ]);
    expect(initializeRequests).toEqual([{
      clientInfo: { name: "agent-cli-gateway", version: "1.0" },
      capabilities: { experimentalApi: true }
    }]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps native discovery failures sanitized and truthful", async () => {
    const factory = vi.fn((): HandshakeClient => ({
      async initialize() { throw new Error("PRIVATE_NATIVE_FAILURE"); },
      notify() {},
      async request() { throw new Error("unreachable"); },
      onNotification() { return () => {}; },
      async close() {},
      terminationConfirmed() { return true; }
    }));
    const probe = createCodexNativeControlProbe({ clientFactory: factory });

    const evidence = await probe.probe("codex", "model/list");
    const unrelated = await probe.probe("grok", "acp.initialize");

    expect(evidence).toMatchObject({ outcome: "unknown", probeId: "model/list" });
    expect(JSON.stringify(evidence)).not.toContain("PRIVATE_NATIVE_FAILURE");
    expect(unrelated).toMatchObject({ outcome: "unknown", probeId: "acp.initialize" });
    expect(factory).toHaveBeenCalledOnce();
  });






  it("projects account/model discovery and ignores additive result fields", async () => {
    const modelList = JSON.parse(await readFile(fixturePath("model-list.json"), "utf8")) as unknown;
    expect(normalizeCodexAppServerResult("account/read", {
      account: { type: "chatgpt", email: "private@example.test", planType: "plus" },
      requiresOpenaiAuth: true
    }))
      .toEqual({ authentication: "ready", accountMode: "chatgpt" });
    expect(() => normalizeCodexAppServerResult("account/read", {
      account: { type: "chatgpt", email: null, planType: "plus" }
    })).toThrow("protocol_incompatible");
    expect(normalizeCodexAppServerResult("model/list", modelList)).toEqual({
      models: [
        { provider: "codex", id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true },
        { provider: "codex", id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", isDefault: false }
      ],
      nextCursor: null
    });
    expect(normalizeCodexAppServerResult("model/list", { ...modelList as object, futureMetadata: true }))
      .toEqual({
        models: [
          { provider: "codex", id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true },
          { provider: "codex", id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", isDefault: false }
        ],
        nextCursor: null
      });
  });

  it("projects the generated ThreadForkResponse returned by app-server thread/fork", () => {
    expect(normalizeCodexAppServerResult("thread/fork", {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: "/fixture/workspace",
      model: "gpt-5.4",
      modelProvider: "openai",
      sandbox: { type: "readOnly", networkAccess: false },
      thread: {
        id: "forked-thread",
        sessionId: "forked-session",
        preview: "fixture prompt",
        modelProvider: "openai",
        createdAt: 1783879200,
        updatedAt: 1783879200,
        status: { type: "idle" },
        ephemeral: true,
        source: "appServer",
        cliVersion: "0.142.5",
        cwd: "/fixture/workspace",
        turns: []
      }
    })).toMatchObject({ nativeSessionId: "forked-thread", actualModel: "gpt-5.4" });
  });





  it("rejects unknown notifications during strict thread/fork lifecycle", async () => {
    const lifecycle = lifecycleTurnExecutor({
      frames: [{ method: "remoteControl/status/changed", params: { ignored: true } }]
    });
    const failure = await lifecycle.executor.execute(appTurnInput({
      operationId: "codex.fork_session",
      prompt: undefined,
      sandbox: { mode: "read_only", networkAccess: false },
      session: { action: "fork", verifiedNativeThreadId: "source-thread" },
      ephemeral: false
    }), appTurnContext()).then(() => undefined, error => error as unknown);
    expect(failure).toMatchObject({ code: "protocol_incompatible" });
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(true);
  });



});

