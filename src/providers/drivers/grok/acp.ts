import { fingerprint } from "../../../discovery/fingerprint.js";
import { GATEWAY_PACKAGE_VERSION, PROVIDER_ADAPTER_ID } from "../../../jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../../jobs/types.js";
import { evaluateDriverPolicy } from "../../../policy/evaluate.js";
import type { NormalizedExecutionPolicy } from "../../../policy/types.js";
import { ProtocolError } from "../../../protocol/framing.js";
import {
  JSON_RPC_CANCEL_REQUEST_ID_FIELD,
  JSON_RPC_CANCEL_REQUEST_METHOD,
  JSON_RPC_INITIALIZE_METHOD,
  JsonRpcProcessClient,
  type JsonRpcNotification
} from "../../../protocol/jsonRpcProcess.js";
import { assertJsonValue } from "../../../protocol/jsonValues.js";
import { knownSecrets, redactKnownSecrets, type KnownSecretSet } from "../../../security/redact.js";
import type { PreparedCommand, ProviderWarning } from "../../../types.js";
import type { InvocationProcessHost } from "../../../process/invocationProcessHost.js";
import {
  compatibilityEvidenceHashes,
  discoveryEvidenceFromMatch,
  matchDiscoveryEvidence
} from "../registry.js";
import { bindModel, verifyActualModel, type ModelBinding } from "../modelBinding.js";
import type {
  DiscoveryContext,
  DriverDiscoveryEvidence,
  DriverEvent,
  DriverEventSink,
  DriverExecutionContext,
  DriverRawResult,
  PreparedInvocation,
  ProviderDriver,
  ProviderPublicResult
} from "../types.js";
import { DriverRuntimeError } from "../types.js";
import {
  createGrokAcpDescriptor,
  GROK_ACP_DRIVER_REVISION,
  GROK_ACP_METHODS,
  GROK_ACP_NATIVE_SURFACE_HASH,
  GROK_ACP_PROTOCOL_SURFACE,
  GROK_ACP_PROTOCOL_VERSION,
  type GrokAcpAcceptedEvidence
} from "./descriptor.js";
import {
  compileGrokStructuredSchema,
  GrokDriverError,
  normalizeGrokValues,
  type GrokValidatedSchema
} from "./normalize.js";

const [, GROK_ACP_SESSION_NEW_METHOD, GROK_ACP_SESSION_LOAD_METHOD, GROK_ACP_SESSION_PROMPT_METHOD] =
  GROK_ACP_PROTOCOL_SURFACE.requests;
const [, GROK_ACP_INITIALIZED_NOTIFICATION, GROK_ACP_SESSION_CANCEL_NOTIFICATION] =
  GROK_ACP_PROTOCOL_SURFACE.outboundNotifications;
const [GROK_ACP_SESSION_UPDATE_NOTIFICATION] = GROK_ACP_PROTOCOL_SURFACE.inboundNotifications;
const GROK_ACP_RUNTIME_REQUESTS = Object.freeze([
  JSON_RPC_INITIALIZE_METHOD,
  GROK_ACP_SESSION_NEW_METHOD,
  GROK_ACP_SESSION_LOAD_METHOD,
  GROK_ACP_SESSION_PROMPT_METHOD
]);
const GROK_ACP_RUNTIME_OUTBOUND_NOTIFICATIONS = Object.freeze([
  JSON_RPC_CANCEL_REQUEST_METHOD,
  GROK_ACP_INITIALIZED_NOTIFICATION,
  GROK_ACP_SESSION_CANCEL_NOTIFICATION
]);

export const GROK_ACP_PROTOCOL_FIELDS = Object.freeze({
  initializeInput: Object.freeze([
    "protocolVersion", "clientInfo", "clientInfo.name", "clientInfo.version", "clientCapabilities",
    "clientCapabilities.fs", "clientCapabilities.fs.readTextFile", "clientCapabilities.fs.writeTextFile",
    "clientCapabilities.terminal"
  ] as const),
  initializeOutput: Object.freeze([
    "protocolVersion", "agentInfo", "agentInfo.name", "agentInfo.version", "agentInfo.build",
    "authMethods", "agentCapabilities", "models", "models.currentModelId", "models.availableModelIds"
  ] as const),
  sessionNewInput: Object.freeze(["cwd", "mcpServers"] as const),
  sessionLoadInput: Object.freeze(["sessionId", "cwd", "mcpServers"] as const),
  sessionOutput: Object.freeze(["sessionId", "models", "modes"] as const),
  sessionPromptInput: Object.freeze([
    "sessionId", "prompt", "prompt[].type", "prompt[].text", "outputSchema"
  ] as const),
  sessionPromptOutput: Object.freeze(["stopReason", "structuredOutput", "actualModel"] as const),
  sessionUpdate: Object.freeze([
    "sessionId", "update", "update.type", "update.text", "update.title", "update.status", "update.currentModelId"
  ] as const),
  cancelRequest: Object.freeze([JSON_RPC_CANCEL_REQUEST_ID_FIELD] as const),
  sessionCancel: Object.freeze(["sessionId"] as const)
});

function topLevelProtocolFields(fields: readonly string[]): string[] {
  return fields.filter(field => !field.includes(".") && !field.includes("[]"));
}

function nestedProtocolFields(fields: readonly string[], prefix: string): string[] {
  return fields.filter(field => field.startsWith(prefix)).map(field => field.slice(prefix.length));
}

