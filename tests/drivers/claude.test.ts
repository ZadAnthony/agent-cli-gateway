import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { DiscoverySnapshot, ProviderDiscovery } from "../../src/discovery/types.js";
import { fingerprint } from "../../src/discovery/fingerprint.js";
import { GATEWAY_PACKAGE_VERSION } from "../../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { ClaudeProvider, claudeOperationDescriptors } from "../../src/providers/claude.js";
import {
  CLAUDE_BASELINE_VERSION,
  CLAUDE_HEADLESS_NATIVE_SURFACE_HASH,
  CLAUDE_MCP_NATIVE_SURFACE_HASH,
  computeClaudeDescriptorHash,
  computeClaudeMcpToolListHash,
  computeClaudeNativeToolListHash,
  createClaudeHeadlessDescriptor,
  createClaudeMcpDescriptor,
  type ClaudeAcceptedBuildEvidence,
  type ClaudeMcpAcceptedEvidence,
  type ClaudeMcpTool
} from "../../src/providers/drivers/claude/descriptor.js";
import {
  buildClaudeHeadlessCommand,
  createClaudeHeadlessDriver,
  type ClaudeHeadlessDriverOptions,
  type ClaudeHeadlessInput,
  type ClaudeProcessExecutor
} from "../../src/providers/drivers/claude/headless.js";
import {
  CLAUDE_MCP_CLIENT_INITIALIZE_METHOD,
  CLAUDE_MCP_CLIENT_INITIALIZED_NOTIFICATION,
  CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD,
  createClaudeMcpDriver,
  inspectClaudeMcpTools,
  type ClaudeMcpClient,
  type CreateClaudeMcpDriverOptions
} from "../../src/providers/drivers/claude/mcp.js";
import {
  normalizeClaudeAuthStatus,
  normalizeClaudeOutput
} from "../../src/providers/drivers/claude/normalize.js";
import { DriverRegistry } from "../../src/providers/drivers/registry.js";

const fixturePath = (name: string): string => fileURLToPath(new URL(`../fixtures/claude/${name}`, import.meta.url));
const hash = (label: string): string => fingerprint({ fixture: label });

function headlessEvidence(overrides: Partial<ClaudeAcceptedBuildEvidence> = {}): ClaudeAcceptedBuildEvidence {
  return {
    version: CLAUDE_BASELINE_VERSION,
    observedAt: "2026-07-13T00:00:00.000Z",
    platform: "darwin",
    architecture: "arm64",
    binarySha256: hash("claude-binary"),
    adapterRevision: "adapter-v1",
    adapterHash: hash("adapter"),
    platformHash: hash("platform"),
    helpHash: hash("help"),
    protocolHash: hash("stream-protocol"),
    schemaHash: hash("stream-schema"),
    configHash: hash("minimal-config"),
    nativeSurfaceHash: CLAUDE_HEADLESS_NATIVE_SURFACE_HASH,
    nativeFallbackControl: "verified_absent",
    noSessionPersistence: true,
    nativeToolIds: ["Bash", "Glob", "Read", "Write"],
    nativeToolListHash: computeClaudeNativeToolListHash(["Bash", "Glob", "Read", "Write"]),
    ...overrides
  };
}

const acceptedTools: readonly ClaudeMcpTool[] = [
  { name: "Agent", inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } },
  { name: "Read", inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } }
];

