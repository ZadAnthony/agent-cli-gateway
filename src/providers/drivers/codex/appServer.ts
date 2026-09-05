import { isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { fingerprint } from "../../../discovery/fingerprint.js";
import type { NativeControlProbe, ProbeEvidence } from "../../../discovery/types.js";
import { PROVIDER_ADAPTER_ID } from "../../../jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../../jobs/types.js";
import { evaluateDriverPolicy } from "../../../policy/evaluate.js";
import type { NormalizedExecutionPolicy } from "../../../policy/types.js";
import {
  JSON_RPC_INITIALIZE_METHOD,
  JSON_RPC_DEFAULT_SHUTDOWN_BUDGET_MS,
  JsonRpcProcessClient,
  type JsonRpcNotification
} from "../../../protocol/jsonRpcProcess.js";
import { ProtocolError } from "../../../protocol/framing.js";
import { assertJsonValue } from "../../../protocol/jsonValues.js";
import type { ProviderWarning } from "../../../types.js";
import type { InvocationProcessHost } from "../../../process/invocationProcessHost.js";
import {
  compatibilityEvidenceHashes,
  discoveryEvidenceFromMatch,
  matchDiscoveryEvidence
} from "../registry.js";
import {
  throwDriverFailureWithConfirmedProcessClose,
  type DiscoveryContext,
  type DriverDiscoveryEvidence,
  type DriverEvent,
  type DriverEventSink,
  type DriverExecutionContext,
  type DriverRawResult,
  type ProviderDriver,
  type ProviderPublicResult
} from "../types.js";
import type { CodexControlExecutor } from "./exec.js";
import {
  CODEX_APP_SERVER_DRIVER_REVISION,
  CODEX_APP_SERVER_METHODS,
  CODEX_BASELINE_VERSION,
  CODEX_PUBLIC_NOTIFICATIONS,
  STRICT_CODEX_APP_SERVER_01425,
  createCodexAppServerDescriptor,
  type CodexAppServerProtocolProfile,
  type CodexAppServerAcceptedEvidence
} from "./descriptor.js";
import {
  assertCodexStructuredSchema,
  CodexDriverError,
  normalizeCodexAppServerNotification,
  normalizeCodexAppServerResult,
  normalizeCodexAppServerTurnNotification,
  normalizeCodexAppServerTurnOutput,
  type CodexThreadSandboxBinding,
  verifyCodexThreadBinding
} from "./normalize.js";

export { CODEX_APP_SERVER_METHODS, CODEX_PUBLIC_NOTIFICATIONS } from "./descriptor.js";

export const CODEX_APP_SERVER_INITIALIZE_METHOD = JSON_RPC_INITIALIZE_METHOD;
export const CODEX_APP_SERVER_INITIALIZED_NOTIFICATION = "initialized" as const;
const CODEX_APP_SERVER_CLIENT_INFO = Object.freeze({ name: "agent-cli-gateway", version: "1.0" });
const CODEX_CLI_VERSION_PREFIX = "codex-cli ";
// Keep the outer lifecycle guard beyond the transport's complete default
// shutdown sequence. The margin absorbs timer scheduling without weakening
// the fail-closed termination confirmation boundary.
const DEFAULT_CODEX_APP_SERVER_CLEANUP_TIMEOUT_MS = JSON_RPC_DEFAULT_SHUTDOWN_BUDGET_MS + 400;
export const CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS = Object.freeze({
  initialize: Object.freeze([
    "clientInfo", "clientInfo.name", "clientInfo.version", "capabilities", "capabilities.experimentalApi"
  ] as const),
  "account/read": Object.freeze(["refreshToken"] as const),
  "model/list": Object.freeze(["cursor", "includeHidden", "limit"] as const),
  "thread/start": Object.freeze([
    "approvalPolicy", "approvalsReviewer", "baseInstructions", "config", "cwd", "developerInstructions",
    "ephemeral", "model", "modelProvider", "personality", "sandbox", "serviceName", "serviceTier",
    "sessionStartSource", "threadSource"
  ] as const),
  "thread/resume": Object.freeze([
    "approvalPolicy", "approvalsReviewer", "baseInstructions", "config", "cwd", "developerInstructions",
    "model", "modelProvider", "personality", "sandbox", "serviceTier", "threadId"
  ] as const),
  "thread/fork": Object.freeze([
    "approvalPolicy", "approvalsReviewer", "baseInstructions", "config", "cwd", "developerInstructions",
    "ephemeral", "model", "modelProvider", "sandbox", "serviceTier", "threadId", "threadSource"
  ] as const),
  "turn/start": Object.freeze([
    "approvalPolicy", "approvalsReviewer", "clientUserMessageId", "cwd", "effort", "input", "model",
    "outputSchema", "personality", "sandboxPolicy", "serviceTier", "summary", "threadId",
    "input[].type", "input[].text", "input[].text_elements", "input[].url", "input[].detail", "input[].path"
  ] as const),
  "turn/interrupt": Object.freeze(["threadId", "turnId"] as const)
});
export const CODEX_APP_SERVER_INITIALIZE_OUTPUT_PROTOCOL_FIELDS = Object.freeze([
  "codexHome", "platformFamily", "platformOs", "userAgent"
] as const);

function topLevelProtocolFields(fields: readonly string[]): string[] {
  return fields.filter(field => !field.includes(".") && !field.includes("[]"));
}

function nestedProtocolFields(fields: readonly string[], prefix: string): string[] {
  return fields.filter(field => field.startsWith(prefix)).map(field => field.slice(prefix.length));
}

export interface CodexAppServerClient {
  initialize(params: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void> | void;
  request(method: string, params?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  onNotification(handler: (notification: JsonRpcNotification) => Promise<void> | void): () => void;
  close(): Promise<void>;
  terminationConfirmed(): Promise<boolean> | boolean;
}

export interface CodexAppServerClientContext {
  executable: string;
  cwd: string;
  requestTimeoutMs: number;
  signal: AbortSignal;
  processHost?: InvocationProcessHost;
}

export type CodexAppServerClientFactory = (
  context: CodexAppServerClientContext
) => CodexAppServerClient | Promise<CodexAppServerClient>;

export interface CodexAppServerInput {
  method: string;
  params: Readonly<Record<string, unknown>>;
}

export type CodexAppServerInputResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<CodexAppServerInput>;

export interface CreateCodexAppServerDriverOptions {
  evidence: CodexAppServerAcceptedEvidence;
  inputResolver: CodexAppServerInputResolver;
  clientFactory: CodexAppServerClientFactory;
  executable?: string;
  requestTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  now?: () => Date;
  knownSecrets?: readonly string[];
}

export interface CodexJsonRpcFactoryOptions {
  initializeTimeoutMs?: number;
  maxFrameBytes?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  terminationGraceMs?: number;
  groupCloseTimeoutMs?: number;
}

export interface CreateCodexAppServerControlExecutorOptions {
  evidence: CodexAppServerAcceptedEvidence;
  clientFactory: CodexAppServerClientFactory;
  /** Controls inherit strict evidence unless an explicit compatibility profile is selected. */
  profile?: CodexAppServerProtocolProfile;
  cleanupTimeoutMs?: number;
}

/** Native 0.146 user-input variants used by the Gateway request surface. */
export type CodexAppServerTurnImageInput =
  | { readonly type: "image"; readonly url: string; readonly detail?: "auto" | "low" | "high" | "original" }
  | { readonly type: "localImage"; readonly path: string; readonly detail?: "auto" | "low" | "high" | "original" };

/**
 * Keep the Gateway policy vocabulary separate from the wire spelling.  The
 * executor converts this to thread `sandbox` and turn `sandboxPolicy` on the
 * same native thread, then verifies the reflected thread binding.
 */
export type CodexAppServerTurnSandbox =
  | { readonly mode: "read_only"; readonly networkAccess: boolean }
  | {
      readonly mode: "workspace_write";
      readonly networkAccess: boolean;
      readonly writableRoots: readonly string[];
    };

export interface CodexAppServerTurnInput {
  readonly operationId: string;
  /** Forks do not start a turn and therefore carry no user prompt. */
  readonly prompt?: string;
  readonly modelPolicy: "exact" | "provider_default";
  readonly requestedModel?: string;
  /** Compatibility route effort; passed unchanged to the proven turn/start field. */
  readonly effort?: string;
  readonly structuredSchema?: unknown;
  readonly images?: readonly CodexAppServerTurnImageInput[];
  readonly sandbox: CodexAppServerTurnSandbox;
  /** Proven 0.146 thread config: `{ web_search: "live" }`. */
  readonly webSearch?: boolean;
  readonly session: {
    readonly action: "fresh" | "resume" | "continue" | "fork";
    readonly verifiedNativeThreadId?: string;
  };
  readonly ephemeral: boolean;
}

export interface CodexAppServerTurnContext {
  readonly executable: string;
  readonly cwd: string;
  readonly requestTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal: AbortSignal;
  readonly processHost?: InvocationProcessHost;
}

export interface CodexAppServerTurnResult {
  readonly text?: string;
  readonly structured?: unknown;
  readonly actualModel: string;
  /** Ephemeral thread ids are proof-only and never enter public result state. */
  readonly nativeSessionId?: string;
  readonly events: readonly DriverEvent[];
  readonly warnings: readonly ProviderWarning[];
}

export interface CodexAppServerTurnExecutor {
  execute(input: CodexAppServerTurnInput, context: CodexAppServerTurnContext): Promise<CodexAppServerTurnResult>;
}

export interface CreateCodexAppServerTurnExecutorOptions {
  evidence: CodexAppServerAcceptedEvidence;
  clientFactory: CodexAppServerClientFactory;
  profile: CodexAppServerProtocolProfile;
  cleanupTimeoutMs?: number;
  now?: () => Date;
  monotonicNow?: () => number;
  knownSecrets?: readonly string[];
}

export interface CreateCodexNativeControlProbeOptions {
  executable?: string;
  cwd?: string;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  clientFactory?: CodexAppServerClientFactory;
  enabled?: boolean;
  now?: () => Date;
  maxModelPages?: number;
  maxModels?: number;
}

interface PreparedState {
  readonly input: CodexAppServerInput;
  readonly operationId: string;
  readonly warnings: readonly ProviderWarning[];
  readonly threadBinding?: {
    readonly method: "thread/start" | "thread/resume" | "thread/fork";
    readonly cwd: string;
    readonly ephemeral: boolean;
  };
  readonly command: {
    executable: string;
    argv: string[];
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
    stdin: "pipe";
    expectedOutputFormat: "jsonl";
  };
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

function plain(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("protocol_incompatible", `${field} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail("protocol_incompatible", `${field} must be a plain object`);
  if (Reflect.ownKeys(value).some(key => typeof key !== "string")) return fail("protocol_incompatible", `${field} contains symbol fields`);
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) return fail("protocol_incompatible", `${field} contains unsupported fields`);
}

function policyFields(value: Readonly<Record<string, unknown>>, allowed: readonly string[], field: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    return fail("policy_denied", `${field} contains caller-controlled policy fields`);
  }
}

function stringField(value: unknown, field: string, maximum = 4_096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function textField(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

/** Public prepare-time validator shared by every route that enters a Codex app-server turn. */
export function validateCodexAppServerPrompt(value: unknown): string {
  return textField(value, "Codex app-server prompt", 10 * 1024 * 1024);
}

function optionalNullableString(value: unknown, field: string, maximum = 4_096): void {
  if (value !== undefined && value !== null) stringField(value, field, maximum);
}

function canonicalAbsolutePath(value: unknown, field: string): string {
  const path = stringField(value, field, 16_384);
  if (!isAbsolute(path) || resolve(path) !== path) {
    return fail("protocol_incompatible", `${field} must be canonical and absolute`);
  }
  return path;
}

function imageDetail(value: unknown, field: string): void {
  if (value !== undefined && value !== null &&
      value !== "auto" && value !== "low" && value !== "high" && value !== "original") {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
}

function validateParams(method: string, params: unknown): Readonly<Record<string, unknown>> {
  const source = plain(params, `${method} params`);
  const contractFields = CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS[
    method as keyof typeof CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS
  ] ?? [];
  exactFields(source, topLevelProtocolFields(contractFields), `${method} params`);
  if (method === "account/read" && source.refreshToken !== undefined && typeof source.refreshToken !== "boolean") {
    return fail("protocol_incompatible", "account/read refresh flag is invalid");
  }
  if (method === "model/list") {
    optionalNullableString(source.cursor, "model cursor", 512);
    if (source.includeHidden !== undefined && source.includeHidden !== null && typeof source.includeHidden !== "boolean") {
      return fail("protocol_incompatible", "model hidden flag is invalid");
    }
    if (source.limit !== undefined && source.limit !== null &&
        (!Number.isSafeInteger(source.limit) || (source.limit as number) < 0 || (source.limit as number) > 0xffff_ffff)) {
      return fail("protocol_incompatible", "model page limit is invalid");
    }
  }
  if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
    optionalNullableString(source.model, "thread model", 256);
    optionalNullableString(source.cwd, "thread cwd", 16_384);
    if (source.sandbox !== undefined && source.sandbox !== null &&
        source.sandbox !== "readOnly" && source.sandbox !== "read-only" &&
        source.sandbox !== "workspace-write" && source.sandbox !== "danger-full-access") {
      return fail("protocol_incompatible", "thread sandbox is invalid");
    }
    if (source.config !== undefined && source.config !== null) {
      const config = plain(source.config, "thread config");
      try { assertJsonValue(config); }
      catch { return fail("protocol_incompatible", "thread config is not JSON-safe"); }
    }
    if (source.ephemeral !== undefined && source.ephemeral !== null && typeof source.ephemeral !== "boolean") {
      return fail("protocol_incompatible", "thread ephemeral flag is invalid");
    }
  }
  if (["thread/resume", "thread/fork", "turn/start", "turn/interrupt"].includes(method)) {
    stringField(source.threadId, "thread identity", 512);
  }
  if (method === "turn/start") {
    if (!Array.isArray(source.input)) return fail("protocol_incompatible", "turn input is invalid");
    for (const value of source.input) {
      const item = plain(value, "turn input item");
      const type = stringField(item.type, "turn input type", 64);
      const itemFields = nestedProtocolFields(CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS["turn/start"], "input[].");
      if (type === "text") {
        exactFields(item, itemFields.filter(field => ["type", "text", "text_elements"].includes(field)), "turn text input");
        textField(item.text, "turn text", 10 * 1024 * 1024);
      } else if (type === "image") {
        exactFields(item, itemFields.filter(field => ["type", "url", "detail"].includes(field)), "turn image input");
        stringField(item.url, "turn image url", 16_384);
        imageDetail(item.detail, "turn image detail");
      } else if (type === "localImage") {
        exactFields(item, itemFields.filter(field => ["type", "path", "detail"].includes(field)), "turn image input");
        canonicalAbsolutePath(item.path, "turn image path");
        imageDetail(item.detail, "turn image detail");
      } else return fail("protocol_incompatible", "turn input type is unsupported");
    }
    if (source.model !== undefined) stringField(source.model, "turn model", 256);
    if (source.effort !== undefined) stringField(source.effort, "turn effort", 128);
  }
  if (method === "turn/interrupt") stringField(source.turnId, "turn identity", 512);
  try { assertJsonValue(source); }
  catch { return fail("protocol_incompatible", `${method} params are not JSON-safe`); }
  return immutableClone(source, `${method} params`);
}

function bindExperimentalParams(
  method: string,
  raw: Readonly<Record<string, unknown>>,
  spec: OperationSpec,
  policy: NormalizedExecutionPolicy
): {
  readonly params: Readonly<Record<string, unknown>>;
  readonly warnings: readonly ProviderWarning[];
  readonly threadBinding?: PreparedState["threadBinding"];
} {
  const warnings: ProviderWarning[] = policy.providerLocalPersistencePolicy === "suppress_if_supported"
    ? [{
        code: "provider_persistence_suppression_unavailable",
        message: "codex.app_server has no exact persistence-suppression evidence for the active fingerprint."
      }]
    : [];
  if (method === "account/read" || method === "model/list") {
    return deepFreeze({ params: raw, warnings });
  }
  if (policy.sideEffect !== "read_only" || policy.sideEffectPolicy !== "read_only") {
    return fail("policy_denied", "Experimental Codex app-server execution is read-only only");
  }
  if (method === "thread/start") {
    policyFields(raw, [], "thread/start");
    if (policy.memory !== "session_only" && policy.memory !== "native") {
      return fail("policy_denied", "thread/start requires explicit provider-local session memory");
    }
    const params = immutableClone({
      cwd: spec.executionCwd,
      approvalPolicy: "never",
      sandbox: STRICT_CODEX_APP_SERVER_01425.wire.readOnly.threadSandbox,
      ephemeral: false
    }, "policy-bound thread/start params");
    return deepFreeze({
      params,
      warnings,
      threadBinding: { method, cwd: spec.executionCwd, ephemeral: false }
    });
  }
  if (method === "thread/resume" || method === "thread/fork") {
    policyFields(raw, ["threadId"], method);
    if (!policy.continuationIntent || policy.memory !== "session_only") {
      return fail("policy_denied", `${method} requires session-only continuation policy`);
    }
    const params = immutableClone({
      threadId: raw.threadId,
      cwd: spec.executionCwd,
      approvalPolicy: "never",
      sandbox: STRICT_CODEX_APP_SERVER_01425.wire.readOnly.threadSandbox,
      ...(method === "thread/fork" ? { ephemeral: false } : {})
    }, `policy-bound ${method} params`);
    return deepFreeze({
      params,
      warnings,
      threadBinding: { method, cwd: spec.executionCwd, ephemeral: false }
    });
  }
  if (method === "turn/start") {
    policyFields(raw, ["threadId", "input"], "turn/start");
    if (!policy.continuationIntent || policy.memory !== "session_only") {
      return fail("policy_denied", "turn/start requires session-only continuation policy");
    }
    const values = raw.input as readonly unknown[];
    for (const value of values) {
      const item = plain(value, "turn/start text input");
      exactFields(item, ["type", "text"], "turn/start text input");
      if (item.type !== "text") return fail("policy_denied", "raw app-server image inputs are not policy-bound");
    }
    return deepFreeze({
      params: immutableClone({
        threadId: raw.threadId,
        input: values,
        cwd: spec.executionCwd,
        approvalPolicy: "never",
        sandboxPolicy: { type: STRICT_CODEX_APP_SERVER_01425.wire.readOnly.turnPolicyType }
      }, "policy-bound turn/start params"),
      warnings
    });
  }
  policyFields(raw, ["threadId", "turnId"], "turn/interrupt");
  if (!policy.continuationIntent || policy.memory !== "session_only") {
    return fail("policy_denied", "turn/interrupt requires session-only continuation policy");
  }
  return deepFreeze({ params: raw, warnings });
}

function enforceSpec(spec: OperationSpec, context: DriverExecutionContext): void {
  if (spec.provider !== "codex" || spec.driverId !== "codex.app_server" ||
      spec.driverRevision !== CODEX_APP_SERVER_DRIVER_REVISION || spec.operationId !== "codex.app_server_driver" ||
      spec.adapterId !== PROVIDER_ADAPTER_ID || spec.adapterRevision !== "adapter-v1") {
    return fail("capability_drift", "Codex app-server binding is stale");
  }
  if (context.routeDecisionId !== undefined && context.routeDecisionId !== spec.routeDecisionId) {
    return fail("capability_drift", "Codex app-server route binding changed");
  }
  if (context.workspaceIdentity !== undefined && context.workspaceIdentity !== spec.cwdIdentity) {
    return fail("capability_drift", "Codex app-server workspace binding changed");
  }
  if (!isAbsolute(spec.executionCwd) || resolve(spec.executionCwd) !== spec.executionCwd) {
    return fail("policy_denied", "Codex app-server cwd must be canonical and absolute");
  }
}

function validateInitialize(value: unknown, profile: CodexAppServerProtocolProfile): void {
  const source = plain(value, "Codex initialize result");
  stringField(source.codexHome, "Codex home", 16_384);
  stringField(source.platformFamily, "Codex platform family", 128);
  stringField(source.platformOs, "Codex platform OS", 128);
  const userAgent = stringField(source.userAgent, "Codex user agent", 512);
  const profileVersion = profile.version.cli.value.slice(CODEX_CLI_VERSION_PREFIX.length);
  const compatibilityMatch = /^([A-Za-z0-9._-]+)\/(\d+\.\d+\.\d+)(?:\s|$)/u.exec(userAgent);
  const accepted = profile.version.cli.match === "exact"
    ? userAgent === `codex_app_server/${profileVersion}`
    // The compatibility profile records a known wire baseline, not an
    // app-server release admission gate. Ordinary calls still require the
    // Gateway client identity and a basic native semver, then validate the
    // real RPC responses below. Exact profiles retain release equality.
    : compatibilityMatch?.[1] === CODEX_APP_SERVER_CLIENT_INFO.name;
  if (!accepted) {
    return fail(
      "capability_drift",
      `Codex initialize user agent is outside the ${profile.id} protocol profile`
    );
  }
}

async function handshake(
  client: CodexAppServerClient,
  profile: CodexAppServerProtocolProfile,
  runPhase: <T>(phase: string, operation: () => Promise<T>) => Promise<T> = async (_phase, operation) => operation()
): Promise<void> {
  const params = {
    clientInfo: CODEX_APP_SERVER_CLIENT_INFO,
    capabilities: { experimentalApi: true }
  };
  exactFields(params, topLevelProtocolFields(CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS.initialize), "Codex initialize params");
  exactFields(params.clientInfo, nestedProtocolFields(CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS.initialize, "clientInfo."), "Codex client info");
  exactFields(params.capabilities, nestedProtocolFields(CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS.initialize, "capabilities."), "Codex capabilities");
  const initialized = await runPhase("initialize", () => Promise.resolve(client.initialize(params)));
  validateInitialize(initialized, profile);
  await runPhase("initialized notification", () => Promise.resolve(client.notify(CODEX_APP_SERVER_INITIALIZED_NOTIFICATION)));
}

function discoverExact(context: DiscoveryContext, evidence: CodexAppServerAcceptedEvidence): DriverDiscoveryEvidence {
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
    { provider: "codex", driverId: "codex.app_server", revision: CODEX_APP_SERVER_DRIVER_REVISION },
    match,
    exactHashes,
    compatibilityEvidenceHashes(evidence.binarySha256, live)
  );
  return Object.freeze({
    ...result,
    ...(result.supported ? {} : { reason: result.reason ?? "exact Codex app-server fingerprint mismatch" })
  });
}

async function bounded<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new CodexDriverError("provider_failure", message)), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function createOperationDeadline(
  requestTimeoutMs: number,
  signal: AbortSignal,
  monotonicNow: () => number,
  abort: () => void
): {
  readonly remaining: (phase: string) => number;
  readonly run: <T>(phase: string, operation: () => Promise<T>) => Promise<T>;
} {
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
    return fail("protocol_incompatible", "Codex app-server deadline is invalid");
  }
  const deadline = monotonicNow() + requestTimeoutMs;
  const remaining = (phase: string): number => {
    if (signal.aborted) return fail("cancelled", `Codex app-server ${phase} was cancelled`);
    const budget = Math.floor(deadline - monotonicNow());
    if (budget <= 0) return fail("timeout", `Codex app-server ${phase} exhausted the operation deadline`);
    return budget;
  };
  const run = async <T>(phase: string, operation: () => Promise<T>): Promise<T> => {
    const timeoutMs = remaining(phase);
    let timer: NodeJS.Timeout | undefined;
    let removeAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            abort();
            reject(new CodexDriverError("timeout", `Codex app-server ${phase} exhausted the operation deadline`));
          }, timeoutMs);
        }),
        new Promise<T>((_resolve, reject) => {
          const cancelled = () => reject(new CodexDriverError("cancelled", `Codex app-server ${phase} was cancelled`));
          if (signal.aborted) return cancelled();
          signal.addEventListener("abort", cancelled, { once: true });
          removeAbort = () => signal.removeEventListener("abort", cancelled);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      removeAbort?.();
    }
  };
  return Object.freeze({ remaining, run });
}

async function cleanup(client: CodexAppServerClient, timeoutMs: number): Promise<void> {
  try {
    await bounded(client.close(), timeoutMs, "Codex app-server close timed out");
    const confirmed = await bounded(Promise.resolve(client.terminationConfirmed()), timeoutMs, "Codex app-server termination timed out");
    if (!confirmed) return fail("provider_failure", "Codex app-server termination was not confirmed");
  } catch (error) {
    if (error instanceof CodexDriverError) throw error;
    return fail("provider_failure", "Codex app-server cleanup failed");
  }
}

/**
 * The transport's close confirmation is the final observation boundary. Keep
 * its notification subscription active until that boundary has been reached.
 */
async function cleanupThenUnsubscribe(
  client: CodexAppServerClient,
  timeoutMs: number,
  unsubscribe: () => void
): Promise<void> {
  try { await cleanup(client, timeoutMs); }
  finally { unsubscribe(); }
}

function preservePrimaryCleanupFailure(primary: CodexDriverError, cleanupError: unknown): CodexDriverError {
  const normalizedCleanup = cleanupError instanceof CodexDriverError
    ? cleanupError
    : new CodexDriverError("provider_failure", "Codex app-server cleanup failed");
  return new CodexDriverError(
    primary.code,
    "Codex app-server request failed and lifecycle cleanup also failed",
    Object.freeze({
      ...(primary.details ?? {}),
      cleanupFailureCode: normalizedCleanup.code
    })
  );
}

function sanitizedProtocolFailure(error: unknown, message: string): CodexDriverError {
  if (error instanceof CodexDriverError) return error;
  if (error instanceof ProtocolError) return new CodexDriverError(error.code, message);
  return new CodexDriverError("protocol_incompatible", message);
}

export function createCodexJsonRpcClientFactory(options: CodexJsonRpcFactoryOptions = {}): CodexAppServerClientFactory {
  return async context => {
    const client = await JsonRpcProcessClient.create({
      executable: context.executable,
      argv: ["app-server"],
      cwd: context.cwd,
      requestTimeoutMs: context.requestTimeoutMs,
      initializeTimeoutMs: options.initializeTimeoutMs,
      maxFrameBytes: options.maxFrameBytes,
      // Transport framing keeps its own default stdout bound.  The business
      // output budget is enforced locally over retained answer/events below.
      maxStdoutBytes: options.maxStdoutBytes,
      maxStderrBytes: options.maxStderrBytes,
      terminationGraceMs: options.terminationGraceMs,
      groupCloseTimeoutMs: options.groupCloseTimeoutMs,
      wireFormat: "headerless_jsonrpc2",
      signal: context.signal,
      ...(context.processHost ? { processHost: context.processHost } : {})
    });
    let closed = false;
    return {
      initialize: params => client.initialize(params),
      notify: (method, params) => client.notify(method, params),
      request: (method, params, requestOptions) => client.request(method, params, requestOptions),
      onNotification: handler => client.onNotification(handler),
      async close() { await client.close(); closed = client.cleanupFailure === undefined; },
      terminationConfirmed() { return closed && client.cleanupFailure === undefined; }
    };
  };
}

const CODEX_DISCOVERY_OPERATIONS = new Set([
  "app-server.initialize", "account/read", "model/list"
]);

function unavailableCodexControlEvidence(
  provider: "codex" | "grok",
  operation: string,
  observedAt: string
): ProbeEvidence {
  return {
    provider,
    probeId: operation,
    outcome: "unknown",
    networkDomain: "provider_control",
    observedAt,
    summary: "Native control probe is unavailable"
  };
}

/**
 * Product discovery adapter for Codex read-only native controls.
 *
 * It intentionally reuses the exact app-server client, handshake, result
 * normalizer, and cleanup path used by execution. Failures remain truthful
 * `unknown` evidence and never fall back to a model-shaped request.
 */
export function createCodexNativeControlProbe(
  options: CreateCodexNativeControlProbeOptions = {}
): NativeControlProbe {
  const executable = options.executable ?? "codex";
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CODEX_APP_SERVER_CLEANUP_TIMEOUT_MS;
  const clientFactory = options.clientFactory ?? createCodexJsonRpcClientFactory();
  const enabled = options.enabled ?? true;
  const now = options.now ?? (() => new Date());
  const maxModelPages = options.maxModelPages ?? 8;
  const maxModels = options.maxModels ?? 4_096;
  if (!Number.isSafeInteger(maxModelPages) || maxModelPages < 1 || maxModelPages > 64 ||
      !Number.isSafeInteger(maxModels) || maxModels < 1 || maxModels > 65_536) {
    throw new RangeError("invalid Codex native discovery bounds");
  }

  return Object.freeze({
    async probe(provider: "codex" | "grok", operation: string): Promise<ProbeEvidence> {
      const observedAt = now().toISOString();
      if (provider !== "codex" || !enabled || !CODEX_DISCOVERY_OPERATIONS.has(operation)) {
        return unavailableCodexControlEvidence(provider, operation, observedAt);
      }

      const controller = new AbortController();
      let client: CodexAppServerClient | undefined;
      let metadata: Record<string, unknown> | undefined;
      let failed = false;
      try {
        client = await clientFactory({
          executable,
          cwd,
          requestTimeoutMs: timeoutMs,
          signal: controller.signal
        });
        await handshake(client, STRICT_CODEX_APP_SERVER_01425);
        if (operation === "app-server.initialize") {
          metadata = { initialized: true };
        } else if (operation === "account/read") {
          metadata = normalizeCodexAppServerResult(
            "account/read",
            await client.request("account/read", {}, { signal: controller.signal, timeoutMs })
          ) as Record<string, unknown>;
        } else {
          const models: Array<Record<string, unknown>> = [];
          const modelIds = new Set<string>();
          const cursors = new Set<string>();
          let cursor: string | undefined;
          let complete = false;
          for (let page = 0; page < maxModelPages; page += 1) {
            const normalized = normalizeCodexAppServerResult(
              "model/list",
              await client.request("model/list", {
                includeHidden: false,
                limit: 1_000,
                ...(cursor ? { cursor } : {})
              }, { signal: controller.signal, timeoutMs })
            ) as { models: Array<Record<string, unknown>>; nextCursor: string | null };
            for (const model of normalized.models) {
              const id = model.id;
              if (typeof id !== "string" || modelIds.has(id) || models.length >= maxModels) {
                throw new CodexDriverError("protocol_incompatible", "Codex model catalog is invalid or exceeds bounds");
              }
              modelIds.add(id);
              models.push(model);
            }
            if (normalized.nextCursor === null) {
              complete = true;
              break;
            }
            if (cursors.has(normalized.nextCursor)) {
              throw new CodexDriverError("protocol_incompatible", "Codex model pagination repeated a cursor");
            }
            cursors.add(normalized.nextCursor);
            cursor = normalized.nextCursor;
          }
          if (!complete) {
            throw new CodexDriverError("protocol_incompatible", "Codex model pagination exceeds bounds");
          }
          metadata = { models };
        }
      } catch {
        failed = true;
        controller.abort();
      }

      if (client) {
        try { await cleanup(client, cleanupTimeoutMs); }
        catch { failed = true; }
      }
      if (failed || !metadata) {
        return unavailableCodexControlEvidence(provider, operation, observedAt);
      }
      return {
        provider,
        probeId: operation,
        outcome: "success",
        networkDomain: "provider_control",
        observedAt,
        executable,
        fingerprint: fingerprint({ provider, operation, metadata }),
        summary: "Codex native control probe succeeded",
        metadata
      };
    }
  });
}

export function createCodexAppServerControlExecutor(
  options: CreateCodexAppServerControlExecutorOptions
): CodexControlExecutor {
  const profile = options.profile ?? STRICT_CODEX_APP_SERVER_01425;
  if (profile.version.acceptedEvidenceRequired) {
    // Strict controls are only meaningful against the accepted inventory.
    createCodexAppServerDescriptor(options.evidence);
  }
  const clientFactory = options.clientFactory;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CODEX_APP_SERVER_CLEANUP_TIMEOUT_MS;
  const execute = async (
    method: "account/read" | "model/list",
    params: Readonly<Record<string, unknown>>,
    context: {
      readonly executable: string;
      readonly cwd: string;
      readonly timeoutMs: number;
      readonly signal: AbortSignal;
      readonly processHost?: InvocationProcessHost;
    }
  ): Promise<Readonly<{ value: unknown; warnings: readonly ProviderWarning[] }>> => {
    if (!["account/read", "model/list"].includes(method)) {
      return fail("protocol_method_gated", "Stable Codex control method is not allowlisted");
    }
    const validatedParams = validateParams(method, params);
    let client: CodexAppServerClient;
    try {
      client = await clientFactory({
        executable: context.executable,
        cwd: context.cwd,
        requestTimeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(context.processHost ? { processHost: context.processHost } : {})
      });
    } catch {
      return fail("provider_failure", "Codex control client could not be created");
    }
    let notificationFailure: CodexDriverError | undefined;
    let additiveNotificationObserved = false;
    let primaryError: CodexDriverError | undefined;
    const unsubscribe = client.onNotification(notification => {
      if (notificationFailure) return;
      if (profile.additiveNotifications === "ignore_method_only_warn_once") {
        // Payload intentionally untouched: it does not participate in this
        // control response's proof and must not enter compatibility state.
        additiveNotificationObserved = true;
        return;
      }
      notificationFailure = new CodexDriverError(
        "protocol_incompatible",
        "Codex control operation emitted an unexpected notification"
      );
    });
    try {
      await handshake(client, profile);
      const value = await client.request(method, validatedParams, {
        signal: context.signal,
        timeoutMs: context.timeoutMs
      });
      if (notificationFailure) throw notificationFailure;
      return Object.freeze({
        value,
        warnings: additiveNotificationObserved
          ? [{
              code: "codex_app_server_additive_notification_ignored",
              message: "Compatibility mode ignored one or more non-proof Codex app-server notifications."
            }]
          : []
      });
    } catch (error) {
      primaryError = sanitizedProtocolFailure(error, "Codex control protocol request failed");
      throw primaryError;
    } finally {
      try { await cleanupThenUnsubscribe(client, cleanupTimeoutMs, unsubscribe); }
      catch (error) {
        if (primaryError) throw preservePrimaryCleanupFailure(primaryError, error);
        throw error;
      }
      const cleanupNotificationFailure = notificationFailure;
      if (cleanupNotificationFailure && !primaryError) {
        throwDriverFailureWithConfirmedProcessClose(cleanupNotificationFailure);
      }
      if (primaryError) throwDriverFailureWithConfirmedProcessClose(primaryError);
    }
  };
  const executor: CodexControlExecutor = {
    async call(method, params, context) { return (await execute(method, params, context)).value; }
  };
  return Object.freeze(executor);
}

interface BoundTurnSandbox {
  readonly threadSandbox: "readOnly" | "read-only" | "workspace-write";
  readonly turnSandboxPolicy: Readonly<Record<string, unknown>>;
  readonly threadBinding: CodexThreadSandboxBinding;
  readonly writableRoots?: readonly string[];
}

function bindTurnSandbox(
  input: CodexAppServerTurnSandbox,
  profile: CodexAppServerProtocolProfile
): BoundTurnSandbox {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return fail("protocol_incompatible", "Codex app-server turn sandbox is invalid");
  }
  if (input.mode === "read_only") {
    if (typeof input.networkAccess !== "boolean") {
      return fail("protocol_incompatible", "Codex read-only app-server network policy is invalid");
    }
    if (!profile.wire.readOnly.includeNetworkAccess && input.networkAccess) {
      return fail("capability_gated", "Codex strict app-server profile has no read-only network-access wire evidence");
    }
    return deepFreeze({
      threadSandbox: profile.wire.readOnly.threadSandbox,
      turnSandboxPolicy: {
        type: profile.wire.readOnly.turnPolicyType,
        ...(profile.wire.readOnly.includeNetworkAccess ? { networkAccess: input.networkAccess } : {})
      },
      threadBinding: { type: "readOnly", networkAccess: input.networkAccess }
    });
  }
  if (input.mode !== "workspace_write" || typeof input.networkAccess !== "boolean" ||
      !Array.isArray(input.writableRoots)) {
    return fail("protocol_incompatible", "Codex workspace-write app-server sandbox is invalid");
  }
  const workspaceWrite = profile.wire.workspaceWrite;
  if (workspaceWrite === null) {
    return fail("capability_gated", "Codex strict app-server profile has no workspace-write wire and proof evidence");
  }
  const writableRoots = input.writableRoots.map((root, index) =>
    canonicalAbsolutePath(root, `Codex writable root ${index}`)
  );
  if (new Set(writableRoots).size !== writableRoots.length) {
    return fail("protocol_incompatible", "Codex workspace-write roots are duplicated");
  }
  return deepFreeze({
    threadSandbox: workspaceWrite.threadSandbox,
    turnSandboxPolicy: {
      type: workspaceWrite.turnPolicyType,
      [workspaceWrite.networkField]: input.networkAccess,
      [workspaceWrite.rootsField]: writableRoots
    },
    writableRoots,
    // Thread creation carries only the coarse mode. When the compatibility
    // protocol emits a settings frame, validate the concrete roots it reports.
    threadBinding: { type: "workspaceWrite", networkAccess: input.networkAccess }
  });
}

function bindTurnImages(
  images: readonly CodexAppServerTurnImageInput[] | undefined,
  profile: CodexAppServerProtocolProfile
): readonly Readonly<Record<string, unknown>>[] {
  const wire = profile.wire.images;
  if ((images?.length ?? 0) > 0 && wire === null) {
    return fail("capability_gated", "Codex strict app-server profile has no image-input wire and proof evidence");
  }
  const output: Readonly<Record<string, unknown>>[] = [];
  for (const [index, image] of (images ?? []).entries()) {
    if (typeof image !== "object" || image === null || Array.isArray(image)) {
      return fail("protocol_incompatible", `Codex image input ${index} is invalid`);
    }
    if (image.type === "image") {
      const url = stringField(image.url, `Codex image URL ${index}`, 16_384);
      imageDetail(image.detail, `Codex image detail ${index}`);
      output.push(deepFreeze({ type: wire!.remoteInputType, url, ...(image.detail === undefined ? {} : { detail: image.detail }) }));
      continue;
    }
    if (image.type === "localImage") {
      const path = canonicalAbsolutePath(image.path, `Codex local image path ${index}`);
      imageDetail(image.detail, `Codex local image detail ${index}`);
      output.push(deepFreeze({ type: wire!.localInputType, path, ...(image.detail === undefined ? {} : { detail: image.detail }) }));
      continue;
    }
    return fail("protocol_incompatible", `Codex image input ${index} has an unsupported type`);
  }
  return deepFreeze(output);
}

function requiredWebSearchItem(
  params: unknown,
  profile: CodexAppServerProtocolProfile
): { readonly threadId: string; readonly turnId: string } {
  const webSearch = profile.wire.webSearch;
  if (webSearch === null) return fail("capability_gated", "Codex app-server web search is not in the selected profile");
  const source = plain(params, "Codex web-search notification");
  const item = plain(source.item, "Codex web-search item");
  if (stringField(item.type, "Codex web-search item type", 128) !== webSearch.proof.itemType) {
    return fail("protocol_incompatible", "Codex required web-search notification has a different item type");
  }
  stringField(item.id, "Codex web-search item identity", 512);
  return Object.freeze({
    threadId: stringField(source.threadId, "Codex web-search thread identity", 512),
    turnId: stringField(source.turnId, "Codex web-search turn identity", 512)
  });
}

/**
 * A workspace-write turn has a stronger proof obligation than the broad
 * `thread/start` sandbox selector can carry: the concrete writable roots are
 * set on `turn/start`.  Codex reflects that effective turn policy in this
 * native settings notification, so consume only its identity-bearing and
 * policy-bearing fields (never retain the ambient settings payload).
 */
function requiredWorkspaceSettings(
  params: unknown,
  expected: BoundTurnSandbox,
  cwd: string,
  profile: CodexAppServerProtocolProfile
): { readonly threadId: string; readonly model: string } {
  const workspaceWrite = profile.wire.workspaceWrite;
  if (workspaceWrite === null) return fail("capability_gated", "Codex app-server workspace write is not in the selected profile");
  const source = plain(params, "Codex workspace settings notification");
  const settings = plain(source.threadSettings, "Codex workspace thread settings");
  const actualSandbox = plain(settings.sandboxPolicy, "Codex workspace settings sandbox");
  if (stringField(settings.cwd, "Codex workspace settings cwd", 16_384) !== cwd ||
      settings.approvalPolicy !== "never" ||
      stringField(actualSandbox.type, "Codex workspace settings sandbox type", 64) !== workspaceWrite.turnPolicyType ||
      actualSandbox[workspaceWrite.networkField] !== expected.threadBinding.networkAccess ||
      !Array.isArray(actualSandbox[workspaceWrite.rootsField])) {
    return fail("capability_drift", "Codex workspace settings disagree with the bound turn policy");
  }
  const roots = (actualSandbox[workspaceWrite.rootsField] as unknown[]).map((root, index) =>
    canonicalAbsolutePath(root, `Codex workspace settings writable root ${index}`)
  );
  const expectedRoots = expected.writableRoots ?? [];
  if (roots.length !== expectedRoots.length || roots.some((root, index) => root !== expectedRoots[index])) {
    return fail("capability_drift", "Codex workspace settings writable roots disagree with the bound turn policy");
  }
  return Object.freeze({
    threadId: stringField(source.threadId, "Codex workspace settings thread identity", 512),
    model: stringField(settings.model, "Codex workspace settings model", 256)
  });
}

/**
 * Execute exactly one Codex request on one app-server process.  The thread
 * response proves model/cwd/sandbox/persistence, then the same client owns the
 * turn and its terminal notification.  No post-exec resume sidecar exists.
 */
export function createCodexAppServerTurnExecutor(
  options: CreateCodexAppServerTurnExecutorOptions
): CodexAppServerTurnExecutor {
  const profile = options.profile;
  if (profile.version.acceptedEvidenceRequired) createCodexAppServerDescriptor(options.evidence);
  const clientFactory = options.clientFactory;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CODEX_APP_SERVER_CLEANUP_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const secrets = Object.freeze([...(options.knownSecrets ?? [])]);

  return Object.freeze({
    async execute(
      input: CodexAppServerTurnInput,
      context: CodexAppServerTurnContext
    ): Promise<CodexAppServerTurnResult> {
      const isFork = input.session.action === "fork";
      if (input.session.action !== "fresh" && input.session.action !== "resume" &&
          input.session.action !== "continue" && !isFork) {
        return fail("protocol_incompatible", "Codex app-server turn session action is invalid");
      }
      if (isFork && input.operationId !== "codex.fork_session") {
        return fail("protocol_incompatible", "Codex app-server fork action is not bound to the fork operation");
      }
      if (!isFork && input.session.action === "fresh" && !profile.core.freshTextTurn) {
        return fail("capability_gated", "Codex app-server profile does not support fresh turns");
      }
      if (!isFork && input.session.action !== "fresh" && !profile.core.resumeContinue) {
        return fail("capability_gated", "Codex app-server profile does not support resume/continue turns");
      }
      if ((isFork || input.session.action !== "fresh") && !input.session.verifiedNativeThreadId) {
        return fail("session_continuation_unavailable", "Codex app-server continuation has no verified native thread identity");
      }
      if (input.modelPolicy === "exact" && !input.requestedModel) {
        return fail("model_binding_unverifiable", "Codex exact app-server turn has no requested model");
      }
      if (typeof input.ephemeral !== "boolean") {
        return fail("protocol_incompatible", "Codex app-server ephemeral policy is invalid");
      }
      if (input.ephemeral && (input.session.action !== "fresh" || !profile.core.ephemeralFresh)) {
        return fail("provider_persistence_unavailable", "Codex app-server profile cannot suppress this thread's local persistence");
      }
      if (isFork && (
        input.ephemeral || input.sandbox.mode !== "read_only" || input.sandbox.networkAccess ||
        input.structuredSchema !== undefined || (input.images?.length ?? 0) > 0 || input.webSearch === true
      )) {
        return fail("protocol_incompatible", "Codex app-server fork may only use the durable read-only thread contract");
      }
      if (input.structuredSchema !== undefined) {
        if (profile.wire.structuredOutput === null) {
          return fail("capability_gated", "Codex strict app-server profile has no structured-output wire and proof evidence");
        }
        assertCodexStructuredSchema(input.structuredSchema);
      }
      const prompt = isFork ? undefined : validateCodexAppServerPrompt(input.prompt);
      const effort = input.effort === undefined
        ? undefined
        : stringField(input.effort, "Codex app-server effort", 128);
      const sandbox = bindTurnSandbox(input.sandbox, profile);
      const images = bindTurnImages(input.images, profile);
      if (input.webSearch !== undefined && typeof input.webSearch !== "boolean") {
        return fail("protocol_incompatible", "Codex app-server web-search flag is invalid");
      }
      if (input.webSearch === true && profile.wire.webSearch === null) {
        return fail("capability_gated", "Codex strict app-server profile has no web-search wire and proof evidence");
      }
      if (!Number.isSafeInteger(context.maxOutputBytes) || context.maxOutputBytes <= 0) {
        return fail("protocol_incompatible", "Codex app-server output cap is invalid");
      }
      if (context.signal.aborted) return fail("cancelled", "Codex app-server turn was cancelled before start");

      const lifecycleController = new AbortController();
      const abortLifecycle = () => lifecycleController.abort();
      context.signal.addEventListener("abort", abortLifecycle, { once: true });
      const deadline = createOperationDeadline(
        context.requestTimeoutMs,
        context.signal,
        monotonicNow,
        abortLifecycle
      );
      let client: CodexAppServerClient;
      try {
        deadline.remaining("client creation");
        client = await clientFactory({
          executable: context.executable,
          cwd: context.cwd,
          requestTimeoutMs: context.requestTimeoutMs,
          signal: lifecycleController.signal,
          ...(context.processHost ? { processHost: context.processHost } : {})
        });
      } catch (error) {
        context.signal.removeEventListener("abort", abortLifecycle);
        if (error instanceof CodexDriverError) throw error;
        return fail("provider_failure", "Codex app-server client could not be created");
      }

      const events: DriverEvent[] = [];
      const text: string[] = [];
      let answerBytes = 0;
      let retainedEventBytes = 0;
      let expectedThreadId: string | undefined;
      let expectedTurnId: string | undefined;
      let actualModel: string | undefined;
      let observedThreadId: string | undefined;
      let observedTurnId: string | undefined;
      let terminal: { readonly threadId: string; readonly turnId: string; readonly status: string } | undefined;
      let webSearchObserved = false;
      let workspaceSettings: { readonly threadId: string; readonly model: string } | undefined;
      let additiveNotificationObserved = false;
      let notificationFailure: CodexDriverError | undefined;
      let resolveTerminal!: () => void;
      let rejectTerminal!: (error: CodexDriverError) => void;
      const terminalPromise = new Promise<void>((resolve, reject) => {
        resolveTerminal = resolve;
        rejectTerminal = reject;
      });
      // Notifications may arrive synchronously while `turn/start` is still
      // resolving.  Register a rejection observer immediately; the awaited
      // promise below still carries the failure, without an unhandled-reject
      // gap between the native frame and that await.
      void terminalPromise.catch(() => {});
      const failNotification = (error: unknown, fallback: string): void => {
        if (notificationFailure) return;
        notificationFailure = sanitizedProtocolFailure(error, fallback);
        rejectTerminal(notificationFailure);
      };
      const observeThread = (threadId: string): void => {
        if ((observedThreadId !== undefined && observedThreadId !== threadId) ||
            (expectedThreadId !== undefined && expectedThreadId !== threadId)) {
          return fail("session_continuation_unavailable", "Codex app-server notification reported a different thread");
        }
        observedThreadId = threadId;
      };
      const observeTurn = (turnId: string): void => {
        if ((observedTurnId !== undefined && observedTurnId !== turnId) ||
            (expectedTurnId !== undefined && expectedTurnId !== turnId)) {
          return fail("protocol_incompatible", "Codex app-server notification reported a different turn");
        }
        observedTurnId = turnId;
      };
      const assertObservedIdentities = (): void => {
        if ((observedThreadId !== undefined && expectedThreadId !== undefined && observedThreadId !== expectedThreadId) ||
            (observedTurnId !== undefined && expectedTurnId !== undefined && observedTurnId !== expectedTurnId)) {
          return fail("protocol_incompatible", "Codex app-server response disagrees with notification identities");
        }
      };
      const assertWorkspaceSettings = (): void => {
        if (workspaceSettings && (
          (expectedThreadId !== undefined && workspaceSettings.threadId !== expectedThreadId) ||
          (actualModel !== undefined && workspaceSettings.model !== actualModel)
        )) {
          return fail("capability_drift", "Codex workspace settings disagree with the bound thread identity or model");
        }
      };
      const retainEvent = (event: DriverEvent): void => {
        const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8");
        if (answerBytes + retainedEventBytes + eventBytes > context.maxOutputBytes) {
          return fail("output_overflow", "Codex app-server output and retained events exceeded the configured cap");
        }
        retainedEventBytes += eventBytes;
        events.push(event);
      };
      const unsubscribe = client.onNotification(notification => {
        if (notificationFailure) return;
        const publicNotification = (profile.rpc.publicNotifications as readonly string[]).includes(notification.method);
        const requiredWebSearchNotification = input.webSearch === true &&
          profile.wire.webSearch !== null && notification.method === profile.wire.webSearch.proof.method;
        const requiredWorkspaceSettingsNotification =
          input.sandbox.mode === "workspace_write" && profile.wire.workspaceWrite !== null &&
          notification.method === profile.wire.workspaceWrite.proof.method;
        if (!publicNotification && !requiredWebSearchNotification && !requiredWorkspaceSettingsNotification) {
          if (profile.additiveNotifications === "ignore_method_only_warn_once") {
            // Deliberately inspect the method only: ambient payloads are neither
            // parsed nor retained on the compatibility execution path.
            additiveNotificationObserved = true;
            return;
          }
          failNotification(
            new CodexDriverError("protocol_incompatible", "Codex app-server emitted a notification outside the exact inventory"),
            "Codex app-server notification drifted"
          );
          return;
        }
        if (isFork && notification.method !== "thread/started") {
          failNotification(
            new CodexDriverError("protocol_incompatible", "Codex app-server fork emitted a turn notification"),
            "Codex app-server fork notification drifted"
          );
          return;
        }
        // The protocol terminal is the last frame of a completed turn.  Do
        // not let a late delta change the public answer after that boundary.
        if (terminal) {
          failNotification(
            new CodexDriverError("protocol_incompatible", "Codex app-server emitted a notification after terminal completion"),
            "Codex app-server emitted data after terminal completion"
          );
          return;
        }
        if (requiredWebSearchNotification) {
          try {
            const frame = requiredWebSearchItem(notification.params ?? {}, profile);
            observeThread(frame.threadId);
            observeTurn(frame.turnId);
            webSearchObserved = true;
            assertObservedIdentities();
          } catch (error) {
            failNotification(error, "Codex web-search notification drifted");
          }
          return;
        }
        if (requiredWorkspaceSettingsNotification) {
          try {
            workspaceSettings = requiredWorkspaceSettings(notification.params ?? {}, sandbox, context.cwd, profile);
            observeThread(workspaceSettings.threadId);
            assertWorkspaceSettings();
          } catch (error) {
            failNotification(error, "Codex workspace settings notification drifted");
          }
          return;
        }
        try {
          const frame = normalizeCodexAppServerTurnNotification(
            notification.method,
            notification.params ?? {},
            now().toISOString(),
            secrets
          );
          if (frame.kind === "thread_started") {
            observeThread(frame.nativeSessionId);
            if (!input.ephemeral) retainEvent(frame.event);
          } else if (frame.kind === "turn_started") {
            observeThread(frame.threadId);
            observeTurn(frame.turnId);
            retainEvent(frame.event);
          } else if (frame.kind === "message_delta") {
            observeThread(frame.threadId);
            observeTurn(frame.turnId);
            answerBytes += Buffer.byteLength(frame.text, "utf8");
            if (answerBytes + retainedEventBytes > context.maxOutputBytes) {
              return fail("output_overflow", "Codex app-server output exceeded the configured cap");
            }
            text.push(frame.text);
            retainEvent(frame.event);
          } else if (frame.kind === "turn_completed") {
            terminal = { threadId: frame.threadId, turnId: frame.turnId, status: frame.status };
            observeThread(frame.threadId);
            observeTurn(frame.turnId);
            if (frame.status !== profile.proof.terminal.status) {
              return fail("provider_failure", "Codex app-server turn did not complete successfully");
            }
            retainEvent(frame.event);
            resolveTerminal();
          } else {
            observeThread(frame.threadId);
            observeTurn(frame.turnId);
            return fail("provider_failure", "Codex app-server reported a turn error");
          }
          assertObservedIdentities();
        } catch (error) {
          failNotification(error, "Codex app-server notification drifted");
        }
      });

      let primaryError: CodexDriverError | undefined;
      try {
        await handshake(client, profile, deadline.run);
        const threadMethod = isFork
          ? "thread/fork"
          : input.session.action === "fresh" ? "thread/start" : "thread/resume";
        const webSearch = profile.wire.webSearch;
        const threadPolicy = {
          cwd: context.cwd,
          approvalPolicy: "never",
          sandbox: sandbox.threadSandbox,
          ...(input.webSearch ? { config: { [webSearch!.configField]: webSearch!.configValue } } : {}),
          // provider_default may carry a model preference. It remains a
          // provider-native selection, while exact continues to require the
          // response-side identity proof below.
          ...(input.requestedModel === undefined ? {} : { model: input.requestedModel })
        };
        const threadParams = threadMethod === "thread/start"
          ? {
              ephemeral: input.ephemeral,
              ...threadPolicy
            }
          : threadMethod === "thread/resume"
          ? {
              threadId: input.session.verifiedNativeThreadId,
              ...threadPolicy
            }
          : {
              threadId: input.session.verifiedNativeThreadId,
              ephemeral: false,
              ...threadPolicy
            };
        const threadValue = await deadline.run("thread request", () => client.request(
          threadMethod,
          validateParams(threadMethod, threadParams),
          { signal: lifecycleController.signal, timeoutMs: deadline.remaining("thread request") }
        ));
        if (notificationFailure) throw notificationFailure;
        verifyCodexThreadBinding(threadMethod, threadValue, {
          cwd: context.cwd,
          ephemeral: input.ephemeral,
          sandbox: sandbox.threadBinding
        });
        const threadResult = normalizeCodexAppServerResult(threadMethod, threadValue);
        if (typeof threadResult.nativeSessionId !== "string" || typeof threadResult.actualModel !== "string") {
          return fail("protocol_incompatible", "Codex app-server thread response lacks a usable identity or model");
        }
        expectedThreadId = threadResult.nativeSessionId;
        actualModel = threadResult.actualModel;
        if (input.modelPolicy === "exact" && actualModel !== input.requestedModel) {
          return fail("model_binding_unverifiable", "Codex app-server thread response did not verify the exact requested model");
        }
        if (!isFork && input.session.action !== "fresh" && expectedThreadId !== input.session.verifiedNativeThreadId) {
          return fail("session_continuation_unavailable", "Codex app-server resumed a different thread identity");
        }
        assertObservedIdentities();
        assertWorkspaceSettings();

        if (isFork) {
          return deepFreeze({
            structured: threadResult,
            actualModel: actualModel!,
            nativeSessionId: expectedThreadId,
            events: [...events],
            warnings: additiveNotificationObserved
              ? [{
                  code: "codex_app_server_additive_notification_ignored",
                  message: "Compatibility mode ignored one or more non-proof Codex app-server notifications."
                }]
              : []
          });
        }

        const turnParams = validateParams("turn/start", {
          threadId: expectedThreadId,
          input: [{ type: "text", text: prompt! }, ...images],
          cwd: context.cwd,
          approvalPolicy: "never",
          sandboxPolicy: sandbox.turnSandboxPolicy,
          ...(effort === undefined ? {} : { effort }),
          ...(input.structuredSchema === undefined
            ? {}
            : { [profile.wire.structuredOutput!.turnField]: input.structuredSchema })
        });
        const turnValue = await deadline.run("turn request", () => client.request("turn/start", turnParams, {
          signal: lifecycleController.signal,
          timeoutMs: deadline.remaining("turn request")
        }));
        if (notificationFailure) throw notificationFailure;
        const turnResult = normalizeCodexAppServerResult("turn/start", turnValue);
        if (typeof turnResult.turnId !== "string") {
          return fail("protocol_incompatible", "Codex app-server turn response lacks a usable turn identity");
        }
        expectedTurnId = turnResult.turnId;
        assertObservedIdentities();
        await deadline.run("terminal wait", () => terminalPromise);
        if (notificationFailure) throw notificationFailure;
        assertObservedIdentities();
        if (!terminal) return fail("protocol_incompatible", "Codex app-server turn has no terminal notification");
        if (input.webSearch === true && !webSearchObserved) {
          return fail("provider_failure", "Codex app-server web-search turn reached terminal without a native web-search item");
        }
        // Newer ordinary app-server builds omit settings updates when the
        // effective thread settings did not change. The bound thread/start and
        // turn/start parameters remain the enforcement request; validate a
        // settings notification when it is emitted, but do not make its
        // absence a postcondition for compatibility execution.
        if (input.sandbox.mode === "workspace_write" && profile.mode === "strict" && !workspaceSettings) {
          return fail("provider_failure", "Codex workspace-write turn reached terminal without a native sandbox-settings proof");
        }
        assertWorkspaceSettings();
        const normalized = normalizeCodexAppServerTurnOutput(text.join(""), {
          operationId: input.operationId,
          structuredSchema: input.structuredSchema,
          observedAt: now().toISOString(),
          maxBytes: context.maxOutputBytes,
          knownSecrets: secrets
        });
        return deepFreeze({
          text: normalized.text!,
          ...(normalized.structured === undefined ? {} : { structured: normalized.structured }),
          actualModel: actualModel!,
          ...(input.ephemeral ? {} : { nativeSessionId: expectedThreadId }),
          events: [...events],
          warnings: additiveNotificationObserved
            ? [{
                code: "codex_app_server_additive_notification_ignored",
                message: "Compatibility mode ignored one or more non-proof Codex app-server notifications."
              }]
            : []
        });
      } catch (error) {
        primaryError = sanitizedProtocolFailure(error, "Codex app-server turn failed");
        throw primaryError;
      } finally {
        context.signal.removeEventListener("abort", abortLifecycle);
        try { await cleanupThenUnsubscribe(client, cleanupTimeoutMs, unsubscribe); }
        catch (error) {
          if (primaryError) throw preservePrimaryCleanupFailure(primaryError, error);
          throw error;
        }
        const cleanupNotificationFailure = notificationFailure;
        if (cleanupNotificationFailure && !primaryError) {
          throwDriverFailureWithConfirmedProcessClose(cleanupNotificationFailure);
        }
        if (primaryError) throwDriverFailureWithConfirmedProcessClose(primaryError);
      }
    }
  });
}

export function createCodexAppServerDriver(options: CreateCodexAppServerDriverOptions): ProviderDriver {
  const descriptor = createCodexAppServerDescriptor(options.evidence);
  const evidence = immutableClone(options.evidence, "Codex app-server evidence");
  const inputResolver = options.inputResolver;
  const clientFactory = options.clientFactory;
  const executable = options.executable ?? "codex";
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CODEX_APP_SERVER_CLEANUP_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const secrets = Object.freeze([...(options.knownSecrets ?? [])]);
  const preparedStates = new WeakMap<object, PreparedState>();
  const executed = new WeakSet<object>();
  const publicResults = new WeakMap<object, ProviderPublicResult>();

  const driver: ProviderDriver = {
    descriptor,
    async discover(context) { return discoverExact(context, evidence); },
    async prepare(spec, context) {
      const policy = context.policy;
      if (!policy || policy.sensitivity === "sensitive" || policy.sensitivity === "restricted") {
        return fail("capability_gated", "a verified public or internal Codex app-server policy is required");
      }
      const evaluation = evaluateDriverPolicy(driver.descriptor.access, policy);
      if (!evaluation.eligible) return fail(evaluation.code ?? "policy_denied", "Codex app-server policy is ineligible");
      enforceSpec(spec, context);
      let input: CodexAppServerInput;
      try { input = immutableClone(await inputResolver(spec, context), "resolved Codex app-server input"); }
      catch (error) {
        if (error instanceof CodexDriverError) throw error;
        return fail("capability_unavailable", "Codex app-server input could not be resolved");
      }
      if (!(CODEX_APP_SERVER_METHODS as readonly string[]).includes(input.method)) {
        return fail("protocol_method_gated", "Codex app-server method is outside the exact allowlist");
      }
      const validatedParams = validateParams(input.method, input.params);
      const bound = bindExperimentalParams(input.method, validatedParams, spec, policy);
      const command = deepFreeze({
        executable,
        argv: ["app-server"],
        cwd: spec.executionCwd,
        timeoutMs: requestTimeoutMs,
        maxOutputBytes: 4 * 1024 * 1024,
        stdin: "pipe" as const,
        expectedOutputFormat: "jsonl" as const
      });
      const invocation = deepFreeze({ kind: "process" as const, command });
      preparedStates.set(invocation, deepFreeze({
        input: { method: input.method, params: bound.params },
        operationId: spec.operationId,
        warnings: bound.warnings,
        ...(bound.threadBinding === undefined ? {} : { threadBinding: bound.threadBinding }),
        command
      }));
      return invocation;
    },
    async execute(
      invocation,
      sink: DriverEventSink,
      signal: AbortSignal,
      processHost?: InvocationProcessHost
    ): Promise<DriverRawResult> {
      const state = preparedStates.get(invocation as object);
      if (!state || invocation.command !== state.command) return fail("capability_drift", "Codex app-server invocation is not owned");
      if (executed.has(invocation as object)) return fail("capability_drift", "Codex app-server invocation is single-use");
      executed.add(invocation as object);
      if (signal.aborted) return fail("cancelled", "Codex app-server call was cancelled before start");
      let client: CodexAppServerClient;
      try {
        client = await clientFactory({
          executable,
          cwd: state.command.cwd,
          requestTimeoutMs,
          signal,
          ...(processHost ? { processHost } : {})
        });
      } catch {
        return fail("provider_failure", "Codex app-server client could not be created");
      }
      const events: DriverEvent[] = [];
      let notificationFailure: CodexDriverError | undefined;
      let primaryError: CodexDriverError | undefined;
      const unsubscribe = client.onNotification(notification => {
        if (notificationFailure) return;
        try {
          events.push(normalizeCodexAppServerNotification(
            notification.method,
            notification.params ?? {},
            now().toISOString(),
            secrets
          ));
        } catch (error) {
          notificationFailure = error instanceof CodexDriverError
            ? error
            : new CodexDriverError("protocol_incompatible", "Codex app-server notification drifted");
        }
      });
      try {
        await handshake(client, STRICT_CODEX_APP_SERVER_01425);
        const rawResult = await client.request(state.input.method, state.input.params, { signal, timeoutMs: requestTimeoutMs });
        if (signal.aborted) return fail("cancelled", "Codex app-server request was cancelled");
        if (notificationFailure) throw notificationFailure;
        if (state.threadBinding) {
          verifyCodexThreadBinding(state.threadBinding.method, rawResult, {
            cwd: state.threadBinding.cwd,
            ephemeral: state.threadBinding.ephemeral
          });
        }
        const structured = normalizeCodexAppServerResult(state.input.method, rawResult);
        for (const event of events) await sink.emit(event);
        const nativeSessionId = typeof structured.nativeSessionId === "string" ? structured.nativeSessionId : undefined;
        const publicResult: ProviderPublicResult = deepFreeze({
          provider: "codex",
          driverId: "codex.app_server",
          operationId: state.operationId,
          structured,
          ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
          warnings: [...state.warnings]
        });
        const raw: DriverRawResult = deepFreeze({
          value: publicResult,
          events: [...events],
          ...(nativeSessionId === undefined ? {} : { nativeSessionId })
        });
        publicResults.set(raw, publicResult);
        return raw;
      } catch (error) {
        primaryError = sanitizedProtocolFailure(error, "Codex app-server protocol request failed");
        throw primaryError;
      } finally {
        try { await cleanupThenUnsubscribe(client, cleanupTimeoutMs, unsubscribe); }
        catch (error) {
          if (primaryError) throw preservePrimaryCleanupFailure(primaryError, error);
          throw error;
        }
        const cleanupNotificationFailure = notificationFailure;
        if (cleanupNotificationFailure && !primaryError) {
          throwDriverFailureWithConfirmedProcessClose(cleanupNotificationFailure);
        }
        if (primaryError) throwDriverFailureWithConfirmedProcessClose(primaryError);
      }
    },
    async normalize(raw, operationId) {
      const result = publicResults.get(raw as object);
      if (!result || result.operationId !== operationId) return fail("capability_drift", "Codex app-server result is not owned");
      return result;
    }
  };
  return Object.freeze(driver);
}
