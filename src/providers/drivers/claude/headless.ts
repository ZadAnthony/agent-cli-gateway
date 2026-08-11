import { isAbsolute, resolve, sep } from "node:path";

import { evaluateDriverPolicy } from "../../../policy/evaluate.js";
import type { NormalizedExecutionPolicy } from "../../../policy/types.js";
import {
  PersistencePolicyError,
  resolvePersistencePolicy,
  type PersistenceEvidence,
  type ResolvedPersistencePolicy
} from "../../../persistence/policy.js";
import { PROVIDER_ADAPTER_ID } from "../../../jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../../jobs/types.js";
import type { PreparedCommand, ProviderWarning } from "../../../types.js";
import type { InvocationProcessHost } from "../../../process/invocationProcessHost.js";
import { bindModel, verifyActualModel, type ModelBinding } from "../modelBinding.js";
import {
  type DiscoveryContext,
  type DriverDiscoveryEvidence,
  type DriverEventSink,
  type DriverExecutionContext,
  type DriverRawResult,
  type PreparedInvocation,
  type ProviderDriver,
  type ProviderPublicResult
} from "../types.js";
import {
  compatibilityEvidenceHashes,
  discoveryEvidenceFromMatch,
  matchDiscoveryEvidence
} from "../registry.js";
import {
  createClaudeHeadlessDescriptor,
  type ClaudeAcceptedBuildEvidence
} from "./descriptor.js";
import {
  ClaudeDriverError,
  normalizeClaudeAuthStatus,
  normalizeClaudeOutput,
  type ClaudeNormalizedOutput
} from "./normalize.js";

const HEADLESS_OPERATIONS = new Set([
  "claude.auth_status",
  "claude.request",
  "claude.stream",
  "claude.structured_request",
  "claude.exact_model",
  "claude.resume_session",
  "claude.continue_session",
  "claude.capture_session",
  "claude.fork_session",
  "claude.workspace"
]);

const PERMISSION_MODES = new Set(["default", "acceptEdits", "plan", "dontAsk"]);
const EFFORTS = new Set(["low", "medium", "high", "max"]);

export type ClaudeSessionInput =
  | { action: "fresh"; gatewayCreatedId?: string; requireCapture: boolean }
  | { action: "resume" | "continue" | "fork"; verifiedNativeSessionId: string };

export interface ClaudeHeadlessInput {
  operationId: string;
  prompt: string;
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
  structuredSchema?: unknown;
  session: ClaudeSessionInput;
  addDirs?: readonly string[];
  effort?: "low" | "medium" | "high" | "max";
  permissionMode?: "default" | "acceptEdits" | "plan" | "dontAsk";
  mcpConfigFiles?: readonly string[];
}

export interface ClaudeProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  timedOut: boolean;
  cancelled: boolean;
  outputOverflow: boolean;
  terminationConfirmed?: boolean;
}

export interface ClaudeProcessExecutor {
  run(command: PreparedCommand, signal: AbortSignal, processHost?: InvocationProcessHost): Promise<ClaudeProcessResult>;
}

export type ClaudeHeadlessInputResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<ClaudeHeadlessInput>;

/** A separately injected, route-plan-owned binding for non-fresh session ids. */
export type ClaudeSessionBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<ClaudeSessionInput>;

/** Route/context-owned filesystem and MCP snapshot bindings for Claude CLI flags. */
export interface ClaudeAccessBinding {
  readonly readableExtraRoots: readonly string[];
  readonly approvedMcpConfigSnapshotPaths: readonly string[];
}

export type ClaudeAccessBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<ClaudeAccessBinding>;

export interface ClaudeHeadlessCommandOptions {
  executable: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  persistenceArgv: readonly string[];
  toolAllowlist: readonly string[];
  toolDenylist: readonly string[];
}

export interface ClaudeHeadlessDriverOptions {
  evidence: ClaudeAcceptedBuildEvidence;
  inputResolver: ClaudeHeadlessInputResolver;
  executor: ClaudeProcessExecutor;
  executable?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  now?: () => Date;
  knownSecrets?: readonly string[];
  sessionBindingResolver?: ClaudeSessionBindingResolver;
  accessBindingResolver?: ClaudeAccessBindingResolver;
}

