import { knownSecrets, redactKnownSecrets } from "../security/redact.js";
import {
  EventError,
  type AppendJobEventInput,
  type PublicJobEvent,
  type PublicJobEventKind
} from "./types.js";

const TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;
const SAFE_IDENTITY = /^[^\u0000-\u001f\u007f]{1,512}$/u;
const MAX_TEXT_INPUT_CODE_UNITS = 256 * 1024;
const MAX_RAW_TEXT_BYTES = 256 * 1024;
const MAX_BATCH_INPUTS = 10_000;
const KINDS = new Set<PublicJobEventKind>([
  "status", "message_delta", "tool", "artifact", "warning", "error", "completed"
]);
const PAYLOAD_FIELDS: Record<PublicJobEventKind, readonly string[]> = {
  status: ["status", "message"],
  message_delta: ["text"],
  tool: ["toolName", "phase", "status"],
  artifact: ["manifestId", "mimeType", "size", "sha256", "retentionClass"],
  warning: ["code", "message"],
  error: ["code", "message", "retryable"],
  completed: ["state", "code", "reason", "terminationConfirmed"]
};
const REQUIRED_PAYLOAD_FIELD: Record<PublicJobEventKind, string> = {
  status: "status",
  message_delta: "text",
  tool: "toolName",
  artifact: "manifestId",
  warning: "code",
  error: "code",
  completed: "state"
};

export interface NormalizeEventOptions {
  knownSecrets?: readonly string[];
  maxTextDeltaBytes?: number;
  maxPayloadBytes?: number;
}

function plainRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new EventError("invalid_event", `${field} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new EventError("invalid_event", `${field} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

function canonicalIso(value: unknown, field: string): string {
  if (typeof value !== "string") throw new EventError("invalid_event", `invalid ${field}`);
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) {
    throw new EventError("invalid_event", `invalid ${field}`);
  }
  return value;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (value.length > MAX_TEXT_INPUT_CODE_UNITS) throw new EventError("event_payload_too_large");
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && end < encoded.byteLength && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return encoded.subarray(0, end).toString("utf8");
}

function assertRawTextSize(value: string): number {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > MAX_RAW_TEXT_BYTES) throw new EventError("event_payload_too_large");
  return bytes;
}

function splitUtf8(value: string, maxBytes: number): string[] {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength <= maxBytes) return [value];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < encoded.byteLength) {
    let end = Math.min(offset + maxBytes, encoded.byteLength);
    while (end > offset && end < encoded.byteLength && (encoded[end]! & 0xc0) === 0x80) end -= 1;
    if (end === offset) throw new EventError("event_payload_too_large", "text delta byte cap splits a code point");
    chunks.push(encoded.subarray(offset, end).toString("utf8"));
    offset = end;
  }
  return chunks;
}

function boundedByteLimit(value: number | undefined, fallback: number, maximum: number): number {
  const candidate = value ?? fallback;
  if (!Number.isInteger(candidate) || candidate < 1 || candidate > maximum) {
    throw new RangeError("invalid event byte limit");
  }
  return candidate;
}

function allowedPayload(kind: PublicJobEventKind, value: unknown): Record<string, unknown> {
  const source = plainRecord(value, "event payload");
  const output: Record<string, unknown> = {};
  for (const field of PAYLOAD_FIELDS[kind]) {
    if (!Object.hasOwn(source, field)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, field);
    if (!descriptor || !("value" in descriptor)) throw new EventError("invalid_event", `invalid payload field ${field}`);
    const item = descriptor.value;
    if (typeof item !== "string" && typeof item !== "boolean" && typeof item !== "number") {
      throw new EventError("invalid_event", `invalid payload field ${field}`);
    }
    if (typeof item === "number" && !Number.isFinite(item)) {
      throw new EventError("invalid_event", `invalid payload field ${field}`);
    }
    output[field] = item;
  }
  const required = REQUIRED_PAYLOAD_FIELD[kind];
  if (typeof output[required] !== "string" || output[required] === "") {
    throw new EventError("invalid_event", `missing payload field ${required}`);
  }
  return output;
}