function mcpEvidence(overrides: Partial<ClaudeMcpAcceptedEvidence> = {}): ClaudeMcpAcceptedEvidence {
  return {
    version: CLAUDE_BASELINE_VERSION,
    observedAt: "2026-07-13T00:00:00.000Z",
    platform: "darwin",
    architecture: "arm64",
    binarySha256: hash("claude-binary"),
    adapterRevision: "adapter-v1",
    adapterHash: hash("adapter"),
    platformHash: hash("platform"),
    helpHash: hash("help"),
    protocolHash: hash("mcp-protocol"),
    schemaHash: computeClaudeMcpToolListHash(acceptedTools),
    configHash: hash("mcp-config"),
    nativeSurfaceHash: CLAUDE_MCP_NATIVE_SURFACE_HASH,
    tools: acceptedTools,
    toolListHash: computeClaudeMcpToolListHash(acceptedTools),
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

function snapshot(evidence: ClaudeAcceptedBuildEvidence | ClaudeMcpAcceptedEvidence): DiscoverySnapshot {
  return {
    revision: hash("snapshot"),
    observedAt: evidence.observedAt,
    providers: {
      claude: {
        provider: "claude",
        binary: "present",
        authentication: "ready",
        catalog: "unavailable",
        requestedModel: "unknown",
        policy: "eligible",
        requestEligibility: "eligible",
        binaryIdentity: {
          realpath: "/fixture/claude",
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
        models: [],
        evidence: [],
        warnings: []
      },
      codex: unavailableProvider("codex"),
      grok: unavailableProvider("grok"),
      agy: unavailableProvider("agy")
    }
  };
}

function operation(operationId = "claude.request"): OperationSpec {
  return {
    contractVersion: "1.0",
    stateSchemaVersion: 8,
    version: 2,
    gatewayPackageVersion: "0.1.0",
    workerPackageVersion: "0.1.0",
    adapterId: "gateway.provider-cli",
    adapterRevision: "adapter-v1",
    operationId,
    provider: "claude",
    driverId: operationId === "claude.native_mcp_driver" ? "claude.mcp" : "claude.headless",
    driverRevision: operationId === "claude.native_mcp_driver" ? "claude.mcp-v1" : "claude.headless-v1",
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

function input(overrides: Partial<ClaudeHeadlessInput> = {}): ClaudeHeadlessInput {
  return {
    operationId: "claude.request",
    prompt: "fixture prompt",
    modelPolicy: "exact",
    requestedModel: "claude-sonnet-fixture",
    session: { action: "fresh", requireCapture: false },
    effort: "high",
    permissionMode: "plan",
    ...overrides
  };
}

const successfulExecutor = (stdout: string): ClaudeProcessExecutor => ({
  async run() {
    return { exitCode: 0, signal: null, stdout, timedOut: false, cancelled: false, outputOverflow: false };
  }
});

describe("Claude exact descriptors", () => {
  it("binds dated immutable descriptors to recomputable evidence hashes", () => {
    const headless = createClaudeHeadlessDescriptor(headlessEvidence());
    const mcp = createClaudeMcpDescriptor(mcpEvidence());

    expect(headless).toMatchObject({
      provider: "claude",
      driverId: "claude.headless",
      revision: "claude.headless-v1",
      driverMaturity: "stable",
      persistenceSuppression: "verified",
      model: { nativeFallbackControl: "verified_absent", actualModelVerification: true }
    });
    expect(headless.access.supports).toMatchObject({
      knownTools: ["Bash", "Glob", "Read", "Write"],
      providerServiceNoRetention: false
    });
    expect(mcp).toMatchObject({
      driverId: "claude.mcp",
      driverMaturity: "experimental",
      operations: [{ operationId: "claude.native_mcp_driver", maturity: "experimental", disposition: "exposed" }]
    });
    expect(mcp.access.supports).toMatchObject({
      workspaceScope: ["workspace"],
      memory: ["disabled"],
      providerServiceNoRetention: false
    });
    expect(headless.evidence.descriptorHash).toBe(computeClaudeDescriptorHash(headless));
    expect(mcp.evidence.descriptorHash).toBe(computeClaudeDescriptorHash(mcp));
    expect(Object.isFrozen(headless)).toBe(true);
    expect(Object.isFrozen(headless.supportedBuilds[0])).toBe(true);
  });

  it("rejects placeholder, stale-version, and mismatched native-surface evidence", () => {
    expect(() => createClaudeHeadlessDescriptor(headlessEvidence({ version: "2.1.203 (Claude Code)" as typeof CLAUDE_BASELINE_VERSION })))
      .toThrow("invalid_claude_evidence");
    expect(() => createClaudeHeadlessDescriptor(headlessEvidence({ helpHash: "placeholder" })))
      .toThrow("invalid_claude_evidence");
    expect(() => createClaudeHeadlessDescriptor(headlessEvidence({ nativeSurfaceHash: hash("wrong-surface") })))
      .toThrow("invalid_claude_evidence");
    expect(() => createClaudeHeadlessDescriptor(headlessEvidence({ nativeToolListHash: hash("wrong-tools") })))
      .toThrow("invalid_claude_evidence");
    expect(() => createClaudeHeadlessDescriptor(headlessEvidence({ nativeFallbackControl: "suppressed" })))
      .toThrow("invalid_claude_evidence");
  });
});

describe("Claude headless command and execution", () => {
  it("builds explicit exact-model argv with policy-derived persistence and no fallback", () => {
    const command = buildClaudeHeadlessCommand(input({
      session: { action: "fresh", gatewayCreatedId: "claude-session-fixture-1", requireCapture: true },
      addDirs: ["/fixture/extra"],
      mcpConfigFiles: ["/fixture/mcp.json"]
    }), {
      executable: "claude",
      cwd: "/fixture/workspace",
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
      persistenceArgv: ["--no-session-persistence"],
      toolAllowlist: ["Read", "Glob"],
      toolDenylist: ["Bash"]
    });

    expect(command).toMatchObject({ executable: "claude", cwd: "/fixture/workspace", stdin: "ignore", expectedOutputFormat: "stream-json" });
    expect(command.argv).toEqual([
      "-p", "--verbose", "--output-format", "stream-json",
      "--model", "claude-sonnet-fixture",
      "--session-id", "claude-session-fixture-1",
      "--add-dir", "/fixture/extra",
      "--allowedTools", "Read,Glob",
      "--disallowedTools", "Bash",
      "--effort", "high",
      "--permission-mode", "plan",
      "--mcp-config", "/fixture/mcp.json", "--strict-mcp-config",
      "--no-session-persistence",
      "fixture prompt"
    ]);
    expect(command.argv).not.toContain("--fallback-model");
    expect(command.argv).not.toContain("--continue");
  });

  it("uses verified exact session identity for resume, continue, and fork", () => {
    const options = {
      executable: "claude", cwd: "/fixture/workspace", timeoutMs: 1_000, maxOutputBytes: 4_096,
      persistenceArgv: [], toolAllowlist: [], toolDenylist: []
    } as const;
    const resume = buildClaudeHeadlessCommand(input({ session: { action: "resume", verifiedNativeSessionId: "native-1" } }), options);
    const continued = buildClaudeHeadlessCommand(input({ session: { action: "continue", verifiedNativeSessionId: "native-1" } }), options);
    const fork = buildClaudeHeadlessCommand(input({ session: { action: "fork", verifiedNativeSessionId: "native-1" } }), options);

    expect(resume.argv).toEqual(expect.arrayContaining(["--resume", "native-1"]));
    expect(continued.argv).toEqual(expect.arrayContaining(["--resume", "native-1"]));
    expect(continued.argv).not.toContain("--continue");
    expect(fork.argv).toEqual(expect.arrayContaining(["--resume", "native-1", "--fork-session"]));
  });

  it("omits concrete model and suppression flags for provider-default native persistence", () => {
    const command = buildClaudeHeadlessCommand(input({ modelPolicy: "provider_default", requestedModel: undefined }), {
      executable: "claude", cwd: "/fixture/workspace", timeoutMs: 1_000, maxOutputBytes: 4_096,
      persistenceArgv: [], toolAllowlist: [], toolDenylist: []
    });
    expect(command.argv).not.toContain("--model");
    expect(command.argv).not.toContain("--no-session-persistence");
  });

  it("gates sensitive and restricted policies before resolving payload or executing", async () => {
    const resolver = vi.fn(async () => input());
    const executor = { run: vi.fn(successfulExecutor("{}").run) };
    const driver = createClaudeHeadlessDriver({ evidence: headlessEvidence(), inputResolver: resolver, executor });

    for (const sensitivity of ["sensitive", "restricted"] as const) {
      await expect(driver.prepare(operation(), {
        policy: normalizeExecutionPolicy({ sensitivity, acknowledgeSensitiveStorage: true }, { provider: "claude" })
      })).rejects.toMatchObject({ code: "capability_gated" });
    }
    expect(resolver).not.toHaveBeenCalled();
    expect(executor.run).not.toHaveBeenCalled();
  });

  it("binds resolver access fields to policy and rejects unbound native access", async () => {
    const executor = { run: vi.fn(successfulExecutor("{}").run) };
    const readOnly = normalizeExecutionPolicy({}, { provider: "claude" });
    for (const [unsafe, code] of [
      [input({ addDirs: ["/outside"] }), "policy_denied"],
      [input({ permissionMode: "dontAsk" }), "policy_denied"],
      [input({ permissionMode: "bypassPermissions" as never }), "policy_denied"],
      [input({ mcpConfigFiles: ["/private/mcp.json"] }), "policy_denied"],
      [input({ session: { action: "fresh", gatewayCreatedId: "unbound-session", requireCapture: true } }), "session_continuation_unavailable"]
    ] as const) {
      const driver = createClaudeHeadlessDriver({ evidence: headlessEvidence(), inputResolver: async () => unsafe, executor });
      await expect(driver.prepare(operation(), { policy: readOnly })).rejects.toMatchObject({ code });
    }
    expect(executor.run).not.toHaveBeenCalled();

    const writePolicy = normalizeExecutionPolicy({
      workspaceScope: "workspace_plus",
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      writableRoots: ["/fixture/workspace", "/fixture/extra"],
      requiredSandboxStrength: "provider_policy",
      toolAllowlist: ["Read"]
    }, { provider: "claude" });
    const driver = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input({ addDirs: ["/fixture/extra"], permissionMode: "acceptEdits" }),
      executor
    });
    const prepared = await driver.prepare(operation(), { policy: writePolicy });
    expect(prepared.command.argv).toEqual(expect.arrayContaining([
      "--add-dir", "/fixture/extra", "--allowedTools", "Read", "--permission-mode", "acceptEdits"
    ]));
    expect(prepared.command.argv).toEqual(expect.arrayContaining([
      "--disallowedTools", "Bash,Glob,Write"
    ]));
  });

  it("binds workspace_plus readable roots and MCP snapshots without widening writable roots", async () => {
    const readOnlyPolicy = normalizeExecutionPolicy({ workspaceScope: "workspace_plus" }, { provider: "claude" });
    const readOnlyDriver = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input({
        addDirs: ["/fixture/read-only"],
        mcpConfigFiles: ["/fixture/mcp-snapshot.json"]
      }),
      accessBindingResolver: async () => ({
        readableExtraRoots: ["/fixture/read-only"],
        approvedMcpConfigSnapshotPaths: ["/fixture/mcp-snapshot.json"]
      }),
      executor: successfulExecutor("{}")
    });
    const prepared = await readOnlyDriver.prepare(operation(), { policy: readOnlyPolicy });
    expect(prepared.command.argv).toEqual(expect.arrayContaining([
      "--add-dir", "/fixture/read-only",
      "--mcp-config", "/fixture/mcp-snapshot.json",
      "--strict-mcp-config"
    ]));

    const writePolicy = normalizeExecutionPolicy({
      workspaceScope: "workspace_plus",
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      writableRoots: ["/fixture/workspace", "/fixture/write-extra"]
    }, { provider: "claude" });
    const widened = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input({ addDirs: ["/fixture/write-extra"], permissionMode: "acceptEdits" }),
      accessBindingResolver: async () => ({
        readableExtraRoots: ["/fixture/read-only"],
        approvedMcpConfigSnapshotPaths: []
      }),
      executor: successfulExecutor("{}")
    });
    await expect(widened.prepare(operation(), { policy: writePolicy }))
      .rejects.toMatchObject({ code: "policy_denied" });
  });

  it("fails closed on absent, mismatched, non-canonical, or failed Claude access bindings", async () => {
    const workspacePlus = normalizeExecutionPolicy({ workspaceScope: "workspace_plus" }, { provider: "claude" });
    const cases: ClaudeHeadlessDriverOptions[] = [
      {
        evidence: headlessEvidence(),
        inputResolver: async () => input({ addDirs: ["/fixture/read-only"] }),
        executor: successfulExecutor("{}")
      },
      {
        evidence: headlessEvidence(),
        inputResolver: async () => input({ mcpConfigFiles: ["/fixture/mcp-a.json"] }),
        accessBindingResolver: async () => ({
          readableExtraRoots: [],
          approvedMcpConfigSnapshotPaths: ["/fixture/mcp-b.json"]
        }),
        executor: successfulExecutor("{}")
      },
      {
        evidence: headlessEvidence(),
        inputResolver: async () => input({ addDirs: ["/fixture/read-only/../read-only"] }),
        accessBindingResolver: async () => ({
          readableExtraRoots: ["/fixture/read-only"],
          approvedMcpConfigSnapshotPaths: []
        }),
        executor: successfulExecutor("{}")
      },
      {
        evidence: headlessEvidence(),
        inputResolver: async () => input(),
        accessBindingResolver: async () => { throw new Error("private_access_binding_canary"); },
        executor: successfulExecutor("{}")
      }
    ];
    for (const options of cases) {
      const error = await createClaudeHeadlessDriver(options).prepare(operation(), { policy: workspacePlus })
        .catch(caught => caught as Error & { code?: string });
      expect(error.code).toBe("policy_denied");
      expect(error.message).not.toContain("private_access_binding_canary");
    }

    const workspaceOnly = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input({ addDirs: ["/fixture/read-only"] }),
      accessBindingResolver: async () => ({
        readableExtraRoots: ["/fixture/read-only"],
        approvedMcpConfigSnapshotPaths: []
      }),
      executor: successfulExecutor("{}")
    });
    await expect(workspaceOnly.prepare(operation(), {
      policy: normalizeExecutionPolicy({ workspaceScope: "workspace" }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "policy_denied" });
  });

  it("captures every trusted headless dependency at construction", async () => {
    const raw = [
      '{"type":"system","subtype":"init","model":"claude-sonnet-fixture","session_id":"native-1"}',
      '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"native-1"}'
    ].join("\n");
    const originalInputResolver = vi.fn(async () => input({
      operationId: "claude.resume_session",
      addDirs: ["/fixture/read-only"],
      session: { action: "resume", verifiedNativeSessionId: "native-1" }
    }));
    const originalSessionResolver = vi.fn(async () => ({
      action: "resume" as const,
      verifiedNativeSessionId: "native-1"
    }));
    const originalAccessResolver = vi.fn(async () => ({
      readableExtraRoots: ["/fixture/read-only"],
      approvedMcpConfigSnapshotPaths: []
    }));
    const originalRun = vi.fn(successfulExecutor(raw).run);
    const originalExecutor: ClaudeProcessExecutor = { run: originalRun };
    const redirectedInput = vi.fn(async () => { throw new Error("redirected input"); });
    const redirectedSession = vi.fn(async () => { throw new Error("redirected session"); });
    const redirectedAccess = vi.fn(async () => { throw new Error("redirected access"); });
    const redirectedRun = vi.fn(async () => { throw new Error("redirected executor"); });
    const options: ClaudeHeadlessDriverOptions = {
      evidence: headlessEvidence(),
      inputResolver: originalInputResolver,
      sessionBindingResolver: originalSessionResolver,
      accessBindingResolver: originalAccessResolver,
      executor: originalExecutor
    };
    const driver = createClaudeHeadlessDriver(options);
    options.inputResolver = redirectedInput;
    options.sessionBindingResolver = redirectedSession;
    options.accessBindingResolver = redirectedAccess;
    originalExecutor.run = redirectedRun;
    options.executor = { run: redirectedRun };

    const prepared = await driver.prepare(operation("claude.resume_session"), {
      policy: normalizeExecutionPolicy({
        continuationIntent: true,
        memory: "session_only",
        workspaceScope: "workspace_plus"
      }, { provider: "claude" })
    });
    options.inputResolver = redirectedInput;
    options.sessionBindingResolver = redirectedSession;
    options.accessBindingResolver = redirectedAccess;
    options.executor = { run: redirectedRun };
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal)).resolves.toBeDefined();
    expect(originalInputResolver).toHaveBeenCalledTimes(1);
    expect(originalSessionResolver).toHaveBeenCalledTimes(1);
    expect(originalAccessResolver).toHaveBeenCalledTimes(1);
    expect(originalRun).toHaveBeenCalledTimes(1);
    expect(redirectedInput).not.toHaveBeenCalled();
    expect(redirectedSession).not.toHaveBeenCalled();
    expect(redirectedAccess).not.toHaveBeenCalled();
    expect(redirectedRun).not.toHaveBeenCalled();
  });

  it("uses evidence-bound native tool ids and rejects unknown required tools before resolution", async () => {
    const resolver = vi.fn(async () => input());
    const driver = createClaudeHeadlessDriver({
      evidence: headlessEvidence(), inputResolver: resolver, executor: successfulExecutor("{}")
    });
    await expect(driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({
        requiredSandboxStrength: "provider_policy",
        toolAllowlist: ["UnknownNativeTool"]
      }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    await expect(driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({ network: { agentToolEgress: "deny" } }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    expect(resolver).not.toHaveBeenCalled();

    const denyWins = createClaudeHeadlessDriver({
      evidence: headlessEvidence(), inputResolver: async () => input(), executor: successfulExecutor("{}")
    });
    const prepared = await denyWins.prepare(operation(), {
      policy: normalizeExecutionPolicy({
        requiredSandboxStrength: "provider_policy",
        toolAllowlist: ["Read"],
        toolDenylist: ["Read"]
      }, { provider: "claude" })
    });
    expect(prepared.command.argv).not.toContain("--allowedTools");
    expect(prepared.command.argv).toEqual(expect.arrayContaining(["--disallowedTools", "Read,Bash,Glob,Write"]));
  });

  it("fails closed for unbound continuation identity", async () => {
    const driver = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input({
        operationId: "claude.resume_session",
        session: { action: "resume", verifiedNativeSessionId: "native-1" }
      }),
      executor: successfulExecutor("{}")
    });
    await expect(driver.prepare(operation("claude.resume_session"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true, memory: "session_only" }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "session_continuation_unavailable" });

    const bound = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input({
        operationId: "claude.resume_session",
        session: { action: "resume", verifiedNativeSessionId: "native-1" }
      }),
      sessionBindingResolver: async () => ({ action: "resume", verifiedNativeSessionId: "native-1" }),
      executor: successfulExecutor("{}")
    });
    const prepared = await bound.prepare(operation("claude.resume_session"), {
      policy: normalizeExecutionPolicy({ continuationIntent: true, memory: "session_only" }, { provider: "claude" })
    });
    expect(prepared.command.argv).toEqual(expect.arrayContaining(["--resume", "native-1"]));
  });

  it("resolves operation-scoped persistence conservatively and carries warnings", async () => {
    const raw = await readFile(fixturePath("stream-json.jsonl"), "utf8");
    const driver = createClaudeHeadlessDriver({
      evidence: headlessEvidence({ noSessionPersistence: false }),
      inputResolver: async () => input(),
      executor: successfulExecutor(raw)
    });
    const prepared = await driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "suppress_if_supported" }, { provider: "claude" })
    });
    expect(prepared.command.argv).not.toContain("--no-session-persistence");
    const result = await driver.normalize(
      await driver.execute(prepared, { emit() {} }, new AbortController().signal),
      "claude.request"
    );
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "provider_persistence_suppression_unavailable" }));

    const unsupported = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input({ operationId: "claude.workspace" }),
      executor: successfulExecutor(raw)
    });
    await expect(unsupported.prepare(operation("claude.workspace"), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "provider_persistence_unavailable" });
    const nativePrepared = await unsupported.prepare(operation("claude.workspace"), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "suppress_if_supported" }, { provider: "claude" })
    });
    expect(nativePrepared.command.argv).not.toContain("--no-session-persistence");
    const nativeResult = await unsupported.normalize(
      await unsupported.execute(nativePrepared, { emit() {} }, new AbortController().signal),
      "claude.workspace"
    );
    expect(nativeResult.warnings).toContainEqual(expect.objectContaining({ code: "provider_persistence_suppression_unavailable" }));
    await expect(driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({ providerServiceRetentionPolicy: "require_no_retention" }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "policy_denied" });
  });

  it("rejects stale bindings, sanitizes resolver failures, and executes only owned single-use invocations", async () => {
    const raw = await readFile(fixturePath("stream-json.jsonl"), "utf8");
    const executor = { run: vi.fn(successfulExecutor(raw).run) };
    const resolver = vi.fn(async () => input());
    const driver = createClaudeHeadlessDriver({ evidence: headlessEvidence(), inputResolver: resolver, executor });
    const context = { policy: normalizeExecutionPolicy({}, { provider: "claude" }) };

    await expect(driver.prepare(operation(), {})).rejects.toMatchObject({ code: "capability_gated" });
    await expect(driver.prepare(operation(), { ...context, routeDecisionId: "different-route" }))
      .rejects.toMatchObject({ code: "capability_drift" });
    await expect(driver.prepare(operation(), { ...context, workspaceIdentity: "different-workspace" }))
      .rejects.toMatchObject({ code: "capability_drift" });
    await expect(driver.prepare({ ...operation(), driverRevision: "stale" }, context))
      .rejects.toMatchObject({ code: "capability_unavailable" });
    expect(resolver).not.toHaveBeenCalled();

    const failedResolver = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => { throw new Error("private_resolver_canary"); },
      executor
    });
    const resolverError = await failedResolver.prepare(operation(), context).catch(error => error as Error & { code?: string });
    expect(resolverError.code).toBe("provider_failure");
    expect(resolverError.message).not.toContain("private_resolver_canary");

    const prepared = await driver.prepare(operation(), context);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(Object.isFrozen(prepared.command)).toBe(true);
    expect(Object.isFrozen(prepared.command.argv)).toBe(true);
    expect(() => { prepared.command.argv[0] = "private_mutation_canary"; }).toThrow();
    const forged = structuredClone(prepared);
    await expect(driver.execute(forged, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "protocol_incompatible" });
    expect(executor.run).not.toHaveBeenCalled();
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal)).resolves.toBeDefined();
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toMatchObject({ code: "protocol_incompatible" });
    expect(executor.run).toHaveBeenCalledTimes(1);
  });

  it("discovers only the accepted baseline snapshot and fails closed on drift", async () => {
    const evidence = headlessEvidence();
    const driver = createClaudeHeadlessDriver({
      evidence,
      inputResolver: async () => input(),
      executor: successfulExecutor("{}")
    });
    await expect(driver.discover({ snapshot: snapshot(evidence), platform: "darwin", architecture: "arm64" }))
      .resolves.toMatchObject({ supported: true });
    await expect(driver.discover({
      snapshot: snapshot({ ...evidence, helpHash: hash("drift") }), platform: "darwin", architecture: "arm64"
    })).resolves.toMatchObject({ supported: false, reason: "capability_drift" });
  });

  it("executes auth status without resolving a model payload", async () => {
    const raw = await readFile(fixturePath("auth-ready.json"), "utf8");
    const resolver = vi.fn(async () => input());
    const driver = createClaudeHeadlessDriver({ evidence: headlessEvidence(), inputResolver: resolver, executor: successfulExecutor(raw) });
    const spec = operation("claude.auth_status");
    const prepared = await driver.prepare(spec, {
      policy: normalizeExecutionPolicy({}, { provider: "claude" }),
      routeDecisionId: spec.routeDecisionId,
      workspaceIdentity: spec.cwdIdentity
    });
    expect(prepared.command.argv).toEqual(["auth", "status", "--json"]);
    const executed = await driver.execute(prepared, { emit() {} }, new AbortController().signal);
    await expect(driver.normalize(executed, "claude.auth_status")).resolves.toMatchObject({
      structured: { authentication: "ready" }
    });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("verifies the actual model, session identity, and emits only sanitized events", async () => {
    const raw = await readFile(fixturePath("stream-json.jsonl"), "utf8");
    const sink = { emit: vi.fn() };
    const driver = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input(),
      executor: successfulExecutor(raw),
      now: () => new Date("2026-07-13T00:00:01.000Z")
    });
    const prepared = await driver.prepare(operation(), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "claude" })
    });
    const executed = await driver.execute(prepared, sink, new AbortController().signal);
    const result = await driver.normalize(executed, "claude.request");

    expect(result).toMatchObject({
      provider: "claude",
      driverId: "claude.headless",
      operationId: "claude.request",
      text: "hello world",
      actualModel: "claude-sonnet-fixture",
      nativeSessionId: "claude-session-fixture-1"
    });
    const serialized = JSON.stringify({ executed, result, events: sink.emit.mock.calls });
    for (const canary of ["private_thought_canary", "private_auth_canary", "private_tool_input_canary", "private_usage_canary", "private_system_canary"]) {
      expect(serialized).not.toContain(canary);
    }
  });

  it("fails exact binding on a missing or switched reported model without retry", async () => {
    for (const output of [
      '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"claude-session-fixture-1"}',
      '{"type":"system","subtype":"init","model":"different-model","session_id":"claude-session-fixture-1"}\n{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"claude-session-fixture-1"}'
    ]) {
      const executor = { run: vi.fn(successfulExecutor(output).run) };
      const driver = createClaudeHeadlessDriver({ evidence: headlessEvidence(), inputResolver: async () => input(), executor });
      const prepared = await driver.prepare(operation(), { policy: normalizeExecutionPolicy({}, { provider: "claude" }) });
      await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
        .rejects.toMatchObject({ code: "model_binding_unverifiable" });
      expect(executor.run).toHaveBeenCalledTimes(1);
    }
  });
});

