import { createHash, randomUUID } from "node:crypto";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import Ajv from "ajv";

import {
  ArtifactStore,
  type ArtifactRun,
  type NormalizedArtifactManifest
} from "../artifacts/store.js";
import {
  CapabilityRegistry,
  capabilitySideEffect,
  unknownDiscoverySnapshot
} from "../capabilities/registry.js";
import { defaultGatewayConfig, type NormalizedGatewayConfig } from "../config/schema.js";
import { makeGatewayError } from "../process/errors.js";
import type {
  ExecutionCanonicalResult,
  ExecutionService,
  ExecutionSessionBinding
} from "../execution/service.js";
import { PROVIDER_ADAPTER_REVISION } from "../jobs/runtimeRevisions.js";
import {
  PersistencePolicyError,
  assertSensitiveExecutionAllowed,
  resolvePersistencePolicy,
  type PersistenceResolutionInput
} from "../persistence/policy.js";
import { sensitiveExecutionGateReason } from "../policy/evaluate.js";
import { normalizeExecutionPolicy } from "../policy/normalize.js";
import { runProcess, type RunProcessOptions } from "../process/runner.js";
import type { CommandRunner, ProviderAdapterOptions } from "../providers/base.js";
import { getProvider } from "../providers/registry.js";
import { knownSecrets, redactKnownSecrets, type KnownSecretSet } from "../security/redact.js";
import { sanitizeProviderEnvelope } from "../security/sanitize.js";
import type { ProviderAdapterOptionsById } from "../server.js";
import type { ContinueLease, SessionStore } from "../sessions/store.js";
import { SessionError, type SessionService } from "../sessions/service.js";
import type { CompletedProcess, PreparedCommand, ProviderId, ProviderWarning } from "../types.js";
import { createToolPolicy, type ToolPolicy } from "./policy.js";

export type RequestToolName =
  | "claude_request"
  | "claude_structured_request"
  | "codex_exec"
  | "codex_review"
  | "codex_fork_session"
  | "codex_generate_image"
  | "grok_request"
  | "grok_x_search"
  | "grok_generate_image"
  | "grok_edit_image"
  | "grok_generate_video"
  | "agy_request"
  | "agy_resume_conversation";

type RequestPrepareKind =
  | "request"
  | "structured"
  | "review"
  | "forkSession"
  | "resumeConversation"
  | "xSearch"
  | "media";

export interface RequestToolDefinition {
  name: RequestToolName;
  operationId: string;
  provider: ProviderId;
  prepare: RequestPrepareKind;
  title: string;
  description: string;
  inputSchema: Tool["inputSchema"];
  fieldOperations?: Readonly<Record<string, string>>;
}

export interface RequestToolOptions {
  providerOptions?: ProviderAdapterOptions;
  providerOptionsById?: ProviderAdapterOptionsById;
  runner?: CommandRunner;
  artifactBaseDir?: string;
  sessionStore?: SessionStore;
  resolveProviderFingerprint?: (provider: ProviderId) => string;
  signal?: AbortSignal;
  processOptions?: Omit<RunProcessOptions, "signal">;
  onProcessSettled?: (run: CompletedProcess) => void;
  config?: NormalizedGatewayConfig;
  toolPolicy?: ToolPolicy;
  knownSecrets?: readonly string[];
  artifactRevisions?: {
    driver: string;
    catalog: string;
    router: string;
    policy: string;
  };
  persistenceResolution?: Omit<PersistenceResolutionInput, "provider" | "operationId" | "commandSurface">;
  executionService?: Pick<ExecutionService, "execute">;
  resolveExecutionService?: () => Pick<ExecutionService, "execute"> | undefined;
}

const RESPONSE_PREVIEW_BYTES = 16 * 1024;

const DEFAULT_DRIVER_IDS: Record<RequestToolName, string> = {
  claude_request: "claude.headless",
  claude_structured_request: "claude.headless",
  codex_exec: "codex.exec_review",
  codex_review: "codex.exec_review",
  codex_fork_session: "codex.exec_review",
  codex_generate_image: "codex.exec_review",
  grok_request: "grok.headless",
  grok_x_search: "grok.headless",
  grok_generate_image: "grok.headless",
  grok_edit_image: "grok.headless",
  grok_generate_video: "grok.headless",
  agy_request: "agy.print",
  agy_resume_conversation: "agy.print"
};
const COMMAND_SURFACES: Record<RequestToolName, string> = {
  claude_request: "claude.print",
  claude_structured_request: "claude.print",
  codex_exec: "codex.exec",
  codex_review: "codex.review",
  codex_fork_session: "codex.fork",
  codex_generate_image: "codex.media",
  grok_request: "grok.print",
  grok_x_search: "grok.print",
  grok_generate_image: "grok.media",
  grok_edit_image: "grok.media",
  grok_generate_video: "grok.media",
  agy_request: "agy.print",
  agy_resume_conversation: "agy.print"
};

const commonPromptProperty = {
  type: "string",
  description: "Prompt to send to the local CLI provider."
};

const readWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
};

