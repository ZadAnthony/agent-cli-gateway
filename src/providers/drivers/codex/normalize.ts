import Ajv from "ajv";

import { ProtocolError } from "../../../protocol/framing.js";
import { assertJsonValue, parseConcatenatedJsonValues, type JsonValueParseOptions } from "../../../protocol/jsonValues.js";
import { knownSecrets, redactKnownSecrets } from "../../../security/redact.js";
import type { DriverEvent } from "../types.js";
import { CODEX_APP_SERVER_METHODS, CODEX_PUBLIC_NOTIFICATIONS } from "./descriptor.js";

export type CodexDriverErrorCode =
  | "capability_gated"
  | "capability_unavailable"
  | "capability_drift"
  | "authentication_required"
  | "model_unavailable"
  | "policy_denied"
  | "host_privilege_acknowledgement_required"
  | "persistence_required"
  | "provider_persistence_unavailable"
  | "model_binding_unverifiable"
  | "session_continuation_unavailable"
  | "protocol_method_gated"
  | "protocol_incompatible"
  | "structured_output_invalid"
  | "timeout"
  | "cancelled"
  | "output_overflow"
  | "provider_failure";

export class CodexDriverError extends Error {
  constructor(
    readonly code: CodexDriverErrorCode,
    message: string = code,
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(`${code}: ${message}`);
    this.name = "CodexDriverError";
  }
}

export interface CodexNormalizeOptions extends JsonValueParseOptions {
  operationId: string;
  structuredSchema?: unknown;
  observedAt?: string;
  knownSecrets?: readonly string[];
}

export interface CodexNormalizedOutput {
  text?: string;
  structured?: unknown;
  actualModel?: string;
  nativeSessionId?: string;
  events: readonly DriverEvent[];
}

type PlainRecord = Record<string, unknown>;

export const CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS = Object.freeze({
  "account/read": Object.freeze([
    "account", "requiresOpenaiAuth", "account.type", "account.email", "account.planType", "account.credentialSource"
  ] as const),
  "model/list": Object.freeze([
    "data", "nextCursor", "data[].additionalSpeedTiers", "data[].availabilityNux",
    "data[].defaultReasoningEffort", "data[].defaultServiceTier", "data[].description",
    "data[].displayName", "data[].hidden", "data[].id", "data[].inputModalities",
    "data[].isDefault", "data[].model", "data[].serviceTiers", "data[].supportedReasoningEfforts",
    "data[].supportsPersonality", "data[].upgrade", "data[].upgradeInfo"
  ] as const),
  "thread/start": Object.freeze([
    "approvalPolicy", "approvalsReviewer", "cwd", "instructionSources", "model", "modelProvider",
    "reasoningEffort", "sandbox", "serviceTier", "thread"
  ] as const),
  "thread/resume": Object.freeze([
    "approvalPolicy", "approvalsReviewer", "cwd", "instructionSources", "model", "modelProvider",
    "reasoningEffort", "sandbox", "serviceTier", "thread"
  ] as const),
  "thread/fork": Object.freeze([
    "approvalPolicy", "approvalsReviewer", "cwd", "instructionSources", "model", "modelProvider",
    "reasoningEffort", "sandbox", "serviceTier", "thread"
  ] as const),
  thread: Object.freeze([
    "agentNickname", "agentRole", "cliVersion", "createdAt", "cwd", "ephemeral", "forkedFromId",
    "gitInfo", "id", "modelProvider", "name", "parentThreadId", "path", "preview", "recencyAt",
    "sessionId", "source", "status", "threadSource", "turns", "updatedAt"
  ] as const),
  "turn/start": Object.freeze(["turn"] as const),
  turn: Object.freeze(["completedAt", "durationMs", "error", "id", "items", "itemsView", "startedAt", "status"] as const),
  "turn/interrupt": Object.freeze([] as const)
});

export const CODEX_APP_SERVER_NOTIFICATION_PROTOCOL_FIELDS = Object.freeze({
  "thread/started": Object.freeze(["thread"] as const),
  "turn/started": Object.freeze(["threadId", "turn"] as const),
  "turn/completed": Object.freeze(["threadId", "turn"] as const),
  "item/agentMessage/delta": Object.freeze(["delta", "itemId", "threadId", "turnId"] as const),
  error: Object.freeze(["error", "error.message", "threadId", "turnId", "willRetry"] as const)
});