export function compactJobEventBatch(
  inputs: readonly AppendJobEventInput[],
  options: NormalizeEventOptions = {}
): AppendJobEventInput[] {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > MAX_BATCH_INPUTS) {
    throw new EventError("invalid_event", "invalid event batch");
  }
  const maxTextDeltaBytes = boundedByteLimit(options.maxTextDeltaBytes, 16 * 1024, 1024 * 1024);
  const structurallyAllowed = inputs.map(input => {
    if (!input || typeof input !== "object" || !KINDS.has(input.kind)) throw new EventError("invalid_event");
    const payload = allowedPayload(input.kind, input.payload);
    if (input.kind === "message_delta") assertRawTextSize(payload.text as string);
    return { input, payload };
  });
  // Every raw text item has crossed the byte gate before secret-driven split/join work begins.
  const secrets = knownSecrets(options.knownSecrets ?? []);
  const output: AppendJobEventInput[] = [];
  let group: { jobId: string; observedAt?: string; parts: string[]; bytes: number } | undefined;
  const flush = () => {
    if (!group) return;
    const redacted = redactKnownSecrets({ text: group.parts.join("") }, secrets).text;
    if (Buffer.byteLength(redacted, "utf8") > MAX_RAW_TEXT_BYTES) {
      throw new EventError("event_payload_too_large");
    }
    for (const text of splitUtf8(redacted, maxTextDeltaBytes)) {
      output.push({
        jobId: group.jobId,
        kind: "message_delta",
        ...(group.observedAt ? { observedAt: group.observedAt } : {}),
        payload: { text }
      });
    }
    group = undefined;
  };

  for (const { input, payload } of structurallyAllowed) {
    if (input?.kind !== "message_delta" || input.nativeEventId !== undefined) {
      flush();
      output.push({ ...input, payload: redactKnownSecrets(payload, secrets) });
      continue;
    }
    const text = payload.text as string;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_RAW_TEXT_BYTES) throw new EventError("event_payload_too_large");
    const compatible = group && group.jobId === input.jobId && group.observedAt === input.observedAt &&
      group.bytes + bytes <= MAX_RAW_TEXT_BYTES;
    if (!compatible) {
      flush();
      group = {
        jobId: input.jobId,
        ...(input.observedAt ? { observedAt: input.observedAt } : {}),
        parts: [text],
        bytes
      };
    } else {
      group!.parts.push(text);
      group!.bytes += bytes;
    }
  }
  flush();
  return output;
}

export function normalizeJobEvent(
  input: AppendJobEventInput,
  sequence: number,
  defaultObservedAt: string,
  options: NormalizeEventOptions = {}
): PublicJobEvent {
  if (!input || typeof input !== "object" || !TOKEN.test(input.jobId) ||
      !Number.isSafeInteger(sequence) || sequence < 1 || !KINDS.has(input.kind)) {
    throw new EventError("invalid_event");
  }
  if (input.nativeEventId !== undefined && !SAFE_IDENTITY.test(input.nativeEventId)) {
    throw new EventError("invalid_event", "invalid native event id");
  }
  const maxTextDeltaBytes = boundedByteLimit(options.maxTextDeltaBytes, 16 * 1024, 1024 * 1024);
  const maxPayloadBytes = boundedByteLimit(options.maxPayloadBytes, 64 * 1024, 4 * 1024 * 1024);
  const allowed = allowedPayload(input.kind, input.payload);
  if (input.kind === "message_delta" && typeof allowed.text === "string") assertRawTextSize(allowed.text);
  const secrets = knownSecrets(options.knownSecrets ?? []);
  const payload = redactKnownSecrets(allowed, secrets);
  if (input.kind === "message_delta" && typeof payload.text === "string") {
    payload.text = truncateUtf8(payload.text, maxTextDeltaBytes);
  }
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > maxPayloadBytes) {
    throw new EventError("event_payload_too_large");
  }
  return Object.freeze({
    version: 1 as const,
    jobId: input.jobId,
    sequence,
    kind: input.kind,
    observedAt: canonicalIso(input.observedAt ?? defaultObservedAt, "observedAt"),
    payload: Object.freeze(payload)
  });
}

export function parsePublicJobEvent(value: unknown, expectedJobId?: string): PublicJobEvent {
  const record = plainRecord(value, "persisted event");
  if (record.version !== 1 || typeof record.jobId !== "string" || !TOKEN.test(record.jobId) ||
      (expectedJobId !== undefined && record.jobId !== expectedJobId) ||
      typeof record.sequence !== "number" || !Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
      typeof record.kind !== "string" || !KINDS.has(record.kind as PublicJobEventKind)) {
    throw new EventError("invalid_event", "invalid persisted event");
  }
  return Object.freeze({
    version: 1,
    jobId: record.jobId,
    sequence: record.sequence,
    kind: record.kind as PublicJobEventKind,
    observedAt: canonicalIso(record.observedAt, "persisted observedAt"),
    payload: Object.freeze(allowedPayload(
      record.kind as PublicJobEventKind,
      plainRecord(record.payload, "persisted event payload")
    ))
  });
}
