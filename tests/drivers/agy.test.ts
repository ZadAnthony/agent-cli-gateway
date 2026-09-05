import { readFile } from "node:fs/promises";

import { describe, expect, it, vi } from "vitest";

import { CONTRACT_VERSION } from "../../src/contracts/index.js";
import { fingerprint } from "../../src/discovery/fingerprint.js";
import type { DiscoverySnapshot, ProviderDiscovery } from "../../src/discovery/types.js";
import {
  GATEWAY_PACKAGE_VERSION,
  OPERATION_SPEC_VERSION,
  PROVIDER_ADAPTER_ID,
  PROVIDER_ADAPTER_REVISION,
  WORKER_PACKAGE_VERSION
} from "../../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { AgyProvider, agyOperationDescriptors } from "../../src/providers/agy.js";
import {
  AGY_ADAPTER_REVISION,
  AGY_BASELINE_VERSION,
  AGY_HEADLESS_DRIVER_REVISION,
  AGY_MODEL_PARSER_HASH,
  AGY_NATIVE_SURFACE_HASH,
  AGY_OUTPUT_PARSER_HASH,
  AGY_SESSION_ID_VALIDATOR_HASH,
  createAgyHeadlessDescriptor,
  type AgyHeadlessAcceptedEvidence
} from "../../src/providers/drivers/agy/descriptor.js";
import {
  createAgyHeadlessDriver as createRawAgyHeadlessDriver,
  type AgyHeadlessInput,
  type AgyProcessResult,
  type CreateAgyHeadlessDriverOptions
} from "../../src/providers/drivers/agy/headless.js";
import {
  computeAgyModelCatalogHash,
  computeAgyModelCatalogProbeHash,
  normalizeAgyOutput,
  parseAgyModelCatalog
} from "../../src/providers/drivers/agy/normalize.js";
import { DriverRegistry } from "../../src/providers/drivers/registry.js";
import { CURRENT_SCHEMA_VERSION } from "../../src/state/schema.js";

async function fixture(name: string): Promise<string> {
  return await readFile(new URL(`../fixtures/agy/${name}`, import.meta.url), "utf8");
}

const HASH = Object.freeze({
  binarySha256: "1".repeat(64),
  adapterHash: "2".repeat(64),
  platformHash: "3".repeat(64),
  helpHash: "4".repeat(64),
  configHash: "5".repeat(64)
});

async function acceptedEvidence(): Promise<AgyHeadlessAcceptedEvidence> {
  const catalog = await fixture("models.txt");
  return {
    version: AGY_BASELINE_VERSION,
    observedAt: "2026-07-13T00:00:00.000Z",
    platform: "darwin",
    architecture: "arm64",
    ...HASH,
    adapterRevision: AGY_ADAPTER_REVISION,
    nativeSurfaceHash: AGY_NATIVE_SURFACE_HASH,
    modelCatalogHash: computeAgyModelCatalogHash(catalog),
    modelCatalogProbeHash: computeAgyModelCatalogProbeHash(catalog),
    modelParserHash: AGY_MODEL_PARSER_HASH,
    outputParserHash: AGY_OUTPUT_PARSER_HASH,
    sessionIdValidatorHash: AGY_SESSION_ID_VALIDATOR_HASH
  };
}

function operation(operationId = "agy.request"): OperationSpec {
  return {
    contractVersion: CONTRACT_VERSION,
    stateSchemaVersion: CURRENT_SCHEMA_VERSION,
    version: OPERATION_SPEC_VERSION,
    gatewayPackageVersion: GATEWAY_PACKAGE_VERSION,
    workerPackageVersion: WORKER_PACKAGE_VERSION,
    adapterId: PROVIDER_ADAPTER_ID,
    adapterRevision: PROVIDER_ADAPTER_REVISION,
    operationId,
    provider: "agy",
    driverId: "agy.headless",
    driverRevision: AGY_HEADLESS_DRIVER_REVISION,
    catalogRevision: "catalog-r1",
    routerRevision: "router-r1",
    routeDecisionId: "route-1",
    contextManifestId: "context-1",
    policyRevision: "policy-r1",
    executionConfigRevision: "config-r1",
    executionCwd: "/tmp/agy-fixture-workspace",
    cwdIdentity: "cwd-1",
    payloadId: "payload-1",
    argumentDigest: "argument-1"
  };
}

function input(overrides: Partial<AgyHeadlessInput> = {}): AgyHeadlessInput {
  return {
    operationId: "agy.request",
    prompt: "fixture prompt",
    session: { action: "fresh" },
    ...overrides
  };
}

function completed(stdout: string, overrides: Partial<AgyProcessResult> = {}): AgyProcessResult {
  return { exitCode: 0, stdout, terminationConfirmed: true, ...overrides };
}

function withEnumerableProto<T extends object>(value: T): T {
  Object.defineProperty(value, "__proto__", {
    value: Object.freeze({ injected: true }),
    enumerable: true,
    configurable: true,
    writable: true
  });
  return value;
}

