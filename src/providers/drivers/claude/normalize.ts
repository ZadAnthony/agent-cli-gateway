import Ajv from "ajv";

import type { DriverEvent } from "../types.js";
import { ProtocolError } from "../../../protocol/framing.js";
import {
  assertJsonValue,
  parseConcatenatedJsonValues,
  type JsonValueParseOptions
} from "../../../protocol/jsonValues.js";
import { knownSecrets, redactKnownSecrets } from "../../../security/redact.js";

export type ClaudeDriverErrorCode =
  | "capability_gated"
  | "capability_unavailable"
  | "capability_drift"
  | "authentication_required"
  | "policy_denied"
  | "host_privilege_acknowledgement_required"
  | "persistence_required"
  | "model_binding_unverifiable"
  | "session_continuation_unavailable"
  | "protocol_incompatible"
  | "structured_output_invalid"
  | "timeout"
  | "cancelled"
  | "output_overflow"
  | "provider_failure";

/**
 * Claude-specific failures stay typed without widening the generic Task 12
 * runtime contract. Messages and details must never contain provider output.
 */
export class ClaudeDriverError extends Error {
  constructor(
    readonly code: ClaudeDriverErrorCode,
    message: string = code,
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(`${code}: ${message}`);
    this.name = "ClaudeDriverError";
  }
}

export interface ClaudeNormalizeOptions extends JsonValueParseOptions {
  operationId: string;
  structuredSchema?: unknown;
  observedAt?: string;
  knownSecrets?: readonly string[];
  /**
   * The ordinary CLI compatibility path consumes the terminal native result
   * rather than claiming a complete transcript proof. Keep this opt-in: the
   * verified headless driver still rejects every unrecognized frame.
   */
  compatibility?: boolean;
}

export interface ClaudeNormalizedOutput {
  text?: string;
  structured?: unknown;
  actualModel?: string;
  nativeSessionId?: string;
  events: readonly DriverEvent[];
}

export interface ClaudeNormalizedAuthStatus {
  structured: { authentication: "ready" | "missing" };
  events: readonly DriverEvent[];
}

type PlainRecord = Record<string, unknown>;

const MAX_IDENTITY_LENGTH = 512;
const MAX_MODEL_LENGTH = 256;
const MAX_TOOL_NAME_LENGTH = 256;
const SAFE_SCHEMA_FIELDS = new Set([
  "$schema", "type", "additionalProperties", "properties", "required", "items", "enum", "const",
  "minimum", "maximum", "minLength", "maxLength", "format", "description", "title", "minItems", "maxItems"
]);
const PRIVATE_SCHEMA_KEY = /(?:analysis|auth|credential|secret|token|thought|reasoning|private|raw|stdout|stderr|usage|cost|cwd|command|environment|api[-_]?key)/iu;
const DANGEROUS_SCHEMA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const COMMON_SCHEMA_FIELDS = new Set(["$schema", "type", "description", "title", "const", "enum"]);
const TYPE_SCHEMA_FIELDS: Record<string, ReadonlySet<string>> = {
  object: new Set([...COMMON_SCHEMA_FIELDS, "additionalProperties", "properties", "required"]),
  array: new Set([...COMMON_SCHEMA_FIELDS, "items", "minItems", "maxItems"]),
  string: new Set([...COMMON_SCHEMA_FIELDS, "minLength", "maxLength", "format"]),
  number: new Set([...COMMON_SCHEMA_FIELDS, "minimum", "maximum"]),
  integer: new Set([...COMMON_SCHEMA_FIELDS, "minimum", "maximum"]),
  boolean: COMMON_SCHEMA_FIELDS,
  null: COMMON_SCHEMA_FIELDS
};
const AjvConstructor = Ajv as unknown as new (options: {
  allErrors: boolean;
  strict: boolean;
}) => {
  compile(schema: object): (input: unknown) => boolean;
};

function failure(code: ClaudeDriverErrorCode, message: string): never {
  throw new ClaudeDriverError(code, message);
}