interface ClaudePreparedMetadata {
  version: 1;
  operationId: string;
  modelBinding: ModelBinding | null;
  structuredSchema?: unknown;
  session?: ClaudeSessionInput;
  warnings: readonly ProviderWarning[];
}

interface ClaudePreparedInvocation extends PreparedInvocation {
  claude: ClaudePreparedMetadata;
}

interface ClaudePublicValue {
  operationId: string;
  text?: string;
  structured?: unknown;
  actualModel?: string;
  nativeSessionId?: string;
  warnings: readonly ProviderWarning[];
}

interface ClaudeExecutionSnapshot {
  readonly command: PreparedCommand;
  readonly claude: ClaudePreparedMetadata;
}

function fail(code: ConstructorParameters<typeof ClaudeDriverError>[0], message: string): never {
  throw new ClaudeDriverError(code, message);
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

function immutableClone<T>(value: T, field: string): T {
  try {
    return deepFreeze(structuredClone(value));
  } catch {
    return fail("protocol_incompatible", `${field} is not immutable JSON data`);
  }
}

function immutableCommand(command: PreparedCommand): PreparedCommand {
  return deepFreeze({
    ...command,
    argv: [...command.argv],
    ...(command.env === undefined ? {} : { env: { ...command.env } })
  });
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function canonicalPaths(values: readonly string[] | undefined, field: string): string[] {
  const paths = uniqueTokens(values, field).map(value => {
    if (!isAbsolute(value)) fail("policy_denied", `${field} must be absolute`);
    return resolve(value);
  }).sort((left, right) => left.localeCompare(right));
  if (new Set(paths).size !== paths.length) fail("policy_denied", `${field} contains equivalent duplicate paths`);
  return paths;
}

function canonicalBoundPaths(values: readonly string[] | undefined, field: string): string[] {
  const paths = uniqueTokens(values, field).map(value => {
    if (!isAbsolute(value)) fail("policy_denied", `${field} must be absolute`);
    const canonical = resolve(value);
    if (canonical !== value) fail("policy_denied", `${field} must use canonical paths`);
    return canonical;
  });
  if (new Set(paths).size !== paths.length) fail("policy_denied", `${field} contains equivalent duplicate paths`);
  const sorted = [...paths].sort((left, right) => left.localeCompare(right));
  if (!sameStrings(paths, sorted)) fail("policy_denied", `${field} must use canonical order`);
  return paths;
}

function pathWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

function safeToken(value: string, field: string, maxBytes = 4_096): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") || Buffer.byteLength(value, "utf8") > maxBytes) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function uniqueTokens(values: readonly string[] | undefined, field: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const token = safeToken(value, field, 1_024);
    if (seen.has(token)) return fail("protocol_incompatible", `${field} contains a duplicate`);
    seen.add(token);
    result.push(token);
  }
  return result;
}

function validateInput(input: ClaudeHeadlessInput): void {
  if (!HEADLESS_OPERATIONS.has(input.operationId) || input.operationId === "claude.auth_status") {
    fail("capability_unavailable", "the Claude headless operation is unavailable");
  }
  safeToken(input.prompt, "prompt", 10 * 1024 * 1024);
  if (input.requestedModel !== undefined) safeToken(input.requestedModel, "requested model", 512);
  if (input.effort !== undefined && !EFFORTS.has(input.effort)) fail("capability_unavailable", "the Claude effort is unavailable");
  if (input.permissionMode !== undefined && !PERMISSION_MODES.has(input.permissionMode)) {
    fail("policy_denied", "the Claude permission mode is not allowed by v1");
  }
  uniqueTokens(input.addDirs, "additional directory");
  uniqueTokens(input.mcpConfigFiles, "MCP config file");
  if (input.session.action === "fresh") {
    if (input.session.gatewayCreatedId !== undefined) safeToken(input.session.gatewayCreatedId, "Gateway session id", 512);
  } else {
    safeToken(input.session.verifiedNativeSessionId, "verified native session id", 512);
  }
  if (input.operationId === "claude.structured_request" && input.structuredSchema === undefined) {
    fail("structured_output_invalid", "the structured operation requires a JSON schema");
  }
  if (input.operationId === "claude.exact_model" && input.modelPolicy !== "exact") {
    fail("model_binding_unverifiable", "the exact-model operation requires exact model policy");
  }
  const expectedSessionAction: Partial<Record<string, ClaudeSessionInput["action"]>> = {
    "claude.resume_session": "resume",
    "claude.continue_session": "continue",
    "claude.capture_session": "fresh",
    "claude.fork_session": "fork"
  };
  const expected = expectedSessionAction[input.operationId];
  if (expected !== undefined && input.session.action !== expected) {
    fail("session_continuation_unavailable", "the bound session action does not match the operation");
  }
  if (input.operationId === "claude.capture_session" && input.session.action === "fresh" && !input.session.requireCapture) {
    fail("session_continuation_unavailable", "session capture must be required for the capture operation");
  }
}