export const requestToolDefinitions: RequestToolDefinition[] = [
  {
    name: "claude_request",
    operationId: "claude.request",
    provider: "claude",
    prepare: "request",
    title: "Claude Request",
    description: "Run a non-interactive Claude Code request through `claude -p`.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        jsonSchema: { type: "string" },
        model: { type: "string", description: "Optional model id." },
        effort: { type: "string", description: "Optional Claude effort: low|medium|high|max." }
      },
      required: ["prompt"]
    }
  },
  {
    name: "claude_structured_request",
    operationId: "claude.structured_request",
    provider: "claude",
    prepare: "structured",
    title: "Claude Structured Request",
    description: "Run Claude Code with JSON output and a required JSON schema.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        jsonSchema: { type: "string" }
      },
      required: ["prompt", "jsonSchema"]
    }
  },
  {
    name: "codex_exec",
    operationId: "codex.request",
    provider: "codex",
    prepare: "request",
    title: "Codex Exec",
    description: "Run a non-interactive Codex request through `codex exec`.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        workingDir: { type: "string" },
        model: { type: "string", description: "Optional Codex model id." },
        effort: {
          type: "string",
          description: "Optional Codex reasoning intensity (passed as model_reasoning_effort config override)."
        }
      },
      required: ["prompt"]
    }
  },
  {
    name: "codex_review",
    operationId: "codex.review",
    provider: "codex",
    prepare: "review",
    title: "Codex Review",
    description: "Run native `codex review` for code review workflows.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        uncommitted: { type: "boolean" },
        base: { type: "string" },
        commit: { type: "string" },
        title: { type: "string" },
        workingDir: { type: "string" }
      }
    }
  },
  {
    name: "codex_fork_session",
    operationId: "codex.fork_session",
    provider: "codex",
    prepare: "forkSession",
    title: "Codex Fork Session",
    description: "Fork a verified Gateway Codex session through the exact native fork adapter.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        sessionId: { type: "string", description: "Verified Gateway session id; provider-native thread ids are not accepted." },
      },
      required: ["prompt"]
    }
  },
  {
    name: "codex_generate_image",
    operationId: "codex.generate_image",
    provider: "codex",
    prepare: "media",
    title: "Codex Generate Image",
    description: "Generate an image through Codex `$imagegen`; returns the local file path.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        aspectRatio: {
          type: "string",
          description: "Optional aspect ratio such as 1:1, 16:9, or 9:16."
        },
        workingDir: { type: "string" }
      },
      required: ["prompt"]
    }
  },
  {
    name: "grok_request",
    operationId: "grok.request",
    provider: "grok",
    prepare: "request",
    title: "Grok Request",
    description: "Run a non-interactive Grok request through `grok -p`.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        jsonSchema: { type: "string" },
        disableWebSearch: { type: "boolean" },
        model: { type: "string", description: "Optional Grok model id." },
        effort: { type: "string", description: "Optional Grok reasoning effort (--reasoning-effort)." }
      },
      required: ["prompt"]
    }
  },
  {
    name: "grok_x_search",
    operationId: "grok.x_search",
    provider: "grok",
    prepare: "xSearch",
    title: "Grok X Search",
    description: "Run Experimental native Grok X search with exact opt-in, binary pinning, and query-bound trace verification.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "X/Twitter search query to run through Grok."
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 25,
          description: "Maximum number of X/Twitter results to request."
        }
      },
      required: ["query"]
    }
  },
  {
    name: "grok_generate_image",
    operationId: "grok.generate_image",
    provider: "grok",
    prepare: "media",
    title: "Grok Generate Image",
    description: "Generate an image via local Grok Build (image_gen / Imagine). Returns the local file path.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        aspectRatio: {
          type: "string",
          description: "Optional aspect ratio such as 1:1, 16:9, 9:16."
        }
      },
      required: ["prompt"]
    }
  },
  {
    name: "grok_edit_image",
    operationId: "grok.edit_image",
    provider: "grok",
    prepare: "media",
    title: "Grok Edit Image",
    description: "Edit an existing image via local Grok Build (image_edit). Returns the local file path.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        image: {
          type: "string",
          description: "Absolute path to the source image."
        }
      },
      required: ["prompt", "image"]
    }
  },
  {
    name: "grok_generate_video",
    operationId: "grok.generate_video",
    provider: "grok",
    prepare: "media",
    title: "Grok Generate Video",
    description: "Generate a short video via local Grok Build (image then image_to_video). Returns the local file path.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        image: {
          type: "string",
          description: "Optional source image path. When omitted, Grok creates a first frame then animates it."
        },
        duration: {
          type: "number",
          description: "Preferred duration in seconds (6 or 10)."
        }
      },
      required: ["prompt"]
    }
  },
  {
    name: "agy_request",
    operationId: "agy.request",
    fieldOperations: {
      model: "agy.exact_model",
      continue: "agy.continue_session",
      sandbox: "agy.sandbox"
    },
    provider: "agy",
    prepare: "request",
    title: "Antigravity Request",
    description: "Run a non-interactive Antigravity request through `agy --print`.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        model: { type: "string" },
        mode: { type: "string", enum: ["accept-edits", "plan"] }
      },
      required: ["prompt"]
    }
  },
  {
    name: "agy_resume_conversation",
    operationId: "agy.resume_session",
    fieldOperations: {
      model: "agy.exact_model",
      continue: "agy.continue_session",
      sandbox: "agy.sandbox"
    },
    provider: "agy",
    prepare: "resumeConversation",
    title: "Antigravity Resume Conversation",
    description: "Resume a verified Gateway Antigravity session through its bound native conversation identity.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: commonPromptProperty,
        model: { type: "string" },
        mode: { type: "string", enum: ["accept-edits", "plan"] },
        conversation: { type: "string", description: "Verified Gateway session id; provider-native conversation ids are not accepted." }
      },
      required: ["prompt"]
    }
  }
];