function protocolItem(
  kind: "protocol_method" | "protocol_notification" | "schema_field",
  method: string,
  direction: "input" | "output" | "inbound" | "outbound",
  name: string
) {
  return Object.freeze({ kind, method, direction, name });
}

export const GROK_ACP_RUNTIME_PROTOCOL_CONTRACT = Object.freeze({
  provider: "grok" as const,
  surface: "grok-acp-json-rpc" as const,
  nativeSurfaceHash: GROK_ACP_NATIVE_SURFACE_HASH,
  items: Object.freeze([
    ...GROK_ACP_RUNTIME_REQUESTS.map(name => protocolItem("protocol_method", name, "input", name)),
    ...GROK_ACP_RUNTIME_OUTBOUND_NOTIFICATIONS.map(name => protocolItem("protocol_notification", name, "outbound", name)),
    ...GROK_ACP_PROTOCOL_SURFACE.inboundNotifications.map(name => protocolItem("protocol_notification", name, "inbound", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.initializeInput.map(name => protocolItem("schema_field", JSON_RPC_INITIALIZE_METHOD, "input", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.initializeOutput.map(name => protocolItem("schema_field", JSON_RPC_INITIALIZE_METHOD, "output", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.sessionNewInput.map(name => protocolItem("schema_field", GROK_ACP_SESSION_NEW_METHOD, "input", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.sessionLoadInput.map(name => protocolItem("schema_field", GROK_ACP_SESSION_LOAD_METHOD, "input", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.sessionOutput.map(name => protocolItem("schema_field", GROK_ACP_SESSION_NEW_METHOD, "output", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.sessionOutput.map(name => protocolItem("schema_field", GROK_ACP_SESSION_LOAD_METHOD, "output", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.sessionPromptInput.map(name => protocolItem("schema_field", GROK_ACP_SESSION_PROMPT_METHOD, "input", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.sessionPromptOutput.map(name => protocolItem("schema_field", GROK_ACP_SESSION_PROMPT_METHOD, "output", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.sessionUpdate.map(name => protocolItem("schema_field", GROK_ACP_SESSION_UPDATE_NOTIFICATION, "inbound", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.cancelRequest.map(name => protocolItem("schema_field", JSON_RPC_CANCEL_REQUEST_METHOD, "outbound", name)),
    ...GROK_ACP_PROTOCOL_FIELDS.sessionCancel.map(name => protocolItem("schema_field", GROK_ACP_SESSION_CANCEL_NOTIFICATION, "outbound", name))
  ])
});

export interface GrokAcpNotification {
  method: string;
  params?: unknown;
}

export interface GrokAcpClient {
  initialize(params: unknown): Promise<unknown>;
  request(method: string, params: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void> | void;
  onNotification(handler: (notification: GrokAcpNotification) => Promise<void> | void): () => void;
  close(): Promise<void>;
  terminationConfirmed(): Promise<boolean> | boolean;
}

export interface GrokAcpClientContext {
  executable: string;
  cwd: string;
  command: PreparedCommand;
  signal: AbortSignal;
  requestTimeoutMs: number;
  processHost?: InvocationProcessHost;
}

export type GrokAcpClientFactory = (
  context: GrokAcpClientContext
) => GrokAcpClient | Promise<GrokAcpClient>;

export interface GrokJsonRpcClientFactoryOptions {
  initializeTimeoutMs?: number;
  maxFrameBytes?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  maxPendingRequests?: number;
  maxOutboundMessages?: number;
  maxOutboundBytes?: number;
  terminationGraceMs?: number;
  groupCloseTimeoutMs?: number;
}

export type GrokAcpSessionInput =
  | { action: "fresh"; requireCapture: boolean }
  | { action: "resume" | "continue"; verifiedNativeSessionId: string };

export interface GrokAcpInput {
  operationId: string;
  prompt: string;
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
  structuredSchema?: unknown;
  addDirs?: readonly string[];
  session: GrokAcpSessionInput;
}

export type GrokAcpInputResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<GrokAcpInput>;

export type GrokAcpSessionBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<GrokAcpSessionInput>;

export interface GrokAcpRouteModelBinding {
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
}

export type GrokAcpModelBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<GrokAcpRouteModelBinding>;

export interface CreateGrokAcpDriverOptions {
  evidence: GrokAcpAcceptedEvidence;
  inputResolver: GrokAcpInputResolver;
  sessionBindingResolver: GrokAcpSessionBindingResolver;
  modelBindingResolver: GrokAcpModelBindingResolver;
  clientFactory: GrokAcpClientFactory;
  executable?: string;
  requestTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  eventDeliveryTimeoutMs?: number;
  maxSchemaBytes?: number;
  maxEventCount?: number;
  maxNotificationBytes?: number;
  maxTextBytes?: number;
  knownSecrets?: readonly string[];
  now?: () => Date;
}

interface PreparedState {
  command: PreparedCommand;
  input: GrokAcpInput;
  session: GrokAcpSessionInput;
  validatedSchema?: GrokValidatedSchema;
  modelBinding: ModelBinding;
  warnings: readonly ProviderWarning[];
}

interface InitializeState {
  actualModel: string;
}

const ACP_OPERATIONS = new Set([
  "grok.request", "grok.stream", "grok.structured_request",
  "grok.resume_session", "grok.continue_session", "grok.capture_session",
  "grok.workspace", "grok.acp_driver"
]);
const FRESH_OPERATIONS = new Set([
  "grok.request", "grok.stream", "grok.structured_request", "grok.workspace", "grok.acp_driver"
]);
const CONTINUATION_OPERATIONS = new Set(["grok.resume_session", "grok.continue_session"]);
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 2_500;
const DEFAULT_MAX_SCHEMA_BYTES = 64 * 1024;
const DEFAULT_MAX_EVENT_COUNT = 4_096;
const DEFAULT_MAX_NOTIFICATION_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function fail(code: ConstructorParameters<typeof GrokDriverError>[0], message: string): never {
  throw new GrokDriverError(code, message);
}
function positive(value: number | undefined, fallback: number, field: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1) return fail("protocol_incompatible", `${field} must be a positive integer`);
  return selected;
}
function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}
function clone<T>(value: T, field: string): T {
  try { return deepFreeze(structuredClone(value)); }
  catch { return fail("protocol_incompatible", `${field} must be cloneable JSON data`); }
}
function plain(value: unknown, field: string, code: ConstructorParameters<typeof GrokDriverError>[0] = "protocol_incompatible"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(code, `${field} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail(code, `${field} must be a plain object`);
  if (Reflect.ownKeys(value).some(key => typeof key !== "string")) return fail(code, `${field} contains symbol fields`);
  return value as Record<string, unknown>;
}
function exactFields(value: Record<string, unknown>, fields: readonly string[], field: string, code: ConstructorParameters<typeof GrokDriverError>[0] = "protocol_incompatible"): void {
  const actual = Object.keys(value).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    return fail(code, `${field} fields do not match the exact contract`);
  }
}
function text(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}
function naturalText(value: unknown, field: string, maximumBytes: number): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > maximumBytes ||
      /[\u0000\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}
function publicIdentity(value: unknown, field: string, maximum: number, secrets: KnownSecretSet): string {
  const selected = text(value, field, maximum);
  if (secrets.values.some(secret => selected.includes(secret))) {
    return fail("protocol_incompatible", `${field} contains protected data`);
  }
  return selected;
}
function discovery(context: DiscoveryContext, evidence: GrokAcpAcceptedEvidence, descriptorHash: string): DriverDiscoveryEvidence {
  const discoveryState = context.snapshot.providers.grok;
  const live = {
    platform: context.platform,
    architecture: context.architecture,
    binaryPresent: discoveryState.binary === "present",
    version: discoveryState.binaryIdentity?.version,
    sha256: discoveryState.binaryIdentity?.sha256,
    fingerprints: discoveryState.fingerprints
  };
  const exactHashes = Object.freeze([
    descriptorHash, evidence.binarySha256, evidence.adapterHash, evidence.platformHash,
    evidence.helpHash, evidence.protocolHash, evidence.schemaHash, evidence.configHash,
    evidence.nativeSurfaceHash, evidence.authMethodHash, evidence.modelStateHash,
    evidence.capabilityHash
  ]);
  const match = matchDiscoveryEvidence(context.matchMode ?? "strict", live, evidence);
  return discoveryEvidenceFromMatch(
    { provider: "grok", driverId: "grok.acp", revision: GROK_ACP_DRIVER_REVISION },
    match,
    exactHashes,
    compatibilityEvidenceHashes(descriptorHash, live)
  );
}
function enforceSpec(spec: OperationSpec, context: DriverExecutionContext, evidence: GrokAcpAcceptedEvidence): void {
  if (spec.adapterId !== PROVIDER_ADAPTER_ID || spec.adapterRevision !== evidence.adapterRevision ||
      spec.provider !== "grok" || spec.driverId !== "grok.acp" || spec.driverRevision !== GROK_ACP_DRIVER_REVISION ||
      !ACP_OPERATIONS.has(spec.operationId)) return fail("capability_unavailable", "operation is not bound to the Grok ACP driver");
  if (context.routeDecisionId !== undefined && context.routeDecisionId !== spec.routeDecisionId) return fail("capability_drift", "Grok ACP route binding changed");
  if (context.workspaceIdentity !== undefined && context.workspaceIdentity !== spec.cwdIdentity) return fail("capability_drift", "Grok ACP workspace binding changed");
}
function expectedSession(operationId: string, value: GrokAcpSessionInput): GrokAcpSessionInput {
  const session = plain(value, "trusted Grok ACP session binding", "capability_drift");
  if (FRESH_OPERATIONS.has(operationId) || operationId === "grok.capture_session") {
    exactFields(session, ["action", "requireCapture"], "trusted Grok ACP session binding", "capability_drift");
    const requireCapture = operationId === "grok.capture_session";
    if (session.action !== "fresh" || session.requireCapture !== requireCapture) {
      return fail("capability_drift", "trusted ACP session action disagrees with the operation");
    }
    return Object.freeze({ action: "fresh", requireCapture });
  }
  if (operationId === "grok.resume_session" || operationId === "grok.continue_session") {
    exactFields(session, ["action", "verifiedNativeSessionId"], "trusted Grok ACP session binding", "capability_drift");
    const action = operationId === "grok.resume_session" ? "resume" : "continue";
    if (session.action !== action) return fail("capability_drift", "trusted ACP session action disagrees with the operation");
    return Object.freeze({ action, verifiedNativeSessionId: text(session.verifiedNativeSessionId, "verified ACP session identity", 512) });
  }
  return fail("capability_unavailable", "operation has no Grok ACP session contract");
}
function validateOperationInput(input: GrokAcpInput, policy: NormalizedExecutionPolicy): void {
  if (input.addDirs !== undefined) {
    if (!Array.isArray(input.addDirs)) return fail("capability_drift", "Grok ACP additional roots are invalid");
    if (input.addDirs.length > 0) {
      return fail("capability_unavailable", "Grok 0.2.93 ACP does not expose an accepted additional-root contract");
    }
  }
  if (input.operationId === "grok.structured_request") {
    if (input.structuredSchema === undefined) return fail("structured_output_invalid", "structured ACP request requires a schema");
  } else if (input.structuredSchema !== undefined) {
    return fail("capability_drift", "structured schema was attached to a non-structured ACP operation");
  }
  if (CONTINUATION_OPERATIONS.has(input.operationId) &&
      (!policy.continuationIntent || policy.memory !== "session_only")) {
    return fail("policy_denied", "Grok ACP continuation requires explicit intent and session-only memory");
  }
}
function trustedModelBinding(value: GrokAcpRouteModelBinding): GrokAcpRouteModelBinding {
  const source = plain(value, "trusted Grok ACP model binding", "capability_drift");
  const hasRequested = Object.hasOwn(source, "requestedModel");
  exactFields(source, ["modelPolicy", ...(hasRequested ? ["requestedModel"] : [])], "trusted Grok ACP model binding", "capability_drift");
  if (source.modelPolicy === "provider_default") {
    return Object.freeze({
      modelPolicy: "provider_default",
      ...(hasRequested ? { requestedModel: text(source.requestedModel, "trusted requested model", 256) } : {})
    });
  }
  if (source.modelPolicy !== "exact") return fail("capability_drift", "trusted Grok ACP model policy is invalid");
  return Object.freeze({ modelPolicy: "exact", requestedModel: text(source.requestedModel, "trusted ACP requested model", 256) });
}
function command(executable: string, cwd: string, timeoutMs: number): PreparedCommand {
  return deepFreeze({
    executable, argv: ["agent", "stdio"], cwd, timeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES, stdin: "pipe" as const, expectedOutputFormat: "jsonl" as const
  });
}
function validateInitialize(value: unknown, evidence: GrokAcpAcceptedEvidence, secrets: KnownSecretSet): InitializeState {
  const source = plain(value, "Grok ACP initialize result");
  exactFields(source, topLevelProtocolFields(GROK_ACP_PROTOCOL_FIELDS.initializeOutput), "Grok ACP initialize result");
  if (source.protocolVersion !== GROK_ACP_PROTOCOL_VERSION) return fail("protocol_incompatible", "Grok ACP protocol version changed");
  const info = plain(source.agentInfo, "Grok ACP agent info");
  exactFields(info, nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.initializeOutput, "agentInfo."), "Grok ACP agent info");
  if (info.name !== "grok" || info.version !== evidence.agentVersion || info.build !== "f00f96316d4b") {
    return fail("capability_drift", "Grok ACP agent identity changed");
  }
  if (!Array.isArray(source.authMethods) || fingerprint(source.authMethods) !== evidence.authMethodHash) {
    return fail("capability_drift", "Grok ACP authentication methods changed");
  }
  if (fingerprint(source.agentCapabilities) !== evidence.capabilityHash) return fail("capability_drift", "Grok ACP capabilities changed");
  if (fingerprint(source.models) !== evidence.modelStateHash) return fail("capability_drift", "Grok ACP model state changed");
  const models = plain(source.models, "Grok ACP model state");
  exactFields(models, nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.initializeOutput, "models."), "Grok ACP model state");
  const actualModel = publicIdentity(models.currentModelId, "Grok ACP actual model", 256, secrets);
  if (actualModel !== evidence.modelState.currentModelId) return fail("capability_drift", "Grok ACP current model changed");
  try { assertJsonValue(source); } catch { return fail("protocol_incompatible", "Grok ACP initialize result is not JSON-safe"); }
  return Object.freeze({ actualModel });
}
function normalizeUpdate(
  notification: GrokAcpNotification,
  timestamp: string,
  secrets: KnownSecretSet
): { sessionId: string; event?: DriverEvent; text?: string; actualModel?: string } {
  if (notification.method !== GROK_ACP_SESSION_UPDATE_NOTIFICATION) return fail("protocol_incompatible", "Grok ACP notification method is unsupported");
  const params = plain(notification.params, "Grok ACP session update");
  exactFields(params, topLevelProtocolFields(GROK_ACP_PROTOCOL_FIELDS.sessionUpdate), "Grok ACP session update");
  const updateSessionId = publicIdentity(params.sessionId, "Grok ACP update session identity", 512, secrets);
  const update = plain(params.update, "Grok ACP update payload");
  const type = text(update.type, "Grok ACP update type", 128);
  if (type === "agent_message_chunk") {
    exactFields(update, nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.sessionUpdate, "update.").filter(field => ["type", "text"].includes(field)), "Grok ACP message update");
    const publicText = redactKnownSecrets(naturalText(update.text, "Grok ACP message text", 1024 * 1024), secrets);
    return { sessionId: updateSessionId, text: publicText, event: deepFreeze({ kind: "message_delta", observedAt: timestamp, payload: { text: publicText } }) };
  }
  if (type === "tool_call") {
    exactFields(update, nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.sessionUpdate, "update.").filter(field => ["type", "title", "status"].includes(field)), "Grok ACP tool update");
    return { sessionId: updateSessionId, event: deepFreeze({
      kind: "tool", observedAt: timestamp,
      payload: {
        toolName: publicIdentity(update.title, "Grok ACP tool title", 256, secrets),
        status: redactKnownSecrets(text(update.status, "Grok ACP tool status", 64), secrets)
      }
    }) };
  }
  if (type === "model_state") {
    exactFields(update, nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.sessionUpdate, "update.").filter(field => ["type", "currentModelId"].includes(field)), "Grok ACP model update");
    return { sessionId: updateSessionId, actualModel: publicIdentity(update.currentModelId, "Grok ACP current model", 256, secrets) };
  }
  return fail("protocol_incompatible", "Grok ACP update type is unsupported");
}
function sessionId(value: unknown, secrets: KnownSecretSet): string {
  const source = plain(value, "Grok ACP session result");
  exactFields(source, GROK_ACP_PROTOCOL_FIELDS.sessionOutput, "Grok ACP session result");
  return publicIdentity(source.sessionId, "Grok ACP session identity", 512, secrets);
}
function promptResult(value: unknown, secrets: KnownSecretSet): { structured?: unknown; actualModel?: string } {
  const source = plain(value, "Grok ACP prompt result");
  const fields = GROK_ACP_PROTOCOL_FIELDS.sessionPromptOutput.filter(field => field === "stopReason" || source[field] !== undefined);
  exactFields(source, fields, "Grok ACP prompt result");
  if (source.stopReason !== "end_turn") return fail("provider_failure", "Grok ACP prompt did not complete normally");
  return {
    ...(source.structuredOutput === undefined ? {} : { structured: source.structuredOutput }),
    ...(source.actualModel === undefined ? {} : { actualModel: publicIdentity(source.actualModel, "Grok ACP actual model", 256, secrets) })
  };
}
async function bounded<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  if (signal.aborted) return fail("cancelled", "Grok ACP call was cancelled");
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      callback();
    };
    const abort = (): void => finish(() => reject(new GrokDriverError("cancelled", "Grok ACP call was cancelled")));
    const timer = setTimeout(() => finish(() => reject(new GrokDriverError("timeout", "Grok ACP call timed out"))), timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
  });
}
async function closeClient(client: GrokAcpClient, timeoutMs: number): Promise<void> {
  const within = async <T>(promise: Promise<T>): Promise<T | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const completed = await within(Promise.resolve(client.close()).then(() => true));
  if (completed !== true) return fail("provider_failure", "Grok ACP close timed out");
  const confirmed = await within(Promise.resolve(client.terminationConfirmed()));
  if (confirmed !== true) return fail("provider_failure", "Grok ACP process termination was not confirmed");
}
function normalizeError(error: unknown, signal: AbortSignal): GrokDriverError {
  if (error instanceof GrokDriverError) return error;
  if (error instanceof DriverRuntimeError) {
    return new GrokDriverError(error.code, "Grok ACP driver contract failed", error.details);
  }
  if (error instanceof ProtocolError &&
      ["timeout", "cancelled", "output_overflow", "provider_failure", "protocol_incompatible"].includes(error.code)) {
    return new GrokDriverError(error.code as ConstructorParameters<typeof GrokDriverError>[0], "Grok ACP transport failed");
  }
  if (signal.aborted) return new GrokDriverError("cancelled", "Grok ACP call was cancelled");
  return new GrokDriverError("protocol_incompatible", "Grok ACP request failed");
}

export function createGrokJsonRpcClientFactory(options: GrokJsonRpcClientFactoryOptions = {}): GrokAcpClientFactory {
  return async context => {
    const client = await JsonRpcProcessClient.create({
      executable: context.executable,
      argv: ["agent", "stdio"],
      cwd: context.cwd,
      requestTimeoutMs: context.requestTimeoutMs,
      initializeTimeoutMs: options.initializeTimeoutMs,
      maxFrameBytes: options.maxFrameBytes,
      maxStdoutBytes: options.maxStdoutBytes,
      maxStderrBytes: options.maxStderrBytes,
      maxPendingRequests: options.maxPendingRequests,
      maxOutboundMessages: options.maxOutboundMessages,
      maxOutboundBytes: options.maxOutboundBytes,
      terminationGraceMs: options.terminationGraceMs,
      groupCloseTimeoutMs: options.groupCloseTimeoutMs,
      wireFormat: "jsonrpc2",
      signal: context.signal,
      ...(context.processHost ? { processHost: context.processHost } : {})
    });
    let closed = false;
    return {
      initialize: params => client.initialize(params),
      request: (method, params, requestOptions) => client.request(method, params, requestOptions),
      notify: (method, params) => client.notify(method, params),
      onNotification: handler => client.onNotification(handler as (notification: JsonRpcNotification) => Promise<void> | void),
      async close() {
        await client.close();
        closed = client.cleanupFailure === undefined;
      },
      terminationConfirmed() { return closed && client.cleanupFailure === undefined; }
    };
  };
}

export function createGrokAcpDriver(options: CreateGrokAcpDriverOptions): ProviderDriver {
  const evidence = clone(options.evidence, "accepted Grok ACP evidence");
  const descriptor = createGrokAcpDescriptor(evidence);
  const resolver = options.inputResolver;
  const sessionResolver = options.sessionBindingResolver;
  const modelResolver = options.modelBindingResolver;
  const clientFactory = options.clientFactory;
  const executable = options.executable ?? "grok";
  const requestTimeoutMs = positive(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs");
  const cleanupTimeoutMs = positive(options.cleanupTimeoutMs, DEFAULT_CLEANUP_TIMEOUT_MS, "cleanupTimeoutMs");
  const eventDeliveryTimeoutMs = positive(options.eventDeliveryTimeoutMs, requestTimeoutMs, "eventDeliveryTimeoutMs");
  const maxSchemaBytes = positive(options.maxSchemaBytes, DEFAULT_MAX_SCHEMA_BYTES, "maxSchemaBytes");
  const maxEventCount = positive(options.maxEventCount, DEFAULT_MAX_EVENT_COUNT, "maxEventCount");
  const maxNotificationBytes = positive(options.maxNotificationBytes, DEFAULT_MAX_NOTIFICATION_BYTES, "maxNotificationBytes");
  const maxTextBytes = positive(options.maxTextBytes, DEFAULT_MAX_TEXT_BYTES, "maxTextBytes");
  const now = options.now ?? (() => new Date());
  const secrets = Object.freeze([...(options.knownSecrets ?? [])]);
  const protectedValues = knownSecrets(secrets);
  const states = new WeakMap<object, PreparedState>();
  const publicResults = new WeakMap<object, ProviderPublicResult>();
  const driver: ProviderDriver = {
    descriptor,
    async discover(context) { return discovery(context, evidence, descriptor.evidence.descriptorHash); },
    async prepare(spec, context) {
      const policy = context.policy;
      if (!policy || policy.sensitivity === "sensitive" || policy.sensitivity === "restricted") {
        return fail("capability_gated", "a verified public or internal Grok ACP policy is required");
      }
      const evaluation = evaluateDriverPolicy(descriptor.access, policy);
      if (!evaluation.eligible) return fail(evaluation.code ?? "policy_denied", "Grok ACP policy is ineligible");
      enforceSpec(spec, context, evidence);
      if (CONTINUATION_OPERATIONS.has(spec.operationId) && (!policy.continuationIntent || policy.memory !== "session_only")) {
        return fail("policy_denied", "Grok ACP continuation requires explicit intent and session-only memory");
      }
      let trustedSession: GrokAcpSessionInput;
      try { trustedSession = expectedSession(spec.operationId, clone(await sessionResolver(spec, context), "trusted Grok ACP session binding")); }
      catch (error) {
        if (error instanceof GrokDriverError) throw error;
        return fail("provider_failure", "the trusted Grok ACP session binding could not be resolved");
      }
      let input: GrokAcpInput;
      try { input = clone(await resolver(spec, context), "resolved Grok ACP input"); }
      catch (error) {
        if (error instanceof GrokDriverError) throw error;
        return fail("provider_failure", "the bound Grok ACP input could not be resolved");
      }
      if (input.operationId !== spec.operationId || !ACP_OPERATIONS.has(input.operationId)) return fail("capability_drift", "resolved ACP input disagrees with the route");
      validateOperationInput(input, policy);
      let routeModel: GrokAcpRouteModelBinding;
      try { routeModel = trustedModelBinding(clone(await modelResolver(spec, context), "trusted Grok ACP model binding")); }
      catch (error) {
        if (error instanceof GrokDriverError) throw error;
        return fail("provider_failure", "the trusted Grok ACP model binding could not be resolved");
      }
      const resolvedModel = trustedModelBinding({
        modelPolicy: input.modelPolicy,
        ...(input.requestedModel === undefined ? {} : { requestedModel: input.requestedModel })
      });
      if (JSON.stringify(routeModel) !== JSON.stringify(resolvedModel)) {
        return fail("capability_drift", "resolved ACP model binding differs from the trusted route binding");
      }
      const resolvedSession = expectedSession(spec.operationId, input.session);
      if (JSON.stringify(resolvedSession) !== JSON.stringify(trustedSession)) return fail("capability_drift", "resolved ACP session binding differs from the trusted route binding");
      naturalText(input.prompt, "Grok ACP prompt", 10 * 1024 * 1024);
      const modelBinding = bindModel(driver, {
        modelPolicy: input.modelPolicy,
        ...(input.requestedModel === undefined ? {} : { requestedModel: input.requestedModel })
      });
      if (modelBinding.modelPolicy === "exact" && modelBinding.requestedModel !== evidence.modelState.currentModelId) {
        return fail("model_binding_unverifiable", "requested model is not the exact accepted ACP current model");
      }
      const validatedSchema = input.structuredSchema === undefined
        ? undefined
        : compileGrokStructuredSchema(input.structuredSchema, maxSchemaBytes);
      const preparedCommand = command(executable, spec.executionCwd, requestTimeoutMs);
      const invocation: PreparedInvocation = deepFreeze({ kind: "process", command: preparedCommand });
      states.set(invocation, deepFreeze({
        command: preparedCommand, input, session: trustedSession,
        ...(validatedSchema === undefined ? {} : { validatedSchema }),
        modelBinding, warnings: evaluation.warnings
      }));
      return invocation;
    },
    async execute(
      invocation,
      sink: DriverEventSink,
      signal: AbortSignal,
      processHost?: InvocationProcessHost
    ): Promise<DriverRawResult> {
      const state = states.get(invocation as object);
      if (!state || invocation.command !== state.command) return fail("capability_drift", "Grok ACP invocation is not owned");
      states.delete(invocation as object);
      if (signal.aborted) return fail("cancelled", "Grok ACP call was cancelled before client creation");
      let client: GrokAcpClient;
      try {
        client = await clientFactory({
          executable,
          cwd: state.command.cwd,
          command: state.command,
          signal,
          requestTimeoutMs,
          ...(processHost ? { processHost } : {})
        });
      }
      catch { return fail("provider_failure", "Grok ACP client could not be created"); }

      const events: DriverEvent[] = [];
      const textParts: string[] = [];
      let notificationBytes = 0;
      let eventCount = 0;
      let textBytes = 0;
      let notificationError: GrokDriverError | undefined;
      let deliveryError: GrokDriverError | undefined;
      let acceptingNotifications = true;
      let notificationEpoch = 0;
      const stopAcceptingNotifications = (): void => {
        if (!acceptingNotifications) return;
        acceptingNotifications = false;
        notificationEpoch += 1;
      };
      let delivery = Promise.resolve();
      const stopAndDrainAcceptedDelivery = async (): Promise<void> => {
        stopAcceptingNotifications();
        await delivery;
      };
      let signalDeliveryFailure!: (error: GrokDriverError) => void;
      const deliveryFailure = new Promise<GrokDriverError>(resolve => { signalDeliveryFailure = resolve; });
      let deliveryFailureSignalled = false;
      let notificationModel: string | undefined;
      let activeSessionId: string | undefined;
      let unsubscribe: (() => void) | undefined;
      let cancelPromise: Promise<void> | undefined;
      const cancelOnce = (): Promise<void> => {
        if (!activeSessionId) return Promise.resolve();
        const cancelParams = { sessionId: activeSessionId };
        exactFields(cancelParams, GROK_ACP_PROTOCOL_FIELDS.sessionCancel, "Grok ACP session cancel");
        cancelPromise ??= bounded(
          Promise.resolve().then(() => client.notify(GROK_ACP_SESSION_CANCEL_NOTIFICATION, cancelParams)),
          new AbortController().signal,
          cleanupTimeoutMs
        );
        return cancelPromise;
      };
      const abort = (): void => {
        stopAcceptingNotifications();
        void cancelOnce().catch(() => undefined);
      };
      signal.addEventListener("abort", abort, { once: true });
      let primary: GrokDriverError | undefined;
      let produced: DriverRawResult | undefined;
      const cleanupFailures: string[] = [];

      try {
        const activeNotificationEpoch = notificationEpoch;
        unsubscribe = client.onNotification(notification => {
          if (!acceptingNotifications || activeNotificationEpoch !== notificationEpoch || notificationError || deliveryError) return;
          try {
            let serialized: string;
            try { serialized = JSON.stringify(notification); }
            catch { return fail("protocol_incompatible", "Grok ACP notification is not serializable"); }
            notificationBytes += Buffer.byteLength(serialized, "utf8");
            if (notificationBytes > maxNotificationBytes) return fail("output_overflow", "Grok ACP notification bytes exceeded the cap");
            const update = normalizeUpdate(notification, now().toISOString(), protectedValues);
            if (!activeSessionId || update.sessionId !== activeSessionId) {
              return fail("session_continuation_unavailable", "Grok ACP notification session identity changed");
            }
            if (update.event) {
              eventCount += 1;
              if (eventCount > maxEventCount) return fail("output_overflow", "Grok ACP event count exceeded the cap");
              events.push(update.event);
              delivery = delivery.then(async () => {
                if (deliveryError) return;
                await bounded(Promise.resolve(sink.emit(update.event!)), signal, eventDeliveryTimeoutMs);
              }).catch(() => {
                deliveryError = new GrokDriverError("provider_failure", "Grok ACP event delivery failed");
                if (!deliveryFailureSignalled) {
                  deliveryFailureSignalled = true;
                  signalDeliveryFailure(deliveryError);
                }
              });
            }
            if (update.text) {
              textBytes += Buffer.byteLength(update.text, "utf8");
              if (textBytes > maxTextBytes) return fail("output_overflow", "Grok ACP text bytes exceeded the cap");
              textParts.push(update.text);
            }
            if (update.actualModel) {
              if (notificationModel && notificationModel !== update.actualModel) return fail("protocol_incompatible", "Grok ACP model updates conflict");
              notificationModel = update.actualModel;
            }
          } catch (error) {
            notificationError = error instanceof GrokDriverError ? error : new GrokDriverError("protocol_incompatible", "Grok ACP notification drifted");
          }
          return delivery;
        });
        const initializeParams = {
          protocolVersion: GROK_ACP_PROTOCOL_VERSION,
          clientInfo: { name: "agent-cli-gateway", version: GATEWAY_PACKAGE_VERSION },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
        };
        exactFields(initializeParams, topLevelProtocolFields(GROK_ACP_PROTOCOL_FIELDS.initializeInput), "Grok ACP initialize params");
        exactFields(initializeParams.clientInfo, nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.initializeInput, "clientInfo."), "Grok ACP client info");
        exactFields(
          initializeParams.clientCapabilities,
          topLevelProtocolFields(nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.initializeInput, "clientCapabilities.")),
          "Grok ACP client capabilities"
        );
        exactFields(initializeParams.clientCapabilities.fs, nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.initializeInput, "clientCapabilities.fs."), "Grok ACP fs capabilities");
        const initialized = validateInitialize(await bounded(
          client.initialize(initializeParams), signal, requestTimeoutMs
        ), evidence, protectedValues);
        await bounded(Promise.resolve(client.notify(GROK_ACP_INITIALIZED_NOTIFICATION)), signal, requestTimeoutMs);
        const sessionParams = state.session.action === "fresh"
          ? { cwd: state.command.cwd, mcpServers: [] }
          : { sessionId: state.session.verifiedNativeSessionId, cwd: state.command.cwd, mcpServers: [] };
        const sessionMethod = state.session.action === "fresh" ? GROK_ACP_SESSION_NEW_METHOD : GROK_ACP_SESSION_LOAD_METHOD;
        exactFields(
          sessionParams,
          state.session.action === "fresh" ? GROK_ACP_PROTOCOL_FIELDS.sessionNewInput : GROK_ACP_PROTOCOL_FIELDS.sessionLoadInput,
          `Grok ACP ${sessionMethod} params`
        );
        const sessionValue = await bounded(client.request(
          sessionMethod, sessionParams, { signal, timeoutMs: requestTimeoutMs }
        ), signal, requestTimeoutMs);
        activeSessionId = sessionId(sessionValue, protectedValues);
        if (state.session.action !== "fresh" && activeSessionId !== state.session.verifiedNativeSessionId) {
          return fail("session_continuation_unavailable", "Grok ACP loaded a different native session");
        }
        const promptParams = {
          sessionId: activeSessionId,
          prompt: [{ type: "text", text: state.input.prompt }],
          ...(state.validatedSchema === undefined ? {} : { outputSchema: state.validatedSchema.schema })
        };
        exactFields(
          promptParams,
          topLevelProtocolFields(GROK_ACP_PROTOCOL_FIELDS.sessionPromptInput)
            .filter(field => field !== "outputSchema" || Object.hasOwn(promptParams, field)),
          "Grok ACP prompt params"
        );
        for (const item of promptParams.prompt) {
          exactFields(item, nestedProtocolFields(GROK_ACP_PROTOCOL_FIELDS.sessionPromptInput, "prompt[]."), "Grok ACP prompt item");
        }
        const promptRequest = bounded(client.request(
          GROK_ACP_SESSION_PROMPT_METHOD, promptParams, { signal, timeoutMs: requestTimeoutMs }
        ), signal, requestTimeoutMs);
        const promptOutcome = await Promise.race([
          promptRequest.then(value => ({ kind: "prompt" as const, value })),
          deliveryFailure.then(error => ({ kind: "delivery_failure" as const, error }))
        ]);
        await stopAndDrainAcceptedDelivery();
        if (promptOutcome.kind === "delivery_failure") {
          try { await cancelOnce(); }
          catch { cleanupFailures.push("session_cancel"); }
          throw promptOutcome.error;
        }
        const result = promptResult(promptOutcome.value, protectedValues);
        if (deliveryError) throw deliveryError;
        if (notificationError) throw notificationError;
        const observedModels = [initialized.actualModel, notificationModel, result.actualModel]
          .filter((value): value is string => value !== undefined);
        if (observedModels.some(value => value !== observedModels[0])) {
          return fail("model_binding_unverifiable", "Grok ACP reported conflicting actual models");
        }
        const actualModel = observedModels[0];
        const verified = verifyActualModel(driver, state.modelBinding, actualModel);
        const synthetic = {
          type: "result", text: textParts.join(""), sessionId: activeSessionId,
          actualModel: verified.actualModel,
          ...(result.structured === undefined ? {} : { structuredOutput: result.structured })
        };
        const normalized = normalizeGrokValues([synthetic], {
          operationId: state.input.operationId,
          ...(state.validatedSchema === undefined ? {} : { validatedSchema: state.validatedSchema }),
          observedAt: now().toISOString(), knownSecrets: secrets
        });
        for (const event of normalized.events) {
          try { await bounded(Promise.resolve(sink.emit(event)), signal, eventDeliveryTimeoutMs); }
          catch { return fail("provider_failure", "Grok ACP terminal event delivery failed"); }
        }
        const publicResult: ProviderPublicResult = deepFreeze({
          provider: "grok", driverId: "grok.acp", operationId: state.input.operationId,
          ...(normalized.text === undefined ? {} : { text: normalized.text }),
          ...(normalized.structured === undefined ? {} : { structured: normalized.structured }),
          actualModel: verified.actualModel, nativeSessionId: activeSessionId,
          warnings: state.warnings
        });
        produced = deepFreeze({
          value: publicResult, events: [...events, ...normalized.events],
          actualModel: verified.actualModel, nativeSessionId: activeSessionId
        });
        publicResults.set(produced, publicResult);
      } catch (error) {
        await stopAndDrainAcceptedDelivery();
        primary = normalizeError(error, signal);
        if ((primary.code === "timeout" || primary.code === "cancelled") && activeSessionId) {
          try { await cancelOnce(); }
          catch { cleanupFailures.push("session_cancel"); }
        }
      } finally {
        await stopAndDrainAcceptedDelivery();
        signal.removeEventListener("abort", abort);
        if (unsubscribe) {
          try { unsubscribe(); }
          catch { cleanupFailures.push("unsubscribe"); }
        }
        try { await closeClient(client, cleanupTimeoutMs); }
        catch { cleanupFailures.push("termination"); }
      }

      if (cleanupFailures.length > 0) {
        if (primary) return failWithCleanup(primary, cleanupFailures);
        throw new GrokDriverError("provider_failure", "Grok ACP lifecycle cleanup failed", Object.freeze({
          cleanupFailure: cleanupFailures.join(",")
        }));
      }
      if (primary) throw primary;
      if (!produced) return fail("provider_failure", "Grok ACP execution produced no result");
      return produced;
    },
    async normalize(raw, operationId) {
      const result = publicResults.get(raw as object);
      if (!result || result.operationId !== operationId) return fail("capability_drift", "Grok ACP result is not owned");
      return result;
    }
  };
  return Object.freeze(driver);
}

function failWithCleanup(primary: GrokDriverError, failures: readonly string[]): never {
  throw new GrokDriverError(primary.code, "Grok ACP request and lifecycle cleanup failed", Object.freeze({
    ...(primary.details ?? {}), cleanupFailure: failures.join(",")
  }));
}

export { GROK_ACP_METHODS, GROK_ACP_PROTOCOL_SURFACE };
