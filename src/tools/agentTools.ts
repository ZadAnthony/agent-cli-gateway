import { randomUUID } from "node:crypto";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { CONTRACT_VERSION, toMcpToolResult, type ProviderId } from "../contracts/index.js";
import { capabilitySideEffect } from "../capabilities/registry.js";
import {
  type ExecutionCanonicalResult,
  type ExecutionCreateRequest,
  type ExecutionSessionBinding,
  type ExecutionService
} from "../execution/service.js";
import { hostPrivilegePolicyPatch, type HostPrivilegedRouting } from "../policy/evaluate.js";
import { normalizeExecutionPolicy } from "../policy/normalize.js";
import type { SessionService } from "../sessions/service.js";

const providers = ["claude", "codex", "grok", "agy"] as const;

const AgentArgsSchema = z.object({
  prompt: z.string().min(1),
  arguments: z.record(z.unknown()).optional(),
  responseMode: z.enum(["sync", "async"]).default("sync"),
  /** Defaults to auto when omitted; becomes manual when provider is set without an explicit mode. */
  routingMode: z.enum(["manual", "agent", "auto"]).optional(),
  provider: z.enum(providers).optional(),
  operationId: z.string().min(1).optional(),
  routePlanId: z.string().min(1).optional(),
  candidateId: z.string().min(1).optional(),
  requestHash: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).optional(),
  modelPolicy: z.enum(["exact", "provider_default"]).optional(),
  /** Alias accepted for product simplicity; mapped to requestedModel. */
  model: z.string().min(1).optional(),
  requestedModel: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  policy: z.record(z.unknown()).optional()
}).strict().superRefine((input, context) => {
  const routingMode = input.routingMode ?? (input.provider ? "manual" : "auto");
  if (routingMode === "manual" && !input.provider) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["provider"], message: "manual routing requires provider" });
  }
  if (routingMode === "agent" && (!input.routePlanId || !input.candidateId || !input.requestHash)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["routePlanId"], message: "agent routing requires exact plan identity" });
  }
  if (routingMode !== "manual" && input.operationId) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["operationId"], message: "operationId is a manual-routing field" });
  }
  if (routingMode === "auto" && input.provider) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["provider"], message: "provider requires manual routing (omit routingMode or set routingMode=manual)" });
  }
  if (routingMode !== "agent" && (input.routePlanId || input.candidateId || input.requestHash)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["routePlanId"], message: "plan identity is an agent-routing field" });
  }
});

const warningSchema = {
  type: "object",
  properties: {
    code: { type: "string" },
    message: { type: "string" },
    details: { type: "object" }
  },
  required: ["code", "message"],
  additionalProperties: false
};

export const stableExecutionOutputSchema = {
  type: "object",
  oneOf: [
    {
      type: "object",
      properties: {
        contractVersion: { type: "string", const: CONTRACT_VERSION },
        requestId: { type: "string" },
        operation: { type: "string" },
        provider: { type: "string", enum: providers },
        ok: { type: "boolean", const: true },
        warnings: { type: "array", items: warningSchema },
        job: {
          type: "object",
          properties: { jobId: { type: "string" }, state: { type: "string" } },
          required: ["jobId", "state"],
          additionalProperties: false
        },
        value: {
          type: "object",
          properties: {
            text: { type: "string" },
            structured: {},
            actualModel: { type: "string" },
            artifact: {
              type: "object",
              properties: { manifestId: { type: "string" } },
              required: ["manifestId"],
              additionalProperties: false
            },
            session: {
              type: "object",
              properties: { gatewaySessionId: { type: "string" } },
              required: ["gatewaySessionId"],
              additionalProperties: false
            }
          },
          additionalProperties: false
        }
      },
      required: ["contractVersion", "requestId", "operation", "provider", "ok", "warnings", "job"],
      additionalProperties: false
    },
    {
      type: "object",
      properties: {
        contractVersion: { type: "string", const: CONTRACT_VERSION },
        requestId: { type: "string" },
        operation: { type: "string" },
        provider: { type: "string", enum: providers },
        ok: { type: "boolean", const: false },
        code: { type: "string" },
        phase: { type: "string" },
        message: { type: "string" },
        retryable: { type: "boolean" },
        warnings: { type: "array", items: warningSchema },
        details: {
          type: "object",
          properties: {
            reason: { type: "string" },
            jobId: { type: "string" },
            state: { type: "string" },
            alternatives: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  provider: { type: "string", enum: providers },
                  operationId: { type: "string" },
                  driverId: { type: "string" }
                },
                required: ["provider", "operationId", "driverId"],
                additionalProperties: false
              }
            }
          },
          additionalProperties: false
        },
        artifact: {
          anyOf: [
            { type: "null" },
            {
              type: "object",
              properties: { manifestId: { type: "string" } },
              required: ["manifestId"],
              additionalProperties: false
            }
          ]
        }
      },
      required: [
        "contractVersion", "requestId", "operation", "ok", "code", "phase",
        "message", "retryable", "warnings", "artifact"
      ],
      additionalProperties: false
    }
  ]
} as const;