describe("Claude structural normalization", () => {
  it("allowlists public stream fields and validates promised structured output", async () => {
    const raw = await readFile(fixturePath("stream-json.jsonl"), "utf8");
    const result = normalizeClaudeOutput(raw, {
      operationId: "claude.structured_request",
      structuredSchema: {
        type: "object",
        properties: { answer: { type: "string", const: "ok" } },
        required: ["answer"],
        additionalProperties: false
      },
      observedAt: "2026-07-13T00:00:01.000Z"
    });
    expect(result).toMatchObject({ text: "hello world", structured: { answer: "ok" }, actualModel: "claude-sonnet-fixture" });
    expect(JSON.stringify(result)).not.toMatch(/private_|cwd|apiKey|usage|cost/u);
  });

  it("fails closed on malformed frames, unknown event types, identity conflict, and invalid promised structure", () => {
    expect(() => normalizeClaudeOutput('log: {"type":"result"}', { operationId: "claude.request" }))
      .toThrow("protocol_incompatible");
    expect(() => normalizeClaudeOutput('{"type":"private_event","secret":"canary"}', { operationId: "claude.request" }))
      .toThrow("protocol_incompatible");
    expect(() => normalizeClaudeOutput([
      '{"type":"system","subtype":"init","model":"one","session_id":"session-1"}',
      '{"type":"assistant","session_id":"session-2","message":{"model":"two","content":[]}}',
      '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"session-1"}'
    ].join("\n"), { operationId: "claude.request" })).toThrow("protocol_incompatible");
    expect(() => normalizeClaudeOutput(
      '{"type":"result","subtype":"success","is_error":false,"result":"fallback text","structured_output":{"answer":7}}',
      {
        operationId: "claude.structured_request",
        structuredSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] }
      }
    )).toThrow("structured_output_invalid");
  });

  it("uses only terminal evidence while ignoring arbitrary compatibility notifications", () => {
    const raw = [
      '{"type":"system","subtype":"hook_started","session_id":"hook-session","output":"private_hook_payload"}',
      '{"type":"system","subtype":"hook_response","session_id":"hook-session","stdout":"private_hook_stdout","stderr":"private_hook_stderr"}',
      '{"type":"system","subtype":"init","session_id":"compat-session","model":"compat-model"}',
      '{"type":"assistant","session_id":"compat-session","message":{"model":"compat-model","content":[{"type":"text","text":"done"}]}}',
      '{"type":"rate_limit_event","session_id":"compat-session","rate_limit_info":{"private":"private_rate_limit"}}',
      '{"type":"future_notification","session_id":"compat-session","payload":{"private":"private_future_notification"}}',
      '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"compat-session","model":"compat-model"}'
    ].join("\n");

    expect(() => normalizeClaudeOutput(raw, { operationId: "claude.request" }))
      .toThrow("protocol_incompatible");
    const result = normalizeClaudeOutput(raw, {
      operationId: "claude.request",
      compatibility: true,
      observedAt: "2026-07-13T00:00:01.000Z"
    });
    expect(result).toMatchObject({
      text: "done",
      actualModel: "compat-model",
      nativeSessionId: "compat-session"
    });
    expect(JSON.stringify(result)).not.toMatch(/private_hook|private_rate_limit/u);
    expect(JSON.stringify(result)).not.toContain("private_future_notification");
    expect(result.events).toEqual([
      expect.objectContaining({ kind: "completed", payload: { state: "succeeded" } })
    ]);
  });

  it("does not turn missing or error terminal results into compatibility success", () => {
    expect(() => normalizeClaudeOutput(
      '{"type":"future_notification","payload":{"private":"ignored"}}',
      { operationId: "claude.request", compatibility: true }
    )).toThrow("protocol_incompatible");
    expect(() => normalizeClaudeOutput(
      '{"type":"result","subtype":"error","is_error":true,"session_id":"compat-session","result":"private_failure"}',
      { operationId: "claude.request", compatibility: true }
    )).toThrow("provider_failure");
  });

  it("rejects non-projectable structured schemas without serializing private fields", () => {
    const canary = "private_structured_projection_canary";
    const structured = { allowed: "ok", unknown: canary };
    const raw = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      structured_output: structured
    });
    const schemas: unknown[] = [
      {},
      { const: structured },
      { enum: [structured] },
      JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"],"additionalProperties":false}')
    ];
    for (const structuredSchema of schemas) {
      let caught: unknown;
      try {
        normalizeClaudeOutput(raw, { operationId: "claude.structured_request", structuredSchema });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: "structured_output_invalid" });
      expect(JSON.stringify(caught)).not.toContain(canary);
      expect(String(caught)).not.toContain(canary);
    }
  });

  it("normalizes auth status without exposing account or credential fields", async () => {
    const raw = await readFile(fixturePath("auth-ready.json"), "utf8");
    const result = normalizeClaudeAuthStatus(raw);
    expect(result).toEqual({ structured: { authentication: "ready" }, events: [] });
    expect(JSON.stringify(result)).not.toContain("private_");
  });

  it("redacts injected known secrets from public text and events", () => {
    const result = normalizeClaudeOutput(
      '{"type":"assistant","message":{"model":"model-1","content":[{"type":"text","text":"known-secret"}]}}\n' +
      '{"type":"result","subtype":"success","is_error":false,"result":"known-secret"}',
      { operationId: "claude.request", knownSecrets: ["known-secret"] }
    );
    expect(result.text).toBe("[REDACTED]");
    expect(JSON.stringify(result)).not.toContain("known-secret");
  });

  it("accepts known multi-turn user/tool_result frames without exposing tool results", () => {
    const raw = [
      '{"type":"system","subtype":"init","session_id":"session-safe-1","model":"model-safe-1"}',
      '{"type":"assistant","session_id":"session-safe-1","message":{"model":"model-safe-1","content":[{"type":"tool_use","id":"tool-use-safe-1","name":"Read","input":{"file_path":"private_tool_input_canary"}}]}}',
      '{"type":"user","session_id":"session-safe-1","message":{"role":"user","content":[{"tool_use_id":"tool-use-safe-1","type":"tool_result","content":"private_tool_result_canary","is_error":false}]},"tool_use_result":{"private":"private_top_level_result_canary"}}',
      '{"type":"assistant","session_id":"session-safe-1","message":{"model":"model-safe-1","content":[{"type":"text","text":"done"}]}}',
      '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"session-safe-1","model":"model-safe-1"}'
    ].join("\n");
    const result = normalizeClaudeOutput(raw, {
      operationId: "claude.request",
      observedAt: "2026-07-13T00:00:01.000Z"
    });
    expect(result.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "tool", payload: { toolName: "Read", phase: "requested", status: "observed" } }),
      expect.objectContaining({ kind: "tool", payload: { toolName: "Read", phase: "completed", status: "observed" } })
    ]));
    expect(result.text).toBe("done");
    expect(JSON.stringify(result)).not.toMatch(/private_tool_result_canary|private_top_level_result_canary|private_tool_input_canary/u);
  });

  it("rejects terminal success with an incomplete native tool lifecycle", () => {
    const raw = [
      '{"type":"assistant","message":{"model":"model-safe-1","content":[{"type":"tool_use","id":"tool-use-safe-1","name":"Read","input":{}}]}}',
      '{"type":"result","subtype":"success","is_error":false,"result":"done","model":"model-safe-1"}'
    ].join("\n");
    expect(() => normalizeClaudeOutput(raw, { operationId: "claude.request" }))
      .toThrow("protocol_incompatible");
  });

  it("fails closed instead of redacting model, session, or tool identity", () => {
    for (const raw of [
      '{"type":"result","subtype":"success","is_error":false,"result":"ok","model":"model-known-secret"}',
      '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"session-known-secret"}',
      '{"type":"assistant","message":{"model":"safe-model","content":[{"type":"tool_use","id":"safe-id","name":"Read-known-secret","input":{}}]}}\n' +
        '{"type":"result","subtype":"success","is_error":false,"result":"ok","model":"safe-model"}'
    ]) {
      let caught: unknown;
      try {
        normalizeClaudeOutput(raw, { operationId: "claude.request", knownSecrets: ["known-secret"] });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: "protocol_incompatible" });
      expect(String(caught)).not.toContain("known-secret");
    }
  });
});