function record(value: unknown, label: string): PlainRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return failure("protocol_incompatible", `${label} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return failure("protocol_incompatible", `${label} must be a plain object`);
  }
  return value as PlainRecord;
}

function own(recordValue: PlainRecord, key: string): unknown {
  if (!Object.hasOwn(recordValue, key)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(recordValue, key);
  if (!descriptor || !("value" in descriptor)) {
    return failure("protocol_incompatible", "provider output contains a non-data field");
  }
  return descriptor.value;
}

function optionalString(
  recordValue: PlainRecord,
  key: string,
  maximum: number,
  label: string
): string | undefined {
  const value = own(recordValue, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return failure("protocol_incompatible", `${label} is invalid`);
  }
  return value;
}

function canonicalObservedAt(value: string | undefined): string {
  const selected = value ?? new Date().toISOString();
  const epoch = Date.parse(selected);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== selected) {
    return failure("protocol_incompatible", "observedAt is invalid");
  }
  return selected;
}

function parseValues(input: string, options: JsonValueParseOptions = {}): unknown[] {
  if (typeof input !== "string") return failure("protocol_incompatible", "provider output must be text");
  try {
    const values = parseConcatenatedJsonValues(input, options);
    if (values.length === 0) return failure("protocol_incompatible", "provider output is empty");
    return values;
  } catch (error) {
    if (error instanceof ClaudeDriverError) throw error;
    if (error instanceof ProtocolError) {
      throw new ClaudeDriverError(error.code, "provider output could not be parsed safely");
    }
    return failure("protocol_incompatible", "provider output could not be parsed safely");
  }
}

function primitiveMatchesType(value: unknown, type: string): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  return type === "null" && value === null;
}

function assertPrimitiveChoices(source: PlainRecord, type: string): void {
  if (Object.hasOwn(source, "const") && !primitiveMatchesType(own(source, "const"), type)) {
    return failure("structured_output_invalid", "structured schema const does not match its primitive type");
  }
  const enumValue = own(source, "enum");
  if (enumValue !== undefined && (
    !Array.isArray(enumValue) || enumValue.length === 0 ||
    enumValue.some(value => !primitiveMatchesType(value, type))
  )) {
    return failure("structured_output_invalid", "structured schema enum does not match its primitive type");
  }
}

function assertNonNegativeInteger(value: unknown, field: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
    return failure("structured_output_invalid", `structured schema ${field} is invalid`);
  }
}

function assertFiniteNumber(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    return failure("structured_output_invalid", `structured schema ${field} is invalid`);
  }
}

function assertSafeSchema(schema: unknown, path = "$", depth = 0): asserts schema is PlainRecord {
  if (depth > 64) return failure("structured_output_invalid", "structured schema is too deeply nested");
  let source: PlainRecord;
  try {
    source = record(schema, "structured schema");
  } catch {
    return failure("structured_output_invalid", "structured schema is invalid");
  }
  if (Object.keys(source).some(key => !SAFE_SCHEMA_FIELDS.has(key))) {
    return failure("structured_output_invalid", `structured schema contains an unsupported field at ${path}`);
  }
  const type = own(source, "type");
  if (typeof type !== "string" || !SCHEMA_TYPES.has(type)) {
    return failure("structured_output_invalid", "structured schema requires one supported explicit type");
  }
  if (Object.keys(source).some(key => !TYPE_SCHEMA_FIELDS[type]!.has(key))) {
    return failure("structured_output_invalid", `structured schema fields do not match type at ${path}`);
  }
  for (const field of ["$schema", "description", "title"] as const) {
    const value = own(source, field);
    if (value !== undefined && typeof value !== "string") {
      return failure("structured_output_invalid", `structured schema ${field} is invalid`);
    }
  }

  if (type === "object") {
    if (source.additionalProperties !== false || source.properties === undefined ||
        Object.hasOwn(source, "const") || Object.hasOwn(source, "enum")) {
      return failure("structured_output_invalid", `structured object schema must be closed at ${path}`);
    }
    let properties: PlainRecord;
    try {
      properties = record(source.properties, "structured schema properties");
    } catch {
      return failure("structured_output_invalid", `structured schema properties are invalid at ${path}`);
    }
    for (const [key, child] of Object.entries(properties)) {
      if (PRIVATE_SCHEMA_KEY.test(key) || DANGEROUS_SCHEMA_KEYS.has(key)) {
        return failure("structured_output_invalid", `structured schema contains a private field at ${path}`);
      }
      assertSafeSchema(child, `${path}.properties[]`, depth + 1);
    }
    if (source.required !== undefined && (
      !Array.isArray(source.required) ||
      source.required.some(key => typeof key !== "string" || !Object.hasOwn(properties, key))
    )) {
      return failure("structured_output_invalid", `structured schema required fields are invalid at ${path}`);
    }
  } else if (type === "array") {
    if (source.items === undefined || Object.hasOwn(source, "const") || Object.hasOwn(source, "enum")) {
      return failure("structured_output_invalid", `structured array schema has invalid items at ${path}`);
    }
    assertNonNegativeInteger(own(source, "minItems"), "minItems");
    assertNonNegativeInteger(own(source, "maxItems"), "maxItems");
    assertSafeSchema(source.items, `${path}[]`, depth + 1);
  } else {
    assertPrimitiveChoices(source, type);
    if (type === "string") {
      assertNonNegativeInteger(own(source, "minLength"), "minLength");
      assertNonNegativeInteger(own(source, "maxLength"), "maxLength");
      const format = own(source, "format");
      if (format !== undefined && typeof format !== "string") {
        return failure("structured_output_invalid", "structured schema format is invalid");
      }
    }
    if (type === "number" || type === "integer") {
      assertFiniteNumber(own(source, "minimum"), "minimum");
      assertFiniteNumber(own(source, "maximum"), "maximum");
    }
  }
  try {
    assertJsonValue(source);
  } catch {
    return failure("structured_output_invalid", "structured schema is not JSON-safe");
  }
}

function projectStructured(value: unknown, schema: PlainRecord): unknown {
  if (schema.type === "object") {
    const source = recordForStructure(value);
    const properties = schema.properties as PlainRecord;
    const output = Object.create(null) as PlainRecord;
    for (const [key, child] of Object.entries(properties)) {
      if (!Object.hasOwn(source, key)) continue;
      Object.defineProperty(output, key, {
        value: projectStructured(own(source, key), child as PlainRecord),
        enumerable: true,
        writable: false,
        configurable: false
      });
    }
    return output;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return failure("structured_output_invalid", "structured output is not an array");
    return value.map(item => projectStructured(item, schema.items as PlainRecord));
  }
  if (!primitiveMatchesType(value, schema.type as string)) {
    return failure("structured_output_invalid", "structured output primitive type is invalid");
  }
  return value;
}

function recordForStructure(value: unknown): PlainRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return failure("structured_output_invalid", "structured output is not an object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return failure("structured_output_invalid", "structured output is not a plain object");
  }
  return value as PlainRecord;
}

function validatedStructured(value: unknown, schema: unknown): unknown {
  assertSafeSchema(schema);
  let validate: (input: unknown) => boolean;
  try {
    validate = new AjvConstructor({ allErrors: true, strict: false }).compile(schema);
  } catch {
    return failure("structured_output_invalid", "structured schema could not be compiled");
  }
  if (!validate(value)) return failure("structured_output_invalid", "provider output did not match the promised schema");
  return projectStructured(value, schema);
}

function event(kind: DriverEvent["kind"], observedAt: string, payload: PlainRecord): DriverEvent {
  return Object.freeze({ kind, observedAt, payload: Object.freeze(payload) });
}

function captureIdentity(current: string | undefined, candidate: string | undefined, label: string): string | undefined {
  if (candidate === undefined) return current;
  if (current !== undefined && current !== candidate) {
    return failure("protocol_incompatible", `provider reported conflicting ${label}`);
  }
  return candidate;
}

function assertIdentityHasNoSecret(
  candidate: string | undefined,
  secrets: Readonly<{ values: readonly string[] }>,
  label: string
): string | undefined {
  if (candidate !== undefined && secrets.values.some(secret => candidate.includes(secret))) {
    return failure("protocol_incompatible", `provider ${label} contains protected data`);
  }
  return candidate;
}

/**
 * The ordinary CLI path does not claim a full native transcript contract.
 * It accepts arbitrary non-terminal notifications and takes only the final
 * native result as public success/error/session/text evidence. This is kept
 * separate from the verified headless parser below: exact callers still get
 * the complete event and tool-lifecycle proof contract.
 */
/**
 * Report the model Claude actually billed. Its terminal frame carries no
 * `model` field of its own, but `modelUsage` is keyed by model id — the same
 * observation Grok and Codex already return. A turn that billed more than one
 * model has no single answer, so report none rather than guess one.
 */
function terminalModelIdentity(frame: PlainRecord): string | undefined {
  const declared = optionalString(frame, "model", MAX_MODEL_LENGTH, "model identity");
  if (declared !== undefined) return declared;
  const usage = own(frame, "modelUsage");
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const models = Object.keys(usage);
  if (models.length !== 1) return undefined;
  const model = models[0]!;
  if (model.length === 0 || model.length > MAX_MODEL_LENGTH || /[\u0000-\u001f\u007f]/u.test(model)) {
    return undefined;
  }
  return model;
}

function normalizeClaudeCompatibilityOutput(
  values: readonly unknown[],
  options: ClaudeNormalizeOptions,
  observedAt: string,
  secrets: Readonly<{ values: readonly string[] }>
): ClaudeNormalizedOutput {
  let resultSeen = false;
  let resultText: string | undefined;
  let actualModel: string | undefined;
  let nativeSessionId: string | undefined;
  let structuredValue: unknown;

  for (const value of values) {
    const frame = record(value, "provider event");
    const type = own(frame, "type");
    if (typeof type !== "string") return failure("protocol_incompatible", "provider event type is invalid");
    // Unknown non-terminal frames are private CLI telemetry or lifecycle
    // notifications. Do not retain, emit, or use them as result evidence.
    if (type !== "result") continue;
    if (resultSeen) return failure("protocol_incompatible", "provider emitted multiple terminal results");
    resultSeen = true;

    const subtype = own(frame, "subtype");
    const isError = own(frame, "is_error");
    if (typeof subtype !== "string" || typeof isError !== "boolean") {
      return failure("protocol_incompatible", "provider result shape is invalid");
    }
    if (subtype !== "success" || isError) return failure("provider_failure", "Claude execution failed");

    nativeSessionId = assertIdentityHasNoSecret(
      optionalString(frame, "session_id", MAX_IDENTITY_LENGTH, "session identity"),
      secrets,
      "session identity"
    );
    actualModel = assertIdentityHasNoSecret(terminalModelIdentity(frame), secrets, "model identity");
    const publicResult = own(frame, "result");
    if (typeof publicResult !== "string") {
      return failure("protocol_incompatible", "provider result text is invalid");
    }
    resultText = redactKnownSecrets(publicResult, secrets);
    structuredValue = own(frame, "structured_output");
  }

  if (!resultSeen) return failure("protocol_incompatible", "provider stream has no terminal result");
  let structured: unknown;
  if (options.operationId === "claude.structured_request") {
    if (options.structuredSchema === undefined || structuredValue === undefined) {
      return failure("structured_output_invalid", "promised structured output is missing");
    }
    structured = redactKnownSecrets(validatedStructured(structuredValue, options.structuredSchema), secrets);
  } else if (options.structuredSchema !== undefined && structuredValue !== undefined) {
    structured = redactKnownSecrets(validatedStructured(structuredValue, options.structuredSchema), secrets);
  }

  return Object.freeze({
    text: resultText,
    ...(structured === undefined ? {} : { structured }),
    ...(actualModel === undefined ? {} : { actualModel }),
    ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
    events: Object.freeze([event("completed", observedAt, { state: "succeeded" })])
  });
}

/**
 * Converts Claude stream-json into a new public object. Raw frames and unknown
 * provider fields are deliberately not retained anywhere in the result.
 */
export function normalizeClaudeOutput(input: string, options: ClaudeNormalizeOptions): ClaudeNormalizedOutput {
  if (!options || !new Set([
    "claude.request",
    "claude.stream",
    "claude.structured_request",
    "claude.exact_model",
    "claude.resume_session",
    "claude.continue_session",
    "claude.capture_session",
    "claude.fork_session",
    "claude.workspace"
  ]).has(options.operationId)) {
    return failure("capability_unavailable", "Claude normalization operation is not supported");
  }
  const observedAt = canonicalObservedAt(options.observedAt);
  const secrets = knownSecrets(options.knownSecrets ?? []);
  const values = parseValues(input, {
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
    ...(options.maxValues === undefined ? {} : { maxValues: options.maxValues })
  });
  if (options.compatibility === true) {
    return normalizeClaudeCompatibilityOutput(values, options, observedAt, secrets);
  }
  const events: DriverEvent[] = [];
  const textParts: string[] = [];
  let actualModel: string | undefined;
  let nativeSessionId: string | undefined;
  let resultText: string | undefined;
  let structuredValue: unknown;
  let resultSeen = false;
  let systemSeen = false;
  const pendingTools = new Map<string, string>();

  for (const value of values) {
    if (resultSeen) return failure("protocol_incompatible", "provider emitted data after its terminal result");
    const frame = record(value, "provider event");
    const type = own(frame, "type");
    if (typeof type !== "string") return failure("protocol_incompatible", "provider event type is invalid");

    if (type === "system") {
      if (systemSeen || own(frame, "subtype") !== "init") {
        return failure("protocol_incompatible", "provider system event is unsupported");
      }
      systemSeen = true;
      nativeSessionId = captureIdentity(
        nativeSessionId,
        assertIdentityHasNoSecret(
          optionalString(frame, "session_id", MAX_IDENTITY_LENGTH, "session identity"), secrets, "session identity"
        ),
        "session identity"
      );
      actualModel = captureIdentity(
        actualModel,
        assertIdentityHasNoSecret(optionalString(frame, "model", MAX_MODEL_LENGTH, "model identity"), secrets, "model identity"),
        "model identity"
      );
      events.push(event("status", observedAt, { status: "initialized" }));
      continue;
    }

    if (type === "assistant") {
      nativeSessionId = captureIdentity(
        nativeSessionId,
        assertIdentityHasNoSecret(
          optionalString(frame, "session_id", MAX_IDENTITY_LENGTH, "session identity"), secrets, "session identity"
        ),
        "session identity"
      );
      const message = record(own(frame, "message"), "assistant message");
      actualModel = captureIdentity(
        actualModel,
        assertIdentityHasNoSecret(optionalString(message, "model", MAX_MODEL_LENGTH, "model identity"), secrets, "model identity"),
        "model identity"
      );
      const content = own(message, "content");
      if (!Array.isArray(content)) return failure("protocol_incompatible", "assistant content is invalid");
      for (const item of content) {
        const block = record(item, "assistant content block");
        const blockType = own(block, "type");
        if (blockType === "thinking" || blockType === "thought" || blockType === "redacted_thinking") continue;
        if (blockType === "text") {
          const text = own(block, "text");
          if (typeof text !== "string") return failure("protocol_incompatible", "assistant text block is invalid");
          const redacted = redactKnownSecrets(text, secrets);
          textParts.push(redacted);
          events.push(event("message_delta", observedAt, { text: redacted }));
          continue;
        }
        if (blockType === "tool_use") {
          const toolName = assertIdentityHasNoSecret(
            optionalString(block, "name", MAX_TOOL_NAME_LENGTH, "tool name"), secrets, "tool name"
          );
          const toolUseId = optionalString(block, "id", MAX_IDENTITY_LENGTH, "tool-use identity");
          if (!toolName) return failure("protocol_incompatible", "tool event has no name");
          if (!toolUseId || pendingTools.has(toolUseId)) {
            return failure("protocol_incompatible", "tool event has an invalid identity");
          }
          pendingTools.set(toolUseId, toolName);
          events.push(event("tool", observedAt, { toolName, phase: "requested", status: "observed" }));
          continue;
        }
        return failure("protocol_incompatible", "assistant content type is unsupported");
      }
      continue;
    }

    if (type === "user") {
      nativeSessionId = captureIdentity(
        nativeSessionId,
        assertIdentityHasNoSecret(
          optionalString(frame, "session_id", MAX_IDENTITY_LENGTH, "session identity"), secrets, "session identity"
        ),
        "session identity"
      );
      const message = record(own(frame, "message"), "user message");
      if (own(message, "role") !== "user") {
        return failure("protocol_incompatible", "provider user event role is unsupported");
      }
      const content = own(message, "content");
      if (!Array.isArray(content) || content.length === 0) {
        return failure("protocol_incompatible", "provider user event content is invalid");
      }
      for (const item of content) {
        const block = record(item, "user content block");
        if (own(block, "type") !== "tool_result") {
          return failure("protocol_incompatible", "provider user content type is unsupported");
        }
        const toolUseId = optionalString(block, "tool_use_id", MAX_IDENTITY_LENGTH, "tool-result identity");
        const toolName = toolUseId === undefined ? undefined : pendingTools.get(toolUseId);
        const isError = own(block, "is_error");
        if (!toolUseId || !toolName || (isError !== undefined && typeof isError !== "boolean")) {
          return failure("protocol_incompatible", "provider tool result is not bound to a known tool request");
        }
        pendingTools.delete(toolUseId);
        events.push(event("tool", observedAt, {
          toolName,
          phase: "completed",
          status: isError === true ? "failed" : "observed"
        }));
      }
      continue;
    }

    if (type === "result") {
      resultSeen = true;
      const subtype = own(frame, "subtype");
      const isError = own(frame, "is_error");
      if (typeof subtype !== "string" || typeof isError !== "boolean") {
        return failure("protocol_incompatible", "provider result shape is invalid");
      }
      if (subtype !== "success" || isError) return failure("provider_failure", "Claude execution failed");
      if (pendingTools.size > 0) {
        return failure("protocol_incompatible", "provider reported success with incomplete tool activity");
      }
      nativeSessionId = captureIdentity(
        nativeSessionId,
        assertIdentityHasNoSecret(
          optionalString(frame, "session_id", MAX_IDENTITY_LENGTH, "session identity"), secrets, "session identity"
        ),
        "session identity"
      );
      actualModel = captureIdentity(
        actualModel,
        assertIdentityHasNoSecret(optionalString(frame, "model", MAX_MODEL_LENGTH, "model identity"), secrets, "model identity"),
        "model identity"
      );
      const publicResult = own(frame, "result");
      if (publicResult !== undefined && typeof publicResult !== "string") {
        return failure("protocol_incompatible", "provider result text is invalid");
      }
      if (typeof publicResult === "string") resultText = redactKnownSecrets(publicResult, secrets);
      structuredValue = own(frame, "structured_output");
      events.push(event("completed", observedAt, { state: "succeeded" }));
      continue;
    }

    return failure("protocol_incompatible", "provider event type is unsupported");
  }

  if (!resultSeen) return failure("protocol_incompatible", "provider stream has no terminal result");
  let structured: unknown;
  if (options.operationId === "claude.structured_request") {
    if (options.structuredSchema === undefined || structuredValue === undefined) {
      return failure("structured_output_invalid", "promised structured output is missing");
    }
    structured = redactKnownSecrets(validatedStructured(structuredValue, options.structuredSchema), secrets);
  } else if (options.structuredSchema !== undefined && structuredValue !== undefined) {
    structured = redactKnownSecrets(validatedStructured(structuredValue, options.structuredSchema), secrets);
  }

  const text = resultText ?? (textParts.length > 0 ? textParts.join("") : undefined);
  return Object.freeze({
    ...(text === undefined ? {} : { text }),
    ...(structured === undefined ? {} : { structured }),
    ...(actualModel === undefined ? {} : { actualModel }),
    ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
    events: Object.freeze(events)
  });
}

/** Auth discovery exposes one readiness fact and never returns account data. */