const inputSchema = {
  type: "object" as const,
  properties: {
    prompt: { type: "string", minLength: 1 },
    arguments: { type: "object" },
    responseMode: { type: "string", enum: ["sync", "async"] },
    routingMode: {
      type: "string",
      enum: ["manual", "agent", "auto"],
      description: "Optional. Defaults to auto, or manual when provider is set."
    },
    provider: { type: "string", enum: providers },
    operationId: { type: "string", minLength: 1 },
    routePlanId: { type: "string", minLength: 1 },
    candidateId: { type: "string", minLength: 1 },
    requestHash: { type: "string", minLength: 1 },
    idempotencyKey: { type: "string", minLength: 1 },
    modelPolicy: { type: "string", enum: ["exact", "provider_default"] },
    model: { type: "string", minLength: 1, description: "Preferred model id (alias of requestedModel)." },
    requestedModel: { type: "string", minLength: 1 },
    effort: {
      type: "string",
      minLength: 1,
      description:
        "Reasoning effort when supported. Claude: low|medium|high|max. Codex: model_reasoning_effort via -c (e.g. low|medium|high). Grok: --reasoning-effort value."
    },
    sessionId: { type: "string", minLength: 1 },
    policy: { type: "object" }
  },
  required: ["prompt"],
  additionalProperties: false
};

function inputSchemaFor(name: string): Tool["inputSchema"] {
  return {
    ...inputSchema,
    properties: {
      ...inputSchema.properties,
      routingMode: {
        type: "string",
        enum: name === "agent_run" ? ["manual", "agent", "auto"] : ["manual", "auto"],
        description: "Optional. Defaults to auto, or manual when provider is set."
      }
    },
    ...(name === "agent_continue" || name === "agent_fork"
      ? { required: ["prompt", "sessionId"] }
      : { required: ["prompt"] })
  };
}

export const agentTools: Tool[] = ["agent_run", "agent_continue", "agent_fork"].map(name => ({
  name,
  title: name.split("_").map(part => part[0]!.toUpperCase() + part.slice(1)).join(" "),
  description: name === "agent_run"
    ? "One-shot agent call against an installed CLI. Optional provider/model/effort (Claude: --effort; Codex: model_reasoning_effort; Grok: --reasoning-effort). routingMode defaults to auto."
    : name === "agent_continue"
      ? "Multi-turn continue using a gateway sessionId from a prior agent_run (Claude, Codex, Grok, Agy)."
      : "Fork a Codex gateway session into a new native thread.",
  inputSchema: inputSchemaFor(name),
  outputSchema: stableExecutionOutputSchema as Tool["outputSchema"],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true
  }
}));

export interface AgentToolOptions {
  executionService?: Pick<ExecutionService, "execute">;
  resolveExecutionService?: () => Pick<ExecutionService, "execute"> | undefined;
  sessionService?: Pick<SessionService, "requireContinuable">;
  resolveSessionService?: () => Pick<SessionService, "requireContinuable"> | undefined;
  requestId?: () => string;
  hostPrivilegedRouting?: HostPrivilegedRouting;
}

function result(payload: ExecutionCanonicalResult): CallToolResult {
  return toMcpToolResult(payload as never);
}

/** Append a short next-step hint for common user-facing failures. */
export function withRemediation(message: string, code?: string): string {
  const lower = message.toLowerCase();
  if (code === "session_continuation_unavailable" || lower.includes("not continuable") || lower.includes("session")) {
    return `${message} Next: call agent_run again (one-shot), or use a sessionId returned by a prior successful agent_run.`;
  }
  if (lower.includes("not logged") || lower.includes("authentication") || lower.includes("auth")) {
    return `${message} Next: log in with the provider CLI (claude / codex login / grok / agy), then re-run doctor.`;
  }
  if (lower.includes("binary") || lower.includes("not found") || lower.includes("enoent")) {
    return `${message} Next: install the CLI on PATH, or set providers.<id>.binary in config.`;
  }
  if (lower.includes("unavailable") || lower.includes("no eligible")) {
    return `${message} Next: run \`npx -y agent-cli-gateway doctor\` and fix missing/login issues.`;
  }
  return message;
}

