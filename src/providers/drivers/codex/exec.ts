import { isAbsolute, resolve, sep } from "node:path";

import { PROVIDER_ADAPTER_ID } from "../../../jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../../jobs/types.js";
import { evaluateDriverPolicy } from "../../../policy/evaluate.js";
import type { NormalizedExecutionPolicy } from "../../../policy/types.js";
import {
  PersistencePolicyError,
  resolvePersistencePolicy,
  type PersistenceEvidence
} from "../../../persistence/policy.js";
import type { PreparedCommand, ProviderWarning } from "../../../types.js";
import {
  compatibilityEvidenceHashes,
  discoveryEvidenceFromMatch,
  matchDiscoveryEvidence
} from "../registry.js";
import { bindModel, type ModelBinding } from "../modelBinding.js";
import {
  driverFailureProcessCloseConfirmed,
  throwDriverFailureWithConfirmedProcessClose,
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
  CODEX_EXEC_REVIEW_DRIVER_REVISION,
  createCodexExecReviewDescriptor,
  type CodexExecReviewAcceptedEvidence
} from "./descriptor.js";
import {
  CodexDriverError,
  normalizeCodexAppServerResult,
  normalizeCodexExecOutput,
  normalizeCodexReviewOutput
} from "./normalize.js";
import {
  validateCodexAppServerPrompt,
  type CodexAppServerTurnInput,
  type CodexAppServerTurnExecutor,
  type CodexAppServerTurnImageInput,
  type CodexAppServerTurnSandbox
} from "./appServer.js";
import { buildCodexReviewCommand, type CodexReviewInput } from "./review.js";

const EXEC_OPERATIONS = new Set([
  "codex.request", "codex.stream", "codex.structured_request", "codex.exact_model",
  "codex.resume_session", "codex.continue_session", "codex.capture_session",
  "codex.fork_session", "codex.sandbox", "codex.workspace", "codex.web_search",
  "codex.image_input"
]);

export type CodexSessionInput =
  | { action: "fresh"; requireCapture: boolean }
  | { action: "resume" | "continue" | "fork"; verifiedNativeThreadId: string };

export interface CodexExecInput {
  operationId: string;
  prompt: string;
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
  structuredSchema?: unknown;
  structuredSchemaPath?: string;
  session: CodexSessionInput;
  sandboxMode: "read-only" | "workspace-write";
  addDirs?: readonly string[];
  images?: readonly string[];
  webSearch?: boolean;
}

export interface CodexControlInput {
  operationId: "codex.auth_status" | "codex.model_catalog";
  method: "account/read" | "model/list";
  params: Readonly<Record<string, unknown>>;
}

/** A fork is a lifecycle input, never a product control request. */
export interface CodexForkInput {
  operationId: "codex.fork_session";
  method: "thread/fork";
  params: Readonly<{ threadId: string }>;
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
}

export type CodexDriverInput = CodexExecInput | CodexReviewInput | CodexControlInput | CodexForkInput;

export interface CodexProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  timedOut: boolean;
  cancelled: boolean;
  outputOverflow: boolean;
  terminationConfirmed?: boolean;
}

export interface CodexProcessExecutor {
  run(command: PreparedCommand, signal: AbortSignal): Promise<CodexProcessResult>;
}

export interface CodexControlExecutor {
  call(
    method: "account/read" | "model/list",
    params: Readonly<Record<string, unknown>>,
    context: {
      readonly executable: string;
      readonly cwd: string;
      readonly timeoutMs: number;
      readonly signal: AbortSignal;
    }
  ): Promise<unknown>;
}

export type CodexInputResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<CodexDriverInput>;

export type CodexModelCatalogResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<readonly string[]>;

export type CodexSessionBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<CodexSessionInput>;

export interface CodexAccessBinding {
  readonly readableExtraRoots: readonly string[];
  readonly imagePaths: readonly string[];
  readonly outputSchemaPaths: readonly string[];
}

export type CodexAccessBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<CodexAccessBinding>;

export interface CodexExecCommandOptions {
  executable: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  persistenceArgv: readonly string[];
}

export interface CodexExecReviewDriverOptions {
  evidence: CodexExecReviewAcceptedEvidence;
  inputResolver: CodexInputResolver;
  executor: CodexProcessExecutor;
  controlExecutor: CodexControlExecutor;
  /** One app-server lifecycle for request/resume/continue turns and forks. */
  appServerTurnExecutor: CodexAppServerTurnExecutor;
  modelCatalogResolver: CodexModelCatalogResolver;
  sessionBindingResolver?: CodexSessionBindingResolver;
  accessBindingResolver?: CodexAccessBindingResolver;
  executable?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  now?: () => Date;
  knownSecrets?: readonly string[];
}

interface PreparedState {
  readonly specOperationId: string;
  readonly command: PreparedCommand;
  readonly input: CodexDriverInput;
  readonly modelBinding: ModelBinding | null;
  readonly warnings: readonly ProviderWarning[];
  readonly appServerInput?: CodexAppServerTurnInput;
}