function structuredSchemaArg(schema: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return fail("structured_output_invalid", "the structured schema is not JSON serializable");
  }
  if (!serialized || Buffer.byteLength(serialized, "utf8") > 1024 * 1024) {
    return fail("structured_output_invalid", "the structured schema is invalid or oversized");
  }
  return serialized;
}

export function buildClaudeHeadlessCommand(
  input: ClaudeHeadlessInput,
  options: ClaudeHeadlessCommandOptions
): PreparedCommand {
  validateInput(input);
  const executable = safeToken(options.executable, "executable", 4_096);
  const cwd = safeToken(options.cwd, "cwd", 16_384);
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) fail("protocol_incompatible", "timeout is invalid");
  if (!Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes <= 0) fail("protocol_incompatible", "output cap is invalid");
  const persistenceArgv = uniqueTokens(options.persistenceArgv, "persistence argument");
  if (persistenceArgv.length > 1 || (persistenceArgv.length === 1 && persistenceArgv[0] !== "--no-session-persistence")) {
    fail("provider_persistence_unavailable", "provider-local persistence arguments are not approved");
  }

  const allowlist = uniqueTokens(options.toolAllowlist, "tool allowlist");
  const denylist = uniqueTokens(options.toolDenylist, "tool denylist");
  if (allowlist.some(tool => denylist.includes(tool))) fail("policy_denied", "a Claude tool cannot be both allowed and denied");

  const argv = ["-p", "--verbose", "--output-format", "stream-json"];
  if (input.modelPolicy === "exact") argv.push("--model", safeToken(input.requestedModel ?? "", "requested model", 512));
  if (input.structuredSchema !== undefined) argv.push("--json-schema", structuredSchemaArg(input.structuredSchema));

  if (input.session.action === "fresh") {
    if (input.session.gatewayCreatedId) argv.push("--session-id", input.session.gatewayCreatedId);
  } else {
    argv.push("--resume", input.session.verifiedNativeSessionId);
    if (input.session.action === "fork") argv.push("--fork-session");
  }

  for (const directory of uniqueTokens(input.addDirs, "additional directory")) argv.push("--add-dir", directory);
  if (allowlist.length > 0) argv.push("--allowedTools", allowlist.join(","));
  if (denylist.length > 0) argv.push("--disallowedTools", denylist.join(","));
  if (input.effort) argv.push("--effort", input.effort);
  if (input.permissionMode) argv.push("--permission-mode", input.permissionMode);
  const mcpConfigFiles = uniqueTokens(input.mcpConfigFiles, "MCP config file");
  for (const path of mcpConfigFiles) argv.push("--mcp-config", path);
  if (mcpConfigFiles.length > 0) argv.push("--strict-mcp-config");
  argv.push(...persistenceArgv);
  argv.push(input.prompt);

  if (argv.includes("--fallback-model") || argv.includes("--continue")) {
    fail("protocol_incompatible", "forbidden Claude fallback or ambient continuation flag");
  }
  return immutableCommand({
    executable,
    argv,
    cwd,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    stdin: "ignore",
    expectedOutputFormat: "stream-json"
  });
}

function authCommand(executable: string, cwd: string, timeoutMs: number, maxOutputBytes: number): PreparedCommand {
  return immutableCommand({
    executable: safeToken(executable, "executable", 4_096),
    argv: ["auth", "status", "--json"],
    cwd: safeToken(cwd, "cwd", 16_384),
    timeoutMs,
    maxOutputBytes,
    stdin: "ignore",
    expectedOutputFormat: "json"
  });
}