function validationError(name: string, requestId: string, message: string): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId,
    operation: name,
    ok: false,
    code: "unsupported_field",
    phase: "validation",
    message: withRemediation(message, "unsupported_field"),
    retryable: false,
    warnings: [],
    artifact: null
  });
}

function sessionError(name: string, requestId: string, message: string): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId,
    operation: name,
    ok: false,
    code: "session_continuation_unavailable",
    phase: "session",
    message: withRemediation(message, "session_continuation_unavailable"),
    retryable: false,
    warnings: [],
    artifact: null
  });
}

/** Resolve the durable operation for continue/fork from the session provider. */
export function operationFor(
  name: string,
  provider: ProviderId | undefined,
  requested?: string
): string | undefined {
  if (requested) return requested;
  if (!provider) return undefined;
  if (name === "agent_continue") {
    if (provider === "agy") return "agy.resume_session";
    if (provider === "claude") return "claude.resume_session";
    if (provider === "codex") return "codex.resume_session";
    if (provider === "grok") return "grok.resume_session";
    return undefined;
  }
  if (name === "agent_fork") return provider === "codex" ? "codex.fork_session" : undefined;
  return `${provider}.request`;
}

/**
 * Product-default side effects for routing eligibility.
 * Compatibility treats baseline *.request as read_only at the router boundary;
 * calling with workspace_write would self-deny ("Trusted operation requirements exceed caller policy").
 */
function defaultSideEffect(operationId: string | undefined): "workspace_write" | "external_write" | "read_only" {
  if (!operationId) return "read_only";
  if (
    operationId === "claude.request" ||
    operationId === "codex.request" ||
    operationId === "grok.request" ||
    operationId === "claude.resume_session" ||
    operationId === "codex.resume_session" ||
    operationId === "grok.resume_session"
  ) {
    return "read_only";
  }
  try {
    return capabilitySideEffect(operationId);
  } catch {
    return "read_only";
  }
}

function nativeIdForSession(session: {
  provider: ProviderId;
  nativeSessionId?: string;
  nativeConversationId?: string;
}): string | undefined {
  // Codex/Agy store native conversation ids; accept either field for robustness.
  if (session.provider === "codex" || session.provider === "agy") {
    return session.nativeConversationId ?? session.nativeSessionId;
  }
  return session.nativeSessionId ?? session.nativeConversationId;
}

