import { randomUUID } from "node:crypto";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { CapabilityRegistry } from "../capabilities/registry.js";
import { CONTRACT_VERSION, toMcpToolResult } from "../contracts/index.js";
import { isExecutableOperation, type ExecutionService } from "../execution/service.js";
import { hostPrivilegePolicyPatch, type HostPrivilegedRouting } from "../policy/evaluate.js";
import { normalizeExecutionPolicy } from "../policy/normalize.js";
import { SessionError, type SessionService } from "../sessions/service.js";
import { stableExecutionOutputSchema } from "./agentTools.js";
import {
  bindUnifiedContinuation,
  isExactOperationInput,
  requestToolDefinitions
} from "./requestTools.js";

const semanticNames = new Set([
  "claude_request",
  "claude_structured_request",
  "codex_exec",
  "codex_review",
  "codex_fork_session",
  "codex_generate_image",
  "grok_request",
  "grok_x_search",
  "grok_generate_image",
  "grok_edit_image",
  "grok_generate_video",
  "agy_request",
  "agy_resume_conversation"
]);

const mediaOperationIds = new Set([
  "codex.generate_image",
  "grok.generate_image",
  "grok.edit_image",
  "grok.generate_video"
]);

export function isProviderSemanticToolName(name: string): boolean {
  return name === "provider_native_invoke" || semanticNames.has(name);
}

const NativeInvokeSchema = z.object({
  operationId: z.string().min(1),
  inputSchemaVersion: z.string().min(1),
  input: z.record(z.unknown()),
  responseMode: z.enum(["sync", "async"]).default("sync"),
    idempotencyKey: z.string().min(1).optional(),
  policy: z.record(z.unknown()).optional()
}).strict();

export interface ProviderSemanticToolOptions {
  capabilities: CapabilityRegistry;
  operationAvailable?: (operationId: string) => boolean;
  executionService?: Pick<ExecutionService, "execute">;
  resolveExecutionService?: () => Pick<ExecutionService, "execute"> | undefined;
  sessionService?: Pick<SessionService, "requireContinuable">;
  resolveSessionService?: () => Pick<SessionService, "requireContinuable"> | undefined;
  /** When compatibility, prompt-only facades use read_only policy. */
  executionMode?: "compatibility" | "strict";
  /** Workspace-level host-privilege trust (defaults to disabled when omitted). */
  hostPrivilegedRouting?: HostPrivilegedRouting;
}

function nativeTool(): Tool {
  return {
    name: "provider_native_invoke",
    title: "Provider Native Invoke",
    description: "Invoke one exact cataloged operation using its versioned input; arbitrary argv and protocol methods are rejected.",
    inputSchema: {
      type: "object",
      properties: {
        operationId: { type: "string", minLength: 1 },
        inputSchemaVersion: { type: "string", minLength: 1 },
        input: { type: "object" },
        responseMode: { type: "string", enum: ["sync", "async"] },
        idempotencyKey: {
          type: "string",
          minLength: 1,
          description: "Required for async or non-read-only operations, including every media operation."
        },
        policy: { type: "object" }
      },
      required: ["operationId", "inputSchemaVersion", "input"],
      additionalProperties: false
    },
    outputSchema: stableExecutionOutputSchema as Tool["outputSchema"],
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  };
}

export function buildProviderSemanticTools(
  registry: CapabilityRegistry,
  operationAvailable?: (operationId: string) => boolean
): Tool[] {
  const registered = new Set(registry.registeredOperations());
  const semantic = requestToolDefinitions
    .filter(definition => semanticNames.has(definition.name))
    .filter(definition => {
      const descriptor = registry.get(definition.operationId);
      return Boolean(
        descriptor && registered.has(definition.operationId) && descriptor.disposition === "exposed" &&
        (operationAvailable ? operationAvailable(definition.operationId) : descriptor.availability === "available")
      );
    })
    .map(definition => {
      const providerProperties = { ...definition.inputSchema.properties };
      let required = [...(definition.inputSchema.required ?? [])];
      if (definition.operationId === "codex.fork_session") {
        delete providerProperties.forkLast;
        required = [...new Set([...required, "sessionId"])];
      }
      if (definition.operationId === "agy.resume_session") {
        delete providerProperties.continue;
        required = [...new Set([...required, "conversation"])];
      }
      return ({
      name: definition.name,
      title: definition.title,
      description: definition.description,
      inputSchema: {
        ...definition.inputSchema,
        properties: {
          ...providerProperties,
          responseMode: { type: "string", enum: ["sync", "async"] },
          idempotencyKey: definition.prepare === "media"
            ? {
                type: "string",
                minLength: 1,
                description: "Required for media operations."
              }
            : { type: "string", minLength: 1 },
          policy: { type: "object" }
        },
        required: definition.prepare === "media"
          ? [...new Set([...required, "idempotencyKey"])]
          : required,
        additionalProperties: false
      },
      outputSchema: stableExecutionOutputSchema as Tool["outputSchema"],
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
      } satisfies Tool);
    });
  return [nativeTool(), ...semantic];
}