function isSensitive(policy: NormalizedExecutionPolicy | undefined): boolean {
  return policy?.sensitivity === "sensitive" || policy?.sensitivity === "restricted";
}

function enforcePolicy(driver: Pick<ProviderDriver, "descriptor">, policy: NormalizedExecutionPolicy | undefined): void {
  if (!policy || isSensitive(policy)) fail("capability_gated", "a verified public or internal Claude policy is required");
  const evaluation = evaluateDriverPolicy(driver.descriptor.access, policy);
  if (!evaluation.eligible) fail(evaluation.code ?? "policy_denied", "the Claude access policy is ineligible");
}

function enforceContextBinding(spec: OperationSpec, context: DriverExecutionContext): void {
  if (context.routeDecisionId !== undefined && context.routeDecisionId !== spec.routeDecisionId) {
    fail("capability_drift", "the Claude route-decision binding changed");
  }
  if (context.workspaceIdentity !== undefined && context.workspaceIdentity !== spec.cwdIdentity) {
    fail("capability_drift", "the Claude workspace binding changed");
  }
}

function sessionEquals(left: ClaudeSessionInput, right: ClaudeSessionInput): boolean {
  if (left.action !== right.action) return false;
  if (left.action === "fresh" && right.action === "fresh") {
    return left.requireCapture === right.requireCapture && left.gatewayCreatedId === right.gatewayCreatedId;
  }
  return left.action !== "fresh" && right.action !== "fresh" &&
    left.verifiedNativeSessionId === right.verifiedNativeSessionId;
}

