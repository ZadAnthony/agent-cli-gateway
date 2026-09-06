
import { ProtocolError } from "../../../protocol/framing.js";
import {
  assertJsonValue,
  parseConcatenatedJsonValues,
  type JsonValueParseOptions
} from "../../../protocol/jsonValues.js";
import { knownSecrets, redactKnownSecrets } from "../../../security/redact.js";
import type { DriverEvent } from "../types.js";

export type GrokDriverErrorCode =
  | "capability_gated"
  | "capability_unavailable"
  | "capability_drift"
  | "authentication_required"
  | "policy_denied"
  | "host_privilege_acknowledgement_required"
  | "persistence_required"
  | "provider_persistence_unavailable"
  | "model_binding_unverifiable"
  | "session_continuation_unavailable"
  | "protocol_incompatible"
  | "structured_output_invalid"
  | "x_search_unavailable"
  | "x_search_not_found"
  | "x_search_malformed"
  | "timeout"
  | "cancelled"
  | "output_overflow"
  | "provider_failure";

export class GrokDriverError extends Error {
  constructor(
    readonly code: GrokDriverErrorCode,
    message: string = code,
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(`${code}: ${message}`);
    this.name = "GrokDriverError";
  }
}

export interface GrokNormalizeOptions extends JsonValueParseOptions {
  operationId: string;
  observedAt?: string;
  knownSecrets?: readonly string[];
}

export interface GrokObservedToolInvocation {
  readonly toolId: string;
  readonly method: string;
  readonly query: string;
  readonly status: "completed";
  readonly resultCount: number;
  readonly queryContractHash: string;
  readonly sourceContractHash: string;
  readonly resultContractHash: string;
}

export interface GrokNormalizedOutput {
  text?: string;
  structured?: unknown;
  actualModel?: string;
  nativeSessionId?: string;
  observedTools: readonly GrokObservedToolInvocation[];
  events: readonly DriverEvent[];
}

type PlainRecord = Record<string, unknown>;

const MAX_IDENTITY_LENGTH = 512;
const MAX_MODEL_LENGTH = 256;
const AUTH_OR_RAW_KEY = /^(?:auth(?:entication)?|raw|command)(?:_|$)/iu;
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const OPERATIONS = new Set([
  "grok.auth_status", "grok.model_catalog", "grok.request", "grok.stream",
  "grok.structured_request", "grok.exact_model", "grok.resume_session",
  "grok.continue_session", "grok.capture_session", "grok.fork_session",
  "grok.workspace", "grok.web_search", "grok.acp_driver", "grok.x_search"
]);
const HASH = /^[a-f0-9]{64}$/u;
const ENVELOPE_FIELDS = Object.freeze({
  assistant: Object.freeze(["type", "text", "sessionId", "actualModel"]),
  progress: Object.freeze(["type", "text", "sessionId", "actualModel"]),
  status: Object.freeze(["type", "status", "sessionId", "actualModel"]),
  tool: Object.freeze([
    "type", "toolId", "method", "query", "status", "resultCount",
    "queryContractHash", "sourceContractHash", "resultContractHash"
  ]),
  result: Object.freeze(["type", "text", "sessionId", "actualModel", "structuredOutput"])
});

function fail(code: GrokDriverErrorCode, message: string): never {
  throw new GrokDriverError(code, message);
}