function error(
  name: string,
  code: "unsupported_field" | "capability_unavailable" | "capability_gated" | "session_continuation_unavailable",
  message: string
): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId: randomUUID(),
    operation: name,
    ok: false,
    code,
    phase: "validation",
    message,
    retryable: false,
    warnings: [],
    artifact: null
  });
}

function exactInput(operationId: string, input: Record<string, unknown>): boolean {
  return isExactOperationInput(operationId, input);
}

export async function callProviderSemanticTool(
  name: string,
  args: unknown,
  options: ProviderSemanticToolOptions
): Promise<CallToolResult> {
  const service = options.resolveExecutionService?.() ?? options.executionService;
  if (!service) return error(name, "capability_unavailable", "The durable execution service is unavailable.");
  let operationId: string;
  let input: Record<string, unknown>;
  let responseMode: "sync" | "async" = "sync";
  let idempotencyKey: string | undefined;
  let policyInput: Record<string, unknown> = {};
  if (name === "provider_native_invoke") {
    const parsed = NativeInvokeSchema.safeParse(args ?? {});
    if (!parsed.success) return error(name, "unsupported_field", "Native invoke input does not match the strict schema.");
    operationId = parsed.data.operationId;
    input = parsed.data.input;
    responseMode = parsed.data.responseMode;
    idempotencyKey = parsed.data.idempotencyKey;
    policyInput = parsed.data.policy ?? {};
    const descriptor = options.capabilities.get(operationId);
    if (!descriptor || descriptor.inputSchemaVersion !== parsed.data.inputSchemaVersion ||
        descriptor.disposition !== "exposed" ||
        (options.operationAvailable ? !options.operationAvailable(operationId) : descriptor.availability !== "available") ||
        !options.capabilities.registeredOperations().includes(operationId)) {
      return error(name, descriptor?.maturity === "gated" ? "capability_gated" : "capability_unavailable", "The exact cataloged operation is not callable.");
    }
    if (!isExecutableOperation(operationId) || !exactInput(operationId, input)) {
      return error(name, "unsupported_field", "The operation input is not an exact versioned adapter input.");
    }
  } else {
    const definition = requestToolDefinitions.find(candidate => candidate.name === name);
    if (!definition || !semanticNames.has(name)) return error(name, "unsupported_field", `Unknown semantic tool: ${name}`);
    operationId = definition.operationId;
    input = args && !Array.isArray(args) && typeof args === "object" ? structuredClone(args) as Record<string, unknown> : {};
    if (input.responseMode !== undefined && input.responseMode !== "sync" && input.responseMode !== "async") {
      return error(name, "unsupported_field", "Semantic responseMode is invalid.");
    }
    if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length === 0)) {
      return error(name, "unsupported_field", "Semantic idempotencyKey is invalid.");
    }
    if (input.policy !== undefined && (!input.policy || Array.isArray(input.policy) || typeof input.policy !== "object")) {
      return error(name, "unsupported_field", "Semantic policy is invalid.");
    }
    responseMode = input.responseMode === "async" ? "async" : "sync";
    idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined;
    policyInput = input.policy as Record<string, unknown> | undefined ?? {};
    delete input.responseMode;
    delete input.idempotencyKey;
    delete input.policy;
    const descriptor = options.capabilities.get(operationId);
    if (!descriptor || descriptor.disposition !== "exposed" ||
        (options.operationAvailable ? !options.operationAvailable(operationId) : descriptor.availability !== "available") ||
        !options.capabilities.registeredOperations().includes(operationId)) {
      return error(name, descriptor?.maturity === "gated" ? "capability_gated" : "capability_unavailable", "The semantic operation is not callable.");
    }
    if (!exactInput(operationId, input)) return error(name, "unsupported_field", "Semantic input does not match the versioned schema.");
  }
  const descriptor = options.capabilities.get(operationId)!;
  try {
    const requestedModel = typeof input.model === "string" ? input.model : undefined;
    const effort = typeof input.effort === "string" ? input.effort : undefined;
    // Keep model/effort out of provider argv bags that reject unknown fields in exact mode.
    const operationInput = { ...input };
    delete operationInput.model;
    delete operationInput.effort;
    // Compatibility: allow model on agy via exact model binding (requestedModel), not argv field alone.
    if (descriptor.provider === "agy" && requestedModel) {
      operationInput.model = requestedModel;
    }
    const boundContinuation = bindUnifiedContinuation(
      operationId,
      operationInput,
      options.resolveSessionService?.() ?? options.sessionService
    );
    // Compatibility product path: prompt-only baseline facades use read_only so
    // catalog floors that over-declare write side-effects do not demand writable
    // roots. Media tools always need external write (artifact files).
    const mediaOperation = mediaOperationIds.has(operationId);
    const promptOnly = options.executionMode !== "strict" &&
      !mediaOperation &&
      typeof input.prompt === "string" &&
      Object.keys(input).every(key =>
        ["prompt", "workingDir", "disableWebSearch", "jsonSchema", "mode", "model", "effort"].includes(key)
      );
    const sideEffect = mediaOperation
      ? descriptor.sideEffect
      : promptOnly && name !== "agy_request" &&
      (descriptor.sideEffect === "workspace_write" || descriptor.sideEffect === "external_write")
      ? "read_only"
      : (policyInput.sideEffect as typeof descriptor.sideEffect | undefined) ?? descriptor.sideEffect;
    const effectivePolicyInput = { ...policyInput };
    if (mediaOperation) {
      delete effectivePolicyInput.sideEffect;
      delete effectivePolicyInput.sideEffectPolicy;
    }
    const hostRouting = options.hostPrivilegedRouting ?? "disabled";
    const policy = normalizeExecutionPolicy({
      gatewayPersistenceMode: "durable",
      sideEffect,
      sideEffectPolicy: sideEffect === "external_write"
        ? "allow_external"
        : sideEffect === "workspace_write" ? "allow_workspace" : "read_only",
      ...(sideEffect === "workspace_write" && !effectivePolicyInput.writableRoots
        ? { writableRoots: ["."] }
        : {}),
      ...effectivePolicyInput,
      ...hostPrivilegePolicyPatch(
        descriptor.provider,
        hostRouting,
        "manual",
        effectivePolicyInput.riskAcknowledgement
      )
    }, { provider: descriptor.provider });
    // Agy exact model still needs experimental opt-in in strict path; in compatibility
    // we pass requestedModel and let drivers emit --model best-effort.
    if (descriptor.provider === "agy" && requestedModel && options.executionMode === "strict") {
      return error(name, "unsupported_field", "Antigravity exact model in strict mode requires provider_native_invoke + experimental opt-in.");
    }
    if (!exactInput(operationId, boundContinuation.arguments) &&
        !(descriptor.provider === "agy" && requestedModel && options.executionMode !== "strict")) {
      // re-validate after model strip; agy model stays in args for compat argv
    }
    const result = await service.execute({
      requestId: randomUUID(),
      publicOperation: name,
      responseMode,
      route: { mode: "manual", provider: descriptor.provider, operationId },
      arguments: boundContinuation.arguments,
      policy,
      modelPolicy: requestedModel ? "exact" : "provider_default",
      ...(requestedModel ? { requestedModel } : {}),
      ...(effort ? { effort } : {}),
      ...(boundContinuation.sessionBinding ? { sessionBinding: boundContinuation.sessionBinding } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {})
    });
    return toMcpToolResult(result as never);
  } catch (caught) {
    if (caught instanceof SessionError) {
      return error(name, "session_continuation_unavailable", "The supplied Gateway session is not continuable.");
    }
    return error(name, "unsupported_field", "Semantic policy or execution input is invalid.");
  }
}
