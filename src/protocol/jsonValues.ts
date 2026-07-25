import { ProtocolError } from "./framing.js";

export interface JsonValueParseOptions {
  maxBytes?: number;
  maxDepth?: number;
  maxValues?: number;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_DEPTH = 64;
const DEFAULT_MAX_VALUES = 1024;

function bounded(value: number | undefined, fallback: number, field: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected <= 0) {
    throw new ProtocolError("protocol_incompatible", `${field} must be a positive integer`);
  }
  return selected;
}

function skipWhitespace(input: string, start: number): number {
  let index = start;
  while (index < input.length && (input[index] === " " || input[index] === "\t" || input[index] === "\r" || input[index] === "\n")) index += 1;
  return index;
}

function compositeEnd(input: string, start: number, maxDepth: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < input.length; index += 1) {
    const character = input[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") {
      inString = true;
      continue;
    }
    if (character === "{" || character === "[") {
      stack.push(character === "{" ? "}" : "]");
      if (stack.length > maxDepth) {
        throw new ProtocolError("protocol_incompatible", "JSON nesting exceeded its depth cap");
      }
      continue;
    }
    if (character === "}" || character === "]") {
      if (stack.pop() !== character) {
        throw new ProtocolError("protocol_incompatible", "JSON delimiters are unbalanced");
      }
      if (stack.length === 0) return index + 1;
    }
  }
  throw new ProtocolError("protocol_incompatible", "JSON value is incomplete");
}

function stringEnd(input: string, start: number): number {
  let escaped = false;
  for (let index = start + 1; index < input.length; index += 1) {
    const character = input[index]!;
    if (escaped) escaped = false;
    else if (character === "\\") escaped = true;
    else if (character === "\"") return index + 1;
  }
  throw new ProtocolError("protocol_incompatible", "JSON string is incomplete");
}

function primitiveEnd(input: string, start: number): number {
  const remainder = input.slice(start);
  for (const literal of ["true", "false", "null"] as const) {
    if (remainder.startsWith(literal)) return start + literal.length;
  }
  const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(remainder)?.[0];
  if (number) {
    const end = start + number.length;
    if (end < input.length && /[0-9.eE+-]/u.test(input[end]!)) {
      throw new ProtocolError("protocol_incompatible", "JSON number has an invalid boundary");
    }
    return end;
  }
  throw new ProtocolError("protocol_incompatible", "unexpected data outside a JSON value");
}

export function assertJsonValue(value: unknown, maxDepth = DEFAULT_MAX_DEPTH): asserts value is JsonValue {
  const depthCap = bounded(maxDepth, DEFAULT_MAX_DEPTH, "maxDepth");
  const active = new Set<object>();
  const visit = (candidate: unknown, depth: number): void => {
    if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") return;
    if (typeof candidate === "number") {
      if (Number.isFinite(candidate)) return;
      throw new ProtocolError("protocol_incompatible", "JSON numbers must be finite");
    }
    if (typeof candidate !== "object") {
      throw new ProtocolError("protocol_incompatible", "value contains a non-JSON type");
    }
    if (depth > depthCap) throw new ProtocolError("protocol_incompatible", "JSON value exceeded its depth cap");
    if (active.has(candidate)) throw new ProtocolError("protocol_incompatible", "JSON value is cyclic");
    active.add(candidate);
    if (Array.isArray(candidate)) {
      for (const item of candidate) visit(item, depth + 1);
    } else {
      const prototype = Object.getPrototypeOf(candidate);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new ProtocolError("protocol_incompatible", "JSON objects must be plain records");
      }
      for (const item of Object.values(candidate)) visit(item, depth + 1);
    }
    active.delete(candidate);
  };
  visit(value, 0);
}

function valueEnd(input: string, start: number, maxDepth: number): number {
  const initial = input[start];
  if (initial === "{" || initial === "[") return compositeEnd(input, start, maxDepth);
  if (initial === "\"") return stringEnd(input, start);
  return primitiveEnd(input, start);
}

export function parseConcatenatedJsonValues(
  input: string,
  options: JsonValueParseOptions = {}
): unknown[] {
  const maxBytes = bounded(options.maxBytes, DEFAULT_MAX_BYTES, "maxBytes");
  const maxDepth = bounded(options.maxDepth, DEFAULT_MAX_DEPTH, "maxDepth");
  const maxValues = bounded(options.maxValues, DEFAULT_MAX_VALUES, "maxValues");
  if (Buffer.byteLength(input, "utf8") > maxBytes) {
    throw new ProtocolError("output_overflow", "JSON input exceeded its byte cap");
  }

  const values: unknown[] = [];
  let index = 0;
  while ((index = skipWhitespace(input, index)) < input.length) {
    if (values.length >= maxValues) {
      throw new ProtocolError("output_overflow", "JSON input exceeded its value-count cap");
    }
    const end = valueEnd(input, index, maxDepth);
    const frame = input.slice(index, end);
    try {
      values.push(JSON.parse(frame));
    } catch (error) {
      throw new ProtocolError("protocol_incompatible", "JSON value is malformed", {
        cause: error instanceof Error ? error.message : String(error)
      });
    }
    index = end;
  }
  return values;
}