// Compatibility-only observation for Codex 0.144.x. Keep this separate from
// the frozen exact app-server contract above so current CLI drift cannot
// silently promote the accepted strict baseline.
const CODEX_COMPAT_THREAD_RESULT_FIELDS = Object.freeze([
  ...CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["thread/resume"],
  "activePermissionProfile",
  "initialTurnsPage",
  "multiAgentMode",
  "runtimeWorkspaceRoots"
] as const);
const CODEX_COMPAT_THREAD_FIELDS = Object.freeze([
  ...CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS.thread,
  "extra",
  "historyMode"
] as const);

function topLevelProtocolFields(fields: readonly string[]): string[] {
  return fields.filter(field => !field.includes(".") && !field.includes("[]"));
}

function nestedProtocolFields(fields: readonly string[], prefix: string): string[] {
  return fields.filter(field => field.startsWith(prefix)).map(field => field.slice(prefix.length));
}

const EXEC_OPERATIONS = new Set([
  "codex.request", "codex.stream", "codex.structured_request", "codex.exact_model",
  "codex.resume_session", "codex.continue_session", "codex.capture_session",
  "codex.fork_session", "codex.sandbox", "codex.workspace", "codex.web_search",
  "codex.image_input", "codex.review"
]);
const PRIVATE_KEY = /(?:analysis|auth|credential|secret|token|thought|reasoning|private|raw|stdout|stderr|usage|cost|command|environment|api[-_]?key)/iu;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SCHEMA_FIELDS = new Set([
  "$schema", "type", "additionalProperties", "properties", "required", "items", "enum", "const",
  "minimum", "maximum", "minLength", "maxLength", "format", "description", "title", "minItems", "maxItems"
]);
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const AjvConstructor = Ajv as unknown as new (options: { allErrors: boolean; strict: boolean }) => {
  compile(schema: object): (input: unknown) => boolean;
};

function fail(code: CodexDriverErrorCode, message: string): never {
  throw new CodexDriverError(code, message);
}

