import { isAbsolute, resolve } from "node:path";

import { fingerprint } from "../../../discovery/fingerprint.js";
import type { NativeControlProbe, ProbeEvidence } from "../../../discovery/types.js";
import { PROVIDER_ADAPTER_ID } from "../../../jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../../jobs/types.js";
import { evaluateDriverPolicy } from "../../../policy/evaluate.js";
import type { NormalizedExecutionPolicy } from "../../../policy/types.js";
import {
  JSON_RPC_INITIALIZE_METHOD,
  JsonRpcProcessClient,
  type JsonRpcNotification
} from "../../../protocol/jsonRpcProcess.js";
import { ProtocolError } from "../../../protocol/framing.js";
import { assertJsonValue } from "../../../protocol/jsonValues.js";
import type { ProviderWarning } from "../../../types.js";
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
  createCodexAppServerDescriptor,
  type CodexAppServerAcceptedEvidence
} from "./descriptor.js";
import {
  CodexDriverError,
  normalizeCodexAppServerNotification,
  normalizeCodexAppServerResult,
  verifyCodexThreadBinding
} from "./normalize.js";

export { CODEX_APP_SERVER_METHODS, CODEX_PUBLIC_NOTIFICATIONS } from "./descriptor.js";

export const CODEX_APP_SERVER_INITIALIZE_METHOD = JSON_RPC_INITIALIZE_METHOD;
export const CODEX_APP_SERVER_INITIALIZED_NOTIFICATION = "initialized" as const;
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
}

export type CodexAppServerClientFactory = (context: CodexAppServerClientContext) => CodexAppServerClient;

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
  cleanupTimeoutMs?: number;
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

function optionalNullableString(value: unknown, field: string, maximum = 4_096): void {
  if (value !== undefined && value !== null) stringField(value, field, maximum);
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
        stringField(item.text, "turn text", 10 * 1024 * 1024);
      } else if (type === "image") {
        exactFields(item, itemFields.filter(field => ["type", "url", "detail"].includes(field)), "turn image input");
        stringField(item.url, "turn image url", 16_384);
      } else if (type === "localImage") {
        exactFields(item, itemFields.filter(field => ["type", "path", "detail"].includes(field)), "turn image input");
        stringField(item.path, "turn image path", 16_384);
      } else return fail("protocol_incompatible", "turn input type is unsupported");
    }
    if (source.model !== undefined) stringField(source.model, "turn model", 256);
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
      sandbox: "readOnly",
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
      sandbox: "readOnly",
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
        sandboxPolicy: { type: "readOnly" }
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

function validateInitialize(value: unknown): void {
  const source = plain(value, "Codex initialize result");
  exactFields(source, CODEX_APP_SERVER_INITIALIZE_OUTPUT_PROTOCOL_FIELDS, "Codex initialize result");
  stringField(source.codexHome, "Codex home", 16_384);
  stringField(source.platformFamily, "Codex platform family", 128);
  stringField(source.platformOs, "Codex platform OS", 128);
  stringField(source.userAgent, "Codex user agent", 512);
}

