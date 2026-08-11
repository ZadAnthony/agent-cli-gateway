import { readFile } from "node:fs/promises";

import { describe, expect, it, vi } from "vitest";

import { CONTRACT_VERSION } from "../../src/contracts/index.js";
import { fingerprint } from "../../src/discovery/fingerprint.js";
import {
  GATEWAY_PACKAGE_VERSION,
  OPERATION_SPEC_VERSION,
  PROVIDER_ADAPTER_ID,
  PROVIDER_ADAPTER_REVISION,
  WORKER_PACKAGE_VERSION
} from "../../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { parseConcatenatedJsonValues } from "../../src/protocol/jsonValues.js";
import { CURRENT_SCHEMA_VERSION } from "../../src/state/schema.js";
import {
  GrokProvider,
  grokOperationDescriptors,
  preselectGrokV1DriverId
} from "../../src/providers/grok.js";
import {
  createGrokAcpDriver as createRawGrokAcpDriver,
  type CreateGrokAcpDriverOptions,
  type GrokAcpClient,
  type GrokAcpNotification
} from "../../src/providers/drivers/grok/acp.js";
import {
  createGrokAcpDescriptor,
  createGrokHeadlessDescriptor,
  computeGrokNativeToolListHash,
  GROK_ACP_METHODS,
  GROK_ACP_NATIVE_SURFACE_HASH,
  GROK_ADAPTER_REVISION,
  GROK_BASELINE_VERSION,
  GROK_HEADLESS_NATIVE_SURFACE_HASH,
  type GrokAcpAcceptedEvidence,
  type GrokHeadlessAcceptedEvidence
} from "../../src/providers/drivers/grok/descriptor.js";
import {
  createGrokHeadlessDriver as createRawGrokHeadlessDriver,
  type CreateGrokHeadlessDriverOptions,
  type GrokHeadlessInput,
  type GrokProcessResult
} from "../../src/providers/drivers/grok/headless.js";
import { DriverRegistry } from "../../src/providers/drivers/registry.js";
import {
  GROK_X_QUERY_CONTRACT_HASH,
  GROK_X_RESULT_CONTRACT_HASH,
  GROK_X_SEARCH_OPT_IN,
  GROK_X_SEARCH_SCHEMA,
  GROK_X_SOURCE_CONTRACT_HASH,
  normalizeGrokXSearch,
  prepareGrokXSearch,
  type GrokXSearchAcceptedEvidence
} from "../../src/providers/drivers/grok/xSearch.js";

const xSearchSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: { type: "string" },
    canSearchX: { type: "boolean" },
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          author: { type: "string" },
          text: { type: "string" },
          url: { type: "string" },
          timestamp: { type: "string" }
        },
        required: ["text", "url"]
      }
    },
    notes: { type: "string" }
  },
  required: ["query", "canSearchX", "results"]
} as const;

async function fixture(name: string): Promise<string> {
  return await readFile(new URL(`../fixtures/grok/${name}`, import.meta.url), "utf8");
}

const NATIVE_TOOLS = Object.freeze(["request", "stream", "structured_request", "web_search"]);
const X_NATIVE_TOOLS = Object.freeze([...NATIVE_TOOLS, "x_search"]);
const HASH = Object.freeze({
  binarySha256: "1".repeat(64),
  adapterHash: "2".repeat(64),
  platformHash: "3".repeat(64),
  helpHash: "4".repeat(64),
  protocolHash: "5".repeat(64),
  schemaHash: "6".repeat(64),
  configHash: "7".repeat(64)
});

function commonEvidence(nativeSurfaceHash: string) {
  return {
    version: GROK_BASELINE_VERSION,
    observedAt: "2026-07-09T00:00:00.000Z",
    platform: "darwin" as const,
    architecture: "arm64" as const,
    ...HASH,
    adapterRevision: GROK_ADAPTER_REVISION,
    nativeSurfaceHash
  };
}

function headlessEvidence(): GrokHeadlessAcceptedEvidence {
  return {
    ...commonEvidence(GROK_HEADLESS_NATIVE_SURFACE_HASH),
    nativeFallbackControl: "verified_absent",
    noMemory: true,
    nativeToolIds: NATIVE_TOOLS,
    nativeToolListHash: computeGrokNativeToolListHash(NATIVE_TOOLS)
  };
}

function xSearchEvidence(): GrokXSearchAcceptedEvidence {
  return Object.freeze({
    toolId: "x_search",
    method: "x_search",
    liveVerified: true,
    positiveEvidenceHash: "8".repeat(64),
    negativeEvidenceHash: "9".repeat(64),
    queryContractHash: GROK_X_QUERY_CONTRACT_HASH,
    sourceContractHash: GROK_X_SOURCE_CONTRACT_HASH,
    resultContractHash: GROK_X_RESULT_CONTRACT_HASH
  });
}

function headlessXEvidence(): GrokHeadlessAcceptedEvidence {
  return {
    ...commonEvidence(GROK_HEADLESS_NATIVE_SURFACE_HASH),
    nativeFallbackControl: "verified_absent",
    noMemory: true,
    nativeToolIds: X_NATIVE_TOOLS,
    nativeToolListHash: computeGrokNativeToolListHash(X_NATIVE_TOOLS),
    xSearch: xSearchEvidence()
  };
}

async function initializeFixture(): Promise<Record<string, unknown>> {
  return JSON.parse(await fixture("initialize.json")) as Record<string, unknown>;
}

async function acpEvidence(): Promise<GrokAcpAcceptedEvidence> {
  const initialize = await initializeFixture();
  const modelState = initialize.models as GrokAcpAcceptedEvidence["modelState"];
  return {
    ...commonEvidence(GROK_ACP_NATIVE_SURFACE_HASH),
    protocolVersion: 1,
    agentVersion: "0.2.93",
    nativeFallbackControl: "verified_absent",
    authMethodHash: fingerprint(initialize.authMethods),
    modelState,
    modelStateHash: fingerprint(modelState),
    capabilityHash: fingerprint(initialize.agentCapabilities),
    methods: GROK_ACP_METHODS
  };
}

function operation(operationId = "grok.request", driverId = "grok.headless"): OperationSpec {
  return {
    contractVersion: CONTRACT_VERSION,
    stateSchemaVersion: CURRENT_SCHEMA_VERSION,
    version: OPERATION_SPEC_VERSION,
    gatewayPackageVersion: GATEWAY_PACKAGE_VERSION,
    workerPackageVersion: WORKER_PACKAGE_VERSION,
    adapterId: PROVIDER_ADAPTER_ID,
    adapterRevision: PROVIDER_ADAPTER_REVISION,
    operationId,
    provider: "grok",
    driverId,
    driverRevision: driverId === "grok.acp" ? "grok.acp-v1" : "grok.headless-v1",
    catalogRevision: "catalog-r1",
    routerRevision: "router-r1",
    routeDecisionId: "route-1",
    contextManifestId: "context-1",
    policyRevision: "policy-r1",
    executionConfigRevision: "config-r1",
    executionCwd: "/tmp/grok-fixture-workspace",
    cwdIdentity: "cwd-1",
    payloadId: "payload-1",
    argumentDigest: "argument-1"
  };
}

function headlessInput(overrides: Partial<GrokHeadlessInput> = {}): GrokHeadlessInput {
  return {
    operationId: "grok.request",
    prompt: "fixture prompt",
    modelPolicy: "exact",
    requestedModel: "grok-4.5",
    session: { action: "fresh", requireCapture: false },
    ...overrides
  };
}

function createGrokHeadlessDriver(
  options: Omit<CreateGrokHeadlessDriverOptions, "sessionBindingResolver" | "modelBindingResolver"> &
    Partial<Pick<CreateGrokHeadlessDriverOptions, "sessionBindingResolver" | "modelBindingResolver">>
) {
  return createRawGrokHeadlessDriver({
    ...options,
    sessionBindingResolver: options.sessionBindingResolver ?? (async (spec, context) =>
      (await options.inputResolver(spec, context)).session),
    modelBindingResolver: options.modelBindingResolver ?? (async (spec, context) => {
      const input = await options.inputResolver(spec, context);
      return { modelPolicy: input.modelPolicy, ...(input.requestedModel === undefined ? {} : { requestedModel: input.requestedModel }) };
    })
  });
}

function createGrokAcpDriver(
  options: Omit<CreateGrokAcpDriverOptions, "sessionBindingResolver" | "modelBindingResolver"> &
    Partial<Pick<CreateGrokAcpDriverOptions, "sessionBindingResolver" | "modelBindingResolver">>
) {
  return createRawGrokAcpDriver({
    ...options,
    sessionBindingResolver: options.sessionBindingResolver ?? (async (spec, context) =>
      (await options.inputResolver(spec, context)).session),
    modelBindingResolver: options.modelBindingResolver ?? (async (spec, context) => {
      const input = await options.inputResolver(spec, context);
      return { modelPolicy: input.modelPolicy, ...(input.requestedModel === undefined ? {} : { requestedModel: input.requestedModel }) };
    })
  });
}

function completed(stdout: string, overrides: Partial<GrokProcessResult> = {}): GrokProcessResult {
  return { exitCode: 0, stdout, terminationConfirmed: true, ...overrides };
}