export const requestTools: Tool[] = requestToolDefinitions.map(definition => ({
  name: definition.name,
  title: definition.title,
  description: definition.description,
  inputSchema: {
    ...definition.inputSchema,
    additionalProperties: false,
    properties: {
      ...definition.inputSchema.properties,
      idempotencyKey: definition.prepare === "media"
        ? {
            type: "string",
            minLength: 1,
            description: "Required for media operations."
          }
        : { type: "string", minLength: 1 }
    },
    required: definition.prepare === "media"
      ? [...new Set([...(definition.inputSchema.required ?? []), "idempotencyKey"])]
      : definition.inputSchema.required
  },
  annotations: readWriteAnnotations
}));

const toolDefinitionsByName = new Map<RequestToolName, RequestToolDefinition>(
  requestToolDefinitions.map(definition => [definition.name, definition])
);

export function isRequestToolName(name: string): name is RequestToolName {
  return toolDefinitionsByName.has(name as RequestToolName);
}

export function operationIdForRequestTool(name: string): string | undefined {
  return toolDefinitionsByName.get(name as RequestToolName)?.operationId;
}

export function requestToolDefinitionForOperation(operationId: string): RequestToolDefinition | undefined {
  const definition = requestToolDefinitions.find(candidate => candidate.operationId === operationId);
  return definition ? structuredClone(definition) : undefined;
}

export function isExactOperationInput(operationId: string, input: unknown): boolean {
  if (!input || Array.isArray(input) || typeof input !== "object") return false;
  const record = input as Record<string, unknown>;

  // Compatibility resume ops share simple prompt + session identity shapes.
  if (
    operationId === "claude.resume_session" ||
    operationId === "codex.resume_session" ||
    operationId === "grok.resume_session"
  ) {
    return typeof record.prompt === "string" && record.prompt.length > 0 &&
      typeof record.sessionId === "string" && record.sessionId.length > 0 &&
      Object.keys(record).every(key => ["prompt", "sessionId", "model", "effort", "workingDir"].includes(key));
  }

  const definition = requestToolDefinitions.find(candidate => candidate.operationId === operationId);
  if (!definition) return false;
  if (!publicSchemaValidator.compile({
    ...definition.inputSchema,
    additionalProperties: false
  })(input)) return false;
  if ((operationId === "claude.request" || operationId === "claude.structured_request" ||
       operationId === "grok.request") &&
      (record.sessionId !== undefined || record.continueLatest !== undefined)) return false;
  if (operationId === "agy.request" &&
      (record.conversation !== undefined || record.continue !== undefined)) return false;
  if (operationId === "agy.resume_session" &&
      (typeof record.conversation !== "string" || record.continue !== undefined)) return false;
  if (operationId === "codex.fork_session" &&
      (typeof record.sessionId !== "string" || record.forkLast !== undefined)) return false;
  return true;
}

export function bindUnifiedContinuation(
  operationId: string,
  input: Record<string, unknown>,
  sessions: Pick<SessionService, "requireContinuable"> | undefined
): { arguments: Record<string, unknown>; sessionBinding?: ExecutionSessionBinding } {
  if (operationId !== "agy.resume_session" && operationId !== "codex.fork_session") {
    return { arguments: structuredClone(input) };
  }
  const field = operationId === "agy.resume_session" ? "conversation" : "sessionId";
  const gatewaySessionId = input[field];
  if (typeof gatewaySessionId !== "string" || !sessions) {
    throw new SessionError("session_continuation_unavailable");
  }
  const session = sessions.requireContinuable(gatewaySessionId);
  const provider = operationId === "agy.resume_session" ? "agy" : "codex";
  if (session.provider !== provider || !session.nativeConversationId) {
    throw new SessionError("session_continuation_unavailable");
  }
  return {
    arguments: { ...structuredClone(input), [field]: session.nativeConversationId },
    sessionBinding: {
      gatewaySessionId: session.gatewaySessionId,
      provider: session.provider,
      providerFingerprint: session.providerFingerprint,
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      nativeConversationId: session.nativeConversationId
    }
  };
}

function exactUnifiedFacadeInput(name: RequestToolName, input: unknown): boolean {
  const schema = requestTools.find(tool => tool.name === name)?.inputSchema;
  return Boolean(schema && publicSchemaValidator.compile(schema)(input));
}

export function providerForRequestTool(name: string): ProviderId | undefined {
  return toolDefinitionsByName.get(name as RequestToolName)?.provider;
}

export function operationIdsForRequestTool(name: string): string[] {
  const definition = toolDefinitionsByName.get(name as RequestToolName);
  return definition
    ? [definition.operationId, ...Object.values(definition.fieldOperations ?? {})]
    : [];
}