function plain(value: unknown, field: string, code: GrokDriverErrorCode = "protocol_incompatible"): PlainRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(code, `${field} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail(code, `${field} must be a plain object`);
  if (Reflect.ownKeys(value).some(key => typeof key !== "string")) return fail(code, `${field} contains symbol fields`);
  return value as PlainRecord;
}

function own(source: PlainRecord, key: string): unknown {
  if (!Object.hasOwn(source, key)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor || !("value" in descriptor)) return fail("protocol_incompatible", "provider output contains a non-data field");
  return descriptor.value;
}

function exactFields(source: PlainRecord, allowed: readonly string[], field: string): void {
  if (Object.keys(source).some(key => !allowed.includes(key))) {
    return fail("protocol_incompatible", `${field} contains unsupported fields`);
  }
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}

function safeString(value: unknown, field: string, maximum: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function observedAt(value: string | undefined): string {
  const selected = value ?? new Date().toISOString();
  const epoch = Date.parse(selected);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== selected) {
    return fail("protocol_incompatible", "observedAt is invalid");
  }
  return selected;
}

function identity(current: string | undefined, candidate: string | undefined, field: string): string | undefined {
  if (candidate === undefined) return current;
  if (current !== undefined && current !== candidate) return fail("protocol_incompatible", `provider reported conflicting ${field}`);
  return candidate;
}

function publicEvent(kind: DriverEvent["kind"], timestamp: string, payload: PlainRecord): DriverEvent {
  return Object.freeze({ kind, observedAt: timestamp, payload: Object.freeze(payload) });
}

function parseValues(input: string, options: GrokNormalizeOptions): unknown[] {
  try {
    const values = parseConcatenatedJsonValues(input, options);
    if (values.length === 0) return fail("protocol_incompatible", "provider output is empty");
    return values;
  } catch (error) {
    if (error instanceof GrokDriverError) throw error;
    if (error instanceof ProtocolError) throw new GrokDriverError(error.code, "provider output could not be parsed safely");
    return fail("protocol_incompatible", "provider output could not be parsed safely");
  }
}

export function normalizeGrokValues(values: readonly unknown[], options: GrokNormalizeOptions): GrokNormalizedOutput {
  if (!options || !OPERATIONS.has(options.operationId)) return fail("capability_unavailable", "Grok normalization operation is not supported");
  if (!Array.isArray(values) || values.length === 0) return fail("protocol_incompatible", "provider output is empty");
  const timestamp = observedAt(options.observedAt);
  const secrets = knownSecrets(options.knownSecrets ?? []);
  const textParts: string[] = [];
  const events: DriverEvent[] = [];
  const observedTools: GrokObservedToolInvocation[] = [];
  let actualModel: string | undefined;
  let nativeSessionId: string | undefined;
  let terminalText: string | undefined;
  let terminal = false;

  for (const value of values) {
    if (terminal) return fail("protocol_incompatible", "provider emitted data after its terminal result");
    const frame = plain(value, "provider envelope");
    const typeValue = own(frame, "type");
    if (typeValue !== "assistant" && typeValue !== "progress" && typeValue !== "status" &&
        typeValue !== "tool" && typeValue !== "result") {
      return fail("protocol_incompatible", "provider envelope type is unsupported");
    }
    const type = typeValue;
    exactFields(frame, ENVELOPE_FIELDS[type], "provider envelope");
    if (type === "tool") {
      const toolId = safeString(own(frame, "toolId"), "tool identity", 256);
      const method = safeString(own(frame, "method"), "tool method", 256);
      const query = safeString(own(frame, "query"), "tool query", 16_384);
      const status = own(frame, "status");
      const resultCount = own(frame, "resultCount");
      const queryContractHash = safeString(own(frame, "queryContractHash"), "query contract hash", 64);
      const sourceContractHash = safeString(own(frame, "sourceContractHash"), "source contract hash", 64);
      const resultContractHash = safeString(own(frame, "resultContractHash"), "result contract hash", 64);
      if (!toolId || !method || !query || status !== "completed" || !Number.isSafeInteger(resultCount) ||
          (resultCount as number) < 0 || !queryContractHash || !sourceContractHash || !resultContractHash ||
          !HASH.test(queryContractHash) || !HASH.test(sourceContractHash) || !HASH.test(resultContractHash)) {
        return fail("protocol_incompatible", "provider tool evidence is invalid");
      }
      if (secrets.values.some(secret => toolId.includes(secret) || method.includes(secret))) {
        return fail("protocol_incompatible", "provider tool identity contains protected data");
      }
      observedTools.push(Object.freeze({
        toolId, method, query, status: "completed", resultCount: resultCount as number,
        queryContractHash, sourceContractHash, resultContractHash
      }));
      events.push(publicEvent("tool", timestamp, { toolName: toolId, phase: "completed", status: "observed" }));
      continue;
    }
    const session = safeString(own(frame, "sessionId"), "session identity", MAX_IDENTITY_LENGTH);
    const model = safeString(own(frame, "actualModel"), "model identity", MAX_MODEL_LENGTH);
    if (session !== undefined && secrets.values.some(secret => session.includes(secret))) {
      return fail("protocol_incompatible", "provider session identity contains protected data");
    }
    if (model !== undefined && secrets.values.some(secret => model.includes(secret))) {
      return fail("protocol_incompatible", "provider model identity contains protected data");
    }
    nativeSessionId = identity(nativeSessionId, session, "session identity");
    actualModel = identity(actualModel, model, "model identity");
    const textValue = own(frame, "text");
    if (textValue !== undefined && typeof textValue !== "string") return fail("protocol_incompatible", "provider text is invalid");
    if (typeof textValue === "string") {
      const text = redactKnownSecrets(textValue, secrets);
      if (type === "result") terminalText = text;
      else {
        textParts.push(text);
        events.push(publicEvent("message_delta", timestamp, { text }));
      }
    }
    if (type === "status") {
      const status = safeString(own(frame, "status"), "provider status", 128);
      if (!status) return fail("protocol_incompatible", "provider status is missing");
      events.push(publicEvent("status", timestamp, { status }));
    }
    if (type === "result") {
      terminal = true;
      events.push(publicEvent("completed", timestamp, { state: "succeeded" }));
    }
  }

  if (!terminal) return fail("protocol_incompatible", "provider output has no terminal result");
  return Object.freeze({
    ...(terminalText !== undefined ? { text: terminalText } : textParts.length === 0 ? {} : { text: textParts.join("") }),
    ...(actualModel === undefined ? {} : { actualModel }),
    ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
    observedTools: Object.freeze(observedTools),
    events: Object.freeze(events)
  });
}

export function normalizeGrokOutput(input: string, options: GrokNormalizeOptions): GrokNormalizedOutput {
  if (typeof input !== "string") return fail("protocol_incompatible", "provider output must be text");
  return normalizeGrokValues(parseValues(input, options), options);
}