describe("Grok structural normalization RED contract", () => {
  it("parses every concatenated top-level value with the shared framer", async () => {
    const raw = await fixture("concatenated-output.json");
    const values = parseConcatenatedJsonValues(raw);
    expect(values).toHaveLength(2);

    const { normalizeGrokValues } = await import("../../src/providers/drivers/grok/normalize.js");
    const normalized = normalizeGrokValues(values, {
      operationId: "grok.x_search",
      structuredSchema: xSearchSchema,
      observedAt: "2026-07-09T00:00:00.000Z"
    });

    expect(normalized.structured).toMatchObject({ query: "from:xai Grok", canSearchX: true });
    expect(normalized.actualModel).toBe("grok-4.5");
    expect(normalized.nativeSessionId).toBe("grok-session-fixture-1");
  });

  it("drops provider-private and unknown fields at every public boundary", async () => {
    const { normalizeGrokOutput } = await import("../../src/providers/drivers/grok/normalize.js");
    const normalized = normalizeGrokOutput(await fixture("concatenated-output.json"), {
      operationId: "grok.x_search",
      structuredSchema: xSearchSchema,
      observedAt: "2026-07-09T00:00:00.000Z"
    });

    expect(JSON.stringify(normalized)).not.toMatch(/thought_canary|private_rank|GROK_PRIVATE/);
    expect(normalized.events.every(event => !JSON.stringify(event).includes("thought_canary"))).toBe(true);
    expect(() => normalizeGrokOutput('{"type":"result","text":"x","thought_canary":"private"}', {
      operationId: "grok.request"
    })).toThrow("protocol_incompatible");
  });

  it("fails invalid promised structure instead of returning success with null", async () => {
    const { normalizeGrokValues } = await import("../../src/providers/drivers/grok/normalize.js");

    expect(() => normalizeGrokValues([{ type: "result", text: "not structured" }], {
      operationId: "grok.structured_request",
      structuredSchema: {
        type: "object",
        additionalProperties: false,
        properties: { answer: { type: "string" } },
        required: ["answer"]
      }
    })).toThrow("structured_output_invalid");
  });

  it("provides exact descriptor, preselected headless, ACP, and X-search modules", async () => {
    const descriptor = await import("../../src/providers/drivers/grok/descriptor.js");
    const headless = await import("../../src/providers/drivers/grok/headless.js");
    const acp = await import("../../src/providers/drivers/grok/acp.js");
    const xSearch = await import("../../src/providers/drivers/grok/xSearch.js");

    expect(descriptor.GROK_BASELINE_VERSION).toContain("0.2.93");
    expect(headless.createGrokHeadlessDriver).toBeTypeOf("function");
    expect(acp.createGrokAcpDriver).toBeTypeOf("function");
    expect(xSearch.normalizeGrokXSearch).toBeTypeOf("function");
  });
});

describe("Grok exact descriptors and registry boundaries", () => {
  it("binds immutable dated build/help/config/platform/adapter evidence", async () => {
    const headless = createGrokHeadlessDescriptor(headlessEvidence());
    const acp = createGrokAcpDescriptor(await acpEvidence());

    expect(headless).toMatchObject({
      provider: "grok",
      driverId: "grok.headless",
      revision: "grok.headless-v1",
      model: { nativeFallbackControl: "verified_absent", actualModelVerification: true },
      persistenceSuppression: "unavailable",
      ephemeralCrashContainment: "unverified"
    });
    expect(acp).toMatchObject({
      driverId: "grok.acp",
      revision: "grok.acp-v1",
      sessions: { callerSuppliedId: true, gatewayCreated: true, nativeIdCapture: true, fork: false }
    });
    expect(Object.isFrozen(headless)).toBe(true);
    expect(Object.isFrozen(acp.supportedBuilds[0])).toBe(true);
    expect(headless.operations.some(item => /image|video|edit/u.test(item.operationId))).toBe(false);
    expect(acp.operations.some(item => item.operationId === "grok.x_search")).toBe(false);
  });

  it("rejects changed surface, fallback, tool, protocol, and model-state evidence", async () => {
    expect(() => createGrokHeadlessDescriptor({
      ...headlessEvidence(),
      nativeSurfaceHash: "8".repeat(64)
    })).toThrow("native surface hash");
    expect(() => createGrokHeadlessDescriptor({
      ...headlessEvidence(),
      nativeFallbackControl: "unknown"
    } as unknown as GrokHeadlessAcceptedEvidence)).toThrow("fallback");
    expect(() => createGrokHeadlessDescriptor({
      ...headlessEvidence(),
      nativeToolIds: [...NATIVE_TOOLS, "thought_canary"]
    })).toThrow("native tools must be unique and sorted");

    const accepted = await acpEvidence();
    expect(() => createGrokAcpDescriptor({ ...accepted, protocolVersion: 2 } as unknown as GrokAcpAcceptedEvidence))
      .toThrow("protocol");
    expect(() => createGrokAcpDescriptor({
      ...accepted,
      modelState: { ...accepted.modelState, currentModelId: "grok-drift" }
    })).toThrow("model-state");
  });

  it("requires exact experimental opt-in and keeps media absent from callable drivers", () => {
    const driver = createGrokHeadlessDriver({
      evidence: headlessXEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.x_search",
        xSearch: { query: "from:xai Grok", explicitOptIn: GROK_X_SEARCH_OPT_IN }
      }),
      executor: { async run() { return completed(""); } }
    });
    const registry = new DriverRegistry([driver]);
    const evidence = headlessXEvidence();
    const resolution = {
      provider: "grok" as const,
      driverId: "grok.headless",
      driverRevision: driver.descriptor.revision,
      descriptorHash: driver.descriptor.evidence.descriptorHash,
      operationId: "grok.x_search",
      platform: "darwin" as const,
      architecture: "arm64" as const,
      binarySha256: evidence.binarySha256,
      adapterRevision: evidence.adapterRevision,
      fingerprints: {
        help: evidence.helpHash,
        protocol: evidence.protocolHash,
        schema: evidence.schemaHash,
        config: evidence.configHash
      },
      experimentalOperationOptIns: [] as string[]
    };

    expect(() => registry.resolve(resolution)).toThrow("requires exact opt-in");
    expect(() => registry.resolve({ ...resolution, experimentalOperationOptIns: ["grok_x_search"] }))
      .toThrow("requires exact opt-in");
    expect(registry.resolve({ ...resolution, experimentalOperationOptIns: ["grok.x_search"] }).descriptor.driverId)
      .toBe("grok.headless");
    expect(driver.descriptor.operations.map(item => item.operationId)).not.toEqual(expect.arrayContaining([
      "grok.generate_image", "grok.edit_image", "grok.generate_video", "grok.edit_video"
    ]));
  });
});