export function fieldOperationIdsForRequestTool(name: string, args: unknown): string[] {
  const definition = toolDefinitionsByName.get(name as RequestToolName);
  if (!definition || !isRecord(args)) return [];
  return Object.entries(definition.fieldOperations ?? {})
    .filter(([field]) => Object.hasOwn(args, field))
    .map(([, operationId]) => operationId);
}

export function projectRequestTool(tool: Tool, registeredOperations: ReadonlySet<string>): Tool {
  const definition = toolDefinitionsByName.get(tool.name as RequestToolName);
  if (!definition?.fieldOperations || !tool.inputSchema.properties) return tool;

  const properties = { ...tool.inputSchema.properties };
  for (const [field, operationId] of Object.entries(definition.fieldOperations)) {
    if (!registeredOperations.has(operationId)) delete properties[field];
  }
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties
    }
  };
}

export function resolveRequestToolPolicy(options: RequestToolOptions): ToolPolicy {
  if (options.toolPolicy) {
    if (!options.toolPolicy.registrationAware) {
      throw new Error("Request tool registration state is unavailable.");
    }
    return options.toolPolicy;
  }

  const config = options.config ?? defaultGatewayConfig();
  const registry = CapabilityRegistry.catalog(unknownDiscoverySnapshot(config), config);
  return createToolPolicy(config, new Set(registry.registeredOperations()));
}

export function requestToolRegistrationError(
  name: string,
  args: unknown,
  policy: ToolPolicy
): CallToolResult | undefined {
  const provider = providerForRequestTool(name);
  if (provider && !policy.isProviderEnabled(provider)) {
    return policy.disabledProviderResult(provider, name);
  }
  if (!policy.isToolEnabled(name)) return policy.disabledResult(name);
  for (const operationId of fieldOperationIdsForRequestTool(name, args)) {
    if (!policy.isOperationEnabled(operationId)) {
      return policy.disabledOperationResult(operationId, name);
    }
  }
  return undefined;
}

function providerOptionsFor(
  provider: ProviderId,
  options: { providerOptions?: ProviderAdapterOptions; providerOptionsById?: ProviderAdapterOptionsById }
): ProviderAdapterOptions {
  return {
    ...(options.providerOptions ?? {}),
    ...(options.providerOptionsById?.[provider] ?? {})
  };
}

const EMPTY_SECRETS = knownSecrets([]);

function jsonResult(payload: unknown, isError = false, secrets: KnownSecretSet = EMPTY_SECRETS): CallToolResult {
  const redacted = redactKnownSecrets(payload, secrets);
  return {
    ...(isError ? { isError: true } : {}),
    structuredContent: redacted as Record<string, unknown>,
    content: [
      {
        type: "text",
        text: JSON.stringify(redacted, null, 2)
      }
    ]
  };
}

function parseJsonOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("stdout did not contain parseable JSON");
  }
}

function parseJsonlOutput(stdout: string): unknown[] {
  const records: unknown[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    records.push(JSON.parse(trimmed));
  }
  return records;
}

function parseStructured(command: PreparedCommand, run: CompletedProcess): unknown | undefined {
  if (command.expectedOutputFormat === "json") {
    return parseJsonOutput(run.stdout);
  }

  if (command.expectedOutputFormat === "jsonl" || command.expectedOutputFormat === "stream-json" || command.expectedOutputFormat === "streaming-json") {
    return parseJsonlOutput(run.stdout);
  }

  return undefined;
}

function textPreview(text: string, maxBytes: number = RESPONSE_PREVIEW_BYTES): { text: string; truncated: boolean; bytes: number } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) {
    return { text, truncated: false, bytes };
  }

  return {
    text: Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8"),
    truncated: true,
    bytes
  };
}

function unwrapStructuredOutput(
  provider: ProviderId,
  structured: unknown
): { structured: unknown; sessionSource?: Record<string, unknown> } {
  if (provider !== "grok" || !isRecord(structured) || !("structuredOutput" in structured)) {
    return { structured, ...(firstStructuredRecord(structured) ? { sessionSource: firstStructuredRecord(structured) } : {}) };
  }

  return {
    structured: structured.structuredOutput,
    sessionSource: structured
  };
}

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
  if (schema.type !== "object") throw new Error("public structured output schema must describe an object");
  return schema;
}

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