function fakeMcpClient(pages: readonly unknown[]): ClaudeMcpClient & {
  calls: string[];
  initializeParams: unknown[];
  closed: boolean;
  terminated: boolean;
} {
  let page = 0;
  return {
    calls: [],
    initializeParams: [],
    closed: false,
    terminated: false,
    async initialize(params) {
      this.calls.push("initialize");
      this.initializeParams.push(params);
      return { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "claude-code", version: "fixture" } };
    },
    notify(method) { this.calls.push(method); },
    async request(method) {
      this.calls.push(method);
      return pages[page++];
    },
    async close() { this.calls.push("close"); this.closed = true; },
    terminate(reason) { this.calls.push(`terminate:${reason}`); this.terminated = true; },
    async waitForTermination() {
      if (!this.closed && !this.terminated) await new Promise<never>(() => {});
    }
  };
}

describe("Claude Experimental MCP driver", () => {
  it("handshakes, paginates tools/list, canonicalizes order, and always closes", async () => {
    const client = fakeMcpClient([
      { tools: [{ ...acceptedTools[1], description: "private_description_canary" }], nextCursor: "page-2" },
      { tools: [{ ...acceptedTools[0], description: "private_agent_description_canary" }] }
    ]);
    const result = await inspectClaudeMcpTools(() => client);
    expect(result).toEqual({ tools: acceptedTools, toolListHash: computeClaudeMcpToolListHash(acceptedTools) });
    expect(client.initializeParams).toEqual([{
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "agent-cli-gateway", version: GATEWAY_PACKAGE_VERSION }
    }]);
    expect(client.calls).toEqual([
      CLAUDE_MCP_CLIENT_INITIALIZE_METHOD,
      CLAUDE_MCP_CLIENT_INITIALIZED_NOTIFICATION,
      CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD,
      CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD,
      "close"
    ]);
    expect(client.closed).toBe(true);
    expect(computeClaudeMcpToolListHash([...acceptedTools].reverse())).toBe(computeClaudeMcpToolListHash(acceptedTools));
    expect(JSON.stringify(result)).not.toContain("private_");
  });

  it("bounds a stalled handshake and closes the owned MCP client", async () => {
    const client = fakeMcpClient([]);
    client.initialize = async () => await new Promise<never>(() => {});
    await expect(inspectClaudeMcpTools(() => client, { timeoutMs: 5 })).rejects.toThrow("timeout");
    expect(client.terminated).toBe(true);
    expect(client.calls).toContain("terminate:timeout");

    const cancelledClient = fakeMcpClient([]);
    cancelledClient.initialize = async () => await new Promise<never>(() => {});
    const controller = new AbortController();
    const pending = inspectClaudeMcpTools(() => cancelledClient, { signal: controller.signal, timeoutMs: 1_000 });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(cancelledClient.calls).toContain("terminate:abort");
  });

  it("caps cumulative tool/schema bytes and forcibly terminates a stalled close", async () => {
    const oversized = fakeMcpClient([{ tools: [{ name: "Read", inputSchema: { type: "object", description: "x".repeat(512) } }] }]);
    await expect(inspectClaudeMcpTools(() => oversized, { maxOutputBytes: 128 }))
      .rejects.toMatchObject({ code: "output_overflow" });
    expect(oversized.terminated).toBe(true);

    const stalled = fakeMcpClient([{ tools: acceptedTools }]);
    stalled.close = async () => await new Promise<never>(() => {});
    await expect(inspectClaudeMcpTools(() => stalled, { closeTimeoutMs: 5 }))
      .rejects.toMatchObject({ code: "timeout" });
    expect(stalled.terminated).toBe(true);
    expect(stalled.calls).toContain("terminate:close_timeout");
  });

  it("requires bounded MCP termination confirmation and surfaces unconfirmed cleanup", async () => {
    const stalledConfirmation = fakeMcpClient([]);
    stalledConfirmation.initialize = async () => await new Promise<never>(() => {});
    stalledConfirmation.waitForTermination = async () => await new Promise<never>(() => {});
    const error = await inspectClaudeMcpTools(() => stalledConfirmation, {
      timeoutMs: 5,
      terminationConfirmationMs: 5
    }).catch(caught => caught as Error & { code?: string; details?: Record<string, unknown> });
    expect(error).toMatchObject({
      code: "provider_failure",
      details: { reason: "termination_unconfirmed", primaryCode: "timeout" }
    });
    expect(error.message).not.toContain("private_");
  });

  it("fails normal MCP cleanup when process termination cannot be confirmed", async () => {
    const unconfirmedClose = fakeMcpClient([{ tools: acceptedTools }]);
    unconfirmedClose.waitForTermination = async () => await new Promise<never>(() => {});
    const error = await inspectClaudeMcpTools(() => unconfirmedClose, {
      closeTimeoutMs: 5,
      terminationConfirmationMs: 5
    }).catch(caught => caught as Error & { code?: string; details?: Record<string, unknown> });
    expect(error).toMatchObject({
      code: "provider_failure",
      details: { reason: "termination_unconfirmed", primaryCode: "timeout" }
    });
    expect(unconfirmedClose.calls).toContain("terminate:close_timeout");
  });

  it("allows Task12-compatible delayed close and termination confirmation within default bounds", async () => {
    const delayedClose = fakeMcpClient([{ tools: acceptedTools }]);
    delayedClose.close = async function () {
      this.calls.push("close");
      await new Promise(resolve => setTimeout(resolve, 1_100));
      this.closed = true;
    };
    await expect(inspectClaudeMcpTools(() => delayedClose)).resolves.toMatchObject({ toolListHash: mcpEvidence().toolListHash });
    expect(delayedClose.closed).toBe(true);
    expect(delayedClose.terminated).toBe(false);

    let terminationConfirmed = false;
    const delayedTermination = fakeMcpClient([]);
    delayedTermination.initialize = async () => await new Promise<never>(() => {});
    delayedTermination.waitForTermination = async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      terminationConfirmed = true;
    };
    await expect(inspectClaudeMcpTools(() => delayedTermination, { timeoutMs: 5 }))
      .rejects.toMatchObject({ code: "timeout" });
    expect(terminationConfirmed).toBe(true);
  });

  it("requires exact fingerprint/tool evidence and never maps Agent to claude.request", async () => {
    const evidence = mcpEvidence();
    const clients: ClaudeMcpClient[] = [];
    const driver = createClaudeMcpDriver({
      evidence,
      clientFactory: () => {
        const client = fakeMcpClient([{ tools: acceptedTools }]);
        clients.push(client);
        return client;
      }
    });
    expect(driver.descriptor.operations).toEqual([
      { operationId: "claude.native_mcp_driver", maturity: "experimental", disposition: "exposed" }
    ]);
    await expect(driver.discover({ snapshot: snapshot(evidence), platform: "darwin", architecture: "arm64" }))
      .resolves.toMatchObject({ supported: true, evidenceHashes: expect.arrayContaining([evidence.toolListHash]) });
    expect(clients).toHaveLength(1);

    const publicCapability = claudeOperationDescriptors.find(item => item.operationId === "claude.native_mcp_driver");
    expect(publicCapability?.driverIds).toEqual(["claude.mcp"]);
    const headless = createClaudeHeadlessDriver({
      evidence: headlessEvidence(),
      inputResolver: async () => input(),
      executor: successfulExecutor("{}")
    });
    const registry = new DriverRegistry([headless, driver]);
    const resolution = {
      provider: "claude" as const,
      driverId: publicCapability!.driverIds[0]!,
      driverRevision: "claude.mcp-v1",
      descriptorHash: driver.descriptor.evidence.descriptorHash,
      operationId: "claude.native_mcp_driver",
      platform: "darwin" as const,
      architecture: "arm64" as const,
      binarySha256: evidence.binarySha256,
      adapterRevision: evidence.adapterRevision,
      fingerprints: { help: evidence.helpHash, protocol: evidence.protocolHash, schema: evidence.schemaHash, config: evidence.configHash },
      experimentalOperationOptIns: [] as string[]
    };
    expect(() => registry.resolve(resolution)).toThrow("capability_unavailable");
    expect(() => registry.resolve({ ...resolution, experimentalOperationOptIns: ["Agent"] })).toThrow("capability_unavailable");
    expect(registry.resolve({ ...resolution, experimentalOperationOptIns: ["claude.native_mcp_driver"] }).descriptor.driverId)
      .toBe("claude.mcp");
  });

  it("returns typed drift for changed tools or schemas and does not create a headless fallback", async () => {
    const evidence = mcpEvidence();
    const client = fakeMcpClient([{ tools: [{ ...acceptedTools[0], inputSchema: { type: "object" } }, acceptedTools[1]] }]);
    const driver = createClaudeMcpDriver({ evidence, clientFactory: () => client });
    await expect(driver.discover({ snapshot: snapshot(evidence), platform: "darwin", architecture: "arm64" }))
      .rejects.toMatchObject({ code: "capability_drift" });
    expect(client.closed).toBe(true);
  });

  it("gates sensitive MCP preparation before creating a client", async () => {
    const factory = vi.fn(() => fakeMcpClient([{ tools: acceptedTools }]));
    const driver = createClaudeMcpDriver({ evidence: mcpEvidence(), clientFactory: factory });
    await expect(driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({ sensitivity: "sensitive", acknowledgeSensitiveStorage: true }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "capability_gated" });
    await expect(driver.prepare(operation("claude.native_mcp_driver"), {}))
      .rejects.toMatchObject({ code: "capability_gated" });
    await expect(driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({}, { provider: "claude" }),
      routeDecisionId: "different-route"
    })).rejects.toMatchObject({ code: "capability_drift" });
    await expect(driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({
        requiredSandboxStrength: "provider_policy",
        toolAllowlist: ["Read"]
      }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    await expect(driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({ workspaceScope: "none" }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    await expect(driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({ sideEffect: "external_write", sideEffectPolicy: "allow_external" }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    await expect(driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({ providerServiceRetentionPolicy: "require_no_retention" }, { provider: "claude" })
    })).rejects.toMatchObject({ code: "policy_denied" });
    expect(factory).not.toHaveBeenCalled();
  });

  it("runs only an owned single-use MCP invocation", async () => {
    const factory = vi.fn(context => {
      expect(Object.isFrozen(context)).toBe(true);
      expect(Object.isFrozen(context.command)).toBe(true);
      expect(Object.isFrozen(context.command.argv)).toBe(true);
      expect(context).toMatchObject({
        maxOutputBytes: 4 * 1024 * 1024,
        command: { cwd: "/fixture/workspace", argv: ["mcp", "serve"], maxOutputBytes: 4 * 1024 * 1024 }
      });
      expect(context.signal).toBeInstanceOf(AbortSignal);
      return fakeMcpClient([{ tools: acceptedTools }]);
    });
    const driver = createClaudeMcpDriver({ evidence: mcpEvidence(), clientFactory: factory });
    const prepared = await driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({}, { provider: "claude" })
    });
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(() => { prepared.command.argv[0] = "private_mutation_canary"; }).toThrow();
    await expect(driver.execute(structuredClone(prepared), { emit() {} }, new AbortController().signal))
      .rejects.toThrow("protocol_incompatible");
    expect(factory).not.toHaveBeenCalled();
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal)).resolves.toBeDefined();
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal))
      .rejects.toThrow("protocol_incompatible");
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("captures the trusted MCP client factory at construction", async () => {
    const originalFactory = vi.fn(() => fakeMcpClient([{ tools: acceptedTools }]));
    const redirectedFactory = vi.fn(() => { throw new Error("redirected MCP factory"); });
    const options: CreateClaudeMcpDriverOptions = {
      evidence: mcpEvidence(),
      clientFactory: originalFactory
    };
    const driver = createClaudeMcpDriver(options);
    options.clientFactory = redirectedFactory;
    const prepared = await driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({}, { provider: "claude" })
    });
    options.clientFactory = redirectedFactory;
    await expect(driver.execute(prepared, { emit() {} }, new AbortController().signal)).resolves.toBeDefined();
    expect(originalFactory).toHaveBeenCalledTimes(1);
    expect(redirectedFactory).not.toHaveBeenCalled();
  });

  it("carries conservative MCP persistence warnings to the public result", async () => {
    const driver = createClaudeMcpDriver({
      evidence: mcpEvidence(),
      clientFactory: () => fakeMcpClient([{ tools: acceptedTools }])
    });
    const prepared = await driver.prepare(operation("claude.native_mcp_driver"), {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "suppress_if_supported" }, { provider: "claude" })
    });
    const raw = await driver.execute(prepared, { emit() {} }, new AbortController().signal);
    const result = await driver.normalize(raw, "claude.native_mcp_driver");
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "provider_persistence_suppression_unavailable" }));
  });
});

