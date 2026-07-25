import { fingerprint } from "../../../discovery/fingerprint.js";
import { knownSecrets, redactKnownSecrets } from "../../../security/redact.js";
import type { ProviderModel } from "../../../types.js";
import type { DriverEvent } from "../types.js";

export type AgyDriverErrorCode =
  | "capability_gated"
  | "capability_unavailable"
  | "capability_drift"
  | "policy_denied"
  | "host_privilege_acknowledgement_required"
  | "persistence_required"
  | "provider_persistence_unavailable"
  | "model_binding_unverifiable"
  | "session_continuation_unavailable"
  | "protocol_incompatible"
  | "timeout"
  | "cancelled"
  | "output_overflow"
  | "provider_failure";

export class AgyDriverError extends Error {
  constructor(
    readonly code: AgyDriverErrorCode,
    message: string = code,
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(`${code}: ${message}`);
    this.name = "AgyDriverError";
  }
}

export interface AgyNormalizeOptions {
  maxBytes?: number;
  observedAt?: string;
  knownSecrets?: readonly string[];
}

export interface AgyNormalizedOutput {
  text: string;
  events: readonly DriverEvent[];
}

const MODEL_GRAMMAR = Object.freeze({
  version: 1,
  row: "<complete model selector>",
  selector: "printable ASCII without control characters",
  duplicates: "rejected"
});
const OUTPUT_GRAMMAR = Object.freeze({
  version: 1,
  format: "bounded UTF-8 public text",
  empty: "rejected",
  controls: "tab/newline/carriage-return only",
  providerEnvelopes: "not interpreted",
  actualModel: "not inferred",
  nativeSessionId: "not inferred"
});
const SESSION_ID_GRAMMAR = Object.freeze({
  version: 1,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$"
});

export const AGY_MODEL_PARSER_HASH = fingerprint(MODEL_GRAMMAR);
export const AGY_OUTPUT_PARSER_HASH = fingerprint(OUTPUT_GRAMMAR);
export const AGY_SESSION_ID_VALIDATOR_HASH = fingerprint(SESSION_ID_GRAMMAR);

const MODEL_SELECTOR = /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,255}$/u;
const NATIVE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

function fail(code: AgyDriverErrorCode, message: string): never {
  throw new AgyDriverError(code, message);
}

function canonicalObservedAt(value: string | undefined): string {
  const selected = value ?? new Date().toISOString();
  const epoch = Date.parse(selected);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== selected) {
    return fail("protocol_incompatible", "observedAt is invalid");
  }
  return selected;
}

function outputLimit(value: number | undefined): number {
  const selected = value ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(selected) || selected < 1 || selected > 64 * 1024 * 1024) {
    return fail("protocol_incompatible", "output byte cap is invalid");
  }
  return selected;
}

function freeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) freeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}

export function parseAgyModelCatalog(input: string): ProviderModel[] {
  if (typeof input !== "string" || Buffer.byteLength(input, "utf8") > 256 * 1024 || input.includes("\u0000")) {
    return fail("protocol_incompatible", "Antigravity model catalog is invalid");
  }
  const normalized = input.replace(/\r\n/gu, "\n");
  const lines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  if (lines.length < 1 || lines.some(line => line.length === 0)) {
    return fail("protocol_incompatible", "Antigravity model catalog does not match the accepted grammar");
  }
  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  for (const selector of lines) {
    if (selector === "Available models:" || selector.startsWith("- ") ||
        !MODEL_SELECTOR.test(selector) || seen.has(selector)) {
      return fail("protocol_incompatible", "Antigravity model selector is invalid or duplicated");
    }
    seen.add(selector);
    models.push(Object.freeze({ provider: "agy", id: selector, displayName: selector }));
  }
  return Object.freeze(models) as ProviderModel[];
}

export function computeAgyModelCatalogHash(input: string): string {
  const models = parseAgyModelCatalog(input).map(model => model.id);
  return fingerprint({ parserHash: AGY_MODEL_PARSER_HASH, rawText: input, models });
}

export function computeAgyModelCatalogProbeHash(input: string): string {
  parseAgyModelCatalog(input);
  return fingerprint({ stdout: input, stderr: "", exitCode: 0 });
}

export function validateAgyConversationId(value: unknown): string {
  if (typeof value !== "string" || !NATIVE_CONVERSATION_ID.test(value)) {
    return fail("session_continuation_unavailable", "Antigravity native conversation id is invalid");
  }
  return value;
}

export function validateAgyModelLabel(value: unknown, models: readonly ProviderModel[]): string {
  if (typeof value !== "string" || !MODEL_SELECTOR.test(value) || !models.some(model => model.id === value)) {
    return fail("model_binding_unverifiable", "Antigravity model label is absent from the exact accepted catalog");
  }
  return value;
}

export function normalizeAgyOutput(input: string, options: AgyNormalizeOptions = {}): AgyNormalizedOutput {
  if (typeof input !== "string") return fail("protocol_incompatible", "Antigravity output must be text");
  const maxBytes = outputLimit(options.maxBytes);
  if (Buffer.byteLength(input, "utf8") > maxBytes) return fail("output_overflow", "Antigravity output exceeded its byte cap");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(input)) {
    return fail("protocol_incompatible", "Antigravity output contains unsupported control characters");
  }
  const text = redactKnownSecrets(input.replace(/\r\n/gu, "\n").trimEnd(), knownSecrets(options.knownSecrets ?? []));
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return fail("output_overflow", "redacted Antigravity output exceeded its byte cap");
  }
  if (!text.trim()) return fail("protocol_incompatible", "Antigravity output is empty");
  const timestamp = canonicalObservedAt(options.observedAt);
  return freeze({
    text,
    events: [
      { kind: "message_delta" as const, observedAt: timestamp, payload: { text } },
      { kind: "completed" as const, observedAt: timestamp, payload: { state: "succeeded" } }
    ]
  });
}