async function handshake(client: CodexAppServerClient): Promise<void> {
  const params = {
    clientInfo: { name: "agent-cli-gateway", version: "1.0" },
    capabilities: { experimentalApi: true }
  };
  exactFields(params, topLevelProtocolFields(CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS.initialize), "Codex initialize params");
  exactFields(params.clientInfo, nestedProtocolFields(CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS.initialize, "clientInfo."), "Codex client info");
  exactFields(params.capabilities, nestedProtocolFields(CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS.initialize, "capabilities."), "Codex capabilities");
  const initialized = await client.initialize(params);
  validateInitialize(initialized);
  await Promise.resolve(client.notify(CODEX_APP_SERVER_INITIALIZED_NOTIFICATION));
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
  return context => {
    const client = new JsonRpcProcessClient({
      executable: context.executable,
      argv: ["app-server"],
      cwd: context.cwd,
      requestTimeoutMs: context.requestTimeoutMs,
      initializeTimeoutMs: options.initializeTimeoutMs,
      maxFrameBytes: options.maxFrameBytes,
      maxStdoutBytes: options.maxStdoutBytes,
      maxStderrBytes: options.maxStderrBytes,
      terminationGraceMs: options.terminationGraceMs,
      groupCloseTimeoutMs: options.groupCloseTimeoutMs,
      wireFormat: "headerless_jsonrpc2"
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
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 2_000;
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
        client = clientFactory({
          executable,
          cwd,
          requestTimeoutMs: timeoutMs,
          signal: controller.signal
        });
        await handshake(client);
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
  // Construction proves the supplied control runtime is bound to the exact
  // accepted schema even when the experimental raw app-server operation is not
  // registered alongside the Stable normalized auth/catalog operations.
  createCodexAppServerDescriptor(options.evidence);
  const clientFactory = options.clientFactory;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 2_000;
  const executor: CodexControlExecutor = {
    async call(method, params, context) {
      if (!["account/read", "model/list", "thread/resume", "thread/fork"].includes(method)) {
        return fail("protocol_method_gated", "Stable Codex control method is not allowlisted");
      }
      const boundParams = validateParams(method, params);
      let client: CodexAppServerClient;
      try {
        client = clientFactory({
          executable: context.executable,
          cwd: context.cwd,
          requestTimeoutMs: context.timeoutMs,
          signal: context.signal
        });
      } catch {
        return fail("provider_failure", "Codex control client could not be created");
      }
      let notificationFailure: CodexDriverError | undefined;
      let primaryError: CodexDriverError | undefined;
      const ignorableLifecycleNotifications = new Set([
        "mcpServer/startupStatus/updated",
        "remoteControl/status/changed",
        "thread/status/changed",
        "warning"
      ]);
      const unsubscribe = client.onNotification(notification => {
        if (notificationFailure) return;
        // Codex 0.144.x emits these ambient lifecycle notifications while a
        // read-only control request is in flight. They are not part of the
        // normalized result and their payload is intentionally not consumed.
        if (ignorableLifecycleNotifications.has(notification.method)) return;
        if ((method === "thread/resume" || method === "thread/fork") && notification.method === "thread/started") {
          try {
            normalizeCodexAppServerNotification(notification.method, notification.params ?? {});
            return;
          } catch (error) {
            notificationFailure = error instanceof CodexDriverError
              ? error
              : new CodexDriverError("protocol_incompatible", "Codex control notification drifted");
            return;
          }
        }
        notificationFailure = new CodexDriverError(
          "protocol_incompatible",
          "Codex control operation emitted an unexpected notification"
        );
      });
      try {
        await handshake(client);
        const value = await client.request(method, boundParams, {
          signal: context.signal,
          timeoutMs: context.timeoutMs
        });
        if (notificationFailure) throw notificationFailure;
        return value;
      } catch (error) {
        primaryError = sanitizedProtocolFailure(error, "Codex control protocol request failed");
        throw primaryError;
      } finally {
        unsubscribe();
        try { await cleanup(client, cleanupTimeoutMs); }
        catch (error) {
          if (primaryError) throw preservePrimaryCleanupFailure(primaryError, error);
          throw error;
        }
        if (primaryError) throwDriverFailureWithConfirmedProcessClose(primaryError);
      }
    }
  };
  return Object.freeze(executor);
}

export function createCodexAppServerDriver(options: CreateCodexAppServerDriverOptions): ProviderDriver {
  const descriptor = createCodexAppServerDescriptor(options.evidence);
  const evidence = immutableClone(options.evidence, "Codex app-server evidence");
  const inputResolver = options.inputResolver;
  const clientFactory = options.clientFactory;
  const executable = options.executable ?? "codex";
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 2_000;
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
    async execute(invocation, sink: DriverEventSink, signal: AbortSignal): Promise<DriverRawResult> {
      const state = preparedStates.get(invocation as object);
      if (!state || invocation.command !== state.command) return fail("capability_drift", "Codex app-server invocation is not owned");
      if (executed.has(invocation as object)) return fail("capability_drift", "Codex app-server invocation is single-use");
      executed.add(invocation as object);
      if (signal.aborted) return fail("cancelled", "Codex app-server call was cancelled before start");
      let client: CodexAppServerClient;
      try {
        client = clientFactory({ executable, cwd: state.command.cwd, requestTimeoutMs, signal });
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
        await handshake(client);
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
        unsubscribe();
        try { await cleanup(client, cleanupTimeoutMs); }
        catch (error) {
          if (primaryError) throw preservePrimaryCleanupFailure(primaryError, error);
          throw error;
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
