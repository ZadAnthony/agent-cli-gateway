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
  CODEX_EXEC_REVIEW_NATIVE_SURFACE_HASH,
  CODEX_SEATBELT_BASELINE,
  computeCodexAppServerSchemaHash,
  computeCodexDescriptorHash,
  createCodexAppServerDescriptor,
  createCodexExecReviewDescriptor,
  type CodexAppServerAcceptedEvidence,
  type CodexExecReviewAcceptedEvidence
} from "../../src/providers/drivers/codex/descriptor.js";
import {
  CODEX_APP_SERVER_METHODS,
  CODEX_PUBLIC_NOTIFICATIONS,
  createCodexAppServerControlExecutor,
  createCodexAppServerDriver,
  createCodexNativeControlProbe,
  type CodexAppServerClient
} from "../../src/providers/drivers/codex/appServer.js";
import {
  buildCodexExecCommand,
  createCodexExecReviewDriver,
  type CodexExecInput,
  type CodexProcessExecutor
} from "../../src/providers/drivers/codex/exec.js";
import { buildCodexReviewCommand } from "../../src/providers/drivers/codex/review.js";
import {
  normalizeCodexAppServerResult,
  normalizeCodexExecOutput,
  normalizeCodexReviewOutput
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

function execEvidence(overrides: Partial<CodexExecReviewAcceptedEvidence> = {}): CodexExecReviewAcceptedEvidence {
  return {
    version: CODEX_BASELINE_VERSION,
    observedAt: "2026-07-13T00:00:00.000Z",
    platform: "darwin",
    architecture: "arm64",
    binarySha256: hash("codex-binary"),
    adapterRevision: "adapter-v1",
    adapterHash: hash("adapter"),
    platformHash: hash("platform"),
    helpHash: hash("help"),
    protocolHash: hash("exec-jsonl"),
    schemaHash: hash("exec-schema"),
    configHash: hash("minimal-config"),
    nativeSurfaceHash: CODEX_EXEC_REVIEW_NATIVE_SURFACE_HASH,
    nativeFallbackControl: "verified_absent",
    seatbelt: structuredClone(CODEX_SEATBELT_BASELINE),
    ephemeralPersistence: true,
    ...overrides
  };
}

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
type HandshakeClient = CodexAppServerClient & {
  notify(method: string, params?: unknown): void;
};

describe("Codex exact descriptors", () => {
  it("binds immutable exec/review and app-server descriptors to exact evidence", () => {
    const exec = createCodexExecReviewDescriptor(execEvidence());
    const app = createCodexAppServerDescriptor(appEvidence());
    expect(exec).toMatchObject({
      provider: "codex",
      driverId: "codex.exec_review",
      revision: "codex.exec_review-v1",
      driverMaturity: "stable",
      model: { nativeFallbackControl: "verified_absent", actualModelVerification: true },
      persistenceSuppression: "verified"
    });
    expect(exec.access.supports).toMatchObject({
      sandboxStrength: ["none", "provider_policy", "os_enforced"],
      writableRoots: "os_sandbox"
    });
    expect(app).toMatchObject({
      driverId: "codex.app_server",
      revision: "codex.app_server-v1",
      driverMaturity: "experimental"
    });
    expect(exec.evidence.descriptorHash).toBe(computeCodexDescriptorHash(exec));
    expect(app.evidence.descriptorHash).toBe(computeCodexDescriptorHash(app));
    expect(Object.isFrozen(exec)).toBe(true);
    expect(Object.isFrozen(app)).toBe(true);
  });

  it("rejects unsupported build, fake Seatbelt, and app-server schema drift", () => {
    expect(() => createCodexExecReviewDescriptor(execEvidence({ platform: "linux" as "darwin" })))
      .toThrow("invalid_codex_evidence");
    expect(() => createCodexExecReviewDescriptor(execEvidence({
      seatbelt: { ...structuredClone(CODEX_SEATBELT_BASELINE), sandboxExecutable: "/tmp/fake-sandbox" }
    })))
      .toThrow("Seatbelt baseline");
    expect(() => createCodexAppServerDescriptor(appEvidence({ schemaHash: hash("drift") })))
      .toThrow("schema");
  });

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

  it("requires an explainable exact Seatbelt profile/root manifest and does not infer network enforcement", () => {
    const evidence = { ...execEvidence() } as Record<string, unknown>;
    const descriptor = createCodexExecReviewDescriptor(evidence as unknown as CodexExecReviewAcceptedEvidence);
    expect(descriptor.access.supports).toMatchObject({
      sandboxStrength: ["none", "provider_policy", "os_enforced"],
      writableRoots: "os_sandbox",
      networkDenial: ["gatewayDiscoveryEgress"],
      networkEnforcement: { gatewayDiscoveryEgress: "gateway_enforced" }
    });
  });
});

describe("Codex exec/review", () => {
  it("builds an explicit exact-model command without ambient fallback", () => {
    const command = buildCodexExecCommand(input({
      addDirs: ["/fixture/readable"],
      images: ["/fixture/image.png"],
      webSearch: true
    }), {
      executable: "/fixture/codex",
      cwd: "/fixture/workspace",
      timeoutMs: 1_000,
      maxOutputBytes: 1_000_000,
      persistenceArgv: ["--ephemeral"]
    });
    expect(command.argv).toEqual([
      "exec", "--json", "--model", "gpt-5.4", "--sandbox", "read-only",
      "-C", "/fixture/workspace", "--add-dir", "/fixture/readable",
      "-i", "/fixture/image.png", "--search", "--ephemeral", "fixture prompt"
    ]);
    expect(command.argv).not.toContain("--full-auto");
  });

  it("rejects an invalid exact model before process execution", async () => {
    const executor = successfulExecutor("");
    const run = vi.spyOn(executor, "run");
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => input({ requestedModel: "invalid" }),
      modelCatalogResolver: async () => ["gpt-5.4", "gpt-5.3-codex"],
      executor
    });
    await expect(driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({ sideEffect: "read_only" }, { provider: "codex" }),
      routeDecisionId: "route-decision-1",
      workspaceIdentity: hash("cwd")
    })).rejects.toThrow("model_unavailable");
    expect(run).not.toHaveBeenCalled();
  });

  it("discovers only the exact accepted fingerprint", async () => {
    const evidence = execEvidence();
    const driver = createCodexExecReviewDriver({
      evidence,
      controlExecutor,
      inputResolver: async () => input(),
      modelCatalogResolver: async () => ["gpt-5.4"],
      executor: successfulExecutor("")
    });
    await expect(driver.discover({ snapshot: snapshot(evidence), platform: "darwin", architecture: "arm64" }))
      .resolves.toMatchObject({ supported: true, driverId: "codex.exec_review" });
    const drifted = snapshot(evidence);
    drifted.providers.codex.fingerprints.schema = hash("changed-schema");
    await expect(driver.discover({ snapshot: drifted, platform: "darwin", architecture: "arm64" }))
      .resolves.toMatchObject({ supported: false });
  });

  it("gates sensitive and restricted work before resolving input or starting a process", async () => {
    const inputResolver = vi.fn(async () => input());
    const executor = successfulExecutor("");
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(), inputResolver, executor, controlExecutor, modelCatalogResolver
    });
    for (const sensitivity of ["sensitive", "restricted"] as const) {
      await expect(driver.prepare(operation(), {
        policy: normalizeExecutionPolicy({ sensitivity }, { provider: "codex" })
      })).rejects.toThrow("capability_gated");
    }
    expect(inputResolver).not.toHaveBeenCalled();
    expect(vi.spyOn(executor, "run")).not.toHaveBeenCalled();
  });

  it("uses the exact app-server control path for auth/model catalog without spawning exec", async () => {
    const executor = successfulExecutor("");
    const processRun = vi.spyOn(executor, "run");
    const control = { call: vi.fn(controlExecutor.call) };
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      inputResolver: async spec => spec.operationId === "codex.auth_status"
        ? { operationId: "codex.auth_status", method: "account/read", params: {} }
        : { operationId: "codex.model_catalog", method: "model/list", params: {} },
      controlExecutor: control,
      modelCatalogResolver,
      executor
    });
    for (const operationId of ["codex.auth_status", "codex.model_catalog"] as const) {
      const prepared = await driver.prepare(operation(operationId), {
        policy: normalizeExecutionPolicy({}, { provider: "codex" })
      });
      const result = await driver.normalize(
        await driver.execute(prepared, { emit() {} }, new AbortController().signal),
        operationId
      );
      expect(result.structured).toBeDefined();
    }
    expect(control.call).toHaveBeenCalledTimes(2);
    expect(processRun).not.toHaveBeenCalled();
  });

  it("normalizes the real exec JSONL shape and reads structured output from agent-message text", async () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: { answer: { type: "string" } },
      required: ["answer"]
    };
    const output = normalizeCodexExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item-1", type: "agent_message", text: JSON.stringify({ answer: "yes" }) }
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 }
      })
    ].join("\n"), { operationId: "codex.structured_request", structuredSchema: schema });
    expect(output).toMatchObject({ nativeSessionId: "thread-1" });
    expect(output.actualModel).toBeUndefined();
    expect(output.structured).toEqual({ answer: "yes" });
    expect(JSON.stringify(output)).not.toContain("private");
  });

  it("ignores additive fields on known exec items while projecting validated fields", () => {
    const output = normalizeCodexExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "command-1", type: "command_execution", command: "true", aggregated_output: "",
          exit_code: 0, status: "completed", future_private_field: true
        }
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
      })
    ].join("\n"), { operationId: "codex.request" });
    expect(output).toMatchObject({
      nativeSessionId: "thread-1",
      events: expect.arrayContaining([
        expect.objectContaining({ kind: "tool", payload: expect.objectContaining({ toolName: "command_execution" }) })
      ])
    });
    expect(JSON.stringify(output)).not.toContain("future_private_field");
  });

  it("executes an owned invocation once without inventing a provider-reported model", async () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "item.completed", item: { id: "item-1", type: "agent_message", text: "done" } }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 }
      })
    ].join("\n");
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => input({ modelPolicy: "provider_default", requestedModel: undefined }),
      modelCatalogResolver: async () => ["gpt-5.4"],
      executor: successfulExecutor(stdout),
      now: () => new Date("2026-07-13T01:00:00.000Z")
    });
    const prepared = await driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({ sideEffect: "read_only" }, { provider: "codex" }),
      routeDecisionId: "route-decision-1",
      workspaceIdentity: hash("cwd")
    });
    const events: unknown[] = [];
    const raw = await driver.execute(prepared, { emit: event => { events.push(event); } }, new AbortController().signal);
    await expect(driver.normalize(raw, "codex.request")).resolves.toMatchObject({
      text: "done",
      actualModel: "unknown",
      nativeSessionId: "thread-1"
    });
    expect(events).toHaveLength(4);
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("single-use");
  });

  it.each([true, false])(
    "carries process-close evidence on a rejected execution only when the executor confirms it: %s",
    async terminationConfirmed => {
      const driver = createCodexExecReviewDriver({
        evidence: execEvidence(),
        controlExecutor,
        inputResolver: async () => input({ modelPolicy: "provider_default", requestedModel: undefined }),
        modelCatalogResolver,
        executor: {
          async run() {
            return {
              exitCode: null,
              signal: null,
              stdout: "",
              timedOut: true,
              cancelled: false,
              outputOverflow: false,
              terminationConfirmed
            };
          }
        }
      });
      const prepared = await driver.prepare(operation(), {
        policy: normalizeExecutionPolicy({}, { provider: "codex" })
      });
      const failure = await driver.execute(prepared, { emit() {} }, new AbortController().signal)
        .then(() => undefined, error => error as unknown);

      expect(failure).toMatchObject({ code: "timeout" });
      expect(driverFailureProcessCloseConfirmed(failure)).toBe(terminationConfirmed);
    }
  );

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false]
  ] as const)(
    "marks an exact-model rejection only when exec=%s and control=%s are both closed",
    async (execTerminationConfirmed, controlTerminationConfirmed, expectedConfirmation) => {
      const stdout = [
        JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
        })
      ].join("\n");
      const driver = createCodexExecReviewDriver({
        evidence: execEvidence(),
        controlExecutor: {
          async call() {
            const failure = new Error("control failure");
            if (controlTerminationConfirmed) throwDriverFailureWithConfirmedProcessClose(failure);
            throw failure;
          }
        },
        inputResolver: async () => input(),
        modelCatalogResolver,
        executor: {
          async run() {
            return {
              exitCode: 0,
              signal: null,
              stdout,
              timedOut: false,
              cancelled: false,
              outputOverflow: false,
              terminationConfirmed: execTerminationConfirmed
            };
          }
        }
      });
      const prepared = await driver.prepare(operation(), {
        policy: normalizeExecutionPolicy({}, { provider: "codex" })
      });
      const failure = await driver.execute(prepared, { emit() {} }, new AbortController().signal)
        .then(() => undefined, error => error as unknown);

      expect(failure).toMatchObject({ code: "model_binding_unverifiable" });
      expect(driverFailureProcessCloseConfirmed(failure)).toBe(expectedConfirmation);
    }
  );

  it("verifies exact binding from the same thread's app-server resume response", async () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
      })
    ].join("\n");
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => input(),
      modelCatalogResolver: async () => ["gpt-5.4", "gpt-5.3-codex"],
      executor: successfulExecutor(stdout)
    });
    const prepared = await driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    });
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .resolves.toMatchObject({ actualModel: "gpt-5.4", nativeSessionId: "thread-1" });
  });

  it("rejects a different model reported by the same native thread", async () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
      })
    ].join("\n");
    const mismatchControl = {
      async call(method: Parameters<typeof controlExecutor.call>[0], params: Readonly<Record<string, unknown>>) {
        const value = await controlExecutor.call(method, params);
        return method === "thread/resume" ? { ...value, model: "gpt-5.3-codex" } : value;
      }
    };
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(), controlExecutor: mismatchControl,
      inputResolver: async () => input(), modelCatalogResolver,
      executor: successfulExecutor(stdout)
    });
    const prepared = await driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    });
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("model_binding_unverifiable");
  });

  it("fails exact plus ephemeral before spawn because the native thread cannot be resumed for proof", async () => {
    const processRun = vi.fn<CodexProcessExecutor["run"]>();
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(), controlExecutor,
      inputResolver: async () => input(), modelCatalogResolver,
      executor: { run: processRun }
    });
    await expect(driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "codex" })
    })).rejects.toThrow("model_binding_unverifiable");
    expect(processRun).not.toHaveBeenCalled();
  });

  it("binds capture/resume identities and rejects a changed resumed thread", async () => {
    const captureStdout = [
      JSON.stringify({ type: "thread.started", thread_id: "created-thread" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
      })
    ].join("\n");
    const capture = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => input({
        operationId: "codex.capture_session",
        modelPolicy: "provider_default",
        requestedModel: undefined,
        session: { action: "fresh", requireCapture: true }
      }),
      modelCatalogResolver: async () => ["gpt-5.4"],
      executor: successfulExecutor(captureStdout)
    });
    const capturePrepared = await capture.prepare(operation("codex.capture_session"), {
      policy: normalizeExecutionPolicy({ memory: "session_only" }, { provider: "codex" })
    });
    await expect(capture.normalize(
      await capture.execute(capturePrepared, { emit() {} }, new AbortController().signal),
      "codex.capture_session"
    )).resolves.toMatchObject({ nativeSessionId: "created-thread" });

    const resume = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => input({
        operationId: "codex.resume_session",
        modelPolicy: "provider_default",
        requestedModel: undefined,
        session: { action: "resume", verifiedNativeThreadId: "bound-thread" }
      }),
      sessionBindingResolver: async () => ({ action: "resume", verifiedNativeThreadId: "bound-thread" }),
      modelCatalogResolver: async () => ["gpt-5.4"],
      executor: successfulExecutor([
        JSON.stringify({ type: "thread.started", thread_id: "changed-thread" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
        })
      ].join("\n"))
    });
    const resumePrepared = await resume.prepare(operation("codex.resume_session"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true, memory: "session_only" }, { provider: "codex" })
    });
    await expect(resume.execute(resumePrepared, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("different thread");
  });

  it("emits --ephemeral only for exact operation evidence and preserves conservative warnings", async () => {
    const requestDriver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => input({ modelPolicy: "provider_default", requestedModel: undefined }),
      modelCatalogResolver: async () => ["gpt-5.4"],
      executor: successfulExecutor("")
    });
    const requestPrepared = await requestDriver.prepare(operation(), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "codex" })
    });
    expect(requestPrepared.command.argv).toContain("--ephemeral");

    const workspaceDriver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => input({ operationId: "codex.workspace" }),
      modelCatalogResolver: async () => ["gpt-5.4"],
      executor: successfulExecutor("")
    });
    await expect(workspaceDriver.prepare(operation("codex.workspace"), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "codex" })
    })).rejects.toThrow("provider_persistence_unavailable");
    const warningPrepared = await workspaceDriver.prepare(operation("codex.workspace"), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "suppress_if_supported" }, { provider: "codex" })
    });
    expect(warningPrepared.command.argv).not.toContain("--ephemeral");
  });

  it("binds Seatbelt, extra roots, images, and output schema to policy-owned paths", async () => {
    const schema = {
      type: "object", additionalProperties: false,
      properties: { answer: { type: "string" } }, required: ["answer"]
    };
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => input({
        operationId: "codex.structured_request",
        structuredSchema: schema,
        structuredSchemaPath: "/fixture/readable/schema.json",
        addDirs: ["/fixture/readable"],
        images: ["/fixture/readable/image.png"]
      }),
      accessBindingResolver: async () => ({
        readableExtraRoots: ["/fixture/readable"],
        imagePaths: ["/fixture/readable/image.png"],
        outputSchemaPaths: ["/fixture/readable/schema.json"]
      }),
      modelCatalogResolver: async () => ["gpt-5.4"],
      executor: successfulExecutor("")
    });
    const prepared = await driver.prepare(operation("codex.structured_request"), {
      policy: normalizeExecutionPolicy({ workspaceScope: "workspace_plus", requiredSandboxStrength: "os_enforced" }, { provider: "codex" })
    });
    expect(prepared.command.argv).toEqual(expect.arrayContaining([
      "--sandbox", "read-only", "--add-dir", "/fixture/readable",
      "-i", "/fixture/readable/image.png", "--output-schema", "/fixture/readable/schema.json"
    ]));
  });

  it("builds review through codex exec and consumes the ordinary exec event stream", async () => {
    expect(buildCodexReviewCommand({
      operationId: "codex.review", target: { kind: "base", ref: "main" }
    }, { executable: "codex", cwd: "/fixture/workspace", timeoutMs: 1_000, maxOutputBytes: 100_000 }).argv)
      .toEqual(["exec", "--json", "review", "--base", "main"]);
    expect(buildCodexReviewCommand({
      operationId: "codex.review", target: { kind: "commit", sha: "abc123" }, title: "Review"
    }, { executable: "codex", cwd: "/fixture/workspace", timeoutMs: 1_000, maxOutputBytes: 100_000 }).argv)
      .toEqual(["exec", "--json", "review", "--commit", "abc123", "--title", "Review"]);
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor,
      inputResolver: async () => ({ operationId: "codex.review", target: { kind: "uncommitted" } }),
      modelCatalogResolver,
      executor: successfulExecutor([
        JSON.stringify({ type: "thread.started", thread_id: "review-thread" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "item.completed",
          item: { id: "review-message", type: "agent_message", text: "No findings." }
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 }
        })
      ].join("\n"))
    });
    const prepared = await driver.prepare(operation("codex.review"), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    });
    const result = await driver.normalize(
      await driver.execute(prepared, { emit() {} }, new AbortController().signal),
      "codex.review"
    );
    expect(result.text).toBe("No findings.");
  });

  it("normalizes review from the same public ThreadEvent schema as codex exec", () => {
    const output = normalizeCodexReviewOutput([
      JSON.stringify({ type: "thread.started", thread_id: "review-thread" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "review-message", type: "agent_message", text: "No findings." }
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 }
      })
    ].join("\n"), { operationId: "codex.review" });
    expect(output).toMatchObject({ text: "No findings.", nativeSessionId: "review-thread" });
  });

  it("refuses to build interactive codex fork as an exec JSONL invocation", () => {
    expect(() => buildCodexExecCommand(input({
      operationId: "codex.fork_session",
      session: { action: "fork", verifiedNativeThreadId: "thread-source" }
    }), {
      executable: "codex", cwd: "/fixture/workspace", timeoutMs: 1_000,
      maxOutputBytes: 100_000, persistenceArgv: []
    })).toThrow(/app-server|thread\/fork|unavailable/u);
  });

  it("forks a bound session only through app-server thread/fork", async () => {
    const call = vi.fn(controlExecutor.call.bind(controlExecutor));
    const processRun = vi.fn<CodexProcessExecutor["run"]>();
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor: { call },
      inputResolver: async () => ({
        operationId: "codex.fork_session", method: "thread/fork",
        params: { threadId: "source-thread" },
        modelPolicy: "exact", requestedModel: "gpt-5.4"
      }),
      sessionBindingResolver: async () => ({ action: "fork", verifiedNativeThreadId: "source-thread" }),
      modelCatalogResolver,
      executor: { run: processRun }
    });
    const prepared = await driver.prepare(operation("codex.fork_session"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true, memory: "session_only" }, { provider: "codex" })
    });
    const result = await driver.normalize(
      await driver.execute(prepared, { emit() {} }, new AbortController().signal),
      "codex.fork_session"
    );
    expect(call).toHaveBeenCalledWith("thread/fork", {
      threadId: "source-thread",
      model: "gpt-5.4",
      cwd: "/fixture/workspace",
      ephemeral: false,
      approvalPolicy: "never",
      sandbox: "readOnly"
    }, expect.any(Object));
    expect(result).toMatchObject({ nativeSessionId: "forked-thread", actualModel: "gpt-5.4" });
    expect(processRun).not.toHaveBeenCalled();
  });

  it("rejects caller fork overrides and strict suppression before app-server execution", async () => {
    const call = vi.fn(controlExecutor.call.bind(controlExecutor));
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor: { call },
      inputResolver: async () => ({
        operationId: "codex.fork_session", method: "thread/fork",
        params: { threadId: "source-thread", cwd: "/outside", ephemeral: false } as never,
        modelPolicy: "provider_default"
      }),
      sessionBindingResolver: async () => ({ action: "fork", verifiedNativeThreadId: "source-thread" }),
      modelCatalogResolver,
      executor: successfulExecutor("")
    });
    await expect(driver.prepare(operation("codex.fork_session"), {
      policy: normalizeExecutionPolicy({
        continuationIntent: true,
        memory: "session_only",
        providerLocalPersistencePolicy: "require_suppressed"
      }, { provider: "codex" })
    })).rejects.toThrow(/provider_persistence_unavailable|protocol_incompatible/u);
    expect(call).not.toHaveBeenCalled();
  });

  it("fails a policy-bound fork closed when strict provider-local suppression has no exact app-server evidence", async () => {
    const call = vi.fn(controlExecutor.call.bind(controlExecutor));
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor: { call },
      inputResolver: async () => ({
        operationId: "codex.fork_session", method: "thread/fork",
        params: { threadId: "source-thread" }, modelPolicy: "provider_default"
      }),
      sessionBindingResolver: async () => ({ action: "fork", verifiedNativeThreadId: "source-thread" }),
      modelCatalogResolver,
      executor: successfulExecutor("")
    });
    await expect(driver.prepare(operation("codex.fork_session"), {
      policy: normalizeExecutionPolicy({
        continuationIntent: true,
        memory: "session_only",
        providerLocalPersistencePolicy: "require_suppressed"
      }, { provider: "codex" })
    })).rejects.toThrow("provider_persistence_unavailable");
    expect(call).not.toHaveBeenCalled();
  });

  it("rejects a fork result whose cwd or persistence binding drifted", async () => {
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence(),
      controlExecutor: {
        async call() {
          const value = await controlExecutor.call("thread/fork", { threadId: "source-thread" });
          return {
            ...value as object,
            cwd: "/outside",
            thread: { ...(value as { thread: object }).thread, cwd: "/outside", ephemeral: true }
          };
        }
      },
      inputResolver: async () => ({
        operationId: "codex.fork_session", method: "thread/fork",
        params: { threadId: "source-thread" }, modelPolicy: "provider_default"
      }),
      sessionBindingResolver: async () => ({ action: "fork", verifiedNativeThreadId: "source-thread" }),
      modelCatalogResolver,
      executor: successfulExecutor("")
    });
    const prepared = await driver.prepare(operation("codex.fork_session"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true, memory: "session_only" }, { provider: "codex" })
    });
    const failure = await driver.execute(prepared, { emit() {} }, new AbortController().signal)
      .then(() => undefined, error => error as unknown);
    expect(failure).toMatchObject({ code: "capability_drift" });
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(true);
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

  it("backs production discovery with the shared app-server lifecycle and bounded model pagination", async () => {
    const close = vi.fn(async () => {});
    const requests: Array<{ method: string; params: unknown }> = [];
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
      async initialize() {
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

  it("gates unlisted methods without creating an app-server client", async () => {
    const factory = vi.fn<() => CodexAppServerClient>();
    const driver = createCodexAppServerDriver({
      evidence: appEvidence(),
      inputResolver: async () => ({ method: "command/exec", params: {} }),
      clientFactory: factory
    });
    await expect(driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    })).rejects.toThrow("protocol_method_gated");
    expect(factory).not.toHaveBeenCalled();
  });

  it("gates sensitive work before resolving app-server input or creating a client", async () => {
    const inputResolver = vi.fn(async () => ({ method: "model/list" as const, params: {} }));
    const factory = vi.fn<() => CodexAppServerClient>();
    const driver = createCodexAppServerDriver({ evidence: appEvidence(), inputResolver, clientFactory: factory });
    await expect(driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({ sensitivity: "sensitive" }, { provider: "codex" })
    })).rejects.toThrow("capability_gated");
    expect(inputResolver).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it("accepts the generated nullable pagination and includeHidden model/list params", async () => {
    const driver = createCodexAppServerDriver({
      evidence: appEvidence(),
      inputResolver: async () => ({
        method: "model/list",
        params: { cursor: null, includeHidden: true, limit: 0 }
      }),
      clientFactory: () => { throw new Error("prepare must not create the client"); }
    });
    await expect(driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    })).resolves.toMatchObject({ command: { argv: ["app-server"] } });
  });

  it("rejects raw app-server sandbox, approval, cwd, and config overrides before client creation", async () => {
    const factory = vi.fn<() => CodexAppServerClient>();
    const driver = createCodexAppServerDriver({
      evidence: appEvidence(),
      inputResolver: async () => ({
        method: "thread/start",
        params: {
          cwd: "/outside",
          approvalPolicy: "onRequest",
          sandbox: "dangerFullAccess",
          config: { model: "unbound" }
        }
      }),
      clientFactory: factory
    });
    await expect(driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({ memory: "session_only" }, { provider: "codex" })
    })).rejects.toThrow("policy_denied");
    expect(factory).not.toHaveBeenCalled();
  });

  it("derives raw app-server cwd, approval, sandbox, and persistence params from policy", async () => {
    const request = vi.fn(async () => ({
      approvalPolicy: "never", approvalsReviewer: "user", cwd: "/fixture/workspace",
      model: "gpt-5.4", modelProvider: "openai",
      sandbox: { type: "readOnly", networkAccess: false },
      thread: {
        id: "new-thread", sessionId: "new-session", preview: "", modelProvider: "openai",
        createdAt: 1783879200, updatedAt: 1783879200, status: { type: "idle" },
        ephemeral: false, source: "appServer", cliVersion: "0.142.5",
        cwd: "/fixture/workspace", turns: []
      }
    }));
    const client: HandshakeClient = {
      async initialize() {
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos"
        };
      },
      notify() {}, request, onNotification() { return () => {}; },
      async close() {}, terminationConfirmed() { return true; }
    };
    const driver = createCodexAppServerDriver({
      evidence: appEvidence(), inputResolver: async () => ({ method: "thread/start", params: {} }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({ memory: "session_only" }, { provider: "codex" })
    });
    await driver.execute(prepared, { emit() {} }, new AbortController().signal);
    expect(request).toHaveBeenCalledWith("thread/start", {
      cwd: "/fixture/workspace", approvalPolicy: "never", sandbox: "readOnly", ephemeral: false
    }, expect.any(Object));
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

  it("initializes, sends initialized, calls the bound method, projects notifications, and confirms cleanup", async () => {
    const fixture = (await readFile(fixturePath("app-server.jsonl"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as { kind: string; result?: unknown; method?: string; params?: unknown });
    const initialized = fixture[0]!.result;
    let handler: ((notification: { method: string; params?: unknown }) => void) | undefined;
    const lifecycle: string[] = [];
    const close = vi.fn(async () => {});
    const request = vi.fn(async (method: string) => {
      lifecycle.push(`request:${method}`);
      return JSON.parse(await readFile(fixturePath("model-list.json"), "utf8")) as unknown;
    });
    const notify = vi.fn((method: string) => { lifecycle.push(`notify:${method}`); });
    const client: HandshakeClient = {
      async initialize() { lifecycle.push("initialize"); return initialized; },
      notify,
      request,
      onNotification(next) { handler = next; return () => { handler = undefined; }; },
      close,
      async terminationConfirmed() { return true; }
    };
    const driver = createCodexAppServerDriver({
      evidence: appEvidence(),
      inputResolver: async () => ({ method: "model/list", params: {} }),
      clientFactory: () => client,
      now: () => new Date("2026-07-13T02:00:00.000Z")
    });
    const prepared = await driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    });
    const events: unknown[] = [];
    const executePromise = driver.execute(prepared, { emit: event => { events.push(event); } }, new AbortController().signal);
    await vi.waitFor(() => expect(handler).toBeTypeOf("function"));
    for (const frame of fixture.slice(1)) handler?.({ method: frame.method!, params: frame.params });
    const raw = await executePromise;
    const result = await driver.normalize(raw, "codex.app_server_driver");
    expect((result.structured as { models: Array<{ id: string }> }).models[0]).toMatchObject({ id: "gpt-5.4" });
    expect(lifecycle.slice(0, 3)).toEqual(["initialize", "notify:initialized", "request:model/list"]);
    expect(notify).toHaveBeenCalledWith("initialized");
    expect(request).toHaveBeenCalledWith("model/list", {}, expect.any(Object));
    expect(events).toHaveLength(4);
    expect(close).toHaveBeenCalledOnce();
  });

  it("backs Stable account/model discovery with the same fingerprinted client lifecycle", async () => {
    const close = vi.fn(async () => {});
    const notify = vi.fn();
    const request = vi.fn(async () => ({
      account: { type: "chatgpt", email: null, planType: "plus" },
      requiresOpenaiAuth: true
    }));
    const client: HandshakeClient = {
      async initialize() {
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos"
        };
      },
      notify,
      request,
      onNotification() { return () => {}; },
      close,
      async terminationConfirmed() { return true; }
    };
    const control = createCodexAppServerControlExecutor({
      evidence: appEvidence(), clientFactory: () => client
    });
    await expect(control.call("account/read", {}, {
      executable: "codex", cwd: "/fixture/workspace", timeoutMs: 1_000,
      signal: new AbortController().signal
    })).resolves.toEqual({
      account: { type: "chatgpt", email: null, planType: "plus" },
      requiresOpenaiAuth: true
    });
    expect(notify).toHaveBeenCalledWith("initialized");
    expect(request).toHaveBeenCalledWith("account/read", {}, expect.any(Object));
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "marks a control request rejection only after cleanup confirms termination: %s",
    async terminationConfirmed => {
      const client: HandshakeClient = {
        async initialize() {
          return {
            userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
            platformFamily: "unix", platformOs: "macos"
          };
        },
        notify() {},
        async request() { throw new Error("PRIVATE_CONTROL_FAILURE"); },
        onNotification() { return () => {}; },
        async close() {},
        terminationConfirmed() { return terminationConfirmed; }
      };
      const control = createCodexAppServerControlExecutor({
        evidence: appEvidence(), clientFactory: () => client
      });
      const failure = await control.call("account/read", {}, {
        executable: "codex", cwd: "/fixture/workspace", timeoutMs: 1_000,
        signal: new AbortController().signal
      }).then(() => undefined, error => error as unknown);

      expect(failure).toMatchObject({ code: "protocol_incompatible" });
      expect(driverFailureProcessCloseConfirmed(failure)).toBe(terminationConfirmed);
    }
  );

  it.each(["cancelled", "timeout", "output_overflow", "provider_failure"] as const)(
    "preserves the sanitized %s code from a confirmed-close control request",
    async code => {
      const client: HandshakeClient = {
        async initialize() {
          return {
            userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
            platformFamily: "unix", platformOs: "macos"
          };
        },
        notify() {},
        async request() { throw new ProtocolError(code, "PRIVATE_PROTOCOL_FAILURE"); },
        onNotification() { return () => {}; },
        async close() {},
        terminationConfirmed() { return true; }
      };
      const control = createCodexAppServerControlExecutor({
        evidence: appEvidence(), clientFactory: () => client
      });
      const failure = await control.call("account/read", {}, {
        executable: "codex", cwd: "/fixture/workspace", timeoutMs: 1_000,
        signal: new AbortController().signal
      }).then(() => undefined, error => error as unknown);

      expect(failure).toMatchObject({ code });
      expect((failure as Error).message).not.toContain("PRIVATE_PROTOCOL_FAILURE");
      expect(driverFailureProcessCloseConfirmed(failure)).toBe(true);
    }
  );

  it("accepts and validates the expected thread/started notification during Stable thread/fork control", async () => {
    let handler: ((notification: { method: string; params?: unknown }) => void) | undefined;
    const thread = {
      id: "forked-thread", sessionId: "forked-session", preview: "fixture",
      modelProvider: "openai", createdAt: 1783879200, updatedAt: 1783879200,
      status: { type: "idle" }, ephemeral: false, source: "appServer",
      cliVersion: "0.142.5", cwd: "/fixture/workspace", turns: []
    };
    const client: HandshakeClient = {
      async initialize() {
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos"
        };
      },
      notify() {},
      async request() {
        for (const method of [
          "remoteControl/status/changed",
          "warning",
          "mcpServer/startupStatus/updated",
          "thread/status/changed"
        ]) handler?.({ method, params: { ignored: true } });
        handler?.({ method: "thread/started", params: { thread } });
        return {
          approvalPolicy: "never", approvalsReviewer: "user", cwd: "/fixture/workspace",
          model: "gpt-5.4", modelProvider: "openai",
          sandbox: { type: "readOnly", networkAccess: false }, thread
        };
      },
      onNotification(next) { handler = next; return () => { handler = undefined; }; },
      async close() {},
      terminationConfirmed() { return true; }
    };
    const control = createCodexAppServerControlExecutor({ evidence: appEvidence(), clientFactory: () => client });
    await expect(control.call("thread/fork", { threadId: "source-thread" }, {
      executable: "codex", cwd: "/fixture/workspace", timeoutMs: 1_000,
      signal: new AbortController().signal
    })).resolves.toMatchObject({ model: "gpt-5.4", thread: { id: "forked-thread" } });
  });

  it("fails closed for unknown notifications and unconfirmed process termination", async () => {
    let handler: ((notification: { method: string; params?: unknown }) => void) | undefined;
    let release!: () => void;
    const requestWait = new Promise<unknown>(resolve => { release = () => resolve({ data: [], nextCursor: null }); });
    const client: HandshakeClient = {
      async initialize() {
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos"
        };
      },
      notify() {},
      async request() { return await requestWait; },
      onNotification(next) { handler = next; return () => {}; },
      async close() {},
      async terminationConfirmed() { return false; }
    };
    const driver = createCodexAppServerDriver({
      evidence: appEvidence(), inputResolver: async () => ({ method: "model/list", params: {} }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    });
    const running = driver.execute(prepared, { emit() {} }, new AbortController().signal);
    await vi.waitFor(() => expect(handler).toBeTypeOf("function"));
    handler?.({ method: "raw/unknown", params: { secret: true } });
    release();
    const failure = await running.then(() => undefined, error => error as unknown);
    expect(failure).toMatchObject({
      code: "protocol_incompatible",
      details: { cleanupFailureCode: "provider_failure" }
    });
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(false);
  });

  it("ignores additive initialize fields and continues through the bound method", async () => {
    const calls: string[] = [];
    const client: HandshakeClient = {
      async initialize() {
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos", unexpected: true
        };
      },
      notify() {},
      async request(method) {
        calls.push(method);
        return JSON.parse(await readFile(fixturePath("model-list.json"), "utf8")) as unknown;
      },
      onNotification() { return () => {}; },
      async close() {},
      async terminationConfirmed() { return true; }
    };
    const driver = createCodexAppServerDriver({
      evidence: appEvidence(),
      inputResolver: async () => ({ method: "model/list", params: {} }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    });
    const raw = await driver.execute(prepared, { emit() {} }, new AbortController().signal);
    await expect(driver.normalize(raw, "codex.app_server_driver")).resolves.toMatchObject({
      structured: { models: expect.any(Array) }
    });
    expect(calls).toEqual(["model/list"]);
  });

  it("preserves a sanitized protocol failure code from direct app-server execution", async () => {
    const client: HandshakeClient = {
      async initialize() {
        return {
          userAgent: "codex_app_server/0.142.5", codexHome: "/fixture/codex-home",
          platformFamily: "unix", platformOs: "macos"
        };
      },
      notify() {},
      async request() { throw new ProtocolError("timeout", "PRIVATE_DIRECT_FAILURE"); },
      onNotification() { return () => {}; },
      async close() {},
      terminationConfirmed() { return true; }
    };
    const driver = createCodexAppServerDriver({
      evidence: appEvidence(), inputResolver: async () => ({ method: "model/list", params: {} }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("codex.app_server_driver", "codex.app_server"), {
      policy: normalizeExecutionPolicy({}, { provider: "codex" })
    });
    const failure = await driver.execute(prepared, { emit() {} }, new AbortController().signal)
      .then(() => undefined, error => error as unknown);

    expect(failure).toMatchObject({ code: "timeout" });
    expect((failure as Error).message).not.toContain("PRIVATE_DIRECT_FAILURE");
    expect(driverFailureProcessCloseConfirmed(failure)).toBe(true);
  });
});

describe("Codex v0 compatibility", () => {
  it("keeps v1 drivers inactive by default and removes the stale debug-model discovery path from v1", () => {
    const provider = new CodexProvider();
    expect(provider.v1Drivers).toBeUndefined();
    expect(provider.prepareRequest({ prompt: "hello" }).argv).toEqual([
      "exec", "--sandbox", "read-only", "hello"
    ]);
  });

  it("registers only explicitly injected v1 drivers and validates them in the registry", () => {
    const provider = new CodexProvider({
      v1: {
        execReview: {
          evidence: execEvidence(),
          controlExecutor,
          inputResolver: async () => input(),
          modelCatalogResolver: async () => ["gpt-5.4"],
          executor: successfulExecutor("")
        },
        appServer: {
          evidence: appEvidence(),
          inputResolver: async () => ({ method: "model/list", params: {} }),
          clientFactory: () => { throw new Error("not executed"); }
        }
      }
    });
    expect(provider.v1Drivers?.map(driver => driver.descriptor.driverId)).toEqual([
      "codex.exec_review", "codex.app_server"
    ]);
    expect(() => new DriverRegistry(provider.v1Drivers)).not.toThrow();
  });
});
