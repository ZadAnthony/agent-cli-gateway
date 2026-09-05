import Ajv from "ajv";

import { redactKnownSecrets, type KnownSecretSet } from "../security/redact.js";

const STRUCTURED_PUBLIC_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  "agy.request": new Set(["text"]),
  "agy.resume_session": new Set(["text"]),
  "claude.request": new Set(["text", "result"]),
  "claude.structured_request": new Set(["text", "result"]),
  "codex.fork_session": new Set(["text", "type", "message", "status"]),
  "codex.generate_image": new Set(["path", "kind"]),
  "codex.request": new Set(["text", "type", "message", "status"]),
  "codex.review": new Set(["review", "text", "type", "message", "status"]),
  "grok.request": new Set(["answer", "text"]),
  "grok.generate_image": new Set(["path", "kind"]),
  "grok.edit_image": new Set(["path", "kind"]),
  "grok.generate_video": new Set(["path", "kind"])
});

const PRIVATE_OUTPUT_FIELDS = new Set([
  "analysis", "auth", "authToken", "chainOfThought", "command", "credentials", "environment",
  "privateReasoning", "rawStructuredEnvelope", "reasoning", "stderr", "stdout", "thought", "token"
]);

const SAFE_SCHEMA_FIELDS = new Set([
  "$schema", "type", "additionalProperties", "properties", "required", "items", "enum", "const",
  "minimum", "maximum", "minLength", "maxLength", "format", "description", "title", "minItems", "maxItems"
]);

const AjvConstructor = Ajv as unknown as new (options: { allErrors: boolean; strict: boolean }) => {
  compile(schema: object): (input: unknown) => boolean;
};
const publicSchemaValidator = new AjvConstructor({ allErrors: true, strict: false });

/** 文件和链接是普通会话结果，缺少可选引用不影响已经返回的正文。 */
export function sanitizeOutputReferences(
  files: unknown,
  links: unknown,
  secrets: KnownSecretSet
): { files?: { path: string; mimeType?: string }[]; links?: string[] } {
  const publicFiles = Array.isArray(files)
    ? files.filter((file): file is { path: string; mimeType?: string } =>
        isRecord(file) && typeof file.path === "string" && file.path.length > 0
      ).map(file => ({
        path: file.path,
        ...(typeof file.mimeType === "string" ? { mimeType: file.mimeType } : {})
      }))
    : [];
  const publicLinks = Array.isArray(links)
    ? [...new Set(links.filter((link): link is string => typeof link === "string" && link.length > 0))]
    : [];
  return redactKnownSecrets({
    ...(publicFiles.length ? { files: publicFiles } : {}),
    ...(publicLinks.length ? { links: publicLinks } : {})
  }, secrets);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function publicScalar(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));
}

function projectPublicRecord(input: unknown, fields: ReadonlySet<string>): Record<string, unknown> {
  if (!isRecord(input)) throw new Error("provider output is not an operation-public object");
  const output: Record<string, unknown> = {};
  for (const field of fields) {
    if (!Object.hasOwn(input, field)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor || !("value" in descriptor) || !publicScalar(descriptor.value)) {
      throw new Error(`provider output field ${field} is not public scalar data`);
    }
    output[field] = descriptor.value;
  }
  return output;
}

function projectXSearch(input: unknown): Record<string, unknown> {
  if (!isRecord(input) || typeof input.query !== "string" || typeof input.canSearchX !== "boolean" ||
      !Array.isArray(input.results)) {
    throw new Error("x-search output does not match its public schema");
  }
  const results = input.results.map(item => {
    const projected = projectPublicRecord(item, new Set(["author", "text", "url", "timestamp"]));
    if (typeof projected.text !== "string") throw new Error("x-search result text is missing");
    return projected;
  });
  return {
    query: input.query,
    canSearchX: input.canSearchX,
    results,
    ...(typeof input.notes === "string" ? { notes: input.notes } : {})
  };
}

function assertClosedPublicSchema(schema: unknown, path = "$"): asserts schema is Record<string, unknown> {
  if (!isRecord(schema) || Object.keys(schema).some(key => !SAFE_SCHEMA_FIELDS.has(key))) {
    throw new Error(`unsafe public output schema at ${path}`);
  }
  if (schema.type === "object" || schema.properties !== undefined) {
    if (schema.type !== "object" || schema.additionalProperties !== false || !isRecord(schema.properties)) {
      throw new Error(`public object schema must be closed at ${path}`);
    }
    for (const [key, child] of Object.entries(schema.properties)) {
      if (PRIVATE_OUTPUT_FIELDS.has(key)) throw new Error(`private output field in schema at ${path}.${key}`);
      assertClosedPublicSchema(child, `${path}.${key}`);
    }
    if (schema.required !== undefined && (!Array.isArray(schema.required) ||
        schema.required.some(key => typeof key !== "string" || !Object.hasOwn(schema.properties as object, key)))) {
      throw new Error(`invalid required fields at ${path}`);
    }
  }
  if (schema.type === "array") {
    if (schema.items === undefined) throw new Error(`public array schema requires items at ${path}`);
    assertClosedPublicSchema(schema.items, `${path}[]`);
  }
}

function requestPublicSchema(operationId: string, args: unknown): Record<string, unknown> | undefined {
  if (!isRecord(args) || !["claude.request", "claude.structured_request", "grok.request"].includes(operationId) ||
      typeof args.jsonSchema !== "string") return undefined;
  const schema = JSON.parse(args.jsonSchema) as unknown;
  assertClosedPublicSchema(schema);
  if (operationId !== "grok.request" && schema.type !== "object") {
    throw new Error("public structured output schema must describe an object");
  }
  return schema;
}

/**
 * Project provider structured output through the exact bound public contract.
 * This contains no MCP or request-tool execution concern so durable workers
 * can use it without loading the public facade.
 */
export function sanitizeStructuredOutput(
  operationId: string,
  input: unknown,
  secrets: KnownSecretSet,
  args: unknown
): unknown {
  const schema = requestPublicSchema(operationId, args);
  let projected: unknown;
  if (schema) {
    const validate = publicSchemaValidator.compile(schema);
    if (!validate(input)) throw new Error("provider output does not match the bound public schema");
    projected = input;
  } else {
    projected = operationId === "grok.x_search"
      ? projectXSearch(input)
      : Array.isArray(input)
        ? input.map(item => projectPublicRecord(item, STRUCTURED_PUBLIC_FIELDS[operationId] ?? new Set()))
        : projectPublicRecord(input, STRUCTURED_PUBLIC_FIELDS[operationId] ?? new Set());
  }
  return redactKnownSecrets(projected, secrets);
}