export async function callAgentTool(
  name: string,
  args: unknown,
  options: AgentToolOptions
): Promise<CallToolResult> {
  const requestId = options.requestId?.() ?? randomUUID();
  if (!agentTools.some(tool => tool.name === name)) return validationError(name, requestId, `Unknown Agent tool: ${name}`);
  const parsed = AgentArgsSchema.safeParse(args ?? {});
  if (!parsed.success) return validationError(name, requestId, "Agent input does not match the schema.");
  if ((name === "agent_continue" || name === "agent_fork") && !parsed.data.sessionId) {
    return validationError(name, requestId, `${name} requires a verified Gateway session id.`);
  }
  const routingMode = parsed.data.routingMode ?? (parsed.data.provider ? "manual" : "auto");
  if (name !== "agent_run" && routingMode === "agent") {
    return validationError(name, requestId, `${name} does not support agent-selected routing.`);
  }
  const service = options.resolveExecutionService?.() ?? options.executionService;
  if (!service) {
    return toMcpToolResult({
      contractVersion: CONTRACT_VERSION,
      requestId,
      operation: name,
      ok: false,
      code: "capability_unavailable",
      phase: "runtime",
      message: "The durable execution service is unavailable.",
      retryable: false,
      warnings: [],
      artifact: null
    });
  }

  let provider = parsed.data.provider;
  let sessionBinding: ExecutionSessionBinding | undefined;
  let sessionProvider: ProviderId | undefined;

  if (name === "agent_continue" || name === "agent_fork") {
    const sessions = options.resolveSessionService?.() ?? options.sessionService;
    if (!sessions) return sessionError(name, requestId, "The durable Gateway session service is unavailable.");
    try {
      const session = sessions.requireContinuable(parsed.data.sessionId!);
      sessionProvider = session.provider;
      if (name === "agent_fork" && session.provider !== "codex") {
        return sessionError(name, requestId, "agent_fork currently requires a Codex gateway session.");
      }
      if (routingMode === "manual" && provider && provider !== session.provider) {
        return sessionError(name, requestId, `Session belongs to ${session.provider}, not ${provider}.`);
      }
      provider = session.provider;
      const nativeId = nativeIdForSession(session);
      if (!nativeId) return sessionError(name, requestId, "The Gateway session has no native identity to continue.");
      sessionBinding = {
        gatewaySessionId: session.gatewaySessionId,
        provider: session.provider,
        providerFingerprint: session.providerFingerprint,
        ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
        ...(session.nativeConversationId ? { nativeConversationId: session.nativeConversationId } : {})
      };
    } catch {
      return sessionError(name, requestId, "The supplied Gateway session is not continuable.");
    }
  }

  const operationId = operationFor(name, provider ?? sessionProvider, parsed.data.operationId);
  if (routingMode === "manual" && !operationId) {
    return validationError(name, requestId, `The selected provider has no ${name} operation.`);
  }
  if (name === "agent_continue" && routingMode === "manual" && operationId &&
      !["agy.resume_session", "claude.resume_session", "codex.resume_session", "grok.resume_session"].includes(operationId)) {
    return validationError(name, requestId, "agent_continue requires a resume_session operation for the session provider.");
  }
  if (name === "agent_fork" && routingMode === "manual" && operationId !== "codex.fork_session") {
    return validationError(name, requestId, "agent_fork currently requires the Codex fork operation.");
  }

  const requestedModel = parsed.data.requestedModel ?? parsed.data.model;
  const modelPolicy = requestedModel
    ? "exact"
    : (parsed.data.modelPolicy ?? "provider_default");

  const sideEffect = defaultSideEffect(operationId);
  try {
    const policyProvider = provider ?? (name === "agent_continue" ? "claude" : "codex");
    const callerPolicy = parsed.data.policy ?? {};
    const policy = normalizeExecutionPolicy({
      sideEffect,
      sideEffectPolicy: sideEffect === "external_write" ? "allow_external" : "allow_workspace",
      ...callerPolicy,
      continuationIntent: name !== "agent_run",
      gatewayPersistenceMode: parsed.data.responseMode === "async"
        ? (callerPolicy.gatewayPersistenceMode ?? "durable") as "auto" | "ephemeral" | "durable"
        : (callerPolicy.gatewayPersistenceMode ?? "auto") as "auto" | "ephemeral" | "durable",
      requiresDurablePersistence: parsed.data.responseMode === "async",
      ...hostPrivilegePolicyPatch(
        policyProvider,
        options.hostPrivilegedRouting ?? "disabled",
        routingMode,
        callerPolicy.riskAcknowledgement
      )
    }, { provider: policyProvider, continuation: name !== "agent_run" });

    // Multi-turn always binds to the session provider (manual). One-shot uses caller routing.
    const route = name !== "agent_run"
      ? { mode: "manual" as const, provider: provider!, operationId: operationId! }
      : routingMode === "manual"
        ? { mode: "manual" as const, provider: provider!, operationId: operationId! }
        : routingMode === "agent"
          ? {
              mode: "agent" as const,
              routePlanId: parsed.data.routePlanId!,
              candidateId: parsed.data.candidateId!,
              requestHash: parsed.data.requestHash!
            }
          : { mode: "auto" as const };

    const nativeId = sessionBinding
      ? (sessionBinding.nativeConversationId ?? sessionBinding.nativeSessionId)
      : undefined;
    const sessionArguments = name === "agent_continue" && nativeId
      ? (provider === "agy"
          ? { conversation: nativeId }
          : { sessionId: nativeId }) // claude / codex / grok
      : name === "agent_fork" && nativeId
        ? { sessionId: nativeId }
        : {};

    const execution: ExecutionCreateRequest = {
      requestId,
      publicOperation: name,
      responseMode: parsed.data.responseMode,
      route,
      arguments: {
        ...parsed.data.arguments,
        prompt: parsed.data.prompt,
        ...sessionArguments
      },
      policy,
      modelPolicy,
      contextTransferMode: policy.context.mode === "auto" ? "task_only" : policy.context.mode,
      ...(sessionBinding ? { sessionBinding } : {}),
      ...(requestedModel ? { requestedModel } : {}),
      ...(parsed.data.effort ? { effort: parsed.data.effort } : {}),
      ...(parsed.data.idempotencyKey ? { idempotencyKey: parsed.data.idempotencyKey } : {})
    };
    return result(await service.execute(execution));
  } catch {
    return validationError(name, requestId, "Agent policy or execution input is invalid.");
  }
}