describe("Grok headless driver", () => {
  it("prepares one exact preselected command without retry or fallback flags", async () => {
    const driver = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput(),
      executor: { async run() { return completed(""); } }
    });
    const prepared = await driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" }),
      routeDecisionId: "route-1",
      workspaceIdentity: "cwd-1"
    });

    expect(prepared.command).toMatchObject({
      executable: "grok",
      cwd: "/tmp/grok-fixture-workspace",
      stdin: "ignore",
      expectedOutputFormat: "streaming-json"
    });
    expect(prepared.command.argv).toEqual([
      "-p", "fixture prompt", "--output-format", "streaming-json",
      "--model", "grok-4.5", "--no-memory", "--no-subagents",
      "--permission-mode", "plan"
    ]);
    expect(prepared.command.argv).not.toContain("--continue");
    expect(JSON.stringify(prepared)).not.toMatch(/fallback|retry/iu);
  });

  it("gates sensitive and restricted work before resolver, process, persistence, or spawn hooks", async () => {
    const resolved = vi.fn(async () => headlessInput());
    const run = vi.fn(async () => completed(""));
    const driver = createGrokHeadlessDriver({ evidence: headlessEvidence(), inputResolver: resolved, executor: { run } });

    for (const sensitivity of ["sensitive", "restricted"] as const) {
      await expect(driver.prepare(operation(), {
        policy: normalizeExecutionPolicy({
          sensitivity,
          acknowledgeSensitiveStorage: true,
          acknowledgeProviderServiceRetention: true
        }, { provider: "grok" })
      })).rejects.toMatchObject({ code: "capability_gated" });
    }
    expect(resolved).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("executes only the chosen headless driver, parses every value, and binds model/session", async () => {
    const stdout = await fixture("concatenated-output.json");
    const run = vi.fn(async () => completed(stdout));
    const emitted: unknown[] = [];
    const driver = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.structured_request",
        structuredSchema: xSearchSchema
      }),
      executor: { run },
      now: () => new Date("2026-07-09T00:00:00.000Z")
    });
    const prepared = await driver.prepare(operation("grok.structured_request"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    const raw = await driver.execute(prepared, { emit(event) { emitted.push(event); } }, new AbortController().signal);
    const result = await driver.normalize(raw, "grok.structured_request");

    expect(run).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      provider: "grok", driverId: "grok.headless", operationId: "grok.structured_request",
      text: "Found one result", actualModel: "grok-4.5", nativeSessionId: "grok-session-fixture-1",
      structured: { query: "from:xai Grok", canSearchX: true }
    });
    expect(emitted).toHaveLength(2);
    expect(JSON.stringify({ raw, result, emitted })).not.toMatch(/thought_canary|private_rank|GROK_PRIVATE/iu);
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "capability_drift" });
  });

  it("fails closed for model drift, invalid structure, timeout, overflow, cancellation, and unconfirmed death", async () => {
    const cases: Array<[string, Partial<GrokProcessResult>, string]> = [
      ["timeout", { timedOut: true }, "timeout"],
      ["overflow", { outputOverflow: true }, "output_overflow"],
      ["unconfirmed", { terminationConfirmed: false }, "provider_failure"]
    ];
    for (const [, overrides, code] of cases) {
      const driver = createGrokHeadlessDriver({
        evidence: headlessEvidence(), inputResolver: async () => headlessInput(),
        executor: { async run() { return completed("", overrides); } }
      });
      const prepared = await driver.prepare(operation(), { policy: normalizeExecutionPolicy({}, { provider: "grok" }) });
      const failure = await driver.execute(prepared, { emit() {} }, new AbortController().signal)
        .then(() => undefined, error => error as unknown);
      expect(failure).toMatchObject({ code });
    }

    const cancelledRun = vi.fn(async () => completed(""));
    const cancelledDriver = createGrokHeadlessDriver({
      evidence: headlessEvidence(), inputResolver: async () => headlessInput(), executor: { run: cancelledRun }
    });
    const cancelledPrepared = await cancelledDriver.prepare(operation(), { policy: normalizeExecutionPolicy({}, { provider: "grok" }) });
    const controller = new AbortController();
    controller.abort();
    const cancelledFailure = await cancelledDriver.execute(cancelledPrepared, { emit() {} }, controller.signal)
      .then(() => undefined, error => error as unknown);
    expect(cancelledFailure).toMatchObject({ code: "cancelled" });
    expect(cancelledRun).not.toHaveBeenCalled();

    const modelDriver = createGrokHeadlessDriver({
      evidence: headlessEvidence(), inputResolver: async () => headlessInput(),
      executor: { async run() { return completed('{"type":"result","text":"x","sessionId":"s","actualModel":"grok-drift"}'); } }
    });
    const modelPrepared = await modelDriver.prepare(operation(), { policy: normalizeExecutionPolicy({}, { provider: "grok" }) });
    const modelFailure = await modelDriver.execute(modelPrepared, { emit() {} }, new AbortController().signal)
      .then(() => undefined, error => error as unknown);
    expect(modelFailure).toMatchObject({ code: "model_binding_unverifiable" });

    const structuredDriver = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.structured_request",
        structuredSchema: { type: "object", additionalProperties: false, properties: { answer: { type: "string" } }, required: ["answer"] }
      }),
      executor: { async run() { return completed('{"type":"result","text":"x","sessionId":"s","actualModel":"grok-4.5"}'); } }
    });
    const structuredPrepared = await structuredDriver.prepare(operation("grok.structured_request"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    const structuredFailure = await structuredDriver.execute(structuredPrepared, { emit() {} }, new AbortController().signal)
      .then(() => undefined, error => error as unknown);
    expect(structuredFailure).toMatchObject({ code: "structured_output_invalid" });
  });

  it("returns provider failure once and never invokes an ACP retry/fallback", async () => {
    const headlessRuns = vi.fn(async () => { throw new Error("headless failed"); });
    const acpFactory = vi.fn();
    const driver = createGrokHeadlessDriver({
      evidence: headlessEvidence(), inputResolver: async () => headlessInput(), executor: { run: headlessRuns }
    });
    const prepared = await driver.prepare(operation(), { policy: normalizeExecutionPolicy({}, { provider: "grok" }) });

    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "provider_failure" });
    expect(headlessRuns).toHaveBeenCalledTimes(1);
    expect(acpFactory).not.toHaveBeenCalled();
  });

  it("fails closed when resume or fork reports the wrong session identity", async () => {
    const resume = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.resume_session",
        session: { action: "resume", verifiedNativeSessionId: "expected-session" }
      }),
      executor: {
        async run() {
          return completed('{"type":"result","text":"x","sessionId":"wrong-session","actualModel":"grok-4.5"}');
        }
      }
    });
    const prepared = await resume.prepare(operation("grok.resume_session"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true }, { provider: "grok", continuation: true })
    });
    await expect(resume.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "session_continuation_unavailable" });

    const fork = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.fork_session",
        session: { action: "fork", verifiedNativeSessionId: "source-session" }
      }),
      executor: {
        async run() {
          return completed('{"type":"result","text":"x","sessionId":"source-session","actualModel":"grok-4.5"}');
        }
      }
    });
    const forked = await fork.prepare(operation("grok.fork_session"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true }, { provider: "grok", continuation: true })
    });
    await expect(fork.execute(forked, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "session_continuation_unavailable" });
  });
});

describe("Grok Required Experimental X search", () => {
  it("requires exact opt-in and records explicit live-verified native-tool selection", () => {
    expect(() => prepareGrokXSearch({
      query: "from:xai Grok", explicitOptIn: "grok_x_search" as "grok.x_search"
    }, xSearchEvidence())).toThrow("exact experimental operation opt-in");
    expect(prepareGrokXSearch({
      query: "from:xai Grok", limit: 5, explicitOptIn: GROK_X_SEARCH_OPT_IN
    }, xSearchEvidence()))
      .toMatchObject({
        prompt: expect.stringContaining("explicitly selected native tool"),
        evidence: { maturity: "experimental", selection: "explicit_native_tool", liveVerified: true }
      });
  });

  it("normalizes verified X sources and returns typed unavailable/not-found/malformed errors", async () => {
    const { normalizeGrokValues } = await import("../../src/providers/drivers/grok/normalize.js");
    const normalized = normalizeGrokValues(parseConcatenatedJsonValues(await fixture("x-search.json")), {
      operationId: "grok.x_search", structuredSchema: GROK_X_SEARCH_SCHEMA
    });
    const context = {
      requestedQuery: "from:xai Grok", requestedLimit: 10,
      evidence: xSearchEvidence(), observedTools: normalized.observedTools
    };
    expect(normalizeGrokXSearch(normalized.structured, context)).toMatchObject({
      query: "from:xai Grok", canSearchX: true,
      results: [{ text: "Grok update", url: "https://x.com/xai/status/1" }]
    });
    expect(() => normalizeGrokXSearch(normalized.structured, { ...context, observedTools: [] }))
      .toThrow("x_search_unavailable");
    const emptyTool = [{ ...normalized.observedTools[0]!, query: "q", resultCount: 0 }];
    expect(() => normalizeGrokXSearch({ query: "q", results: [] }, {
      requestedQuery: "q", requestedLimit: 10, evidence: xSearchEvidence(), observedTools: emptyTool
    }))
      .toThrow("x_search_not_found");
    expect(() => normalizeGrokXSearch({
      query: "q", results: [{ text: "x", url: "https://example.com/not-x" }]
    }, {
      requestedQuery: "q", requestedLimit: 10, evidence: xSearchEvidence(),
      observedTools: [{ ...normalized.observedTools[0]!, query: "q", resultCount: 1 }]
    })).toThrow("x_search_malformed");
  });

  it("uses the preselected headless path only after route-level opt-in", async () => {
    const stdout = await fixture("x-search.json");
    const driver = createGrokHeadlessDriver({
      evidence: headlessXEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.x_search",
        xSearch: { query: "from:xai Grok", limit: 5, explicitOptIn: GROK_X_SEARCH_OPT_IN }
      }),
      executor: { async run() { return completed(stdout); } }
    });
    const prepared = await driver.prepare(operation("grok.x_search"), {
      policy: normalizeExecutionPolicy({
        sideEffect: "external_write", sideEffectPolicy: "allow_external",
        network: { agentToolEgress: "require" }
      }, { provider: "grok" })
    });
    expect(prepared.command.argv).toContain("--json-schema");
    expect(prepared.command.argv).toEqual(expect.arrayContaining(["--tools", "x_search"]));
    const raw = await driver.execute(prepared, { emit() {} }, new AbortController().signal);
    await expect(driver.normalize(raw, "grok.x_search")).resolves.toMatchObject({
      structured: { canSearchX: true, results: [{ url: "https://x.com/xai/status/1" }] }
    });
  });
});

function fakeAcpClient(
  initialize: unknown,
  calls: string[],
  options: {
    initializeOverride?: unknown;
    initializeParams?: unknown[];
    terminationConfirmed?: boolean;
    structured?: unknown;
    actualModel?: string;
    sessionId?: string;
  } = {}
): GrokAcpClient {
  let handler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
  const nativeSessionId = options.sessionId ?? "grok-acp-session-1";
  return {
    async initialize(params) {
      options.initializeParams?.push(params);
      calls.push("initialize");
      return options.initializeOverride ?? initialize;
    },
    notify(method) { calls.push(`notify:${method}`); },
    async request(method) {
      calls.push(`request:${method}`);
      if (method === "session/new") return { sessionId: nativeSessionId, models: null, modes: null };
      if (method === "session/load") return { sessionId: nativeSessionId, models: null, modes: null };
      if (method === "session/prompt") {
        await handler?.({
          method: "session/update",
          params: { sessionId: nativeSessionId, update: { type: "agent_message_chunk", text: "ACP hello" } }
        });
        return {
          stopReason: "end_turn", actualModel: options.actualModel ?? "grok-4.5",
          ...(options.structured === undefined ? {} : { structuredOutput: options.structured })
        };
      }
      throw new Error(`unexpected method ${method}`);
    },
    onNotification(next) { handler = next; return () => { handler = undefined; calls.push("unsubscribe"); }; },
    async close() { calls.push("close"); },
    terminationConfirmed() { return options.terminationConfirmed ?? true; }
  };
}