function record(value: unknown, field: string, code: CodexDriverErrorCode = "protocol_incompatible"): PlainRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(code, `${field} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail(code, `${field} must be a plain object`);
  if (Reflect.ownKeys(value).some(key => typeof key !== "string")) return fail(code, `${field} contains a symbol field`);
  return value as PlainRecord;
}

function own(source: PlainRecord, key: string): unknown {
  if (!Object.hasOwn(source, key)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor || !("value" in descriptor)) return fail("protocol_incompatible", "provider output contains a non-data field");
  return descriptor.value;
}

function exactFields(source: PlainRecord, allowed: readonly string[], field: string): void {
  const unknown = Object.keys(source).filter(key => !allowed.includes(key));
  if (unknown.length > 0) fail("protocol_incompatible", `${field} contains unsupported fields`);
}

function safeString(value: unknown, field: string, maximum = 4_096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function safePossiblyEmptyString(value: unknown, field: string, maximum = 4_096): string {
  if (typeof value !== "string" || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function safeText(value: unknown, field: string, maximum: number, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0) || value.length > maximum ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function optionalString(source: PlainRecord, key: string, field: string, maximum = 4_096): string | undefined {
  const value = own(source, key);
  return value === undefined ? undefined : safeString(value, field, maximum);
}

function observedAt(value: string | undefined): string {
  const selected = value ?? new Date().toISOString();
  const epoch = Date.parse(selected);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== selected) {
    return fail("protocol_incompatible", "observedAt is invalid");
  }
  return selected;
}

function parseValues(input: string, options: JsonValueParseOptions = {}): unknown[] {
  try {
    const values = parseConcatenatedJsonValues(input, options);
    if (values.length === 0) return fail("protocol_incompatible", "provider output is empty");
    return values;
  } catch (error) {
    if (error instanceof CodexDriverError) throw error;
    if (error instanceof ProtocolError) throw new CodexDriverError(error.code, "provider output could not be parsed safely");
    return fail("protocol_incompatible", "provider output could not be parsed safely");
  }
}

function primitiveMatches(value: unknown, type: string): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  return type === "null" && value === null;
}

function assertSafeSchema(value: unknown, depth = 0): asserts value is PlainRecord {
  if (depth > 64) return fail("structured_output_invalid", "structured schema is too deeply nested");
  let schema: PlainRecord;
  try { schema = record(value, "structured schema", "structured_output_invalid"); }
  catch { return fail("structured_output_invalid", "structured schema is invalid"); }
  if (Object.keys(schema).some(key => !SCHEMA_FIELDS.has(key))) {
    return fail("structured_output_invalid", "structured schema contains an unsupported field");
  }
  const type = own(schema, "type");
  if (typeof type !== "string" || !SCHEMA_TYPES.has(type)) {
    return fail("structured_output_invalid", "structured schema requires one supported type");
  }
  if (type === "object") {
    if (own(schema, "additionalProperties") !== false) {
      return fail("structured_output_invalid", "structured object schema must be closed");
    }
    const properties = record(own(schema, "properties"), "structured properties", "structured_output_invalid");
    for (const [key, child] of Object.entries(properties)) {
      if (PRIVATE_KEY.test(key) || DANGEROUS_KEYS.has(key)) {
        return fail("structured_output_invalid", "structured schema contains a private field");
      }
      assertSafeSchema(child, depth + 1);
    }
    const required = own(schema, "required");
    if (required !== undefined && (!Array.isArray(required) || required.some(key => typeof key !== "string" || !Object.hasOwn(properties, key)))) {
      return fail("structured_output_invalid", "structured schema required fields are invalid");
    }
  } else if (type === "array") {
    assertSafeSchema(own(schema, "items"), depth + 1);
  }
  try { assertJsonValue(schema); }
  catch { return fail("structured_output_invalid", "structured schema is not JSON-safe"); }
}

function projectStructured(value: unknown, schema: PlainRecord): unknown {
  if (schema.type === "object") {
    const source = record(value, "structured output", "structured_output_invalid");
    const properties = schema.properties as PlainRecord;
    const output = Object.create(null) as PlainRecord;
    for (const [key, child] of Object.entries(properties)) {
      if (Object.hasOwn(source, key)) output[key] = projectStructured(own(source, key), child as PlainRecord);
    }
    return output;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return fail("structured_output_invalid", "structured output must be an array");
    return value.map(item => projectStructured(item, schema.items as PlainRecord));
  }
  if (!primitiveMatches(value, schema.type as string)) return fail("structured_output_invalid", "structured output type is invalid");
  return value;
}

function validatedStructured(value: unknown, schema: unknown): unknown {
  assertSafeSchema(schema);
  let validate: (value: unknown) => boolean;
  try { validate = new AjvConstructor({ allErrors: true, strict: false }).compile(schema); }
  catch { return fail("structured_output_invalid", "structured schema could not be compiled"); }
  if (!validate(value)) return fail("structured_output_invalid", "provider output did not match the promised schema");
  return projectStructured(value, schema);
}

function event(kind: DriverEvent["kind"], at: string, payload: PlainRecord): DriverEvent {
  return Object.freeze({ kind, observedAt: at, payload: Object.freeze(payload) });
}

function identity(current: string | undefined, candidate: string | undefined, field: string): string | undefined {
  if (candidate === undefined) return current;
  if (current !== undefined && current !== candidate) return fail("protocol_incompatible", `provider reported conflicting ${field}`);
  return candidate;
}

export function normalizeCodexExecOutput(input: string, options: CodexNormalizeOptions): CodexNormalizedOutput {
  if (!options || !EXEC_OPERATIONS.has(options.operationId)) {
    return fail("capability_unavailable", "Codex normalization operation is unavailable");
  }
  const at = observedAt(options.observedAt);
  const secrets = knownSecrets(options.knownSecrets ?? []);
  const values = parseValues(input, options);
  const events: DriverEvent[] = [];
  const text: string[] = [];
  let nativeSessionId: string | undefined;
  const agentMessages: string[] = [];
  let completed = false;

  for (const value of values) {
    if (completed) return fail("protocol_incompatible", "provider emitted data after terminal completion");
    const frame = record(value, "Codex event");
    const type = safeString(own(frame, "type"), "Codex event type", 128);
    if (type === "thread.started") {
      exactFields(frame, ["type", "thread_id"], "Codex thread.started event");
      nativeSessionId = identity(nativeSessionId, safeString(own(frame, "thread_id"), "thread identity", 512), "thread identity");
      events.push(event("status", at, { status: "thread_started" }));
      continue;
    }
    if (type === "turn.started") {
      exactFields(frame, ["type"], "Codex turn.started event");
      events.push(event("status", at, { status: "turn_started" }));
      continue;
    }
    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      exactFields(frame, ["type", "item"], `Codex ${type} event`);
      const item = record(own(frame, "item"), "Codex completed item");
      safeString(own(item, "id"), "Codex item identity", 512);
      const itemType = safeString(own(item, "type"), "Codex item type", 128);
      if (itemType === "agent_message") {
        exactFields(item, ["id", "type", "text"], "Codex agent message");
        if (type === "item.completed") {
          const publicText = redactKnownSecrets(safeString(own(item, "text"), "agent message", 10 * 1024 * 1024), secrets);
          text.push(publicText);
          agentMessages.push(publicText);
          events.push(event("message_delta", at, { text: publicText }));
        }
      } else if (["command_execution", "mcp_tool_call", "collab_tool_call", "web_search", "file_change"].includes(itemType)) {
        const fields: Record<string, readonly string[]> = {
          command_execution: ["id", "type", "command", "aggregated_output", "exit_code", "status"],
          mcp_tool_call: ["id", "type", "server", "tool", "arguments", "result", "error", "status"],
          collab_tool_call: [
            "id", "type", "tool", "sender_thread_id", "receiver_thread_ids", "prompt", "agents_states", "status"
          ],
          web_search: ["id", "type", "query", "action"],
          file_change: ["id", "type", "changes", "status"]
        };
        exactFields(item, fields[itemType]!, `Codex ${itemType} item`);
        const status = optionalString(item, "status", "tool status", 64) ?? "completed";
        events.push(event("tool", at, {
          toolName: itemType,
          phase: type === "item.started" ? "started" : type === "item.updated" ? "updated" : "completed",
          status
        }));
      } else if (itemType === "reasoning" || itemType === "todo_list") {
        exactFields(
          item,
          itemType === "reasoning" ? ["id", "type", "text"] : ["id", "type", "items"],
          `Codex ${itemType} item`
        );
        events.push(event("status", at, { status: `${itemType}_${type.slice(5)}` }));
      } else if (itemType === "error") {
        exactFields(item, ["id", "type", "message"], "Codex error item");
        return fail("provider_failure", "Codex execution item failed");
      } else {
        return fail("protocol_incompatible", "Codex item type is unsupported");
      }
      continue;
    }
    if (type === "turn.completed") {
      exactFields(frame, ["type", "usage"], "Codex turn.completed event");
      const usage = record(own(frame, "usage"), "Codex turn usage");
      exactFields(usage, ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"], "Codex turn usage");
      for (const field of ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"] as const) {
        const value = own(usage, field);
        if (!Number.isSafeInteger(value) || (value as number) < 0) return fail("protocol_incompatible", "Codex turn usage is invalid");
      }
      completed = true;
      events.push(event("completed", at, { state: "succeeded" }));
      continue;
    }
    if (type === "turn.failed" || type === "error") return fail("provider_failure", "Codex execution failed");
    return fail("protocol_incompatible", "Codex event type is unsupported");
  }
  if (!completed) return fail("protocol_incompatible", "Codex stream has no terminal completion");
  let structured: unknown;
  if (options.operationId === "codex.structured_request") {
    if (options.structuredSchema === undefined || agentMessages.length !== 1) {
      return fail("structured_output_invalid", "promised structured output is missing");
    }
    let structuredValue: unknown;
    try { structuredValue = JSON.parse(agentMessages[0]!); }
    catch { return fail("structured_output_invalid", "promised structured output is not valid JSON"); }
    structured = redactKnownSecrets(validatedStructured(structuredValue, options.structuredSchema), secrets);
  }
  return Object.freeze({
    ...(text.length === 0 ? {} : { text: text.join("") }),
    ...(structured === undefined ? {} : { structured }),
    ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
    events: Object.freeze(events)
  });
}

export function normalizeCodexReviewOutput(input: string, options: CodexNormalizeOptions): CodexNormalizedOutput {
  if (options?.operationId !== "codex.review") return fail("capability_unavailable", "Codex review normalization is unavailable");
  return normalizeCodexExecOutput(input, { ...options, operationId: "codex.review" });
}

function model(value: unknown): Readonly<Record<string, unknown>> {
  const source = record(value, "Codex model");
  exactFields(source, nestedProtocolFields(CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["model/list"], "data[]."), "Codex model");
  for (const field of ["defaultReasoningEffort", "description", "displayName", "id", "model"] as const) {
    safeString(own(source, field), `model ${field}`, 1_024);
  }
  if (typeof own(source, "hidden") !== "boolean" || !Array.isArray(own(source, "supportedReasoningEfforts"))) {
    return fail("protocol_incompatible", "model generated fields are invalid");
  }
  const isDefault = own(source, "isDefault");
  if (typeof isDefault !== "boolean") return fail("protocol_incompatible", "model default flag is invalid");
  return Object.freeze({
    provider: "codex",
    id: safeString(own(source, "id"), "model id", 256),
    displayName: safeString(own(source, "displayName"), "model name", 512),
    isDefault: isDefault === true
  });
}

export function normalizeCodexAppServerResult(method: string, value: unknown): Readonly<Record<string, unknown>> {
  if (!(CODEX_APP_SERVER_METHODS as readonly string[]).includes(method)) {
    return fail("protocol_method_gated", "app-server method is not in the exact allowlist");
  }
  const source = record(value, "Codex app-server result");
  if (method === "account/read") {
    exactFields(source, topLevelProtocolFields(CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["account/read"]), "account/read result");
    if (typeof own(source, "requiresOpenaiAuth") !== "boolean") return fail("protocol_incompatible", "account auth requirement is invalid");
    const account = own(source, "account");
    if (account === null) return Object.freeze({ authentication: "missing" });
    const accountRecord = record(account, "Codex account");
    const mode = safeString(own(accountRecord, "type"), "account mode", 128);
    const accountFields = nestedProtocolFields(CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["account/read"], "account.");
    if (mode === "apiKey") exactFields(accountRecord, accountFields.filter(field => field === "type"), "Codex API-key account");
    else if (mode === "chatgpt") {
      exactFields(accountRecord, accountFields.filter(field => ["email", "planType", "type"].includes(field)), "Codex ChatGPT account");
      if (own(accountRecord, "email") !== null) safeString(own(accountRecord, "email"), "account email", 1_024);
      safeString(own(accountRecord, "planType"), "account plan", 128);
    } else if (mode === "amazonBedrock") {
      exactFields(accountRecord, accountFields.filter(field => ["credentialSource", "type"].includes(field)), "Codex Bedrock account");
    } else return fail("protocol_incompatible", "account mode is unsupported");
    return Object.freeze({ authentication: "ready", accountMode: mode });
  }
  if (method === "model/list") {
    exactFields(source, topLevelProtocolFields(CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["model/list"]), "model/list result");
    const data = own(source, "data");
    const nextCursor = own(source, "nextCursor");
    if (!Array.isArray(data) || (nextCursor !== undefined && nextCursor !== null && typeof nextCursor !== "string")) {
      return fail("protocol_incompatible", "model/list pagination is invalid");
    }
    const models = data.map(model);
    if (new Set(models.map(item => item.id)).size !== models.length) {
      return fail("protocol_incompatible", "model/list contains duplicate ids");
    }
    return Object.freeze({ models: Object.freeze(models), nextCursor: nextCursor ?? null });
  }
  if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
    exactFields(source, CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS[
      method as "thread/start" | "thread/resume" | "thread/fork"
    ], `${method} result`);
    for (const field of ["approvalPolicy", "approvalsReviewer", "cwd", "model", "modelProvider", "sandbox", "thread"] as const) {
      if (own(source, field) === undefined) return fail("protocol_incompatible", `${method} result is missing ${field}`);
    }
    const thread = record(own(source, "thread"), "Codex thread");
    validateThread(thread);
    return Object.freeze({
      nativeSessionId: safeString(own(thread, "id"), "thread identity", 512),
      actualModel: safeString(own(source, "model"), "thread model", 256)
    });
  }
  if (method === "turn/start") {
    exactFields(source, CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["turn/start"], "turn/start result");
    const turn = record(own(source, "turn"), "Codex turn");
    validateTurn(turn);
    return Object.freeze({
      turnId: safeString(own(turn, "id"), "turn identity", 512),
      status: optionalString(turn, "status", "turn status", 128) ?? "started"
    });
  }
  exactFields(source, CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["turn/interrupt"], "turn/interrupt result");
  return Object.freeze({ interrupted: true });
}

export function normalizeCodexCompatibilityThreadResume(
  value: unknown
): Readonly<{ nativeSessionId: string; actualModel: string }> {
  const source = record(value, "compatibility thread/resume result");
  exactFields(source, CODEX_COMPAT_THREAD_RESULT_FIELDS, "compatibility thread/resume result");
  for (const field of ["cwd", "model", "thread"] as const) {
    if (own(source, field) === undefined) {
      return fail("protocol_incompatible", `compatibility thread/resume result is missing ${field}`);
    }
  }
  const thread = record(own(source, "thread"), "compatibility Codex thread");
  validateCompatibilityThread(thread);
  return Object.freeze({
    nativeSessionId: safeString(own(thread, "id"), "thread identity", 512),
    actualModel: safeString(own(source, "model"), "thread model", 256)
  });
}

export function verifyCodexThreadBinding(
  method: "thread/start" | "thread/resume" | "thread/fork",
  value: unknown,
  expected: { readonly cwd: string; readonly ephemeral: boolean }
): void {
  const source = record(value, `${method} result`);
  const thread = record(own(source, "thread"), "Codex thread");
  const sandbox = record(own(source, "sandbox"), `${method} sandbox`);
  validateThread(thread);
  if (safeString(own(source, "cwd"), `${method} cwd`, 16_384) !== expected.cwd ||
      safeString(own(thread, "cwd"), "thread cwd", 16_384) !== expected.cwd ||
      own(thread, "ephemeral") !== expected.ephemeral ||
      own(source, "approvalPolicy") !== "never" ||
      own(sandbox, "type") !== "readOnly") {
    return fail("capability_drift", `${method} result disagrees with the bound cwd, persistence, approval, or sandbox policy`);
  }
}

/**
 * Verify an exec-created thread resumed by a separate read-only app-server.
 * The response sandbox describes the control process, not the original exec,
 * so execution sandbox proof remains the explicit `codex exec --sandbox` argv.
 */
export function verifyCodexExecThreadIdentity(
  value: unknown,
  expected: { readonly cwd: string; readonly ephemeral: boolean }
): void {
  const source = record(value, "thread/resume result");
  const thread = record(own(source, "thread"), "Codex thread");
  exactFields(source, CODEX_COMPAT_THREAD_RESULT_FIELDS, "compatibility thread/resume result");
  validateCompatibilityThread(thread);
  if (safeString(own(source, "cwd"), "thread/resume cwd", 16_384) !== expected.cwd ||
      safeString(own(thread, "cwd"), "thread cwd", 16_384) !== expected.cwd ||
      own(thread, "ephemeral") !== expected.ephemeral) {
    return fail("capability_drift", "thread/resume result disagrees with the exec thread cwd or persistence binding");
  }
}

function validateCompatibilityThread(thread: PlainRecord): void {
  exactFields(thread, CODEX_COMPAT_THREAD_FIELDS, "compatibility Codex thread");
  for (const field of ["cliVersion", "cwd", "id", "modelProvider", "sessionId"] as const) {
    safeString(own(thread, field), `thread ${field}`, 16_384);
  }
  safeText(own(thread, "preview"), "thread preview", 1024 * 1024, true);
  for (const field of ["createdAt", "updatedAt"] as const) {
    if (!Number.isSafeInteger(own(thread, field))) return fail("protocol_incompatible", `thread ${field} is invalid`);
  }
  if (typeof own(thread, "ephemeral") !== "boolean" || !Array.isArray(own(thread, "turns"))) {
    return fail("protocol_incompatible", "thread generated fields are invalid");
  }
  record(own(thread, "status"), "thread status");
}

function validateThread(thread: PlainRecord): void {
  exactFields(thread, CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS.thread, "Codex thread");
  for (const field of ["cliVersion", "cwd", "id", "modelProvider", "sessionId"] as const) {
    safeString(own(thread, field), `thread ${field}`, 16_384);
  }
  safePossiblyEmptyString(own(thread, "preview"), "thread preview", 16_384);
  for (const field of ["createdAt", "updatedAt"] as const) {
    if (!Number.isSafeInteger(own(thread, field))) return fail("protocol_incompatible", `thread ${field} is invalid`);
  }
  if (typeof own(thread, "ephemeral") !== "boolean" || !Array.isArray(own(thread, "turns"))) {
    return fail("protocol_incompatible", "thread generated fields are invalid");
  }
  record(own(thread, "status"), "thread status");
}

function validateTurn(turn: PlainRecord): void {
  exactFields(turn, CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS.turn, "Codex turn");
  safeString(own(turn, "id"), "turn identity", 512);
  if (!Array.isArray(own(turn, "items")) || !["completed", "interrupted", "failed", "inProgress"].includes(own(turn, "status") as string)) {
    return fail("protocol_incompatible", "turn generated fields are invalid");
  }
}

export function normalizeCodexAppServerNotification(
  method: string,
  params: unknown,
  at = new Date().toISOString(),
  secretsInput: readonly string[] = []
): DriverEvent {
  if (!(CODEX_PUBLIC_NOTIFICATIONS as readonly string[]).includes(method)) {
    return fail("protocol_incompatible", "app-server notification is outside the accepted public schema");
  }
  const source = record(params, "Codex app-server notification");
  const timestamp = observedAt(at);
  const secrets = knownSecrets(secretsInput);
  if (method === "thread/started") {
    exactFields(source, CODEX_APP_SERVER_NOTIFICATION_PROTOCOL_FIELDS["thread/started"], "thread/started notification");
    const thread = record(own(source, "thread"), "notification thread");
    validateThread(thread);
    return event("status", timestamp, { status: "thread_started", nativeSessionId: safeString(own(thread, "id"), "thread identity", 512) });
  }
  if (method === "turn/started" || method === "turn/completed") {
    exactFields(source, CODEX_APP_SERVER_NOTIFICATION_PROTOCOL_FIELDS[method], `${method} notification`);
    safeString(own(source, "threadId"), "notification thread identity", 512);
    const turn = record(own(source, "turn"), "notification turn");
    validateTurn(turn);
    return event(method === "turn/completed" ? "completed" : "status", timestamp, {
      status: safeString(own(turn, "status"), "turn status", 128),
      turnId: safeString(own(turn, "id"), "turn identity", 512)
    });
  }
  if (method === "item/agentMessage/delta") {
    exactFields(source, CODEX_APP_SERVER_NOTIFICATION_PROTOCOL_FIELDS["item/agentMessage/delta"], "agent message delta notification");
    for (const field of ["itemId", "threadId", "turnId"] as const) safeString(own(source, field), `notification ${field}`, 512);
    return event("message_delta", timestamp, {
      text: redactKnownSecrets(safeString(own(source, "delta"), "message delta", 1024 * 1024), secrets)
    });
  }
  exactFields(source, topLevelProtocolFields(CODEX_APP_SERVER_NOTIFICATION_PROTOCOL_FIELDS.error), "error notification");
  safeString(own(source, "threadId"), "error thread identity", 512);
  safeString(own(source, "turnId"), "error turn identity", 512);
  if (typeof own(source, "willRetry") !== "boolean") return fail("protocol_incompatible", "error retry flag is invalid");
  const errorValue = record(own(source, "error"), "Codex notification error");
  exactFields(errorValue, nestedProtocolFields(CODEX_APP_SERVER_NOTIFICATION_PROTOCOL_FIELDS.error, "error."), "Codex notification error");
  safeString(own(errorValue, "message"), "Codex notification error message", 16_384);
  return event("error", timestamp, { code: "provider_failure", message: "Codex app-server reported an error" });
}