async function createDriver(
  options: Omit<CreateAgyHeadlessDriverOptions,
    "evidence" | "modelCatalogText" | "sessionBindingResolver" | "modelSelectionResolver" | "workspaceBindingResolver"> &
    Partial<Pick<CreateAgyHeadlessDriverOptions,
      "evidence" | "modelCatalogText" | "sessionBindingResolver" | "modelSelectionResolver" | "workspaceBindingResolver">>
) {
  const evidence = options.evidence ?? await acceptedEvidence();
  return createRawAgyHeadlessDriver({
    ...options,
    evidence,
    modelCatalogText: options.modelCatalogText ?? await fixture("models.txt"),
    sessionBindingResolver: options.sessionBindingResolver ?? (async (spec, context) =>
      (await options.inputResolver(spec, context)).session),
    modelSelectionResolver: options.modelSelectionResolver ?? (async (spec, context) => {
      const resolved = await options.inputResolver(spec, context);
      return resolved.modelLabel === undefined ? {} : { modelLabel: resolved.modelLabel };
    }),
    workspaceBindingResolver: options.workspaceBindingResolver ?? (async (spec, context) => ({
      executionCwd: spec.executionCwd,
      addDirs: (await options.inputResolver(spec, context)).addDirs ?? []
    }))
  });
}

function eligiblePolicy(overrides: Parameters<typeof normalizeExecutionPolicy>[0] = {}) {
  return normalizeExecutionPolicy({
    sideEffect: "external_write",
    sideEffectPolicy: "allow_external",
    riskAcknowledgement: "host_privileged_native_memory",
    ...overrides
  }, { provider: "agy" });
}

function discoveryProvider(evidence: AgyHeadlessAcceptedEvidence): ProviderDiscovery {
  return {
    provider: "agy",
    binary: "present",
    authentication: "unknown",
    catalog: "ready",
    requestedModel: "unknown",
    policy: "eligible",
    requestEligibility: "unknown",
    binaryIdentity: {
      realpath: "/usr/local/bin/agy",
      version: evidence.version,
      size: 100,
      mtimeMs: 1,
      sha256: evidence.binarySha256
    },
    fingerprints: {
      help: evidence.helpHash,
      config: evidence.configHash,
      platform: evidence.platformHash,
      adapter: evidence.adapterHash
    },
    models: [],
    evidence: [{
      provider: "agy",
      probeId: "models",
      outcome: "success",
      networkDomain: "provider_control",
      observedAt: evidence.observedAt,
      fingerprint: evidence.modelCatalogProbeHash
    }],
    warnings: []
  };
}

function discoverySnapshot(evidence: AgyHeadlessAcceptedEvidence): DiscoverySnapshot {
  const unavailable = (provider: "claude" | "codex" | "grok"): ProviderDiscovery => ({
    provider,
    binary: "missing",
    authentication: "unknown",
    catalog: "unknown",
    requestedModel: "unknown",
    policy: "blocked",
    requestEligibility: "blocked",
    fingerprints: {},
    models: [],
    evidence: [],
    warnings: []
  });
  return {
    revision: "snapshot-r1",
    observedAt: evidence.observedAt,
    providers: {
      claude: unavailable("claude"),
      codex: unavailable("codex"),
      grok: unavailable("grok"),
      agy: discoveryProvider(evidence)
    }
  };
}