async function bindResolverAccess(
  rawInput: ClaudeHeadlessInput,
  spec: OperationSpec,
  context: DriverExecutionContext,
  sessionBindingResolver: ClaudeSessionBindingResolver | undefined,
  accessBindingResolver: ClaudeAccessBindingResolver | undefined,
  acceptedToolIds: readonly string[]
): Promise<ClaudeHeadlessInput> {
  const policy = context.policy;
  if (!policy) fail("capability_gated", "a verified public or internal Claude policy is required");
  const input = immutableClone(rawInput, "resolved Claude input");
  validateInput(input);

  const knownTools = new Set(acceptedToolIds);
  if ([...policy.toolAllowlist, ...policy.toolDenylist].some(tool => !knownTools.has(tool))) {
    fail("policy_denied", "the route policy names an unproven Claude tool");
  }

  if (!isAbsolute(spec.executionCwd)) fail("policy_denied", "the bound execution cwd must be absolute");
  const cwd = resolve(spec.executionCwd);
  const resolverAddDirs = canonicalBoundPaths(input.addDirs, "additional directory");
  const resolverMcpConfigFiles = canonicalBoundPaths(input.mcpConfigFiles, "MCP config file");
  let boundReadableRoots: string[] = [];
  let boundMcpConfigFiles: string[] = [];
  if (accessBindingResolver) {
    try {
      const binding = immutableClone(await accessBindingResolver(spec, context), "bound Claude access");
      if (typeof binding !== "object" || binding === null || Array.isArray(binding) ||
          !Array.isArray(binding.readableExtraRoots) || !Array.isArray(binding.approvedMcpConfigSnapshotPaths)) {
        fail("policy_denied", "the Claude access binding is malformed");
      }
      boundReadableRoots = canonicalBoundPaths(binding.readableExtraRoots, "bound readable extra root");
      boundMcpConfigFiles = canonicalBoundPaths(binding.approvedMcpConfigSnapshotPaths, "bound MCP config snapshot");
    } catch (error) {
      if (error instanceof ClaudeDriverError) throw error;
      return fail("policy_denied", "the Claude access binding could not be resolved");
    }
  }
  let expectedAddDirs: string[] = [];
  let expectedPermission: ClaudeHeadlessInput["permissionMode"];
  if (policy.sideEffect === "read_only") {
    if (policy.sideEffectPolicy !== "read_only" || !["workspace", "workspace_plus"].includes(policy.workspaceScope)) {
      fail("policy_denied", "the read-only Claude workspace boundary cannot be represented");
    }
    if (policy.workspaceScope === "workspace_plus") {
      expectedAddDirs = boundReadableRoots;
    } else if (boundReadableRoots.length > 0) {
      fail("policy_denied", "readable extra roots require workspace_plus scope");
    }
    expectedPermission = "plan";
  } else if (policy.sideEffect === "workspace_write") {
    if (policy.sideEffectPolicy !== "allow_workspace") {
      fail("policy_denied", "workspace writes are not authorized");
    }
    const writableRoots = canonicalPaths(policy.writableRoots, "writable root");
    if (writableRoots.length === 0 || !writableRoots.some(root => pathWithin(cwd, root))) {
      fail("policy_denied", "the execution cwd is not covered by the writable-root policy");
    }
    expectedAddDirs = writableRoots.filter(root => !pathWithin(root, cwd));
    if (expectedAddDirs.length > 0 && policy.workspaceScope !== "workspace_plus") {
      fail("policy_denied", "additional writable roots require workspace_plus scope");
    }
    if (!["workspace", "workspace_plus"].includes(policy.workspaceScope)) {
      fail("policy_denied", "the writable Claude workspace boundary cannot be represented");
    }
    if (boundReadableRoots.some(root => !expectedAddDirs.includes(root))) {
      fail("policy_denied", "the Claude access binding cannot widen writable roots");
    }
    expectedPermission = "acceptEdits";
  } else {
    fail("policy_denied", "external writes are unavailable through the Claude v1 driver");
  }
  if (!sameStrings(resolverAddDirs, expectedAddDirs) ||
      !sameStrings(resolverMcpConfigFiles, boundMcpConfigFiles) ||
      (input.permissionMode !== undefined && input.permissionMode !== expectedPermission)) {
    fail("policy_denied", "resolved Claude filesystem access disagrees with the normalized policy");
  }

  let expectedSession: ClaudeSessionInput;
  const needsTrustedSession = input.session.action !== "fresh" || input.session.gatewayCreatedId !== undefined;
  if (needsTrustedSession) {
    if (!sessionBindingResolver) {
      fail("session_continuation_unavailable", "the native session identity has no route-plan binding");
    }
    try {
      expectedSession = immutableClone(await sessionBindingResolver(spec, context), "bound Claude session");
    } catch (error) {
      if (error instanceof ClaudeDriverError) throw error;
      return fail("session_continuation_unavailable", "the native session binding could not be resolved");
    }
  } else {
    expectedSession = {
      action: "fresh",
      requireCapture: spec.operationId === "claude.capture_session" || policy.memory === "session_only"
    };
  }
  if (!sessionEquals(input.session, expectedSession)) {
    fail("session_continuation_unavailable", "resolved Claude session disagrees with the route-plan binding");
  }
  if (input.session.action === "fresh") {
    if (spec.operationId === "claude.capture_session" && policy.memory !== "session_only") {
      fail("policy_denied", "session capture requires session_only memory policy");
    }
  } else if (!policy.continuationIntent || policy.memory !== "session_only") {
    fail("policy_denied", "session continuation is not authorized by policy");
  }

  return immutableClone({
    ...input,
    addDirs: expectedAddDirs,
    permissionMode: expectedPermission,
    mcpConfigFiles: boundMcpConfigFiles,
    session: expectedSession
  }, "policy-bound Claude input");
}

function persistenceEvidenceFor(
  spec: OperationSpec,
  evidence: ClaudeAcceptedBuildEvidence
): PersistenceEvidence | undefined {
  if (!evidence.noSessionPersistence ||
      (spec.operationId !== "claude.request" && spec.operationId !== "claude.structured_request")) return undefined;
  return {
    provider: "claude",
    driverId: "claude.headless",
    operationId: spec.operationId,
    commandSurface: "claude.print",
    driverRevision: spec.driverRevision,
    fingerprint: evidence.binarySha256,
    observedAt: evidence.observedAt,
    localSuppression: { kind: "argv", flag: "--no-session-persistence" }
  };
}