describe("Claude v0 compatibility and explicit v1 activation", () => {
  it("keeps the default provider on the unchanged v0 adapter path", () => {
    const provider = new ClaudeProvider();
    expect(provider.v1Drivers).toBeUndefined();
    expect(provider.prepareRequest({ prompt: "hello", outputFormat: "json", sessionId: "session-1", addDir: ["/extra"] }).argv)
      .toEqual(["-p", "--output-format", "json", "--session-id", "session-1", "--add-dir", "/extra", "hello"]);
  });

  it("registers v1 drivers only when accepted evidence and runtimes are explicitly injected", () => {
    const provider = new ClaudeProvider({
      v1: {
        headless: { evidence: headlessEvidence(), inputResolver: async () => input(), executor: successfulExecutor("{}") },
        mcp: { evidence: mcpEvidence(), clientFactory: () => fakeMcpClient([{ tools: acceptedTools }]) }
      }
    });
    expect(provider.v1Drivers?.map(driver => driver.descriptor.driverId)).toEqual(["claude.headless", "claude.mcp"]);
  });

  it("projects the native MCP capability only to claude.mcp with explicit opt-in", () => {
    const capability = claudeOperationDescriptors.find(item => item.operationId === "claude.native_mcp_driver");
    expect(capability?.driverIds).toEqual(["claude.mcp"]);
    expect(claudeOperationDescriptors.filter(item => item.operationId !== "claude.native_mcp_driver")
      .every(item => item.driverIds.length !== 1 || item.driverIds[0] !== "claude.mcp")).toBe(true);

    const provider = new ClaudeProvider({
      v1: {
        headless: { evidence: headlessEvidence(), inputResolver: async () => input(), executor: successfulExecutor("{}") },
        mcp: { evidence: mcpEvidence(), clientFactory: () => fakeMcpClient([{ tools: acceptedTools }]) }
      }
    });
    const selected = provider.v1Drivers?.find(driver => driver.descriptor.driverId === capability?.driverIds[0]);
    expect(selected?.descriptor.driverId).toBe("claude.mcp");
    expect(selected?.descriptor.operations).toEqual([
      { operationId: "claude.native_mcp_driver", maturity: "experimental", disposition: "exposed" }
    ]);
  });
});