describe("Antigravity exact descriptor and parsers", () => {
  it("parses only the exact version-bound text catalog and preserves complete labels", async () => {
    const catalog = await fixture("models.txt");
    expect(parseAgyModelCatalog(catalog).map(model => model.id)).toEqual([
      "Gemini 3.5 Flash (Medium)",
      "Gemini 3.5 Flash (High)",
      "Gemini 3.5 Flash (Low)",
      "Gemini 3.1 Pro (Low)",
      "Gemini 3.1 Pro (High)",
      "Claude Sonnet 4.6 (Thinking)",
      "Claude Opus 4.6 (Thinking)",
      "GPT-OSS 120B (Medium)"
    ]);
    expect(() => parseAgyModelCatalog("Available models:\nGemini 3.5 Flash (Medium)\n")).toThrow("protocol_incompatible");
    expect(() => parseAgyModelCatalog("Gemini 3.5 Flash (Medium)\nGemini 3.5 Flash (Medium)\n"))
      .toThrow("protocol_incompatible");
  });

  it("binds immutable dated build/help/config/catalog/parser/session evidence", async () => {
    const evidence = await acceptedEvidence();
    const descriptor = createAgyHeadlessDescriptor(evidence);

    expect(descriptor).toMatchObject({
      provider: "agy",
      driverId: "agy.headless",
      revision: AGY_HEADLESS_DRIVER_REVISION,
      driverMaturity: "stable",
      model: { nativeFallbackControl: "unknown", actualModelVerification: false },
      access: {
        hostPrivileged: true,
        supports: {
          workspaceScope: ["workspace", "workspace_plus"],
          memory: ["native"],
          sandboxStrength: ["none"],
          toolPolicy: "unenforced",
          writableRoots: "unenforced"
        }
      },
      sessions: { callerSuppliedId: true, gatewayCreated: false, nativeIdCapture: false, fork: false }
    });
    expect(descriptor.operations).toEqual(expect.arrayContaining([
      { operationId: "agy.request", maturity: "stable", disposition: "exposed" },
      { operationId: "agy.resume_session", maturity: "stable", disposition: "exposed" },
      { operationId: "agy.exact_model", maturity: "experimental", disposition: "exposed" },
      { operationId: "agy.continue_session", maturity: "experimental", disposition: "catalog_only" },
      { operationId: "agy.structured_request", maturity: "gated", disposition: "catalog_only" },
      { operationId: "agy.native_agent_protocol", maturity: "experimental", disposition: "unavailable" }
    ]));
    expect(descriptor.evidence.protocolSchemaHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(descriptor)).toBe(true);
    expect(() => (descriptor.supportedBuilds as unknown[]).push({})).toThrow();
  });

  it("rejects changed build, parser, timestamp, and unknown evidence fields", async () => {
    const evidence = await acceptedEvidence();
    for (const changed of [
      { ...evidence, version: "1.1.1" },
      { ...evidence, observedAt: "not-a-time" },
      { ...evidence, modelParserHash: "f".repeat(64) },
      { ...evidence, outputParserHash: "e".repeat(64) },
      { ...evidence, unexpected: true }
    ]) {
      expect(() => createAgyHeadlessDescriptor(changed as never)).toThrow("invalid_agy_evidence");
    }
  });

  it("rejects symbol, hidden, and accessor evidence before any accessor is invoked", async () => {
    const evidence = await acceptedEvidence();
    const symbolEvidence = { ...evidence, [Symbol("hidden")]: true };
    const hiddenEvidence = { ...evidence };
    Object.defineProperty(hiddenEvidence, "hidden", { value: true, enumerable: false });
    const getter = vi.fn(() => evidence.version);
    const accessorEvidence = { ...evidence } as Record<string, unknown>;
    Object.defineProperty(accessorEvidence, "version", { get: getter, enumerable: true });

    expect(() => createAgyHeadlessDescriptor(symbolEvidence as never)).toThrow("invalid_agy_evidence");
    expect(() => createAgyHeadlessDescriptor(hiddenEvidence as never)).toThrow("invalid_agy_evidence");
    expect(() => createAgyHeadlessDescriptor(accessorEvidence as never)).toThrow("invalid_agy_evidence");
    expect(getter).not.toHaveBeenCalled();
  });

  it("rejects enumerable own __proto__ evidence as an unknown raw field", async () => {
    const evidence = withEnumerableProto({ ...await acceptedEvidence() });
    expect(() => createAgyHeadlessDescriptor(evidence as never)).toThrow("invalid_agy_evidence");
  });

  it("rejects accepted-evidence catalog drift when the version-bound raw catalog is attached", async () => {
    const evidence = await acceptedEvidence();
    const modelCatalogText = await fixture("models.txt");
    for (const changed of [
      { ...evidence, modelCatalogHash: "d".repeat(64) },
      { ...evidence, modelCatalogProbeHash: "c".repeat(64) }
    ]) {
      expect(() => createRawAgyHeadlessDriver({
        evidence: changed,
        modelCatalogText,
        inputResolver: async () => input(),
        sessionBindingResolver: async () => ({ action: "fresh" }),
        modelSelectionResolver: async () => ({}),
        workspaceBindingResolver: async spec => ({ executionCwd: spec.executionCwd, addDirs: [] }),
        executor: { run: async () => completed(await fixture("output.txt")) }
      })).toThrow("capability_drift");
    }
  });

  it("requires exact registry fingerprint and exact experimental operation opt-in", async () => {
    const evidence = await acceptedEvidence();
    const driver = await createDriver({
      inputResolver: async () => input(),
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    const registry = new DriverRegistry([driver]);
    const base = {
      provider: "agy" as const,
      driverId: "agy.headless",
      driverRevision: AGY_HEADLESS_DRIVER_REVISION,
      descriptorHash: driver.descriptor.evidence.descriptorHash,
      operationId: "agy.request",
      platform: "darwin" as const,
      architecture: "arm64" as const,
      binarySha256: evidence.binarySha256,
      adapterRevision: evidence.adapterRevision,
      fingerprints: {
        help: evidence.helpHash,
        config: evidence.configHash,
        platform: evidence.platformHash,
        adapter: evidence.adapterHash
      },
      experimentalOperationOptIns: [] as string[]
    };

    expect(registry.resolve(base)).toMatchObject({ descriptor: driver.descriptor });
    expect(() => registry.resolve({ ...base, binarySha256: "9".repeat(64) })).toThrow("capability_drift");
    expect(() => registry.resolve({ ...base, operationId: "agy.exact_model" })).toThrow("capability_unavailable");
    expect(registry.resolve({
      ...base,
      operationId: "agy.exact_model",
      experimentalOperationOptIns: ["agy.exact_model"]
    })).toMatchObject({ descriptor: driver.descriptor });
  });

  it("accepts discovery only for the complete exact snapshot including model probe evidence", async () => {
    const evidence = await acceptedEvidence();
    const driver = await createDriver({
      inputResolver: async () => input(),
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    const exact = await driver.discover({
      snapshot: discoverySnapshot(evidence),
      platform: "darwin",
      architecture: "arm64"
    });
    expect(exact).toMatchObject({ supported: true, revision: AGY_HEADLESS_DRIVER_REVISION });
    expect(exact.evidenceHashes).toEqual(expect.arrayContaining([
      evidence.modelCatalogHash,
      evidence.modelCatalogProbeHash,
      AGY_MODEL_PARSER_HASH,
      AGY_OUTPUT_PARSER_HASH,
      AGY_SESSION_ID_VALIDATOR_HASH
    ]));

    const changed = discoverySnapshot(evidence);
    changed.providers.agy.evidence[0]!.fingerprint = "0".repeat(64);
    expect((await driver.discover({ snapshot: changed, platform: "darwin", architecture: "arm64" })).supported)
      .toBe(false);
  });
});

describe("Antigravity preparation and policy boundary", () => {
  it("keeps the v1 driver inactive by default and constructs it only by explicit injection", async () => {
    expect(new AgyProvider().v1Drivers).toBeUndefined();
    const options: CreateAgyHeadlessDriverOptions = {
      evidence: await acceptedEvidence(),
      modelCatalogText: await fixture("models.txt"),
      inputResolver: async () => input(),
      sessionBindingResolver: async () => ({ action: "fresh" }),
      modelSelectionResolver: async () => ({}),
      workspaceBindingResolver: async spec => ({ executionCwd: spec.executionCwd, addDirs: [] }),
      executor: { run: async () => completed(await fixture("output.txt")) }
    };
    const provider = new AgyProvider({ v1: { headless: options } });
    expect(provider.v1Drivers).toHaveLength(1);
    expect(provider.v1Drivers?.[0]?.descriptor.driverId).toBe("agy.headless");
    expect(agyOperationDescriptors.find(item => item.operationId === "agy.sandbox"))
      .toMatchObject({ maturity: "gated", disposition: "catalog_only" });
    for (const operationId of [
      "agy.request", "agy.exact_model", "agy.resume_session", "agy.workspace",
      "agy.continue_session", "agy.review", "agy.generate_image"
    ]) {
      expect(agyOperationDescriptors.find(item => item.operationId === operationId))
        .toMatchObject({ sideEffect: "external_write" });
    }
  });

  it.each(["sensitive", "restricted"] as const)(
    "gates %s work before input/session resolution or process execution despite acknowledgements",
    async sensitivity => {
      const inputResolver = vi.fn(async () => input());
      const sessionBindingResolver = vi.fn(async () => ({ action: "fresh" } as const));
      const modelSelectionResolver = vi.fn(async () => ({}));
      const workspaceBindingResolver = vi.fn(async spec => ({ executionCwd: spec.executionCwd, addDirs: [] }));
      const executor = { run: vi.fn(async () => completed(await fixture("output.txt"))) };
      const driver = await createDriver({
        inputResolver,
        sessionBindingResolver,
        modelSelectionResolver,
        workspaceBindingResolver,
        executor
      });

      await expect(driver.prepare(operation(), {
        policy: eligiblePolicy({
          sensitivity,
          acknowledgeSensitiveStorage: true,
          acknowledgeProviderServiceRetention: true
        })
      })).rejects.toThrow("capability_gated");
      expect(inputResolver).not.toHaveBeenCalled();
      expect(sessionBindingResolver).not.toHaveBeenCalled();
      expect(modelSelectionResolver).not.toHaveBeenCalled();
      expect(workspaceBindingResolver).not.toHaveBeenCalled();
      expect(executor.run).not.toHaveBeenCalled();
    }
  );

  it("rejects the unaccepted strict full-access contract before resolving any input", async () => {
    const inputResolver = vi.fn(async () => input());
    const sessionBindingResolver = vi.fn(async () => ({ action: "fresh" } as const));
    const modelSelectionResolver = vi.fn(async () => ({}));
    const workspaceBindingResolver = vi.fn(async spec => ({ executionCwd: spec.executionCwd, addDirs: [] }));
    const executor = { run: vi.fn(async () => completed(await fixture("output.txt"))) };
    const driver = await createDriver({
      inputResolver,
      sessionBindingResolver,
      modelSelectionResolver,
      workspaceBindingResolver,
      executor
    });

    await expect(driver.prepare(operation(), {
      policy: eligiblePolicy({ nativePermissions: "full_access" })
    })).rejects.toThrow("capability_unavailable");
    expect(inputResolver).not.toHaveBeenCalled();
    expect(sessionBindingResolver).not.toHaveBeenCalled();
    expect(modelSelectionResolver).not.toHaveBeenCalled();
    expect(workspaceBindingResolver).not.toHaveBeenCalled();
    expect(executor.run).not.toHaveBeenCalled();
  });

  it("requires explicit unrestricted external-write authorization before every resolver", async () => {
    const inputResolver = vi.fn(async () => input({ mode: "accept-edits" }));
    const sessionBindingResolver = vi.fn(async () => ({ action: "fresh" } as const));
    const modelSelectionResolver = vi.fn(async () => ({}));
    const workspaceBindingResolver = vi.fn(async spec => ({ executionCwd: spec.executionCwd, addDirs: [] }));
    const driver = await createDriver({
      inputResolver,
      sessionBindingResolver,
      modelSelectionResolver,
      workspaceBindingResolver,
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({
        sideEffect: "external_write",
        sideEffectPolicy: "allow_external"
      }, { provider: "agy" })
    })).rejects.toThrow("host_privilege_acknowledgement_required");

    for (const policy of [
      eligiblePolicy({ sideEffect: "read_only", sideEffectPolicy: "read_only" }),
      eligiblePolicy({ sideEffect: "read_only", sideEffectPolicy: "allow_external" }),
      eligiblePolicy({ sideEffect: "workspace_write", sideEffectPolicy: "allow_external" }),
      eligiblePolicy({ sideEffect: "external_write", sideEffectPolicy: "allow_workspace" }),
      eligiblePolicy({ memory: "disabled" }),
      eligiblePolicy({ memory: "session_only" }),
      eligiblePolicy({ requiredSandboxStrength: "provider_policy" }),
      eligiblePolicy({ requiredSandboxStrength: "os_enforced" }),
      eligiblePolicy({ toolDenylist: ["write"] }),
      eligiblePolicy({ network: { agentToolEgress: "deny" } }),
      eligiblePolicy({
        sideEffect: "workspace_write",
        sideEffectPolicy: "allow_workspace",
        writableRoots: ["/tmp/agy-fixture-workspace"]
      }),
      eligiblePolicy({ writableRoots: ["/tmp/agy-fixture-workspace"] })
    ]) {
      await expect(driver.prepare(operation(), { policy })).rejects.toThrow("policy_denied");
    }
    expect(inputResolver).not.toHaveBeenCalled();
    expect(sessionBindingResolver).not.toHaveBeenCalled();
    expect(modelSelectionResolver).not.toHaveBeenCalled();
    expect(workspaceBindingResolver).not.toHaveBeenCalled();
  });

  it.each([undefined, "accept-edits"] as const)(
    "allows mode %s only with the explicit external-write policy",
    async mode => {
      const driver = await createDriver({
        inputResolver: async () => input({ mode }),
        executor: { run: async () => completed(await fixture("output.txt")) }
      });
      const invocation = await driver.prepare(operation(), { policy: eligiblePolicy() });
      expect(invocation.command.argv).toEqual(mode === undefined
        ? ["--print", "fixture prompt"]
        : ["--print", "fixture prompt", "--mode", "accept-edits"]);
    }
  );

  it("prepares closed-stdin host-privileged argv without sandbox and treats roots only as adapter input", async () => {
    const driver = await createDriver({
      inputResolver: async () => input({
        operationId: "agy.workspace",
        prompt: "plan this",
        mode: "plan",
        addDirs: ["/tmp/agy-extra"]
      }),
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    const invocation = await driver.prepare(operation("agy.workspace"), {
      policy: eligiblePolicy({ workspaceScope: "workspace_plus" }),
      workspaceIdentity: "cwd-1",
      routeDecisionId: "route-1"
    });

    expect(invocation.command).toEqual({
      executable: "agy",
      argv: ["--print", "plan this", "--mode", "plan", "--add-dir", "/tmp/agy-extra"],
      cwd: "/tmp/agy-fixture-workspace",
      timeoutMs: 600_000,
      maxOutputBytes: 10 * 1024 * 1024,
      stdin: "ignore",
      expectedOutputFormat: "text"
    });
    expect(invocation.command.argv).not.toContain("--sandbox");
  });

  it("validates model labels against the exact accepted catalog before process execution", async () => {
    const executor = { run: vi.fn(async () => completed(await fixture("output.txt"))) };
    const invalid = await createDriver({
      inputResolver: async () => input({ operationId: "agy.exact_model", modelLabel: "Gemini" }),
      executor
    });
    await expect(invalid.prepare(operation("agy.exact_model"), { policy: eligiblePolicy() }))
      .rejects.toThrow("model_binding_unverifiable");
    expect(executor.run).not.toHaveBeenCalled();

    const valid = await createDriver({
      inputResolver: async () => input({
        operationId: "agy.exact_model",
        modelLabel: "Gemini 3.5 Flash (High)"
      }),
      executor
    });
    const invocation = await valid.prepare(operation("agy.exact_model"), { policy: eligiblePolicy() });
    expect(invocation.command.argv).toEqual([
      "--print",
      "fixture prompt",
      "--model",
      "Gemini 3.5 Flash (High)"
    ]);
    const raw = await valid.execute(invocation, { emit: vi.fn() }, new AbortController().signal);
    const result = await valid.normalize(raw, "agy.exact_model");
    expect(result.actualModel).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("Gemini 3.5 Flash (High)");
  });

  it("rejects adapter model/root input that differs from trusted route and workspace selections", async () => {
    const modelDriver = await createDriver({
      inputResolver: async () => input({
        operationId: "agy.exact_model",
        modelLabel: "Gemini 3.5 Flash (High)"
      }),
      modelSelectionResolver: async () => ({ modelLabel: "Gemini 3.5 Flash (Medium)" }),
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(modelDriver.prepare(operation("agy.exact_model"), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");

    const workspaceDriver = await createDriver({
      inputResolver: async () => input({ operationId: "agy.workspace", addDirs: ["/tmp/agy-input"] }),
      workspaceBindingResolver: async spec => ({ executionCwd: spec.executionCwd, addDirs: ["/tmp/agy-route"] }),
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(workspaceDriver.prepare(operation("agy.workspace"), {
      policy: eligiblePolicy({ workspaceScope: "workspace_plus" })
    })).rejects.toThrow("capability_drift");
  });

  it("strictly validates every raw resolver binding before cloning or reading accessors", async () => {
    const symbolModel = { modelLabel: "Gemini 3.5 Flash (High)", [Symbol("hidden")]: true };
    const modelDriver = await createDriver({
      inputResolver: async () => input({
        operationId: "agy.exact_model",
        modelLabel: "Gemini 3.5 Flash (High)"
      }),
      modelSelectionResolver: async () => symbolModel as never,
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(modelDriver.prepare(operation("agy.exact_model"), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");

    const hiddenSession = { action: "fresh" as const };
    Object.defineProperty(hiddenSession, "hidden", { value: true, enumerable: false });
    const sessionDriver = await createDriver({
      inputResolver: async () => input(),
      sessionBindingResolver: async () => hiddenSession,
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(sessionDriver.prepare(operation(), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");

    const getter = vi.fn(() => "/tmp/agy-fixture-workspace");
    const accessorWorkspace = { addDirs: [] as string[] } as Record<string, unknown>;
    Object.defineProperty(accessorWorkspace, "executionCwd", { get: getter, enumerable: true });
    const workspaceDriver = await createDriver({
      inputResolver: async () => input(),
      workspaceBindingResolver: async () => accessorWorkspace as never,
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(workspaceDriver.prepare(operation(), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");
    expect(getter).not.toHaveBeenCalled();

    const inputGetter = vi.fn(() => "fixture prompt");
    const accessorInput = {
      operationId: "agy.request",
      session: { action: "fresh" }
    } as Record<string, unknown>;
    Object.defineProperty(accessorInput, "prompt", { get: inputGetter, enumerable: true });
    const inputDriver = await createDriver({
      inputResolver: async () => accessorInput as never,
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(inputDriver.prepare(operation(), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");
    expect(inputGetter).not.toHaveBeenCalled();

    const unknownInputDriver = await createDriver({
      inputResolver: async () => ({ ...input(), unexpected: true } as never),
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(unknownInputDriver.prepare(operation(), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");
  });

  it("preserves enumerable own __proto__ through strict cloning so every binding rejects it", async () => {
    const executor = { run: vi.fn(async () => completed(await fixture("output.txt"))) };

    const inputDriver = await createDriver({
      inputResolver: async () => withEnumerableProto(input()),
      executor
    });
    await expect(inputDriver.prepare(operation(), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");

    const sessionDriver = await createDriver({
      inputResolver: async () => input(),
      sessionBindingResolver: async () => withEnumerableProto({ action: "fresh" as const }),
      executor
    });
    await expect(sessionDriver.prepare(operation(), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");

    const modelDriver = await createDriver({
      inputResolver: async () => input({
        operationId: "agy.exact_model",
        modelLabel: "Gemini 3.5 Flash (High)"
      }),
      modelSelectionResolver: async () => withEnumerableProto({
        modelLabel: "Gemini 3.5 Flash (High)"
      }),
      executor
    });
    await expect(modelDriver.prepare(operation("agy.exact_model"), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");

    const workspaceDriver = await createDriver({
      inputResolver: async () => input(),
      workspaceBindingResolver: async spec => withEnumerableProto({
        executionCwd: spec.executionCwd,
        addDirs: []
      }),
      executor
    });
    await expect(workspaceDriver.prepare(operation(), { policy: eligiblePolicy() }))
      .rejects.toThrow("capability_drift");

    expect(executor.run).not.toHaveBeenCalled();
  });

  it("resumes only a validated caller-native id bound to the exact descriptor fingerprint", async () => {
    const evidence = await acceptedEvidence();
    const descriptor = createAgyHeadlessDescriptor(evidence);
    const trusted = {
      action: "resume" as const,
      origin: "known_native" as const,
      verifiedNativeConversationId: "agy-native-1",
      providerFingerprint: descriptor.evidence.descriptorHash
    };
    const driver = await createDriver({
      evidence,
      inputResolver: async () => input({ operationId: "agy.resume_session", session: trusted }),
      sessionBindingResolver: async () => trusted,
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(driver.prepare(operation("agy.resume_session"), {
      policy: eligiblePolicy({ continuationIntent: false })
    })).rejects.toThrow("policy_denied");
    const invocation = await driver.prepare(operation("agy.resume_session"), {
      policy: eligiblePolicy({ continuationIntent: true }),
      workspaceIdentity: "cwd-1",
      routeDecisionId: "route-1"
    });
    expect(invocation.command.argv).toEqual([
      "--print",
      "fixture prompt",
      "--conversation",
      "agy-native-1"
    ]);
  });

  it("rejects resolver spoofing, invalid ids, wrong fingerprints, and Gateway-created continuation", async () => {
    const evidence = await acceptedEvidence();
    const descriptor = createAgyHeadlessDescriptor(evidence);
    const exact = descriptor.evidence.descriptorHash;
    const base = {
      action: "resume" as const,
      origin: "known_native" as const,
      verifiedNativeConversationId: "agy-native-1",
      providerFingerprint: exact
    };
    const cases = [
      {
        inputSession: base,
        trustedSession: { ...base, verifiedNativeConversationId: "agy-native-2" },
        error: "capability_drift"
      },
      {
        inputSession: { ...base, verifiedNativeConversationId: "bad id with spaces" },
        trustedSession: { ...base, verifiedNativeConversationId: "bad id with spaces" },
        error: "session_continuation_unavailable"
      },
      {
        inputSession: { ...base, providerFingerprint: "f".repeat(64) },
        trustedSession: { ...base, providerFingerprint: "f".repeat(64) },
        error: "session_continuation_unavailable"
      },
      {
        inputSession: {
          action: "gateway_created" as const,
          origin: "gateway_created" as const,
          nativeIdentityVerified: false,
          providerFingerprint: exact
        },
        trustedSession: {
          action: "gateway_created" as const,
          origin: "gateway_created" as const,
          nativeIdentityVerified: false,
          providerFingerprint: exact
        },
        error: "session_continuation_unavailable"
      }
    ];
    for (const item of cases) {
      const driver = await createDriver({
        evidence,
        inputResolver: async () => input({ operationId: "agy.resume_session", session: item.inputSession }),
        sessionBindingResolver: async () => item.trustedSession,
        executor: { run: async () => completed(await fixture("output.txt")) }
      });
      await expect(driver.prepare(operation("agy.resume_session"), {
        policy: eligiblePolicy({ continuationIntent: true })
      })).rejects.toThrow(item.error);
    }
  });

  it("rejects route/workspace/spec drift and never accepts unbound continue or sandbox behavior", async () => {
    const resolver = vi.fn(async () => input());
    const driver = await createDriver({
      inputResolver: resolver,
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    await expect(driver.prepare({ ...operation(), driverRevision: "agy.headless-v2" }, {
      policy: eligiblePolicy()
    })).rejects.toThrow("capability_unavailable");
    await expect(driver.prepare(operation(), {
      policy: eligiblePolicy(),
      workspaceIdentity: "cwd-other"
    })).rejects.toThrow("capability_drift");
    await expect(driver.prepare(operation(), {
      policy: eligiblePolicy(),
      routeDecisionId: "route-other"
    })).rejects.toThrow("capability_drift");
  });
});

describe("Antigravity execution and public normalization", () => {
  it("returns bounded allowlisted public text/events without claiming actual model or fresh native id", async () => {
    const stdout = await fixture("output.txt");
    const emitted: unknown[] = [];
    const driver = await createDriver({
      inputResolver: async () => input(),
      executor: { run: async () => completed(stdout, { stderr: "PRIVATE_STDERR" }) },
      now: () => new Date("2026-07-13T00:00:00.000Z")
    });
    const invocation = await driver.prepare(operation(), { policy: eligiblePolicy() });
    const raw = await driver.execute(invocation, { emit: event => emitted.push(event) }, new AbortController().signal);
    const result = await driver.normalize(raw, "agy.request");

    expect(result).toMatchObject({
      provider: "agy",
      driverId: "agy.headless",
      operationId: "agy.request",
      text: stdout.trimEnd(),
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: "host_privileged_native_memory" }),
        expect.objectContaining({ code: "unenforced_isolation" })
      ])
    });
    expect(result).not.toHaveProperty("actualModel");
    expect(result).not.toHaveProperty("nativeSessionId");
    expect(JSON.stringify({ raw, result, emitted })).not.toContain("PRIVATE_STDERR");
    expect(emitted).toEqual([
      expect.objectContaining({ kind: "message_delta", payload: { text: stdout.trimEnd() } }),
      expect.objectContaining({ kind: "completed", payload: { state: "succeeded" } })
    ]);
  });

  it("redacts known secrets in public text before results and events", () => {
    const normalized = normalizeAgyOutput("public SECRET_VALUE done\n", {
      knownSecrets: ["SECRET_VALUE"],
      observedAt: "2026-07-13T00:00:00.000Z"
    });
    expect(normalized.text).toBe("public [REDACTED] done");
    expect(JSON.stringify(normalized)).not.toContain("SECRET_VALUE");
  });

  it("rejects empty, C0/C1-control-bearing, and over-cap output instead of returning raw provider data", () => {
    expect(() => normalizeAgyOutput("   \n")).toThrow("protocol_incompatible");
    expect(() => normalizeAgyOutput("public\u0000private")).toThrow("protocol_incompatible");
    expect(() => normalizeAgyOutput("public\u0085private")).toThrow("protocol_incompatible");
    expect(() => normalizeAgyOutput("public\u009bprivate")).toThrow("protocol_incompatible");
    expect(() => normalizeAgyOutput("too large", { maxBytes: 3 })).toThrow("output_overflow");
    expect(() => normalizeAgyOutput("x", { maxBytes: 1, knownSecrets: ["x"] })).toThrow("output_overflow");
  });

  it.each([
    [{ timedOut: true }, "timeout"],
    [{ cancelled: true }, "cancelled"],
    [{ outputOverflow: true }, "output_overflow"],
    [{ terminationConfirmed: false }, "provider_failure"],
    [{ exitCode: 2, stderr: "PRIVATE_FAILURE" }, "provider_failure"]
  ] as const)("fails closed for process outcome %j", async (overrides, code) => {
    const executor = { run: vi.fn(async () => completed("ignored", overrides)) };
    const driver = await createDriver({ inputResolver: async () => input(), executor });
    const invocation = await driver.prepare(operation(), { policy: eligiblePolicy() });
    const failure = await driver.execute(invocation, { emit: vi.fn() }, new AbortController().signal)
      .then(() => undefined, error => error as unknown);
    expect(failure).toMatchObject({ code });
    expect(executor.run).toHaveBeenCalledTimes(1);
  });

  it("fails cancellation before start and process exceptions without retry or fallback", async () => {
    const executor = { run: vi.fn(async () => { throw new Error("PRIVATE_PROCESS_ERROR"); }) };
    const driver = await createDriver({ inputResolver: async () => input(), executor });
    const first = await driver.prepare(operation(), { policy: eligiblePolicy() });
    const aborted = new AbortController();
    aborted.abort();
    const cancelledFailure = await driver.execute(first, { emit: vi.fn() }, aborted.signal)
      .then(() => undefined, error => error as unknown);
    expect(cancelledFailure).toMatchObject({ code: "cancelled" });
    expect(executor.run).not.toHaveBeenCalled();

    const second = await driver.prepare(operation(), { policy: eligiblePolicy() });
    const processFailure = await driver.execute(second, { emit: vi.fn() }, new AbortController().signal)
      .then(() => undefined, error => error as unknown);
    expect(processFailure).toMatchObject({ code: "provider_failure" });
    expect(executor.run).toHaveBeenCalledTimes(1);
  });

  it("does not allow invocation replay, raw-result forgery, operation mismatch, or sink failure leakage", async () => {
    const driver = await createDriver({
      inputResolver: async () => input(),
      executor: { run: async () => completed(await fixture("output.txt")) }
    });
    const invocation = await driver.prepare(operation(), { policy: eligiblePolicy() });
    const raw = await driver.execute(invocation, { emit: vi.fn() }, new AbortController().signal);
    await expect(driver.execute(invocation, { emit: vi.fn() }, new AbortController().signal))
      .rejects.toThrow("capability_drift");
    await expect(driver.normalize({ value: {}, events: [] }, "agy.request")).rejects.toThrow("capability_drift");
    await expect(driver.normalize(raw, "agy.resume_session")).rejects.toThrow("capability_drift");

    const second = await driver.prepare(operation(), { policy: eligiblePolicy() });
    const sinkFailure = await driver.execute(second, {
      emit: async () => { throw new Error("PRIVATE_SINK_FAILURE"); }
    }, new AbortController().signal).then(() => undefined, error => error as unknown);
    expect(sinkFailure).toMatchObject({ code: "provider_failure" });
  });
});