function fail(code: ConstructorParameters<typeof CodexDriverError>[0], message: string): never {
  throw new CodexDriverError(code, message);
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}

function immutableClone<T>(value: T, field: string): T {
  try { return deepFreeze(structuredClone(value)); }
  catch { return fail("protocol_incompatible", `${field} is not immutable JSON data`); }
}

function token(value: string, field: string, maximum = 4_096): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") || Buffer.byteLength(value, "utf8") > maximum) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function positive(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) return fail("protocol_incompatible", `${field} is invalid`);
  return value;
}

function uniqueTokens(values: readonly string[] | undefined, field: string): string[] {
  const output: string[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const safe = token(value, field, 16_384);
    if (seen.has(safe)) return fail("protocol_incompatible", `${field} contains a duplicate`);
    seen.add(safe);
    output.push(safe);
  }
  return output;
}

function canonicalPaths(values: readonly string[] | undefined, field: string, requireOrdered = false): string[] {
  const paths = uniqueTokens(values, field).map(value => {
    if (!isAbsolute(value)) return fail("policy_denied", `${field} must be absolute`);
    const canonical = resolve(value);
    if (requireOrdered && canonical !== value) return fail("policy_denied", `${field} must be canonical`);
    return canonical;
  });
  if (new Set(paths).size !== paths.length) return fail("policy_denied", `${field} contains equivalent paths`);
  const sorted = [...paths].sort((left, right) => left.localeCompare(right));
  if (requireOrdered && sorted.some((path, index) => path !== paths[index])) {
    return fail("policy_denied", `${field} must use canonical order`);
  }
  return requireOrdered ? paths : sorted;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function pathWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

function isReview(input: CodexDriverInput): input is CodexReviewInput {
  return input.operationId === "codex.review";
}

function isControl(input: CodexDriverInput): input is CodexControlInput {
  return input.operationId === "codex.auth_status" || input.operationId === "codex.model_catalog";
}

function isForkInput(input: CodexDriverInput): input is CodexForkInput {
  return input.operationId === "codex.fork_session" && Object.hasOwn(input, "method");
}

function validateControlInput(input: CodexControlInput): void {
  const expected = input.operationId === "codex.auth_status"
    ? "account/read"
    : "model/list";
  if (input.method !== expected) return fail("capability_drift", "Codex control method does not match the routed operation");
  if (typeof input.params !== "object" || input.params === null || Array.isArray(input.params) ||
      Reflect.ownKeys(input.params).some(key => typeof key !== "string")) {
    return fail("protocol_incompatible", "Codex control params are invalid");
  }
}

function validateForkInput(input: CodexForkInput): void {
  if (input.method !== "thread/fork" || Object.keys(input.params).length !== 1 || !Object.hasOwn(input.params, "threadId")) {
    return fail("protocol_incompatible", "Codex fork params contain caller-controlled policy fields");
  }
  token(input.params.threadId, "verified thread identity", 512);
  if (input.requestedModel !== undefined) token(input.requestedModel, "requested model", 512);
  if (input.modelPolicy === "exact" && input.requestedModel === undefined) {
    return fail("model_binding_unverifiable", "Codex fork exact model is missing");
  }
  if (input.modelPolicy === "provider_default" && input.requestedModel !== undefined) {
    return fail("model_binding_unverifiable", "Codex provider-default fork cannot name a model");
  }
}

function validateExecInput(input: CodexExecInput): void {
  if (!EXEC_OPERATIONS.has(input.operationId)) return fail("capability_unavailable", "Codex exec operation is unavailable");
  token(input.prompt, "prompt", 10 * 1024 * 1024);
  if (input.requestedModel !== undefined) token(input.requestedModel, "requested model", 512);
  if (!["read-only", "workspace-write"].includes(input.sandboxMode)) return fail("policy_denied", "Codex sandbox mode is unavailable");
  uniqueTokens(input.addDirs, "additional directory");
  uniqueTokens(input.images, "image path");
  if (input.structuredSchemaPath !== undefined) token(input.structuredSchemaPath, "output schema path", 16_384);
  if (input.operationId === "codex.structured_request" && input.structuredSchema === undefined) {
    return fail("structured_output_invalid", "structured request requires bound schema data");
  }
  if (input.structuredSchema === undefined && input.structuredSchemaPath !== undefined) {
    return fail("structured_output_invalid", "output schema path has no promised schema");
  }
  if (input.operationId === "codex.exact_model" && input.modelPolicy !== "exact") {
    return fail("model_binding_unverifiable", "exact-model operation requires exact model policy");
  }
  if (input.session.action !== "fresh") token(input.session.verifiedNativeThreadId, "verified thread identity", 512);
  const actions: Partial<Record<string, CodexSessionInput["action"]>> = {
    "codex.resume_session": "resume",
    "codex.continue_session": "continue",
    "codex.capture_session": "fresh",
    "codex.fork_session": "fork"
  };
  const expected = actions[input.operationId];
  if (expected !== undefined && input.session.action !== expected) {
    return fail("session_continuation_unavailable", "Codex session action does not match the operation");
  }
  if (input.operationId === "codex.capture_session" && input.session.action === "fresh" && !input.session.requireCapture) {
    return fail("session_continuation_unavailable", "Codex capture operation must require identity capture");
  }
  if (input.operationId === "codex.web_search" && input.webSearch !== true) {
    return fail("capability_unavailable", "Codex web-search operation requires the native search flag");
  }
  if (input.operationId === "codex.image_input" && (input.images?.length ?? 0) === 0) {
    return fail("capability_unavailable", "Codex image operation requires at least one image");
  }
}

function immutableCommand(command: PreparedCommand): PreparedCommand {
  return deepFreeze({
    ...command,
    argv: [...command.argv],
    ...(command.env === undefined ? {} : { env: { ...command.env } })
  });
}

export function buildCodexExecCommand(input: CodexExecInput, options: CodexExecCommandOptions): PreparedCommand {
  validateExecInput(input);
  if (input.operationId === "codex.structured_request" && input.structuredSchemaPath === undefined) {
    return fail("capability_unavailable", "Codex CLI compatibility fallback requires a bound output-schema file");
  }
  if (input.session.action === "fork") {
    return fail("session_continuation_unavailable", "Codex fork requires the app-server thread/fork method");
  }
  const cwd = token(options.cwd, "cwd", 16_384);
  const persistenceArgv = uniqueTokens(options.persistenceArgv, "persistence argument");
  if (persistenceArgv.length > 1 || (persistenceArgv.length === 1 && persistenceArgv[0] !== "--ephemeral")) {
    return fail("provider_persistence_unavailable", "Codex persistence argument is not approved");
  }
  const argv = input.session.action === "fresh"
    ? ["exec", "--json"]
    : ["exec", "resume", input.session.verifiedNativeThreadId, "--json"];
  if (input.modelPolicy === "exact") argv.push("--model", token(input.requestedModel ?? "", "requested model", 512));
  argv.push("--sandbox", input.sandboxMode, "-C", cwd);
  if (input.structuredSchemaPath !== undefined) argv.push("--output-schema", input.structuredSchemaPath);
  for (const directory of uniqueTokens(input.addDirs, "additional directory")) argv.push("--add-dir", directory);
  for (const image of uniqueTokens(input.images, "image path")) argv.push("-i", image);
  if (input.webSearch === true) argv.push("--search");
  argv.push(...persistenceArgv, input.prompt);
  if (argv.includes("--full-auto") || argv.includes("--dangerously-bypass-approvals-and-sandbox")) {
    return fail("protocol_incompatible", "forbidden Codex ambient-approval flag");
  }
  return immutableCommand({
    executable: token(options.executable, "executable", 4_096),
    argv,
    cwd,
    timeoutMs: positive(options.timeoutMs, "timeout"),
    maxOutputBytes: positive(options.maxOutputBytes, "output cap"),
    stdin: "ignore",
    expectedOutputFormat: "jsonl"
  });
}

function enforcePolicy(driver: Pick<ProviderDriver, "descriptor">, policy: NormalizedExecutionPolicy | undefined): NormalizedExecutionPolicy {
  if (!policy || policy.sensitivity === "sensitive" || policy.sensitivity === "restricted") {
    return fail("capability_gated", "a verified public or internal Codex policy is required");
  }
  const evaluation = evaluateDriverPolicy(driver.descriptor.access, policy);
  if (!evaluation.eligible) return fail(evaluation.code ?? "policy_denied", "Codex access policy is ineligible");
  return policy;
}

function enforceSpec(spec: OperationSpec, context: DriverExecutionContext): void {
  if (spec.provider !== "codex" || spec.driverId !== "codex.exec_review" ||
      spec.driverRevision !== CODEX_EXEC_REVIEW_DRIVER_REVISION ||
      spec.adapterId !== PROVIDER_ADAPTER_ID || spec.adapterRevision !== "adapter-v1") {
    return fail("capability_drift", "Codex operation binding is stale");
  }
  if (context.routeDecisionId !== undefined && context.routeDecisionId !== spec.routeDecisionId) {
    return fail("capability_drift", "Codex route-decision binding changed");
  }
  if (context.workspaceIdentity !== undefined && context.workspaceIdentity !== spec.cwdIdentity) {
    return fail("capability_drift", "Codex workspace binding changed");
  }
  if (!isAbsolute(spec.executionCwd) || resolve(spec.executionCwd) !== spec.executionCwd) {
    return fail("policy_denied", "Codex execution cwd must be canonical and absolute");
  }
}

function sessionEqual(left: CodexSessionInput, right: CodexSessionInput): boolean {
  if (left.action !== right.action) return false;
  if (left.action === "fresh" && right.action === "fresh") return left.requireCapture === right.requireCapture;
  return left.action !== "fresh" && right.action !== "fresh" &&
    left.verifiedNativeThreadId === right.verifiedNativeThreadId;
}

async function bindAccessAndSession(
  raw: CodexExecInput,
  spec: OperationSpec,
  context: DriverExecutionContext,
  policy: NormalizedExecutionPolicy,
  accessResolver: CodexAccessBindingResolver | undefined,
  sessionResolver: CodexSessionBindingResolver | undefined
): Promise<CodexExecInput> {
  const input = immutableClone(raw, "resolved Codex input");
  validateExecInput(input);
  let binding: CodexAccessBinding = { readableExtraRoots: [], imagePaths: [], outputSchemaPaths: [] };
  if (accessResolver) {
    try { binding = immutableClone(await accessResolver(spec, context), "bound Codex access"); }
    catch (error) {
      if (error instanceof CodexDriverError) throw error;
      return fail("policy_denied", "Codex access binding could not be resolved");
    }
  }
  if (!Array.isArray(binding.readableExtraRoots) || !Array.isArray(binding.imagePaths) || !Array.isArray(binding.outputSchemaPaths)) {
    return fail("policy_denied", "Codex access binding is malformed");
  }
  const boundRoots = canonicalPaths(binding.readableExtraRoots, "bound readable root", true);
  const boundImages = canonicalPaths(binding.imagePaths, "bound image path", true);
  const boundSchemas = canonicalPaths(binding.outputSchemaPaths, "bound schema path", true);
  let expectedAddDirs: string[] = [];
  let expectedSandbox: CodexExecInput["sandboxMode"];
  if (policy.sideEffect === "read_only") {
    if (policy.sideEffectPolicy !== "read_only" || !["workspace", "workspace_plus"].includes(policy.workspaceScope)) {
      return fail("policy_denied", "read-only Codex workspace policy cannot be represented");
    }
    expectedAddDirs = policy.workspaceScope === "workspace_plus" ? boundRoots : [];
    if (policy.workspaceScope !== "workspace_plus" && boundRoots.length > 0) {
      return fail("policy_denied", "extra roots require workspace_plus scope");
    }
    expectedSandbox = "read-only";
  } else if (policy.sideEffect === "workspace_write") {
    if (policy.sideEffectPolicy !== "allow_workspace") return fail("policy_denied", "workspace writes are not authorized");
    const writableRoots = canonicalPaths(policy.writableRoots, "writable root");
    if (writableRoots.length === 0 || !writableRoots.some(root => pathWithin(spec.executionCwd, root))) {
      return fail("policy_denied", "Codex cwd is outside writable roots");
    }
    expectedAddDirs = writableRoots.filter(root => !pathWithin(root, spec.executionCwd));
    if (expectedAddDirs.length > 0 && policy.workspaceScope !== "workspace_plus") {
      return fail("policy_denied", "extra writable roots require workspace_plus scope");
    }
    if (boundRoots.some(root => !expectedAddDirs.includes(root))) {
      return fail("policy_denied", "Codex access binding widens writable roots");
    }
    expectedSandbox = "workspace-write";
  } else {
    return fail("policy_denied", "external writes are unavailable through Codex v1");
  }
  const inputAddDirs = canonicalPaths(input.addDirs, "additional directory", true);
  const inputImages = canonicalPaths(input.images, "image path", true);
  const schemaPath = input.structuredSchemaPath === undefined
    ? undefined
    : canonicalPaths([input.structuredSchemaPath], "output schema path", true)[0];
  const readableRoots = [spec.executionCwd, ...boundRoots];
  if (boundImages.some(path => !readableRoots.some(root => pathWithin(path, root))) ||
      boundSchemas.some(path => !readableRoots.some(root => pathWithin(path, root)))) {
    return fail("policy_denied", "Codex bound inputs are outside the authorized workspace roots");
  }
  if (!sameStrings(inputAddDirs, expectedAddDirs) || !sameStrings(inputImages, boundImages) ||
      input.sandboxMode !== expectedSandbox ||
      (schemaPath !== undefined && !boundSchemas.includes(schemaPath)) ||
      (schemaPath === undefined && boundSchemas.length > 0)) {
    return fail("policy_denied", "resolved Codex access disagrees with normalized policy");
  }
  if (input.webSearch === true && policy.network.agentToolEgress === "deny") {
    return fail("policy_denied", "Codex web search is denied by network policy");
  }

  let expectedSession: CodexSessionInput;
  if (input.session.action === "fresh") {
    expectedSession = { action: "fresh", requireCapture: spec.operationId === "codex.capture_session" || policy.memory === "session_only" };
  } else {
    if (!sessionResolver) return fail("session_continuation_unavailable", "Codex native thread has no route-plan binding");
    try { expectedSession = immutableClone(await sessionResolver(spec, context), "bound Codex session"); }
    catch (error) {
      if (error instanceof CodexDriverError) throw error;
      return fail("session_continuation_unavailable", "Codex session binding could not be resolved");
    }
  }
  if (!sessionEqual(input.session, expectedSession)) {
    return fail("session_continuation_unavailable", "resolved Codex session disagrees with route-plan binding");
  }
  if (input.session.action !== "fresh" && (!policy.continuationIntent || policy.memory !== "session_only")) {
    return fail("policy_denied", "Codex continuation is not authorized by policy");
  }
  return immutableClone({ ...input, addDirs: expectedAddDirs, images: boundImages, session: expectedSession }, "policy-bound Codex input");
}

interface AppServerTurnBinding {
  readonly sandbox: CodexAppServerTurnSandbox;
  readonly images: readonly CodexAppServerTurnImageInput[];
  readonly webSearch: boolean;
}

/**
 * Native app-server 0.146 has no independently proven read-only equivalent of
 * CLI `--add-dir`.  Preserve that compatibility slice on one direct CLI
 * process; all other normal request inputs have a schema-backed app-server
 * representation (including local images, structured schemas, write roots,
 * and web-search config).
 */
function appServerTurnBinding(
  input: CodexExecInput,
  policy: NormalizedExecutionPolicy
): AppServerTurnBinding | undefined {
  if (input.sandboxMode === "read-only" && (input.addDirs?.length ?? 0) > 0) return undefined;
  const sandbox: CodexAppServerTurnSandbox = input.sandboxMode === "workspace-write"
    ? {
        mode: "workspace_write",
        networkAccess: false,
        writableRoots: canonicalPaths(policy.writableRoots, "writable root")
      }
    : { mode: "read_only", networkAccess: false };
  const images: CodexAppServerTurnImageInput[] = (input.images ?? []).map(path => ({
    type: "localImage" as const,
    path
  }));
  return deepFreeze({ sandbox, images, webSearch: input.webSearch === true });
}

function persistenceEvidenceFor(spec: OperationSpec, evidence: CodexExecReviewAcceptedEvidence): PersistenceEvidence | undefined {
  if (!evidence.ephemeralPersistence || spec.operationId !== "codex.request") return undefined;
  return {
    provider: "codex",
    driverId: "codex.exec_review",
    operationId: spec.operationId,
    commandSurface: "codex.exec",
    driverRevision: CODEX_EXEC_REVIEW_DRIVER_REVISION,
    fingerprint: evidence.binarySha256,
    observedAt: evidence.observedAt,
    localSuppression: { kind: "argv", flag: "--ephemeral" }
  };
}

function shouldUseAppServerEphemeral(
  input: CodexExecInput,
  policy: NormalizedExecutionPolicy,
  evidence: CodexExecReviewAcceptedEvidence
): boolean {
  if (policy.providerLocalPersistencePolicy === "native") return false;
  if (!evidence.ephemeralPersistence) {
    return fail("provider_persistence_unavailable", "Codex app-server has no accepted ephemeral persistence evidence");
  }
  if (input.session.action !== "fresh") {
    return fail("provider_persistence_unavailable", "Codex app-server continuation cannot suppress an existing native thread");
  }
  if (input.session.requireCapture) {
    return fail("session_continuation_unavailable", "Codex ephemeral app-server turn cannot satisfy required session capture");
  }
  return true;
}

function discoverExact(context: DiscoveryContext, evidence: CodexExecReviewAcceptedEvidence): DriverDiscoveryEvidence {
  const provider = context.snapshot.providers.codex;
  const live = {
    platform: context.platform,
    architecture: context.architecture,
    binaryPresent: provider.binary === "present" || Boolean(provider.binaryIdentity),
    version: provider.binaryIdentity?.version,
    sha256: provider.binaryIdentity?.sha256,
    fingerprints: provider.fingerprints
  };
  const exactHashes = Object.freeze([
    evidence.binarySha256, evidence.helpHash, evidence.protocolHash, evidence.schemaHash,
    evidence.configHash, evidence.platformHash, evidence.adapterHash
  ]);
  const match = matchDiscoveryEvidence(context.matchMode ?? "strict", live, evidence);
  const result = discoveryEvidenceFromMatch(
    { provider: "codex", driverId: "codex.exec_review", revision: CODEX_EXEC_REVIEW_DRIVER_REVISION },
    match,
    exactHashes,
    compatibilityEvidenceHashes(evidence.binarySha256, live)
  );
  return Object.freeze({
    ...result,
    ...(result.supported ? {} : { reason: result.reason ?? "exact Codex exec/review fingerprint mismatch" })
  });
}

export function createCodexExecReviewDriver(options: CodexExecReviewDriverOptions): ProviderDriver {
  const descriptor = createCodexExecReviewDescriptor(options.evidence);
  const evidence = immutableClone(options.evidence, "Codex evidence");
  const inputResolver = options.inputResolver;
  const modelCatalogResolver = options.modelCatalogResolver;
  const controlExecutor = options.controlExecutor;
  const appServerTurnExecutor = options.appServerTurnExecutor;
  const sessionBindingResolver = options.sessionBindingResolver;
  const accessBindingResolver = options.accessBindingResolver;
  const executor = options.executor;
  const executable = options.executable ?? "codex";
  const timeoutMs = options.timeoutMs ?? 600_000;
  const maxOutputBytes = options.maxOutputBytes ?? 16 * 1024 * 1024;
  const now = options.now ?? (() => new Date());
  const secrets = Object.freeze([...(options.knownSecrets ?? [])]);
  const preparedStates = new WeakMap<object, PreparedState>();
  const executed = new WeakSet<object>();
  const publicResults = new WeakMap<object, ProviderPublicResult>();

  const driver: ProviderDriver = {
    descriptor,
    async discover(context) { return discoverExact(context, evidence); },
    async prepare(spec, context) {
      const policy = enforcePolicy(driver, context.policy);
      enforceSpec(spec, context);
      let resolved: CodexDriverInput;
      try { resolved = immutableClone(await inputResolver(spec, context), "resolved Codex input"); }
      catch (error) {
        if (error instanceof CodexDriverError) throw error;
        return fail("capability_unavailable", "Codex input could not be resolved");
      }
      if (resolved.operationId !== spec.operationId) return fail("capability_drift", "Codex input operation changed after routing");

      let command: PreparedCommand;
      let modelBinding: ModelBinding | null = null;
      let warnings: readonly ProviderWarning[] = Object.freeze([]);
      let boundInput = resolved;
      let appServerInput: CodexAppServerTurnInput | undefined;
      if (isForkInput(resolved)) {
        validateForkInput(resolved);
        if (!policy.continuationIntent || policy.memory !== "session_only") {
          return fail("policy_denied", "Codex fork requires bound session-only continuation policy");
        }
        if (!sessionBindingResolver) return fail("session_continuation_unavailable", "Codex fork has no route-plan session binding");
        const expected = immutableClone(await sessionBindingResolver(spec, context), "bound Codex fork session");
        if (expected.action !== "fork" || expected.verifiedNativeThreadId !== resolved.params.threadId) {
          return fail("session_continuation_unavailable", "Codex fork session disagrees with route-plan binding");
        }
        if (resolved.modelPolicy === "exact") {
          const models = immutableClone(await modelCatalogResolver(spec, context), "Codex model catalog");
          if (!Array.isArray(models) || !models.includes(resolved.requestedModel ?? "")) {
            return fail("model_unavailable", "requested Codex model is not in the account-aware catalog");
          }
        }
        try {
          warnings = resolvePersistencePolicy({
            provider: "codex",
            driverId: "codex.exec_review",
            operationId: spec.operationId,
            commandSurface: "codex.app_server",
            driverRevision: CODEX_EXEC_REVIEW_DRIVER_REVISION,
            fingerprint: evidence.binarySha256,
            policy,
            authenticatedAccount: null
          }).warnings;
        } catch (error) {
          if (error instanceof PersistencePolicyError) {
            if (error.code === "capability_gated") return fail("capability_gated", "Codex persistence policy is gated");
            if (error.code === "persistence_required") return fail("persistence_required", "Codex durable persistence is required");
            return fail("provider_persistence_unavailable", "Codex fork persistence policy cannot be satisfied");
          }
          throw error;
        }
        appServerInput = deepFreeze({
          operationId: resolved.operationId,
          modelPolicy: resolved.modelPolicy,
          ...(resolved.requestedModel === undefined ? {} : { requestedModel: resolved.requestedModel }),
          sandbox: { mode: "read_only", networkAccess: false },
          session: { action: "fork", verifiedNativeThreadId: resolved.params.threadId },
          ephemeral: false
        });
        command = immutableCommand({
          executable,
          argv: ["app-server"],
          cwd: spec.executionCwd,
          timeoutMs,
          maxOutputBytes,
          stdin: "pipe",
          expectedOutputFormat: "jsonl"
        });
      } else if (isControl(resolved)) {
        validateControlInput(resolved);
        command = immutableCommand({
          executable,
          argv: ["app-server"],
          cwd: spec.executionCwd,
          timeoutMs,
          maxOutputBytes,
          stdin: "pipe",
          expectedOutputFormat: "jsonl"
        });
      } else if (isReview(resolved)) {
        command = buildCodexReviewCommand(resolved, { executable, cwd: spec.executionCwd, timeoutMs, maxOutputBytes });
      } else {
        boundInput = await bindAccessAndSession(
          resolved, spec, context, policy, accessBindingResolver, sessionBindingResolver
        );
        if (boundInput.modelPolicy === "exact") {
          let models: readonly string[];
          try { models = immutableClone(await modelCatalogResolver(spec, context), "Codex model catalog"); }
          catch (error) {
            if (error instanceof CodexDriverError) throw error;
            return fail("model_unavailable", "Codex model catalog could not be resolved");
          }
          if (!Array.isArray(models) || models.length === 0 || models.some(model => typeof model !== "string" || !model.trim()) ||
              new Set(models).size !== models.length || !models.includes(boundInput.requestedModel ?? "")) {
            return fail("model_unavailable", "requested Codex model is not in the account-aware catalog");
          }
        }
        modelBinding = bindModel(driver, {
          modelPolicy: boundInput.modelPolicy,
          requestedModel: boundInput.requestedModel
        });
        const turnBinding = appServerTurnBinding(boundInput, policy);
        if (turnBinding) {
          appServerInput = deepFreeze({
            operationId: spec.operationId,
            // Validate before worker spawn authority; the executor repeats the
            // same contract for direct callers before constructing a client.
            prompt: validateCodexAppServerPrompt(boundInput.prompt),
            modelPolicy: boundInput.modelPolicy,
            ...(boundInput.requestedModel === undefined ? {} : { requestedModel: boundInput.requestedModel }),
            ...(boundInput.structuredSchema === undefined ? {} : { structuredSchema: boundInput.structuredSchema }),
            ...(turnBinding.images.length === 0 ? {} : { images: turnBinding.images }),
            sandbox: turnBinding.sandbox,
            ...(turnBinding.webSearch ? { webSearch: true } : {}),
            session: boundInput.session.action === "fresh"
              ? { action: "fresh" as const }
              : {
                  action: boundInput.session.action,
                  verifiedNativeThreadId: boundInput.session.verifiedNativeThreadId
                },
            ephemeral: shouldUseAppServerEphemeral(boundInput, policy, evidence)
          });
          command = immutableCommand({
            executable,
            cwd: spec.executionCwd,
            timeoutMs,
            maxOutputBytes,
            argv: ["app-server"],
            stdin: "pipe",
            expectedOutputFormat: "jsonl"
          });
        } else {
          if (modelBinding.modelPolicy === "exact") {
            return fail(
              "model_binding_unverifiable",
              "Codex CLI compatibility fallback has no same-process actual-model proof"
            );
          }
          let persistence;
          try {
            persistence = resolvePersistencePolicy({
              provider: "codex",
              driverId: "codex.exec_review",
              operationId: spec.operationId,
              commandSurface: "codex.exec",
              driverRevision: CODEX_EXEC_REVIEW_DRIVER_REVISION,
              fingerprint: evidence.binarySha256,
              policy,
              authenticatedAccount: null,
              evidence: persistenceEvidenceFor(spec, evidence)
            });
          } catch (error) {
            if (error instanceof PersistencePolicyError) {
              if (error.code === "capability_gated") return fail("capability_gated", "Codex persistence policy is gated");
              if (error.code === "persistence_required") return fail("persistence_required", "Codex durable persistence is required");
              return fail("provider_persistence_unavailable", "Codex persistence policy cannot be satisfied");
            }
            throw error;
          }
          warnings = persistence.warnings;
          command = buildCodexExecCommand(boundInput, {
            executable,
            cwd: spec.executionCwd,
            timeoutMs,
            maxOutputBytes,
            persistenceArgv: persistence.additionalArgv
          });
        }
      }
      const invocation = deepFreeze({ kind: "process" as const, command });
      preparedStates.set(invocation, deepFreeze({
        specOperationId: spec.operationId,
        command,
        input: boundInput,
        modelBinding,
        warnings: [...warnings],
        ...(appServerInput === undefined ? {} : { appServerInput })
      }));
      return invocation;
    },
    async execute(invocation, sink: DriverEventSink, signal: AbortSignal): Promise<DriverRawResult> {
      const state = preparedStates.get(invocation as object);
      if (!state || invocation.command !== state.command) return fail("capability_drift", "Codex invocation is not owned by this driver");
      if (executed.has(invocation as object)) return fail("capability_drift", "Codex invocation is single-use");
      executed.add(invocation as object);
      if (signal.aborted) return fail("cancelled", "Codex execution was cancelled before spawn");
      if (isControl(state.input)) {
        try {
          const controlValue = await controlExecutor.call(state.input.method, state.input.params, {
            executable: state.command.executable,
            cwd: state.command.cwd,
            timeoutMs: state.command.timeoutMs,
            signal
          });
          try {
            const structured = normalizeCodexAppServerResult(state.input.method, controlValue);
            const nativeSessionId = typeof structured.nativeSessionId === "string" ? structured.nativeSessionId : undefined;
            const publicResult: ProviderPublicResult = deepFreeze({
              provider: "codex",
              driverId: "codex.exec_review",
              operationId: state.specOperationId,
              structured,
              ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
              warnings: [...state.warnings]
            });
            const raw: DriverRawResult = deepFreeze({
              value: publicResult,
              events: [],
              ...(publicResult.actualModel === undefined ? {} : { actualModel: publicResult.actualModel }),
              ...(nativeSessionId === undefined ? {} : { nativeSessionId })
            });
            publicResults.set(raw, publicResult);
            return raw;
          } catch (error) {
            throwDriverFailureWithConfirmedProcessClose(error);
          }
        } catch (error) {
          if (driverFailureProcessCloseConfirmed(error) || error instanceof CodexDriverError) throw error;
          return fail("protocol_incompatible", "Codex control operation failed");
        }
      }
      if (state.appServerInput) {
        const turn = await appServerTurnExecutor.execute(state.appServerInput, {
            executable: state.command.executable,
            cwd: state.command.cwd,
            requestTimeoutMs: state.command.timeoutMs,
            maxOutputBytes: state.command.maxOutputBytes ?? maxOutputBytes,
            signal
          });
        for (const event of turn.events) await sink.emit(event);
        const publicResult: ProviderPublicResult = deepFreeze({
          provider: "codex",
          driverId: "codex.exec_review",
          operationId: state.specOperationId,
          ...(turn.text === undefined ? {} : { text: turn.text }),
          ...(turn.structured === undefined ? {} : { structured: turn.structured }),
          actualModel: turn.actualModel,
          ...(turn.nativeSessionId === undefined ? {} : { nativeSessionId: turn.nativeSessionId }),
          warnings: [...state.warnings, ...turn.warnings]
        });
        const raw: DriverRawResult = deepFreeze({
          value: publicResult,
          events: [...turn.events],
          actualModel: publicResult.actualModel,
          ...(publicResult.nativeSessionId === undefined ? {} : { nativeSessionId: publicResult.nativeSessionId })
        });
        publicResults.set(raw, publicResult);
        return raw;
      }
      if (isForkInput(state.input)) {
        return fail("capability_drift", "Codex fork lifecycle input is missing from its prepared invocation");
      }
      let processResult: CodexProcessResult;
      try { processResult = await executor.run(state.command, signal); }
      catch { return fail("provider_failure", "Codex process execution failed"); }
      let allProviderProcessesCloseConfirmed = processResult.terminationConfirmed === true;
      try {
        if (processResult.cancelled || signal.aborted) return fail("cancelled", "Codex execution was cancelled");
        if (processResult.timedOut) return fail("timeout", "Codex execution timed out");
        if (processResult.outputOverflow) return fail("output_overflow", "Codex output exceeded the configured bound");
        if (processResult.exitCode !== 0) return fail("provider_failure", "Codex process exited unsuccessfully");

        const normalized = isReview(state.input)
          ? normalizeCodexReviewOutput(processResult.stdout, {
              operationId: state.specOperationId,
              observedAt: now().toISOString(),
              maxBytes: maxOutputBytes,
              knownSecrets: secrets
            })
          : normalizeCodexExecOutput(processResult.stdout, {
              operationId: state.specOperationId,
              structuredSchema: state.input.structuredSchema,
              observedAt: now().toISOString(),
              maxBytes: maxOutputBytes,
              knownSecrets: secrets
        });
        let verifiedBinding = state.modelBinding;
        if (verifiedBinding?.modelPolicy === "exact") {
          return fail(
            "model_binding_unverifiable",
            "Codex CLI compatibility fallback cannot prove an exact model without a second protocol"
          );
        }
        if (!isReview(state.input)) {
          if (state.input.session.action === "fresh" && state.input.session.requireCapture && !normalized.nativeSessionId) {
            return fail("session_continuation_unavailable", "Codex did not report the required thread identity");
          }
          if ((state.input.session.action === "resume" || state.input.session.action === "continue") &&
              normalized.nativeSessionId !== state.input.session.verifiedNativeThreadId) {
            return fail("session_continuation_unavailable", "Codex resumed a different thread identity");
          }
        }
        for (const event of normalized.events) await sink.emit(event);
        const publicResult: ProviderPublicResult = deepFreeze({
          provider: "codex",
          driverId: "codex.exec_review",
          operationId: state.specOperationId,
          ...(normalized.text === undefined ? {} : { text: normalized.text }),
          ...(normalized.structured === undefined ? {} : { structured: normalized.structured }),
          ...(verifiedBinding === null ? {} : { actualModel: verifiedBinding.actualModel }),
          ...(normalized.nativeSessionId === undefined ? {} : { nativeSessionId: normalized.nativeSessionId }),
          warnings: [...state.warnings]
        });
        const raw: DriverRawResult = deepFreeze({
          value: publicResult,
          events: [...normalized.events],
          ...(publicResult.actualModel === undefined ? {} : { actualModel: publicResult.actualModel }),
          ...(publicResult.nativeSessionId === undefined ? {} : { nativeSessionId: publicResult.nativeSessionId })
        });
        publicResults.set(raw, publicResult);
        return raw;
      } catch (error) {
        if (allProviderProcessesCloseConfirmed) {
          throwDriverFailureWithConfirmedProcessClose(error);
        }
        throw error;
      }
    },
    async normalize(raw, operationId) {
      const result = publicResults.get(raw as object);
      if (!result || result.operationId !== operationId) return fail("capability_drift", "Codex result is not owned by this driver");
      return result;
    }
  };
  return Object.freeze(driver);
}