function warningsFor(provider: ProviderId, args: unknown): ProviderWarning[] {
  if (provider === "codex" && typeof args === "object" && args !== null && "fullAuto" in args) {
    return [
      {
        code: "compat_field_ignored",
        message: "fullAuto is accepted for compatibility but current Codex no longer emits --full-auto."
      }
    ];
  }

  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wantsContinueLatest(provider: ProviderId, args: unknown): boolean {
  if (!isRecord(args)) return false;
  if ((provider === "claude" || provider === "grok") && args.continueLatest === true) return true;
  return provider === "agy" && args.continue === true;
}

function bindExactContinuation(provider: ProviderId, command: PreparedCommand, lease: ContinueLease): void {
  if (provider !== "agy") return;
  const nativeConversationId = lease.nativeConversationId;
  if (!nativeConversationId) throw new SessionError("session_continuation_unavailable");
  const continueIndex = command.argv.indexOf("--continue");
  if (continueIndex < 0) throw new SessionError("session_continuation_unavailable");
  command.argv.splice(continueIndex, 1, "--conversation", nativeConversationId);
}

function prepareCommand(definition: RequestToolDefinition, adapter: ReturnType<typeof getProvider>, args: unknown): PreparedCommand {
  if (definition.prepare === "request") return adapter.prepareRequest(args ?? {});
  if (definition.prepare === "structured" && adapter.prepareStructuredRequest) return adapter.prepareStructuredRequest(args ?? {});
  if (definition.prepare === "review" && adapter.prepareReview) return adapter.prepareReview(args ?? {});
  if (definition.prepare === "forkSession" && adapter.prepareForkSession) return adapter.prepareForkSession(args ?? {});
  if (definition.prepare === "resumeConversation" && adapter.prepareResumeConversation) {
    return adapter.prepareResumeConversation(args ?? {});
  }
  if (definition.prepare === "xSearch" && adapter.prepareXSearch) return adapter.prepareXSearch(args ?? {});

  throw new Error(`Provider ${definition.provider} does not implement ${definition.name}`);
}

function requestPersistenceInput(
  definition: RequestToolDefinition,
  options: RequestToolOptions
): PersistenceResolutionInput {
  const configured = options.persistenceResolution;
  const config = options.config ?? defaultGatewayConfig();
  return {
    provider: definition.provider,
    driverId: configured?.driverId ?? DEFAULT_DRIVER_IDS[definition.name],
    operationId: definition.operationId,
    commandSurface: COMMAND_SURFACES[definition.name],
    driverRevision: configured?.driverRevision ?? options.artifactRevisions?.driver ?? PROVIDER_ADAPTER_REVISION,
    fingerprint: configured?.fingerprint ?? "unverified",
    authenticatedAccount: configured?.authenticatedAccount ?? null,
    policy: configured?.policy ?? normalizeExecutionPolicy({
      gatewayPersistenceMode: config.persistence.gatewayPersistenceMode
    }, { provider: definition.provider }),
    ...(configured?.evidence ? { evidence: configured.evidence } : {})
  };
}

export function preflightRequestSensitivity(name: RequestToolName, options: RequestToolOptions): void {
  const definition = toolDefinitionsByName.get(name);
  if (!definition) throw new Error(`Unknown request tool: ${name}`);
  assertSensitiveExecutionAllowed(requestPersistenceInput(definition, options).policy);
}

function resolveRequestPersistence(
  definition: RequestToolDefinition,
  options: RequestToolOptions
): ReturnType<typeof resolvePersistencePolicy> {
  return resolvePersistencePolicy(requestPersistenceInput(definition, options));
}

export function requestPersistencePreflightFailure(
  provider: ProviderId,
  error: PersistencePolicyError
): CallToolResult {
  const code = error.code === "capability_gated" ? "capability_gated" : "provider_persistence_unavailable";
  return jsonResult(
    makeGatewayError({
      code,
      message: code === "capability_gated"
        ? "Sensitive and restricted execution is gated for v1."
        : "The bound persistence policy cannot be satisfied for this execution.",
      provider,
      details: {
        reason: error.code === "capability_gated" ? sensitiveExecutionGateReason : error.code
      }
    }),
    true
  );
}

function firstStructuredRecord(structured: unknown): Record<string, unknown> | undefined {
  if (isRecord(structured)) return structured;
  if (Array.isArray(structured)) {
    return structured.find(isRecord);
  }
  return undefined;
}

function artifactMetadata(paths: ArtifactRun): Record<string, string> {
  return {
    manifestId: paths.manifestId,
    manifestPath: paths.manifestPath
  };
}

function executionMetadata(run: CompletedProcess): Record<string, unknown> {
  return {
    exitCode: run.exitCode,
    signal: run.signal,
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    expectedOutputFormat: run.command.expectedOutputFormat,
    stdoutTruncated: run.stdoutTruncated,
    stderrTruncated: run.stderrTruncated
  };
}

function resultPayload(
  operationId: string,
  provider: ProviderId,
  run: CompletedProcess,
  warnings: ProviderWarning[],
  paths: ArtifactRun,
  secrets: KnownSecretSet,
  args: unknown
): { payload: Record<string, unknown>; sessionSource?: Record<string, unknown> } {
  const parsedStructured = parseStructured(run.command, run);
  const normalized = unwrapStructuredOutput(provider, parsedStructured);
  const publicStructured = normalized.structured === undefined
    ? undefined
    : sanitizeStructuredOutput(operationId, normalized.structured, secrets, args);
  const publicText = parsedStructured === undefined
    ? sanitizeProviderEnvelope(operationId, {
        [operationId === "codex.review" ? "review" : "text"]: textPreview(run.stdout).text
      }, secrets)
    : {};
  const textField = operationId === "codex.review" ? publicText.review : publicText.text;
  return { payload: {
    provider,
    ok: run.exitCode === 0 && !run.timedOut,
    ...(typeof textField === "string" ? { text: textField } : {}),
    ...(publicStructured === undefined ? {} : { structured: publicStructured }),
    warnings,
    metadata: {
      execution: executionMetadata(run),
      artifacts: artifactMetadata(paths)
    }
  }, ...(normalized.sessionSource ? { sessionSource: normalized.sessionSource } : {}) };
}

function parseFailurePayload(
  provider: ProviderId,
  run: CompletedProcess,
  error: unknown,
  paths: ArtifactRun
): Record<string, unknown> {
  return makeGatewayError({
    code: "parse_failed",
    provider,
    message: "Provider output did not match the operation public schema.",
    details: {
      execution: executionMetadata(run),
      artifacts: artifactMetadata(paths)
    }
  }) as unknown as Record<string, unknown>;
}



function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function invocationManifest(
  definition: RequestToolDefinition,
  command: PreparedCommand,
  run: CompletedProcess,
  payload: Record<string, unknown>,
  paths: ArtifactRun,
  secrets: KnownSecretSet,
  revisions: RequestToolOptions["artifactRevisions"]
): NormalizedArtifactManifest {
  const field = definition.operationId === "codex.review" ? "review" : "text";
  const normalizedStructured = payload.structured;
  const candidate = isRecord(normalizedStructured)
    ? normalizedStructured
    : command.expectedOutputFormat === "text" || command.expectedOutputFormat === "plain"
    ? { [field]: typeof payload.text === "string" ? payload.text : "" }
    : {};
  const sanitized = sanitizeProviderEnvelope(definition.operationId, candidate, secrets);
  const publicText = sanitized[field];
  return {
    version: 1,
    manifestId: paths.manifestId,
    invocation: {
      provider: definition.provider,
      operation: definition.operationId,
      driverRevision: revisions?.driver ?? PROVIDER_ADAPTER_REVISION,
      cwdIdentity: digest(command.cwd),
      policyRevisions: {
        catalog: revisions?.catalog ?? "catalog-unknown",
        router: revisions?.router ?? "router-unknown",
        policy: revisions?.policy ?? "policy-unknown"
      },
      argumentHashes: Object.fromEntries(command.argv.map((argument, index) => [`arg${index}`, digest(argument)]))
    },
    result: {
      ok: typeof payload.ok === "boolean" ? payload.ok : run.exitCode === 0 && !run.timedOut,
      ...(typeof publicText === "string" && publicText ? { text: publicText } : {}),
      ...(payload.structured === undefined ? {} : {
        structured: redactKnownSecrets(payload.structured, secrets)
      })
    }
  };
}

export async function callRequestTool(
  name: string,
  args: unknown,
  options: RequestToolOptions = {}
): Promise<CallToolResult> {
  const optionSecrets = knownSecrets(options.knownSecrets ?? []);
  let activeSecrets = optionSecrets;
  const definition = toolDefinitionsByName.get(name as RequestToolName);
  if (!definition) {
    return jsonResult(makeGatewayError({ code: "unsupported_field", message: `Unknown tool: ${name}` }), true, optionSecrets);
  }
  const provider = definition.provider;
  let policy: ToolPolicy;
  try {
    policy = resolveRequestToolPolicy(options);
  } catch (error) {
    return jsonResult(makeGatewayError({
      code: "unsupported_field",
      provider,
      message: error instanceof Error ? error.message : String(error)
    }), true, optionSecrets);
  }
  const registrationError = requestToolRegistrationError(name, args, policy);
  if (registrationError) return registrationError;
  try {
    preflightRequestSensitivity(name as RequestToolName, options);
  } catch (error) {
    if (error instanceof PersistencePolicyError) return requestPersistencePreflightFailure(provider, error);
    return jsonResult(makeGatewayError({
      code: "unsupported_field",
      provider,
      message: "Request persistence preflight failed."
    }), true, optionSecrets);
  }
  const unifiedExecutionConfigured = Boolean(options.resolveExecutionService || options.executionService);
  if (name === "grok_x_search" && !unifiedExecutionConfigured) {
    const unavailable: ExecutionCanonicalResult = {
      contractVersion: "1.0",
      requestId: randomUUID(),
      operation: name,
      provider,
      ok: false,
      code: "capability_unavailable",
      phase: "runtime",
      message: "Grok X search requires the exact unified driver and query-bound native trace verifier.",
      retryable: false,
      warnings: [],
      artifact: null
    };
    return toCompactExecutionResult(unavailable);
  }
  if (unifiedExecutionConfigured && !exactUnifiedFacadeInput(name as RequestToolName, args ?? {})) {
    const invalid: ExecutionCanonicalResult = {
      contractVersion: "1.0",
      requestId: randomUUID(),
      operation: name,
      provider,
      ok: false,
      code: "unsupported_field",
      phase: "validation",
      message: "Compatibility facade input does not match the exact schema.",
      retryable: false,
      warnings: [],
      artifact: null
    };
    return toCompactExecutionResult(invalid);
  }
  if (unifiedExecutionConfigured && provider === "agy" && isRecord(args) && args.model !== undefined) {
    const unavailable: ExecutionCanonicalResult = {
      contractVersion: "1.0",
      requestId: randomUUID(),
      operation: name,
      provider,
      ok: false,
      code: "capability_unavailable",
      phase: "routing",
      message: "Antigravity exact-model execution is not available on this compatibility operation.",
      retryable: false,
      warnings: [],
      artifact: null
    };
    return toCompactExecutionResult(unavailable);
  }
  const executionService = options.resolveExecutionService?.() ?? options.executionService;
  if (unifiedExecutionConfigured && !executionService) {
    const unavailable: ExecutionCanonicalResult = {
      contractVersion: "1.0",
      requestId: randomUUID(),
      operation: name,
      provider,
      ok: false,
      code: "capability_unavailable",
      phase: "runtime",
      message: "The durable execution service is unavailable.",
      retryable: false,
      warnings: [],
      artifact: null
    };
    return toCompactExecutionResult(unavailable);
  }
  if (executionService) {
    try {
      const persistence = requestPersistenceInput(definition, options);
      const executionArguments = isRecord(args) ? structuredClone(args) : {};
      const idempotencyKey = typeof executionArguments.idempotencyKey === "string"
        ? executionArguments.idempotencyKey
        : undefined;
      delete executionArguments.idempotencyKey;
      const media = definition.prepare === "media";
      const configuredModel = media ? undefined : options.config?.providers[provider].model;
      const configuredEffort = media ? undefined : options.config?.providers[provider].effort;
      const argumentModel = isRecord(args) && typeof args.model === "string" ? args.model : undefined;
      const requestedModel = argumentModel ?? configuredModel;
      const boundContinuation = bindUnifiedContinuation(
        definition.operationId,
        executionArguments,
        options.sessionStore?.persistentService()
      );
      const sideEffect = capabilitySideEffect(definition.operationId);
      const { gatewayPersistence: _effectivePersistence, ...policyInput } = persistence.policy;
      const translatedPolicy = normalizeExecutionPolicy({
        ...policyInput,
        sideEffect,
        sideEffectPolicy: sideEffect === "external_write" ? "allow_external" : "allow_workspace"
      }, { provider });
      const payload = await executionService.execute({
        requestId: randomUUID(),
        publicOperation: name,
        responseMode: "sync",
        route: { mode: "manual", provider, operationId: definition.operationId },
        arguments: boundContinuation.arguments,
        policy: translatedPolicy,
        modelPolicy: requestedModel ? "exact" : "provider_default",
        ...(boundContinuation.sessionBinding ? { sessionBinding: boundContinuation.sessionBinding } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        ...(configuredEffort ? { effort: configuredEffort } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {})
      });
      return toCompactExecutionResult(payload);
    } catch (error) {
      if (error instanceof SessionError) {
        const unavailable: ExecutionCanonicalResult = {
          contractVersion: "1.0",
          requestId: randomUUID(),
          operation: name,
          provider,
          ok: false,
          code: "session_continuation_unavailable",
          phase: "session",
          message: "The supplied Gateway session is not continuable.",
          retryable: false,
          warnings: [],
          artifact: null
        };
        return toCompactExecutionResult(unavailable);
      }
      return jsonResult(makeGatewayError({
        code: "unsupported_field",
        provider,
        message: "Compatibility facade translation failed."
      }), true, optionSecrets);
    }
  }

  try {
    const providerOptions = providerOptionsFor(provider, options);
    const adapter = getProvider(provider, providerOptions);
    const command = prepareCommand(definition, adapter, args);
    const persistence = resolveRequestPersistence(definition, options);
    command.argv.push(...persistence.additionalArgv);
    const secrets = knownSecrets([
      ...(options.knownSecrets ?? []),
      ...Object.values(command.env ?? {}).filter((value): value is string => typeof value === "string" && value.length > 0)
    ]);
    activeSecrets = secrets;
    if (options.config?.timeouts?.requestMs) {
      command.timeoutMs = options.config.timeouts.requestMs;
    }
    const runner = options.runner ?? providerOptions.runner;
    const continuationRequested = wantsContinueLatest(provider, args);
    if (continuationRequested && !options.sessionStore) {
      throw new SessionError("session_continuation_unavailable");
    }
    const lease = continuationRequested
      ? options.sessionStore!.beginContinueLatest(provider, command.cwd)
      : undefined;
    const leaseAbort = new AbortController();
    let leaseFailure: unknown;
    let leaseRenewal: ReturnType<typeof setInterval> | undefined;
    const throwIfLeaseLost = () => {
      if (leaseFailure) throw leaseFailure;
    };
    try {
      if (lease) bindExactContinuation(provider, command, lease);
      if (lease?.renewAfterMs) {
        leaseRenewal = setInterval(() => {
          try {
            options.sessionStore?.renewContinueLatest(lease.token);
          } catch (error) {
            leaseFailure = error;
            leaseAbort.abort(error);
          }
        }, lease.renewAfterMs);
        leaseRenewal.unref?.();
      }
      const artifactStore = new ArtifactStore({ baseDir: options.artifactBaseDir, knownSecrets: secrets.values });
      const paths = await artifactStore.createRun();
      throwIfLeaseLost();
      const run = runner ? await runner(command) : await runProcess(command, {
        ...options.processOptions,
        signal: options.signal ? AbortSignal.any([options.signal, leaseAbort.signal]) : leaseAbort.signal
      });
      throwIfLeaseLost();
      // Revalidate ownership at the process boundary even if a custom runner
      // completes before the interval callback has had a chance to execute.
      if (lease) options.sessionStore!.renewContinueLatest(lease.token);
      options.onProcessSettled?.(run);
      const warnings = warningsFor(provider, args);
      let payload: Record<string, unknown>;
      try {
        const result = resultPayload(definition.operationId, provider, run, warnings, paths, secrets, args);
        throwIfLeaseLost();
        payload = result.payload;
        const session = recordSession(
          options.sessionStore,
          definition,
          command.cwd,
          args,
          result.sessionSource ?? firstStructuredRecord(payload.structured),
          options,
          lease
        );
        if (session) (payload.metadata as Record<string, unknown>).session = session;
      } catch (error) {
        if (error instanceof SessionError) throw error;
        payload = parseFailurePayload(provider, run, error, paths);
        await artifactStore.writeManifest(
          paths,
          invocationManifest(definition, command, run, payload, paths, secrets, options.artifactRevisions)
        );
        throwIfLeaseLost();
        return jsonResult(payload, true, secrets);
      }
      await artifactStore.writeManifest(
        paths,
        invocationManifest(definition, command, run, payload, paths, secrets, options.artifactRevisions)
      );
      throwIfLeaseLost();
      return jsonResult(payload, run.exitCode !== 0 || run.timedOut, secrets);
    } finally {
      if (leaseRenewal) clearInterval(leaseRenewal);
      if (lease) {
        options.sessionStore?.endContinueLatest(provider, lease.token);
      }
    }
  } catch (error) {
    if (error instanceof PersistencePolicyError) {
      return requestPersistencePreflightFailure(provider, error);
    }
    if (error instanceof SessionError) {
      const code = error.code === "session_busy" ? "provider_busy" : "session_continuation_unavailable";
      return jsonResult(makeGatewayError({
        code,
        message: error.message,
        provider
      }), true, activeSecrets);
    }
    return jsonResult(
      makeGatewayError({
        code: "unsupported_field",
        message: "Request preparation or execution failed.",
        provider
      }),
      true,
      activeSecrets
    );
  }
}

function toCompactExecutionResult(payload: Awaited<ReturnType<Pick<ExecutionService, "execute">["execute"]>>): CallToolResult {
  return {
    ...(payload.ok ? {} : { isError: true }),
    structuredContent: payload as unknown as Record<string, unknown>,
    content: [{ type: "text", text: JSON.stringify(payload) }]
  };
}

function recordSession(
  sessionStore: SessionStore | undefined,
  definition: RequestToolDefinition,
  cwd: string,
  args: unknown,
  parsed: Record<string, unknown> | undefined,
  options: RequestToolOptions,
  continuation?: ContinueLease
): unknown {
  if (!sessionStore) return undefined;
  const provider = definition.provider;
  const persistence = options.persistenceResolution;
  const requestedModel = options.config?.providers[provider].model ?? null;
  const metadata = {
    driverId: persistence?.driverId ?? DEFAULT_DRIVER_IDS[definition.name],
    modelPolicy: requestedModel ? "exact" : "provider_default",
    requestedModel,
    actualModel: parsed && typeof parsed.model === "string" ? parsed.model : null,
    effort: options.config?.providers[provider].effort ?? null,
    executionAccessProfile: persistence ? {
      workspaceScope: persistence.policy.workspaceScope,
      memory: persistence.policy.memory,
      sandboxStrength: persistence.policy.requiredSandboxStrength,
      sideEffect: persistence.policy.sideEffect
    } : {},
    policyRevision: options.artifactRevisions?.policy ?? "policy-compat-v1",
    providerFingerprint: persistence?.fingerprint ?? options.resolveProviderFingerprint?.(provider) ??
      options.artifactRevisions?.driver ?? PROVIDER_ADAPTER_REVISION,
    sensitivity: persistence?.policy.sensitivity ?? "internal"
  };

  if (provider === "agy") {
    const callerConversation = isRecord(args) && typeof args.conversation === "string"
      ? args.conversation
      : undefined;
    const agyConversation = callerConversation ?? continuation?.nativeConversationId;
    return sessionStore.recordAgyConversation({
      cwd,
      ...(continuation?.gatewaySessionId ? { gatewaySessionId: continuation.gatewaySessionId } : {}),
      ...(agyConversation ? { conversation: agyConversation } : {}),
      ...(continuation?.token ? { continuationToken: continuation.token } : {}),
      metadata
    });
  }

  const callerNativeSessionId = isRecord(args) && typeof args.sessionId === "string"
    ? args.sessionId
    : continuation?.nativeSessionId;
  if (!parsed && !callerNativeSessionId && !continuation?.nativeConversationId) return undefined;

  return sessionStore.recordParsedNativeIds({
    provider,
    cwd,
    ...(continuation?.gatewaySessionId ? { gatewaySessionId: continuation.gatewaySessionId } : {}),
    ...(continuation?.token ? { continuationToken: continuation.token } : {}),
    parsed: parsed ?? {},
    ...(callerNativeSessionId ? { callerNativeSessionId } : {}),
    ...(continuation?.nativeConversationId
      ? { callerNativeConversationId: continuation.nativeConversationId }
      : {}),
    metadata
  });
}