describe("Grok exact-fingerprint ACP driver", () => {
  it("initializes, creates a session, prompts, normalizes events, binds model/session, and confirms close", async () => {
    const initialize = await initializeFixture();
    const calls: string[] = [];
    const initializeParams: unknown[] = [];
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.structured_request", prompt: "ACP prompt",
        modelPolicy: "exact", requestedModel: "grok-4.5",
        structuredSchema: {
          type: "object", additionalProperties: false,
          properties: { answer: { type: "string" } }, required: ["answer"]
        },
        session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => fakeAcpClient(initialize, calls, {
        structured: { answer: "ok", thought_canary: "PRIVATE" },
        initializeParams
      }),
      now: () => new Date("2026-07-09T00:00:00.000Z")
    });
    const prepared = await driver.prepare(operation("grok.structured_request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    expect(prepared.command.argv).toEqual(["agent", "stdio"]);
    const emitted: unknown[] = [];
    const raw = await driver.execute(prepared, { emit(event) { emitted.push(event); } }, new AbortController().signal);
    const result = await driver.normalize(raw, "grok.structured_request");

    expect(calls).toEqual([
      "initialize", "notify:initialized", "request:session/new", "request:session/prompt", "unsubscribe", "close"
    ]);
    expect(initializeParams).toEqual([{
      protocolVersion: 1,
      clientInfo: { name: "agent-cli-gateway", version: GATEWAY_PACKAGE_VERSION },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
    }]);
    expect(result).toMatchObject({
      driverId: "grok.acp", text: "ACP hello", structured: { answer: "ok" },
      actualModel: "grok-4.5", nativeSessionId: "grok-acp-session-1"
    });
    expect(JSON.stringify({ result, raw, emitted })).not.toMatch(/thought_canary|PRIVATE/);
    expect(emitted).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "message_delta" }),
      expect.objectContaining({ kind: "completed" })
    ]));
  });

  it("gates sensitive work before resolver or ACP client creation despite acknowledgements", async () => {
    const resolver = vi.fn(async () => ({
      operationId: "grok.request", prompt: "x", modelPolicy: "exact" as const,
      requestedModel: "grok-4.5", session: { action: "fresh" as const, requireCapture: false }
    }));
    const factory = vi.fn();
    const driver = createGrokAcpDriver({ evidence: await acpEvidence(), inputResolver: resolver, clientFactory: factory });
    await expect(driver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({
        sensitivity: "sensitive", acknowledgeSensitiveStorage: true,
        acknowledgeProviderServiceRetention: true
      }, { provider: "grok" })
    })).rejects.toMatchObject({ code: "capability_gated" });
    expect(resolver).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it("fails on initialize capability drift before session or prompt and never falls back headless", async () => {
    const initialize = await initializeFixture();
    const calls: string[] = [];
    const headless = vi.fn();
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => fakeAcpClient(initialize, calls, {
        initializeOverride: {
          ...initialize,
          agentCapabilities: { ...(initialize.agentCapabilities as object), unexpectedCapability: true }
        }
      })
    });
    const prepared = await driver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "capability_drift" });
    expect(calls).toEqual(["initialize", "unsubscribe", "close"]);
    expect(headless).not.toHaveBeenCalled();
  });

  it("fails closed when ACP termination is not confirmed", async () => {
    const initialize = await initializeFixture();
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => fakeAcpClient(initialize, [], { terminationConfirmed: false })
    });
    const prepared = await driver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "provider_failure" });
  });

  it("detects protocol/auth/model/capability initialize drift before prompt", async () => {
    const initialize = await initializeFixture();
    const variants: Array<[Record<string, unknown>, string]> = [
      [{ ...initialize, protocolVersion: 2 }, "protocol_incompatible"],
      [{ ...initialize, authMethods: [{ id: "changed", name: "Changed" }] }, "capability_drift"],
      [{ ...initialize, models: { currentModelId: "grok-drift", availableModelIds: ["grok-drift"] } }, "capability_drift"],
      [{ ...initialize, agentCapabilities: { loadSession: false } }, "capability_drift"]
    ];
    for (const [initializeOverride, code] of variants) {
      const calls: string[] = [];
      const driver = createGrokAcpDriver({
        evidence: await acpEvidence(),
        inputResolver: async () => ({
          operationId: "grok.request", prompt: "x", modelPolicy: "exact",
          requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
        }),
        clientFactory: () => fakeAcpClient(initialize, calls, { initializeOverride })
      });
      const prepared = await driver.prepare(operation("grok.request", "grok.acp"), {
        policy: normalizeExecutionPolicy({}, { provider: "grok" })
      });
      await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
        .rejects.toMatchObject({ code });
      expect(calls).toEqual(["initialize", "unsubscribe", "close"]);
    }
  });

  it("rejects ACP actual-model and loaded-session conflicts", async () => {
    const initialize = await initializeFixture();
    const modelDriver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => fakeAcpClient(initialize, [], { actualModel: "grok-drift" })
    });
    const modelPrepared = await modelDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(modelDriver.execute(modelPrepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "model_binding_unverifiable" });

    const sessionDriver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.resume_session", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "resume", verifiedNativeSessionId: "expected-session" }
      }),
      clientFactory: () => fakeAcpClient(initialize, [], { sessionId: "different-session" })
    });
    const sessionPrepared = await sessionDriver.prepare(operation("grok.resume_session", "grok.acp"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true }, { provider: "grok", continuation: true })
    });
    await expect(sessionDriver.execute(sessionPrepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "session_continuation_unavailable" });
  });

  it("sends session/cancel on abort, bounds prompt timeout, and closes the ACP process", async () => {
    const initialize = await initializeFixture();
    const calls: string[] = [];
    let handler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
    let promptStarted!: () => void;
    const started = new Promise<void>(resolve => { promptStarted = resolve; });
    const client: GrokAcpClient = {
      async initialize() { calls.push("initialize"); return initialize; },
      notify(method) { calls.push(`notify:${method}`); },
      async request(method) {
        calls.push(`request:${method}`);
        if (method === "session/new") return { sessionId: "cancel-session", models: null, modes: null };
        promptStarted();
        return await new Promise<never>(() => {});
      },
      onNotification(next) { handler = next; return () => { handler = undefined; calls.push("unsubscribe"); }; },
      async close() { calls.push("close"); },
      terminationConfirmed() { return true; }
    };
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => client,
      requestTimeoutMs: 1_000,
      cleanupTimeoutMs: 100
    });
    const prepared = await driver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    expect(prepared.command.maxOutputBytes).toBe(4 * 1024 * 1024);
    const controller = new AbortController();
    const execution = driver.execute(prepared, { emit() {} }, controller.signal);
    await started;
    controller.abort();
    await expect(execution).rejects.toMatchObject({ code: "cancelled" });
    expect(calls).toEqual(expect.arrayContaining([
      "request:session/prompt", "notify:session/cancel", "unsubscribe", "close"
    ]));
    expect(handler).toBeUndefined();

    const timeoutCalls: string[] = [];
    const timeoutClient: GrokAcpClient = {
      ...client,
      notify(method) { timeoutCalls.push(`notify:${method}`); },
      async initialize() { timeoutCalls.push("initialize"); return initialize; },
      async request(method) {
        timeoutCalls.push(`request:${method}`);
        if (method === "session/new") return { sessionId: "timeout-session", models: null, modes: null };
        return await new Promise<never>(() => {});
      },
      onNotification() { return () => { timeoutCalls.push("unsubscribe"); }; },
      async close() { timeoutCalls.push("close"); }
    };
    const timeoutDriver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => timeoutClient,
      requestTimeoutMs: 5,
      cleanupTimeoutMs: 100
    });
    const timeoutPrepared = await timeoutDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(timeoutDriver.execute(timeoutPrepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "timeout" });
    expect(timeoutCalls).toEqual(expect.arrayContaining(["unsubscribe", "close"]));
  });

  it("bounds initialized and session-cancel notifications without masking the primary error", async () => {
    const initialize = await initializeFixture();
    let initializedClosed = false;
    let initializedRequests = 0;
    const initializedClient: GrokAcpClient = {
      async initialize() { return initialize; },
      notify(method) {
        if (method === "initialized") return new Promise<void>(() => {});
      },
      async request() { initializedRequests += 1; return {}; },
      onNotification() { return () => {}; },
      async close() { initializedClosed = true; },
      terminationConfirmed() { return initializedClosed; }
    };
    const initializedDriver = createGrokAcpDriver({
      evidence: await acpEvidence(), requestTimeoutMs: 5, cleanupTimeoutMs: 10,
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact", requestedModel: "grok-4.5",
        session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => initializedClient
    });
    const initializedPrepared = await initializedDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    const initializedStarted = Date.now();
    await expect(initializedDriver.execute(initializedPrepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - initializedStarted).toBeLessThan(500);
    expect(initializedRequests).toBe(0);
    expect(initializedClosed).toBe(true);

    let cancelClosed = false;
    const cancelClient: GrokAcpClient = {
      async initialize() { return initialize; },
      notify(method) {
        if (method === "session/cancel") return new Promise<void>(() => {});
      },
      async request(method) {
        if (method === "session/new") return { sessionId: "never-cancel-session", models: null, modes: null };
        return await new Promise<never>(() => {});
      },
      onNotification() { return () => {}; },
      async close() { cancelClosed = true; },
      terminationConfirmed() { return cancelClosed; }
    };
    const cancelDriver = createGrokAcpDriver({
      evidence: await acpEvidence(), requestTimeoutMs: 5, cleanupTimeoutMs: 10,
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact", requestedModel: "grok-4.5",
        session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => cancelClient
    });
    const cancelPrepared = await cancelDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    const cancelStarted = Date.now();
    await expect(cancelDriver.execute(cancelPrepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({
        code: "timeout",
        details: expect.objectContaining({ cleanupFailure: "session_cancel" })
      });
    expect(Date.now() - cancelStarted).toBeLessThan(500);
    expect(cancelClosed).toBe(true);
  });
});

describe("Grok v0 compatibility and explicit v1 activation", () => {
  it("keeps both Task 15 drivers inactive by default", () => {
    const provider = new GrokProvider();
    expect(provider.v1Drivers).toBeUndefined();
    expect(provider.prepareRequest({ prompt: "hello", outputFormat: "json" }).argv)
      .toEqual(["-p", "hello", "--output-format", "json"]);
  });

  it("injects drivers explicitly with ACP first and advertises headless only as a route alternative", async () => {
    const initialize = await initializeFixture();
    const provider = new GrokProvider({
      v1: {
        acp: {
          evidence: await acpEvidence(),
          inputResolver: async () => ({
            operationId: "grok.request", prompt: "x", modelPolicy: "exact",
            requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
          }),
          sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
          modelBindingResolver: async () => ({ modelPolicy: "exact", requestedModel: "grok-4.5" }),
          clientFactory: () => fakeAcpClient(initialize, [])
        },
        headless: {
          evidence: headlessEvidence(), inputResolver: async () => headlessInput(),
          sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
          modelBindingResolver: async () => ({ modelPolicy: "exact", requestedModel: "grok-4.5" }),
          executor: { async run() { return completed(""); } }
        }
      }
    });
    expect(provider.v1Drivers?.map(driver => driver.descriptor.driverId)).toEqual(["grok.acp", "grok.headless"]);
    expect(() => new DriverRegistry(provider.v1Drivers)).not.toThrow();
    expect(grokOperationDescriptors.find(item => item.operationId === "grok.request")?.driverIds)
      .toEqual(["grok.acp", "grok.headless"]);
    expect(grokOperationDescriptors.find(item => item.operationId === "grok.x_search")?.driverIds)
      .toEqual(["grok.headless"]);
  });
});

describe("Task 15 consolidated reviewer RED contracts", () => {
  it("C1 binds headless session identity to a trusted route/session resolver and exact operation action", async () => {
    const trusted = vi.fn(async () => ({ action: "resume" as const, verifiedNativeSessionId: "trusted-session" }));
    const driver = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.resume_session",
        session: { action: "resume", verifiedNativeSessionId: "resolver-spoof" }
      }),
      sessionBindingResolver: trusted,
      executor: { async run() { return completed(""); } }
    } as unknown as Parameters<typeof createGrokHeadlessDriver>[0]);
    await expect(driver.prepare(operation("grok.resume_session"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true, memory: "session_only" }, {
        provider: "grok", continuation: true
      })
    })).rejects.toMatchObject({ code: expect.stringMatching(/capability_drift|session_continuation_unavailable/u) });
    expect(trusted).toHaveBeenCalledTimes(1);

    const wrongAction = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.request",
        session: { action: "resume", verifiedNativeSessionId: "trusted-session" }
      }),
      sessionBindingResolver: async () => ({ action: "resume", verifiedNativeSessionId: "trusted-session" }),
      executor: { async run() { return completed(""); } }
    } as unknown as Parameters<typeof createGrokHeadlessDriver>[0]);
    await expect(wrongAction.prepare(operation("grok.request"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true, memory: "session_only" }, {
        provider: "grok", continuation: true
      })
    })).rejects.toMatchObject({ code: "capability_drift" });
  });

  it("C1 gates ACP continuation without continuationIntent/session_only and rejects resolver spoofing", async () => {
    const initialize = await initializeFixture();
    const factory = vi.fn(() => fakeAcpClient(initialize, []));
    const trusted = vi.fn(async () => ({ action: "resume" as const, verifiedNativeSessionId: "trusted-session" }));
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.resume_session", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "resume", verifiedNativeSessionId: "resolver-spoof" }
      }),
      sessionBindingResolver: trusted,
      clientFactory: factory
    } as unknown as Parameters<typeof createGrokAcpDriver>[0]);
    await expect(driver.prepare(operation("grok.resume_session", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    expect(factory).not.toHaveBeenCalled();

    await expect(driver.prepare(operation("grok.resume_session", "grok.acp"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true, memory: "session_only" }, {
        provider: "grok", continuation: true
      })
    })).rejects.toMatchObject({ code: expect.stringMatching(/capability_drift|session_continuation_unavailable/u) });
    expect(trusted).toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it("C2 keeps prompt-only/default X search non-callable and requires observed bound native-tool evidence", async () => {
    const descriptor = createGrokHeadlessDescriptor(headlessEvidence());
    expect(descriptor.operations.find(item => item.operationId === "grok.x_search"))
      .toMatchObject({ maturity: "experimental", disposition: "catalog_only" });

    const values = parseConcatenatedJsonValues(await fixture("x-search.json")) as Array<Record<string, unknown>>;
    const envelope = values[1]!;
    expect(() => (normalizeGrokXSearch as unknown as (
      value: unknown,
      context: { requestedQuery: string; requestedLimit: number; evidence: GrokXSearchAcceptedEvidence; observedTools: readonly unknown[] }
    ) => unknown)(envelope.structuredOutput, {
      requestedQuery: "from:xai Grok",
      requestedLimit: 10,
      evidence: xSearchEvidence(),
      observedTools: []
    })).toThrow("x_search_unavailable");
  });

  it("C3 exposes a concrete bounded Grok JSON-RPC factory", async () => {
    const module = await import("../../src/providers/drivers/grok/acp.js");
    expect((module as Record<string, unknown>).createGrokJsonRpcClientFactory).toBeTypeOf("function");
  });

  it("C3 closes independently when subscribe or unsubscribe throws", async () => {
    const initialize = await initializeFixture();
    let subscribeClosed = false;
    const subscribeFailure: GrokAcpClient = {
      async initialize() { return initialize; },
      async request() { return {}; },
      notify() {},
      onNotification() { throw new Error("subscribe failed"); },
      async close() { subscribeClosed = true; },
      terminationConfirmed() { return subscribeClosed; }
    };
    const sessionBindingResolver = async () => ({ action: "fresh" as const, requireCapture: false });
    const inputResolver = async () => ({
      operationId: "grok.request", prompt: "x", modelPolicy: "exact" as const,
      requestedModel: "grok-4.5", session: { action: "fresh" as const, requireCapture: false }
    });
    const subscribeDriver = createGrokAcpDriver({
      evidence: await acpEvidence(), inputResolver, sessionBindingResolver,
      clientFactory: () => subscribeFailure
    } as unknown as Parameters<typeof createGrokAcpDriver>[0]);
    const subscribePrepared = await subscribeDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(subscribeDriver.execute(subscribePrepared, { emit() {} }, new AbortController().signal)).rejects.toBeDefined();
    expect(subscribeClosed).toBe(true);

    const calls: string[] = [];
    const base = fakeAcpClient(initialize, calls);
    const unsubscribeFailure: GrokAcpClient = {
      ...base,
      onNotification(handler) {
        base.onNotification(handler);
        return () => { calls.push("unsubscribe:throw"); throw new Error("unsubscribe failed"); };
      }
    };
    const unsubscribeDriver = createGrokAcpDriver({
      evidence: await acpEvidence(), inputResolver, sessionBindingResolver,
      clientFactory: () => unsubscribeFailure
    } as unknown as Parameters<typeof createGrokAcpDriver>[0]);
    const unsubscribePrepared = await unsubscribeDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(unsubscribeDriver.execute(unsubscribePrepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ details: expect.objectContaining({ cleanupFailure: expect.anything() }) });
    expect(calls).toContain("close");
  });

  it("C3 sends session/cancel on timeout and caps aggregate notification/event/text output", async () => {
    const initialize = await initializeFixture();
    const timeoutCalls: string[] = [];
    let timeoutHandler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
    const timeoutClient: GrokAcpClient = {
      async initialize() { return initialize; },
      notify(method) { timeoutCalls.push(`notify:${method}`); },
      async request(method) {
        if (method === "session/new") return { sessionId: "timeout-session", models: null, modes: null };
        return await new Promise<never>(() => {});
      },
      onNotification(handler) { timeoutHandler = handler; return () => { timeoutHandler = undefined; }; },
      async close() { timeoutCalls.push("close"); },
      terminationConfirmed() { return true; }
    };
    const timeoutDriver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
      }),
      sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
      clientFactory: () => timeoutClient,
      requestTimeoutMs: 5
    } as unknown as Parameters<typeof createGrokAcpDriver>[0]);
    const timeoutPrepared = await timeoutDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(timeoutDriver.execute(timeoutPrepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "timeout" });
    expect(timeoutCalls).toContain("notify:session/cancel");
    expect(timeoutHandler).toBeUndefined();

    let overflowHandler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
    const overflowClient: GrokAcpClient = {
      async initialize() { return initialize; },
      notify() {},
      async request(method) {
        if (method === "session/new") return { sessionId: "overflow-session", models: null, modes: null };
        await overflowHandler?.({
          method: "session/update",
          params: { sessionId: "overflow-session", update: { type: "agent_message_chunk", text: "first" } }
        });
        await overflowHandler?.({
          method: "session/update",
          params: { sessionId: "overflow-session", update: { type: "agent_message_chunk", text: "second" } }
        });
        return { stopReason: "end_turn", actualModel: "grok-4.5" };
      },
      onNotification(handler) { overflowHandler = handler; return () => { overflowHandler = undefined; }; },
      async close() {},
      terminationConfirmed() { return true; }
    };
    const overflowDriver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact",
        requestedModel: "grok-4.5", session: { action: "fresh", requireCapture: false }
      }),
      sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
      clientFactory: () => overflowClient,
      maxEventCount: 1,
      maxTextBytes: 5,
      maxNotificationBytes: 512
    } as unknown as Parameters<typeof createGrokAcpDriver>[0]);
    const overflowPrepared = await overflowDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(overflowDriver.execute(overflowPrepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "output_overflow" });
  });

  it("I1/I3 keeps unsupported auth/model catalog and ACP exact_model out of concrete descriptors", async () => {
    const headless = createGrokHeadlessDescriptor(headlessEvidence());
    const acp = createGrokAcpDescriptor(await acpEvidence());
    expect(headless.operations.map(item => item.operationId)).not.toEqual(expect.arrayContaining([
      "grok.auth_status", "grok.model_catalog"
    ]));
    expect(acp.operations.map(item => item.operationId)).not.toContain("grok.exact_model");
  });

  it("I2 enforces operation-specific model/schema/web/session contracts and gates extra directories before argv", async () => {
    const cases: Array<[string, GrokHeadlessInput, ReturnType<typeof normalizeExecutionPolicy>]> = [
      ["exact model", headlessInput({ operationId: "grok.exact_model", modelPolicy: "provider_default", requestedModel: undefined }),
        normalizeExecutionPolicy({}, { provider: "grok" })],
      ["structured", headlessInput({ operationId: "grok.structured_request", structuredSchema: undefined }),
        normalizeExecutionPolicy({}, { provider: "grok" })],
      ["web", headlessInput({ operationId: "grok.web_search", disableWebSearch: true }),
        normalizeExecutionPolicy({}, { provider: "grok" })],
      ["addDir", headlessInput({ addDirs: ["/tmp/untrusted-extra"] }),
        normalizeExecutionPolicy({ workspaceScope: "workspace" }, { provider: "grok" })]
    ];
    for (const [label, input, policy] of cases) {
      const driver = createGrokHeadlessDriver({
        evidence: headlessEvidence(), inputResolver: async () => input,
        sessionBindingResolver: async () => input.session,
        executor: { async run() { return completed(""); } }
      } as unknown as Parameters<typeof createGrokHeadlessDriver>[0]);
      const rejection = expect(driver.prepare(operation(input.operationId), { policy }), label).rejects;
      if (label === "addDir") await rejection.toMatchObject({ code: "capability_unavailable" });
      else await rejection.toBeDefined();
    }
  });

  it("review fix: rejects Grok workspace-plus policy and ACP addDirs before execution dependencies", async () => {
    const headlessResolver = vi.fn(async () => headlessInput());
    const run = vi.fn(async () => completed(""));
    const headless = createGrokHeadlessDriver({
      evidence: headlessEvidence(), inputResolver: headlessResolver, executor: { run }
    });
    await expect(headless.prepare(operation(), {
      policy: normalizeExecutionPolicy({ workspaceScope: "workspace_plus" }, { provider: "grok" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    expect(headlessResolver).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    const acpResolver = vi.fn(async () => ({
      operationId: "grok.request", prompt: "x", modelPolicy: "exact" as const, requestedModel: "grok-4.5",
      session: { action: "fresh" as const, requireCapture: false }
    }));
    const acpSessionResolver = vi.fn(async () => ({ action: "fresh" as const, requireCapture: false }));
    const acpModelResolver = vi.fn(async () => ({ modelPolicy: "exact" as const, requestedModel: "grok-4.5" }));
    const clientFactory = vi.fn(() => { throw new Error("must not create client"); });
    const acp = createRawGrokAcpDriver({
      evidence: await acpEvidence(), inputResolver: acpResolver,
      sessionBindingResolver: acpSessionResolver, modelBindingResolver: acpModelResolver,
      clientFactory
    });
    await expect(acp.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({ workspaceScope: "workspace_plus" }, { provider: "grok" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    expect(acpResolver).not.toHaveBeenCalled();
    expect(acpSessionResolver).not.toHaveBeenCalled();
    expect(acpModelResolver).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();

    const addDirsModelResolver = vi.fn(async () => ({ modelPolicy: "exact" as const, requestedModel: "grok-4.5" }));
    const addDirsClientFactory = vi.fn(() => { throw new Error("must not create client"); });
    const addDirsDriver = createRawGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact", requestedModel: "grok-4.5",
        addDirs: ["/tmp/unavailable-extra"], session: { action: "fresh", requireCapture: false }
      }),
      sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
      modelBindingResolver: addDirsModelResolver,
      clientFactory: addDirsClientFactory
    });
    await expect(addDirsDriver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    })).rejects.toMatchObject({ code: "capability_unavailable" });
    expect(addDirsModelResolver).not.toHaveBeenCalled();
    expect(addDirsClientFactory).not.toHaveBeenCalled();
  });

  it("I4 validates bounded closed schemas during prepare and rejects typeless envelopes", async () => {
    const driver = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.structured_request",
        structuredSchema: {
          type: "object", additionalProperties: true,
          properties: { answer: { type: "string" } }
        }
      }),
      sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
      executor: { async run() { return completed(""); } }
    } as unknown as Parameters<typeof createGrokHeadlessDriver>[0]);
    await expect(driver.prepare(operation("grok.structured_request"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    })).rejects.toMatchObject({ code: "structured_output_invalid" });

    const { normalizeGrokValues } = await import("../../src/providers/drivers/grok/normalize.js");
    expect(() => normalizeGrokValues([{
      text: "typeless", sessionId: "s", actualModel: "grok-4.5",
      structuredOutput: { answer: "no" }
    }], {
      operationId: "grok.structured_request",
      structuredSchema: {
        type: "object", additionalProperties: false,
        properties: { answer: { type: "string" } }, required: ["answer"]
      }
    })).toThrow("protocol_incompatible");
  });

  it("M1 concatenates assistant chunks unless terminal full text is present", async () => {
    const { normalizeGrokValues } = await import("../../src/providers/drivers/grok/normalize.js");
    const chunks = normalizeGrokValues([
      { type: "assistant", text: "one" },
      { type: "assistant", text: "two" },
      { type: "result", actualModel: "grok-4.5", sessionId: "s" }
    ], { operationId: "grok.request" });
    expect(chunks.text).toBe("onetwo");
    const terminal = normalizeGrokValues([
      { type: "assistant", text: "delta" },
      { type: "result", text: "full", actualModel: "grok-4.5", sessionId: "s" }
    ], { operationId: "grok.request" });
    expect(terminal.text).toBe("full");
  });

  it("review RED: rejects secret-bearing tool identities on headless and ACP boundaries", async () => {
    const { normalizeGrokValues } = await import("../../src/providers/drivers/grok/normalize.js");
    expect(() => normalizeGrokValues([
      {
        type: "tool", toolId: "API_SECRET", method: "web_search", query: "q", status: "completed",
        resultCount: 1, queryContractHash: "1".repeat(64), sourceContractHash: "2".repeat(64),
        resultContractHash: "3".repeat(64)
      },
      { type: "result", text: "ok", sessionId: "s", actualModel: "grok-4.5" }
    ], { operationId: "grok.request", knownSecrets: ["API_SECRET"] })).toThrow("protocol_incompatible");

    const initialize = await initializeFixture();
    let handler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
    const client: GrokAcpClient = {
      async initialize() { return initialize; },
      notify() {},
      async request(method) {
        if (method === "session/new") return { sessionId: "session-1", models: null, modes: null };
        await handler?.({
          method: "session/update",
          params: { sessionId: "session-1", update: { type: "tool_call", title: "API_SECRET", status: "completed" } }
        });
        return { stopReason: "end_turn", actualModel: "grok-4.5" };
      },
      onNotification(next) { handler = next; return () => { handler = undefined; }; },
      async close() {},
      terminationConfirmed() { return true; }
    };
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(), knownSecrets: ["API_SECRET"],
      inputResolver: async () => ({
        operationId: "grok.request", prompt: "x", modelPolicy: "exact", requestedModel: "grok-4.5",
        session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("grok.request", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "protocol_incompatible" });
  });

  it("review RED: enforces forced-tool allowlists and truthful ACP tool policy", async () => {
    const headless = createGrokHeadlessDriver({
      evidence: headlessXEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.x_search",
        xSearch: { query: "q", explicitOptIn: GROK_X_SEARCH_OPT_IN }
      }),
      executor: { async run() { return completed(""); } }
    });
    await expect(headless.prepare(operation("grok.x_search"), {
      policy: normalizeExecutionPolicy({
        toolAllowlist: ["request"], sideEffect: "external_write", sideEffectPolicy: "allow_external",
        network: { agentToolEgress: "require" }
      }, { provider: "grok" })
    })).rejects.toMatchObject({ code: "policy_denied" });

    const acp = createGrokAcpDescriptor(await acpEvidence());
    expect(acp.access.supports.toolPolicy).toBe("unenforced");
    expect(acp.access.supports.knownTools).toEqual([]);
  });

  it("review RED: rejects any ACP model identity conflict and emits stream deltas before terminal completion", async () => {
    const initialize = await initializeFixture();
    let handler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
    let resolvePrompt!: (value: unknown) => void;
    const prompt = new Promise<unknown>(resolve => { resolvePrompt = resolve; });
    const client: GrokAcpClient = {
      async initialize() { return initialize; },
      notify() {},
      async request(method) {
        if (method === "session/new") return { sessionId: "session-1", models: null, modes: null };
        await handler?.({
          method: "session/update",
          params: { sessionId: "session-1", update: { type: "agent_message_chunk", text: "first\nsecond\t" } }
        });
        await handler?.({
          method: "session/update",
          params: { sessionId: "session-1", update: { type: "model_state", currentModelId: "grok-drift" } }
        });
        return await prompt;
      },
      onNotification(next) { handler = next; return () => { handler = undefined; }; },
      async close() {},
      terminationConfirmed() { return true; }
    };
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.stream", prompt: "first\nsecond\t", modelPolicy: "exact", requestedModel: "grok-4.5",
        session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("grok.stream", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    const emitted: unknown[] = [];
    const execution = driver.execute(prepared, { emit(event) { emitted.push(event); } }, new AbortController().signal);
    await vi.waitFor(() => expect(emitted).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "message_delta" })
    ])));
    resolvePrompt({ stopReason: "end_turn", actualModel: "grok-4.5" });
    await expect(execution).rejects.toMatchObject({ code: expect.stringMatching(/model_binding_unverifiable|capability_drift/u) });
  });

  it("review RED: cross-checks route-owned model binding before process or client creation", async () => {
    const run = vi.fn(async () => completed(""));
    const driver = createRawGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({ requestedModel: "resolver-spoof" }),
      sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
      modelBindingResolver: async () => ({ modelPolicy: "exact", requestedModel: "grok-4.5" }),
      executor: { run }
    } as unknown as CreateGrokHeadlessDriverOptions);
    await expect(driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    })).rejects.toMatchObject({ code: "capability_drift" });
    expect(run).not.toHaveBeenCalled();

    const initialize = await initializeFixture();
    const options = {
      acp: {
        evidence: await acpEvidence(),
        inputResolver: async () => ({
          operationId: "grok.request", prompt: "x", modelPolicy: "provider_default" as const,
          session: { action: "fresh" as const, requireCapture: false }
        }),
        sessionBindingResolver: async () => ({ action: "fresh" as const, requireCapture: false }),
        modelBindingResolver: async () => ({ modelPolicy: "provider_default" as const }),
        clientFactory: () => fakeAcpClient(initialize, [])
      },
      headless: {
        evidence: headlessEvidence(),
        inputResolver: async () => headlessInput(),
        sessionBindingResolver: async () => ({ action: "fresh" as const, requireCapture: false }),
        modelBindingResolver: async () => ({ modelPolicy: "exact" as const, requestedModel: "grok-other" }),
        executor: { async run() { return completed(""); } }
      }
    };
    expect(preselectGrokV1DriverId(options, {
      operationId: "grok.request", modelPolicy: "exact", requestedModel: "grok-other"
    })).toBe("grok.headless");
    expect(preselectGrokV1DriverId(options, {
      operationId: "grok.request", modelPolicy: "exact", requestedModel: "grok-4.5"
    })).toBe("grok.acp");
    expect(preselectGrokV1DriverId(options, {
      operationId: "grok.request", modelPolicy: "provider_default"
    })).toBe("grok.acp");
  });

  it("review RED: rejects unsupported schema formats and accepts multiline headless prompts", async () => {
    const invalidFormat = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.structured_request",
        structuredSchema: { type: "string", format: "email" }
      }),
      executor: { async run() { return completed(""); } }
    });
    await expect(invalidFormat.prepare(operation("grok.structured_request"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    })).rejects.toMatchObject({ code: "structured_output_invalid" });

    const multiline = createGrokHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => headlessInput({ prompt: "first\nsecond\tthird" }),
      executor: { async run() { return completed(""); } }
    });
    const prepared = await multiline.prepare(operation(), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    expect(prepared.command.argv).toContain("first\nsecond\tthird");
  });

  it("review RED: binds X result count to the requested limit", async () => {
    const { normalizeGrokValues } = await import("../../src/providers/drivers/grok/normalize.js");
    const normalized = normalizeGrokValues(parseConcatenatedJsonValues(await fixture("x-search.json")), {
      operationId: "grok.x_search", structuredSchema: GROK_X_SEARCH_SCHEMA
    });
    expect(() => normalizeGrokXSearch(normalized.structured, {
      requestedQuery: "from:xai Grok", requestedLimit: 0,
      evidence: xSearchEvidence(), observedTools: normalized.observedTools
    } as unknown as Parameters<typeof normalizeGrokXSearch>[1])).toThrow("x_search_malformed");
  });

  it("review fix: rejects one exact plus one extra native X-search invocation", async () => {
    const { normalizeGrokValues } = await import("../../src/providers/drivers/grok/normalize.js");
    const normalized = normalizeGrokValues(parseConcatenatedJsonValues(await fixture("x-search.json")), {
      operationId: "grok.x_search", structuredSchema: GROK_X_SEARCH_SCHEMA
    });
    expect(() => normalizeGrokXSearch(normalized.structured, {
      requestedQuery: "from:xai Grok", requestedLimit: 10,
      evidence: xSearchEvidence(),
      observedTools: [
        ...normalized.observedTools,
        { ...normalized.observedTools[0]!, query: "extra query" }
      ]
    })).toThrow("x_search_unavailable");
  });

  it("review fix: disables native X search for every non-X headless operation", async () => {
    const ordinary = createGrokHeadlessDriver({
      evidence: headlessXEvidence(), inputResolver: async () => headlessInput(),
      executor: { async run() { return completed(""); } }
    });
    const ordinaryPrepared = await ordinary.prepare(operation(), {
      policy: normalizeExecutionPolicy({
        toolAllowlist: ["request", "x_search"]
      }, { provider: "grok" })
    });
    expect(ordinaryPrepared.command.argv).toEqual(expect.arrayContaining([
      "--tools", "request", "--disallowed-tools", "x_search"
    ]));

    const exactX = createGrokHeadlessDriver({
      evidence: headlessXEvidence(),
      inputResolver: async () => headlessInput({
        operationId: "grok.x_search",
        xSearch: { query: "from:xai Grok", explicitOptIn: GROK_X_SEARCH_OPT_IN }
      }),
      executor: { async run() { return completed(""); } }
    });
    const xPrepared = await exactX.prepare(operation("grok.x_search"), {
      policy: normalizeExecutionPolicy({
        sideEffect: "external_write", sideEffectPolicy: "allow_external",
        network: { agentToolEgress: "require" }
      }, { provider: "grok" })
    });
    expect(xPrepared.command.argv).toEqual(expect.arrayContaining(["--tools", "x_search"]));
    expect(xPrepared.command.argv).not.toContain("--disallowed-tools");
  });

  it("review RED: rejects headless Stable descriptors without required web-search evidence", () => {
    const tools = Object.freeze(["request", "stream", "structured_request"]);
    expect(() => createGrokHeadlessDescriptor({
      ...headlessEvidence(), nativeToolIds: tools,
      nativeToolListHash: computeGrokNativeToolListHash(tools)
    })).toThrow(/web.search|baseline tool/iu);
  });

  it("review RED: inventories every ACP request and notification used by the driver", async () => {
    const descriptorModule = await import("../../src/providers/drivers/grok/descriptor.js") as Record<string, unknown>;
    expect(descriptorModule.GROK_ACP_PROTOCOL_SURFACE).toEqual({
      requests: ["initialize", "session/new", "session/load", "session/prompt"],
      outboundNotifications: ["$/cancelRequest", "initialized", "session/cancel"],
      inboundNotifications: ["session/update"]
    });
  });

  it("review RED: exposes Stable streaming only on the notification-capable ACP driver", async () => {
    expect(createGrokHeadlessDescriptor(headlessEvidence()).operations.map(item => item.operationId))
      .not.toContain("grok.stream");
    expect(createGrokAcpDescriptor(await acpEvidence()).operations.map(item => item.operationId))
      .toContain("grok.stream");
    expect(grokOperationDescriptors.find(item => item.operationId === "grok.stream")?.driverIds)
      .toEqual(["grok.acp"]);
  });

  it("review RED: cancels the active ACP session when live event delivery fails", async () => {
    const initialize = await initializeFixture();
    let handler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
    let finishPrompt!: () => void;
    const promptFinished = new Promise<void>(resolve => { finishPrompt = resolve; });
    const calls: string[] = [];
    const client: GrokAcpClient = {
      async initialize() { return initialize; },
      notify(method) {
        calls.push(`notify:${method}`);
        if (method === "session/cancel") finishPrompt();
      },
      async request(method) {
        if (method === "session/new") return { sessionId: "session-1", models: null, modes: null };
        await handler?.({
          method: "session/update",
          params: { sessionId: "session-1", update: { type: "agent_message_chunk", text: "delta" } }
        });
        await promptFinished;
        return { stopReason: "end_turn", actualModel: "grok-4.5" };
      },
      onNotification(next) { handler = next; return () => { handler = undefined; }; },
      async close() {},
      terminationConfirmed() { return true; }
    };
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(),
      inputResolver: async () => ({
        operationId: "grok.stream", prompt: "x", modelPolicy: "exact", requestedModel: "grok-4.5",
        session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("grok.stream", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    await expect(driver.execute(prepared, { emit() { throw new Error("sink failed"); } }, new AbortController().signal))
      .rejects.toMatchObject({ code: "provider_failure" });
    expect(calls).toContain("notify:session/cancel");
  });

  it("review RED: bounds a pending ACP sink and preserves delivery failure when cancel also fails", async () => {
    const initialize = await initializeFixture();
    let handler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
    let closed = false;
    const client: GrokAcpClient = {
      async initialize() { return initialize; },
      notify(method) {
        if (method === "session/cancel") throw new Error("cancel failed");
      },
      async request(method) {
        if (method === "session/new") return { sessionId: "session-1", models: null, modes: null };
        void handler?.({
          method: "session/update",
          params: { sessionId: "session-1", update: { type: "agent_message_chunk", text: "delta" } }
        });
        void handler?.({
          method: "session/update",
          params: { sessionId: "session-1", update: { type: "agent_message_chunk", text: "must-not-emit" } }
        });
        return await new Promise<never>(() => {});
      },
      onNotification(next) { handler = next; return () => { handler = undefined; }; },
      async close() { closed = true; },
      terminationConfirmed() { return closed; }
    };
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(), requestTimeoutMs: 1_000, eventDeliveryTimeoutMs: 5, cleanupTimeoutMs: 100,
      inputResolver: async () => ({
        operationId: "grok.stream", prompt: "x", modelPolicy: "exact", requestedModel: "grok-4.5",
        session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("grok.stream", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    const started = Date.now();
    let sinkCalls = 0;
    await expect(driver.execute(prepared, { emit() { sinkCalls += 1; return new Promise<void>(() => {}); } }, new AbortController().signal))
      .rejects.toMatchObject({ code: "provider_failure", details: expect.objectContaining({ cleanupFailure: "session_cancel" }) });
    expect(Date.now() - started).toBeLessThan(500);
    expect(closed).toBe(true);
    expect(sinkCalls).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sinkCalls).toBe(1);
  });

  it("review fix: ignores captured late ACP notifications after successful and failed execution", async () => {
    const initialize = await initializeFixture();
    for (const outcome of ["success", "failure"] as const) {
      let capturedHandler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
      const client: GrokAcpClient = {
        async initialize() { return initialize; },
        notify() {},
        async request(method) {
          if (method === "session/new") return { sessionId: `session-${outcome}`, models: null, modes: null };
          await capturedHandler?.({
            method: "session/update",
            params: {
              sessionId: `session-${outcome}`,
              update: { type: "agent_message_chunk", text: "accepted-before-terminal" }
            }
          });
          return {
            stopReason: "end_turn",
            actualModel: outcome === "success" ? "grok-4.5" : "grok-drift"
          };
        },
        onNotification(handler) {
          capturedHandler = handler;
          return () => { /* deliberately retain the captured callback */ };
        },
        async close() {},
        terminationConfirmed() { return true; }
      };
      const driver = createGrokAcpDriver({
        evidence: await acpEvidence(),
        inputResolver: async () => ({
          operationId: "grok.stream", prompt: "x", modelPolicy: "exact", requestedModel: "grok-4.5",
          session: { action: "fresh", requireCapture: false }
        }),
        clientFactory: () => client
      });
      const prepared = await driver.prepare(operation("grok.stream", "grok.acp"), {
        policy: normalizeExecutionPolicy({}, { provider: "grok" })
      });
      const emitted: unknown[] = [];
      const execution = driver.execute(prepared, { emit(event) { emitted.push(event); } }, new AbortController().signal);
      if (outcome === "success") await expect(execution).resolves.toBeDefined();
      else await expect(execution).rejects.toMatchObject({ code: "model_binding_unverifiable" });
      const emissionsAtReturn = emitted.length;
      await capturedHandler?.({
        method: "session/update",
        params: {
          sessionId: `session-${outcome}`,
          update: { type: "agent_message_chunk", text: "must-not-emit-after-return" }
        }
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(emitted).toHaveLength(emissionsAtReturn);
    }
  });

  it("review fix: drains accepted ACP notifications before an early prompt rejection returns", async () => {
    const initialize = await initializeFixture();
    let capturedHandler: ((notification: GrokAcpNotification) => Promise<void> | void) | undefined;
    let closed = false;
    const client: GrokAcpClient = {
      async initialize() { return initialize; },
      notify() {},
      async request(method) {
        if (method === "session/new") return { sessionId: "early-rejection-session", models: null, modes: null };
        void capturedHandler?.({
          method: "session/update",
          params: {
            sessionId: "early-rejection-session",
            update: { type: "agent_message_chunk", text: "queued-one" }
          }
        });
        void capturedHandler?.({
          method: "session/update",
          params: {
            sessionId: "early-rejection-session",
            update: { type: "agent_message_chunk", text: "queued-two" }
          }
        });
        throw new Error("prompt rejected early");
      },
      onNotification(handler) {
        capturedHandler = handler;
        return () => { /* deliberately retain the captured callback */ };
      },
      async close() { closed = true; },
      terminationConfirmed() { return closed; }
    };
    const driver = createGrokAcpDriver({
      evidence: await acpEvidence(), eventDeliveryTimeoutMs: 100,
      inputResolver: async () => ({
        operationId: "grok.stream", prompt: "x", modelPolicy: "exact", requestedModel: "grok-4.5",
        session: { action: "fresh", requireCapture: false }
      }),
      clientFactory: () => client
    });
    const prepared = await driver.prepare(operation("grok.stream", "grok.acp"), {
      policy: normalizeExecutionPolicy({}, { provider: "grok" })
    });
    let sinkCalls = 0;
    await expect(driver.execute(prepared, {
      async emit() {
        sinkCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }, new AbortController().signal)).rejects.toMatchObject({ code: "protocol_incompatible" });
    expect(sinkCalls).toBe(2);
    expect(closed).toBe(true);
    await capturedHandler?.({
      method: "session/update",
      params: {
        sessionId: "early-rejection-session",
        update: { type: "agent_message_chunk", text: "must-not-emit-after-return" }
      }
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sinkCalls).toBe(2);
  });

  it("review fix: refuses X-search preselection without accepted callable evidence", async () => {
    const inputResolver = vi.fn(async () => headlessInput({ operationId: "grok.x_search" }));
    const run = vi.fn(async () => completed(""));
    expect(() => preselectGrokV1DriverId({
      headless: {
        evidence: headlessEvidence(),
        inputResolver,
        sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
        modelBindingResolver: async () => ({ modelPolicy: "exact", requestedModel: "grok-4.5" }),
        executor: { run }
      }
    }, {
      operationId: "grok.x_search", modelPolicy: "exact", requestedModel: "grok-4.5"
    })).toThrow("capability_unavailable");
    expect(inputResolver).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("review fix: validates the ACP descriptor before model-state preselection", async () => {
    const initialize = await initializeFixture();
    const invalidEvidence = {
      ...await acpEvidence(), protocolVersion: 2
    } as unknown as GrokAcpAcceptedEvidence;
    const inputResolver = vi.fn(async () => ({
      operationId: "grok.request", prompt: "x", modelPolicy: "provider_default" as const,
      session: { action: "fresh" as const, requireCapture: false }
    }));
    const clientFactory = vi.fn(() => fakeAcpClient(initialize, []));
    expect(() => preselectGrokV1DriverId({
      acp: {
        evidence: invalidEvidence,
        inputResolver,
        sessionBindingResolver: async () => ({ action: "fresh", requireCapture: false }),
        modelBindingResolver: async () => ({ modelPolicy: "provider_default" }),
        clientFactory
      }
    }, {
      operationId: "grok.request", modelPolicy: "provider_default"
    })).toThrow("invalid_grok_evidence");
    expect(inputResolver).not.toHaveBeenCalled();
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("review RED: never preselects unknown, gated, or media operations", async () => {
    const initialize = await initializeFixture();
    const options = {
      acp: {
        evidence: await acpEvidence(),
        inputResolver: async () => ({
          operationId: "grok.request", prompt: "x", modelPolicy: "provider_default" as const,
          session: { action: "fresh" as const, requireCapture: false }
        }),
        sessionBindingResolver: async () => ({ action: "fresh" as const, requireCapture: false }),
        modelBindingResolver: async () => ({ modelPolicy: "provider_default" as const }),
        clientFactory: () => fakeAcpClient(initialize, [])
      },
      headless: {
        evidence: headlessEvidence(), inputResolver: async () => headlessInput(),
        sessionBindingResolver: async () => ({ action: "fresh" as const, requireCapture: false }),
        modelBindingResolver: async () => ({ modelPolicy: "exact" as const, requestedModel: "grok-4.5" }),
        executor: { async run() { return completed(""); } }
      }
    };
    for (const operationId of ["grok.unknown", "grok.generate_image", "grok.generate_video"]) {
      expect(() => preselectGrokV1DriverId(options, { operationId, modelPolicy: "provider_default" }))
        .toThrow("capability_unavailable");
    }
  });
});