function resolveHeadlessPersistence(
  spec: OperationSpec,
  policy: NormalizedExecutionPolicy,
  evidence: ClaudeAcceptedBuildEvidence
): ResolvedPersistencePolicy {
  try {
    const acceptedEvidence = persistenceEvidenceFor(spec, evidence);
    return resolvePersistencePolicy({
      provider: "claude",
      driverId: "claude.headless",
      operationId: spec.operationId,
      commandSurface: "claude.print",
      driverRevision: spec.driverRevision,
      fingerprint: evidence.binarySha256,
      policy,
      authenticatedAccount: null,
      ...(acceptedEvidence === undefined ? {} : { evidence: acceptedEvidence })
    });
  } catch (error) {
    if (error instanceof PersistencePolicyError) {
      if (error.code === "capability_gated") return fail("capability_gated", "Claude persistence is gated");
      if (error.code === "persistence_required") return fail("persistence_required", "durable Gateway persistence is required");
      return fail("provider_persistence_unavailable", "the bound Claude persistence policy is unavailable");
    }
    return fail("provider_failure", "Claude persistence policy resolution failed");
  }
}

function discoverClaudeHeadless(
  context: DiscoveryContext,
  evidence: ClaudeAcceptedBuildEvidence,
  driverId: string,
  revision: string,
  descriptorHash: string,
  exactHashes: readonly string[]
): DriverDiscoveryEvidence {
  const provider = context.snapshot.providers.claude;
  const live = {
    platform: context.platform,
    architecture: context.architecture,
    binaryPresent: provider.binary === "present",
    version: provider.binaryIdentity?.version,
    sha256: provider.binaryIdentity?.sha256,
    fingerprints: provider.fingerprints
  };
  const match = matchDiscoveryEvidence(context.matchMode ?? "strict", live, evidence);
  return discoveryEvidenceFromMatch(
    { provider: "claude", driverId, revision },
    match,
    exactHashes,
    compatibilityEvidenceHashes(descriptorHash, live)
  );
}

function publicValue(
  normalized: ClaudeNormalizedOutput,
  operationId: string,
  warnings: readonly ProviderWarning[]
): ClaudePublicValue {
  return deepFreeze({
    operationId,
    ...(normalized.text !== undefined ? { text: normalized.text } : {}),
    ...(normalized.structured !== undefined ? { structured: normalized.structured } : {}),
    ...(normalized.actualModel !== undefined ? { actualModel: normalized.actualModel } : {}),
    ...(normalized.nativeSessionId !== undefined ? { nativeSessionId: normalized.nativeSessionId } : {}),
    warnings: warnings.map(warning => ({ code: warning.code, message: warning.message }))
  });
}

function validatedWarnings(value: unknown): readonly ProviderWarning[] {
  if (!Array.isArray(value) || value.length > 128) {
    fail("protocol_incompatible", "the normalized Claude warnings are invalid");
  }
  return Object.freeze(value.map(item => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return fail("protocol_incompatible", "the normalized Claude warning is invalid");
    }
    const warning = item as Partial<ProviderWarning>;
    if (typeof warning.code !== "string" || typeof warning.message !== "string" ||
        warning.code.length === 0 || warning.code.length > 256 || warning.message.length > 1_024) {
      return fail("protocol_incompatible", "the normalized Claude warning is invalid");
    }
    return Object.freeze({ code: warning.code, message: warning.message });
  }));
}

function validateSessionResult(session: ClaudeSessionInput | undefined, nativeSessionId: string | undefined): void {
  if (!session) return;
  if (session.action === "fresh") {
    if (session.requireCapture && !nativeSessionId) fail("session_continuation_unavailable", "Claude did not report a native session id");
    if (session.gatewayCreatedId && nativeSessionId !== session.gatewayCreatedId) {
      fail("session_continuation_unavailable", "Claude reported a different Gateway-created session id");
    }
    return;
  }
  if (!nativeSessionId) fail("session_continuation_unavailable", "Claude did not report a native session id");
  if ((session.action === "resume" || session.action === "continue") && nativeSessionId !== session.verifiedNativeSessionId) {
    fail("session_continuation_unavailable", "Claude resumed a different native session id");
  }
  if (session.action === "fork" && nativeSessionId === session.verifiedNativeSessionId) {
    fail("session_continuation_unavailable", "Claude did not create a distinct fork session id");
  }
}

