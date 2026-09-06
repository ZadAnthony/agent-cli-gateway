import { randomUUID } from "node:crypto";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import Ajv from "ajv";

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
  type PersistenceResolutionInput
} from "../persistence/policy.js";
import { sensitiveExecutionGateReason } from "../policy/evaluate.js";
import { normalizeExecutionPolicy } from "../policy/normalize.js";
import { knownSecrets, redactKnownSecrets, type KnownSecretSet } from "../security/redact.js";
import type { SessionStore } from "../sessions/store.js";
import { SessionError, type SessionService } from "../sessions/service.js";
import type { ProviderId } from "../types.js";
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
  sessionStore?: SessionStore;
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
    description: "Run Experimental bounded Grok X search with exact opt-in and structured X-source validation.",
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

/**
 * Every dispatch names its own task directory.  The Gateway runs as a separate
 * process, so its working directory is unrelated to the caller's task and is
 * not a fallback for it.
 */
export const taskDirectoryProperty = {
  type: "string",
  minLength: 1,
  // agent_run rejects a relative path outright.  On this legacy surface a
  // relative path still resolves against the Gateway process directory, so the
  // description states what the caller should pass rather than what is enforced.
  description: "Working directory for this task. Pass an absolute path."
} as const;

/**
 * Codex compatibility tools already name their directory through workingDir;
 * every other tool names it through cwd.  Either way the caller must name one,
 * so a tool that accepts both requires one of the two rather than both.
 */
export function taskDirectoryRequirement(
  definition: RequestToolDefinition,
  required: readonly string[]
): { required: string[]; anyOf?: Array<{ required: string[] }> } {
  if (definition.inputSchema.properties?.workingDir) {
    return {
      required: [...required],
      anyOf: [{ required: ["cwd"] }, { required: ["workingDir"] }]
    };
  }
  return { required: [...new Set([...required, "cwd"])] };
}

export const requestTools: Tool[] = requestToolDefinitions.map(definition => ({
  name: definition.name,
  title: definition.title,
  description: definition.description,
  inputSchema: {
    ...definition.inputSchema,
    additionalProperties: false,
    properties: {
      ...definition.inputSchema.properties,
      cwd: taskDirectoryProperty,
      idempotencyKey: definition.prepare === "media"
        ? {
            type: "string",
            minLength: 1,
            description: "Required for media operations."
          }
        : { type: "string", minLength: 1 }
    },
    ...taskDirectoryRequirement(definition, definition.prepare === "media"
      ? [...new Set([...(definition.inputSchema.required ?? []), "idempotencyKey"])]
      : (definition.inputSchema.required ?? []))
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
  const { cwd, ...record } = input as Record<string, unknown>;
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.length === 0)) return false;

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
  })(record)) return false;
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

const AjvConstructor = Ajv as unknown as new (options: { allErrors: boolean; strict: boolean }) => {
  compile(schema: object): (input: unknown) => boolean;
};
const publicSchemaValidator = new AjvConstructor({ allErrors: true, strict: false });

export { sanitizeStructuredOutput } from "../execution/resultProjection.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

export async function callRequestTool(
  name: string,
  args: unknown,
  options: RequestToolOptions = {}
): Promise<CallToolResult> {
  const optionSecrets = knownSecrets(options.knownSecrets ?? []);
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
      message: "Grok X search requires the unified driver and structured X-source validator.",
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
  if (unifiedExecutionConfigured && options.config?.executionMode === "strict" &&
      provider === "agy" && isRecord(args) && args.model !== undefined) {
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
      const providerDefaultOnly = media || definition.operationId === "grok.x_search";
      const argumentModel = providerDefaultOnly
        ? undefined
        : isRecord(args) && typeof args.model === "string" ? args.model : undefined;
      const requestedModel = argumentModel;
      const effort = !providerDefaultOnly && typeof executionArguments.effort === "string"
        ? executionArguments.effort : undefined;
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
        sideEffectPolicy: sideEffect === "read_only" ? "read_only" :
          sideEffect === "external_write" ? "allow_external" : "allow_workspace"
      }, { provider });
      const payload = await executionService.execute({
        requestId: randomUUID(),
        publicOperation: name,
        responseMode: "sync",
        route: { mode: "manual", provider, operationId: definition.operationId },
        arguments: boundContinuation.arguments,
        policy: translatedPolicy,
        modelPolicy: requestedModel && options.config?.executionMode === "strict" ? "exact" : "provider_default",
        ...(boundContinuation.sessionBinding ? { sessionBinding: boundContinuation.sessionBinding } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        ...(effort ? { effort } : {}),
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

function toCompactExecutionResult(payload: Awaited<ReturnType<Pick<ExecutionService, "execute">["execute"]>>): CallToolResult {
  return {
    ...(payload.ok ? {} : { isError: true }),
    structuredContent: payload as unknown as Record<string, unknown>,
    content: [{ type: "text", text: JSON.stringify(payload) }]
  };
}