export function createClaudeHeadlessDriver(options: ClaudeHeadlessDriverOptions): ProviderDriver {
  const evidence = immutableClone(options.evidence, "accepted Claude evidence");
  const descriptor = createClaudeHeadlessDescriptor(evidence);
  const inputResolver = options.inputResolver;
  const sessionBindingResolver = options.sessionBindingResolver;
  const accessBindingResolver = options.accessBindingResolver;
  const executorRun = options.executor.run.bind(options.executor);
  const executable = options.executable ?? "claude";
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1_000;
  const maxOutputBytes = options.maxOutputBytes ?? 10 * 1024 * 1024;
  const now = options.now ?? (() => new Date());
  const secrets = immutableClone(options.knownSecrets ?? [], "known Claude secrets");
  const ownedInvocations = new WeakMap<object, ClaudeExecutionSnapshot>();
  const own = (command: PreparedCommand, claude: ClaudePreparedMetadata): ClaudePreparedInvocation => {
    const snapshot = deepFreeze({ command: immutableCommand(command), claude: immutableClone(claude, "prepared Claude metadata") });
    const invocation = deepFreeze({ kind: "process" as const, command: snapshot.command, claude: snapshot.claude });
    ownedInvocations.set(invocation, snapshot);
    return invocation;
  };

  const driver: ProviderDriver = {
    descriptor,
    async discover(context): Promise<DriverDiscoveryEvidence> {
      return discoverClaudeHeadless(
        context,
        evidence,
        descriptor.driverId,
        descriptor.revision,
        descriptor.evidence.descriptorHash,
        [
          descriptor.evidence.descriptorHash,
          evidence.nativeSurfaceHash,
          evidence.protocolHash,
          evidence.schemaHash,
          evidence.nativeToolListHash
        ]
      );
    },
    async prepare(spec, context): Promise<PreparedInvocation> {
      enforcePolicy(driver, context.policy);
      const policy = immutableClone(context.policy!, "normalized Claude policy");
      const boundSpec = immutableClone(spec, "bound Claude operation spec");
      const boundContext = deepFreeze({
        policy,
        ...(context.routeDecisionId === undefined ? {} : { routeDecisionId: context.routeDecisionId }),
        ...(context.workspaceIdentity === undefined ? {} : { workspaceIdentity: context.workspaceIdentity })
      });
      enforcePolicy(driver, policy);
      enforceContextBinding(boundSpec, boundContext);
      if (boundSpec.adapterId !== PROVIDER_ADAPTER_ID || boundSpec.provider !== "claude" || boundSpec.driverId !== descriptor.driverId ||
          boundSpec.driverRevision !== descriptor.revision || boundSpec.adapterRevision !== evidence.adapterRevision ||
          !HEADLESS_OPERATIONS.has(boundSpec.operationId)) {
        fail("capability_unavailable", "the operation is not bound to the Claude headless driver");
      }
      const persistence = resolveHeadlessPersistence(boundSpec, policy, evidence);
      if (boundSpec.operationId === "claude.auth_status") {
        return own(authCommand(executable, boundSpec.executionCwd, timeoutMs, maxOutputBytes), {
          version: 1,
          operationId: boundSpec.operationId,
          modelBinding: null,
          warnings: persistence.warnings
        });
      }

      let input: ClaudeHeadlessInput;
      try {
        input = await inputResolver(boundSpec, boundContext);
      } catch (error) {
        if (error instanceof ClaudeDriverError) throw error;
        return fail("provider_failure", "the bound Claude input could not be resolved");
      }
      if (input.operationId !== boundSpec.operationId) fail("capability_drift", "resolved Claude input disagrees with the bound operation");
      input = await bindResolverAccess(
        input,
        boundSpec,
        boundContext,
        sessionBindingResolver,
        accessBindingResolver,
        evidence.nativeToolIds
      );
      const modelBinding = bindModel(driver, {
        modelPolicy: input.modelPolicy,
        ...(input.requestedModel !== undefined ? { requestedModel: input.requestedModel } : {})
      });
      const effectiveAllowlist = policy.toolAllowlist.filter(tool => !policy.toolDenylist.includes(tool));
      const effectiveDenylist = new Set(policy.toolDenylist);
      if (policy.toolAllowlist.length > 0) {
        for (const tool of evidence.nativeToolIds) {
          if (!effectiveAllowlist.includes(tool)) effectiveDenylist.add(tool);
        }
      }
      const command = buildClaudeHeadlessCommand(input, {
        executable,
        cwd: boundSpec.executionCwd,
        timeoutMs,
        maxOutputBytes,
        persistenceArgv: persistence.additionalArgv,
        toolAllowlist: effectiveAllowlist,
        toolDenylist: [...effectiveDenylist]
      });
      return own(command, {
        version: 1,
        operationId: boundSpec.operationId,
        modelBinding,
        ...(input.structuredSchema !== undefined ? { structuredSchema: input.structuredSchema } : {}),
        session: input.session,
        warnings: persistence.warnings
      });
    },
    async execute(invocation, sink: DriverEventSink, signal: AbortSignal, processHost?: InvocationProcessHost): Promise<DriverRawResult> {
      const prepared = ownedInvocations.get(invocation as object);
      if (!prepared) {
        fail("protocol_incompatible", "Claude execute requires a single-use invocation from prepare");
      }
      ownedInvocations.delete(invocation as object);
      if (signal.aborted) fail("cancelled", "Claude execution was cancelled");
      let completed: ClaudeProcessResult;
      try {
        completed = await executorRun(prepared.command, signal, processHost);
      } catch (error) {
        if (error instanceof ClaudeDriverError) throw error;
        if (signal.aborted) fail("cancelled", "Claude execution was cancelled");
        return fail("provider_failure", "Claude process execution failed");
      }
      try {
        if (completed.cancelled || signal.aborted) fail("cancelled", "Claude execution was cancelled");
        if (completed.timedOut) fail("timeout", "Claude execution timed out");
        if (completed.outputOverflow) fail("output_overflow", "Claude output exceeded the configured cap");
        if (completed.exitCode !== 0) fail("provider_failure", "Claude exited unsuccessfully");

        const observedAt = now().toISOString();
        const normalized: ClaudeNormalizedOutput = prepared.claude.operationId === "claude.auth_status"
          ? (() => {
            const auth = normalizeClaudeAuthStatus(completed.stdout);
            return { structured: auth.structured, events: auth.events };
          })()
          : normalizeClaudeOutput(completed.stdout, {
            operationId: prepared.claude.operationId,
            ...(prepared.claude.structuredSchema !== undefined ? { structuredSchema: prepared.claude.structuredSchema } : {}),
            observedAt,
            maxBytes: maxOutputBytes,
            ...(secrets.length === 0 ? {} : { knownSecrets: secrets })
          });
        if (prepared.claude.modelBinding) {
          verifyActualModel(driver, prepared.claude.modelBinding, normalized.actualModel);
        }
        validateSessionResult(prepared.claude.session, normalized.nativeSessionId);
        for (const event of normalized.events) await sink.emit(event);
        return {
          value: publicValue(normalized, prepared.claude.operationId, prepared.claude.warnings),
          events: normalized.events,
          ...(normalized.actualModel !== undefined ? { actualModel: normalized.actualModel } : {}),
          ...(normalized.nativeSessionId !== undefined ? { nativeSessionId: normalized.nativeSessionId } : {})
        };
      } catch (error) {
        throw error;
      }
    },
    async normalize(raw, operationId): Promise<ProviderPublicResult> {
      if (typeof raw.value !== "object" || raw.value === null || Array.isArray(raw.value)) {
        fail("protocol_incompatible", "the normalized Claude result is invalid");
      }
      const value = raw.value as Partial<ClaudePublicValue>;
      if (value.operationId !== operationId) fail("capability_drift", "the normalized Claude operation identity changed");
      const warnings = validatedWarnings(value.warnings);
      return {
        provider: "claude",
        driverId: descriptor.driverId,
        operationId,
        ...(typeof value.text === "string" ? { text: value.text } : {}),
        ...(value.structured !== undefined ? { structured: value.structured } : {}),
        ...(typeof value.actualModel === "string" ? { actualModel: value.actualModel } : {}),
        ...(typeof value.nativeSessionId === "string" ? { nativeSessionId: value.nativeSessionId } : {}),
        warnings
      };
    }
  };
  return Object.freeze(driver);
}
