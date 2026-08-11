import { randomUUID } from "node:crypto";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { capabilitySideEffect } from "../capabilities/registry.js";
import { CONTRACT_VERSION, toMcpToolResult } from "../contracts/index.js";
import { EventRepository } from "../events/repository.js";
import { EventError } from "../events/types.js";
import { JobRepository } from "../jobs/repository.js";
import type { DurableJobRecord } from "../jobs/types.js";
import { PersistencePolicyError } from "../persistence/policy.js";
import { normalizeExecutionPolicy } from "../policy/normalize.js";
import type { NormalizedExecutionPolicy } from "../policy/types.js";
import { makeGatewayError } from "../process/errors.js";
import { knownSecrets } from "../security/redact.js";
import { stableExecutionOutputSchema } from "./agentTools.js";
import {
  bindUnifiedContinuation,
  isRequestToolName,
  isExactOperationInput,
  operationIdForRequestTool,
  preflightRequestSensitivity,
  providerForRequestTool,
  requestPersistencePreflightFailure,
  requestToolDefinitions,
  requestToolRegistrationError,
  resolveRequestToolPolicy,
  sanitizeStructuredOutput,
  type RequestToolOptions,
  type RequestToolName
} from "./requestTools.js";

const JobIdArgsSchema = z.object({ jobId: z.string().min(1) }).strict();
const JobEventsArgsSchema = z.object({
  jobId: z.string().min(1),
  afterSequence: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).optional()
}).strict();
const JobStartArgsSchema = z.object({
  toolName: z.string().min(1),
  arguments: z.record(z.unknown()).optional(),
  idempotencyKey: z.string().min(1).optional()
}).strict();

export interface JobToolOptions extends RequestToolOptions {
  jobRepository?: JobRepository;
  resolveJobRepository?: () => JobRepository | undefined;
  eventRepository?: EventRepository;
  resolveEventRepository?: () => EventRepository | undefined;
}

const publicJobSchema = {
  type: "object",
  properties: {
    jobId: { type: "string" },
    state: { type: "string" },
    provider: { type: "string", enum: ["claude", "codex", "grok", "agy"] },
    operationId: { type: "string" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" }
  },
  required: ["jobId", "state", "createdAt", "updatedAt"],
  additionalProperties: false
} as const;

const publicStoredResultSchema = {
  anyOf: [
    { type: "null" },
    {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        text: { type: "string" },
        structured: {},
        actualModel: { type: "string" },
        code: { type: "string" },
        message: { type: "string" },
        retryable: { type: "boolean" },
        guidance: { type: "string" },
        details: {
          type: "object",
          properties: {
            reason: {
              type: "string",
              enum: [
                "legacy_binding_incomplete",
                "verified_binding_unavailable",
                "binding_manifest_mismatch",
                "unknown"
              ]
            }
          },
          required: ["reason"],
          additionalProperties: false
        },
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
      required: ["ok"],
      additionalProperties: false
    }
  ]
} as const;

const INCOMPATIBLE_JOB_REASONS = new Set([
  "legacy_binding_incomplete",
  "verified_binding_unavailable",
  "binding_manifest_mismatch"
]);

function publicIncompatibleReason(result: unknown): string {
  const outer = result && !Array.isArray(result) && typeof result === "object"
    ? result as Record<string, unknown>
    : undefined;
  const source = outer?.structuredContent && !Array.isArray(outer.structuredContent) &&
      typeof outer.structuredContent === "object"
    ? outer.structuredContent as Record<string, unknown>
    : outer;
  const details = source?.details && !Array.isArray(source.details) && typeof source.details === "object"
    ? source.details as Record<string, unknown>
    : undefined;
  const reason = details?.reason ?? source?.reason;
  return typeof reason === "string" && INCOMPATIBLE_JOB_REASONS.has(reason) ? reason : "unknown";
}

function publicIncompatibleResult(result: unknown): Record<string, unknown> {
  return {
    ok: false,
    code: "incompatible_job_version",
    message: "This queued job is incompatible with the current verified execution generation.",
    retryable: false,
    details: { reason: publicIncompatibleReason(result) },
    guidance: "Do not retry this job. Re-submit the request so Gateway can bind it to the current CLI and execution generation."
  };
}

const eventPayloadSchema = {
  type: "object",
  properties: {
    status: { type: "string" }, message: { type: "string" }, text: { type: "string" },
    toolName: { type: "string" }, phase: { type: "string" }, manifestId: { type: "string" },
    mimeType: { type: "string" }, size: { type: "number" }, sha256: { type: "string" },
    retentionClass: { type: "string" }, code: { type: "string" }, retryable: { type: "boolean" },
    state: { type: "string" }, reason: { type: "string" }, terminationConfirmed: { type: "boolean" }
  },
  additionalProperties: false
} as const;

const publicEventSchema = {
  type: "object",
  properties: {
    version: { type: "integer", const: 1 }, jobId: { type: "string" }, sequence: { type: "integer" },
    kind: { type: "string", enum: ["status", "message_delta", "tool", "artifact", "warning", "error", "completed"] },
    observedAt: { type: "string" }, payload: eventPayloadSchema
  },
  required: ["version", "jobId", "sequence", "kind", "observedAt", "payload"],
  additionalProperties: false
} as const;

function stableJobOutputSchema(name: string): Tool["outputSchema"] {
  const values: Record<string, unknown> = {
    job_list: {
      type: "object", properties: { jobs: { type: "array", items: publicJobSchema } },
      required: ["jobs"], additionalProperties: false
    },
    job_status: {
      type: "object", properties: { job: publicJobSchema }, required: ["job"], additionalProperties: false
    },
    job_cancel: {
      type: "object", properties: { job: publicJobSchema }, required: ["job"], additionalProperties: false
    },
    job_result: {
      type: "object", properties: { job: publicJobSchema, result: publicStoredResultSchema },
      required: ["job", "result"], additionalProperties: false
    },
    job_events: {
      type: "object",
      properties: {
        events: { type: "array", items: publicEventSchema },
        nextCursor: { anyOf: [{ type: "integer" }, { type: "null" }] }
      },
      required: ["events", "nextCursor"], additionalProperties: false
    }
  };
  const base = {
    contractVersion: { type: "string", const: CONTRACT_VERSION }, requestId: { type: "string" },
    operation: { type: "string", const: name }, ok: { type: "boolean" },
    warnings: { type: "array", items: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } }, required: ["code", "message"], additionalProperties: false } }
  };
  return {
    type: "object",
    oneOf: [
      {
        type: "object", properties: { ...base, ok: { type: "boolean", const: true }, value: values[name] },
        required: ["contractVersion", "requestId", "operation", "ok", "warnings", "value"], additionalProperties: false
      },
      {
        type: "object",
        properties: {
          ...base, ok: { type: "boolean", const: false }, code: { type: "string" }, phase: { type: "string" },
          message: { type: "string" }, retryable: { type: "boolean" }, details: { type: "object" },
          artifact: { anyOf: [{ type: "null" }, { type: "object", properties: { manifestId: { type: "string" } }, required: ["manifestId"], additionalProperties: false }] }
        },
        required: ["contractVersion", "requestId", "operation", "ok", "code", "phase", "message", "retryable", "warnings", "artifact"],
        additionalProperties: false
      }
    ]
  } as Tool["outputSchema"];
}

export const jobTools: Tool[] = [
  {
    name: "job_start", title: "Job Start",
    description: "Commit a restart-safe durable request and return its Gateway job id.",
    inputSchema: {
      type: "object",
      properties: {
        toolName: { type: "string" }, arguments: { type: "object" }, idempotencyKey: { type: "string" }
      },
      required: ["toolName", "idempotencyKey"],
      additionalProperties: false
    },
    outputSchema: stableExecutionOutputSchema as Tool["outputSchema"],
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  },
  {
    name: "job_list", title: "Job List",
    description: "List bounded public durable Gateway job state.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: stableJobOutputSchema("job_list"),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  ...["job_status", "job_result", "job_cancel"].map(name => ({
    name,
    title: name.split("_").map(part => part[0]!.toUpperCase() + part.slice(1)).join(" "),
    description: `${name.replace("_", " ")} for a durable Gateway job.`,
    inputSchema: {
      type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"], additionalProperties: false
    },
    outputSchema: stableJobOutputSchema(name),
    annotations: {
      readOnlyHint: name !== "job_cancel", destructiveHint: name === "job_cancel",
      idempotentHint: true, openWorldHint: false
    }
  } satisfies Tool)),
  {
    name: "job_events",
    title: "Job Events",
    description: "Return a bounded cursor page of normalized public events for a durable Gateway job.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        afterSequence: { type: "number", minimum: 0 },
        limit: { type: "number", minimum: 1, maximum: 1000 }
      },
      required: ["jobId"],
      additionalProperties: false
    },
    outputSchema: stableJobOutputSchema("job_events"),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }
];

function jsonResult(payload: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }]
  };
}

function executionPolicy(name: RequestToolName, options: JobToolOptions): NormalizedExecutionPolicy {
  const provider = providerForRequestTool(name)!;
  if (options.persistenceResolution?.policy) return options.persistenceResolution.policy;
  const operationId = operationIdForRequestTool(name)!;
  const sideEffect = capabilitySideEffect(operationId);
  return normalizeExecutionPolicy({
    gatewayPersistenceMode: options.config?.persistence.gatewayPersistenceMode ?? "durable",
    requiresDurablePersistence: true,
    sideEffect,
    sideEffectPolicy: sideEffect === "external_write" ? "allow_external" : "allow_workspace"
  }, { provider });
}

function publicJob(job: DurableJobRecord): Record<string, unknown> {
  const spec = job.operationSpec && !Array.isArray(job.operationSpec) && typeof job.operationSpec === "object"
    ? job.operationSpec as Record<string, unknown>
    : undefined;
  return {
    jobId: job.jobId,
    state: job.state,
    ...(typeof spec?.provider === "string" ? { provider: spec.provider } : {}),
    ...(typeof spec?.operationId === "string" ? { operationId: spec.operationId } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };
}

function publicStoredResult(
  result: unknown,
  job: DurableJobRecord,
  repository: JobRepository
): Record<string, unknown> | null {
  if (job.state === "incompatible") return publicIncompatibleResult(result);
  if (!result || Array.isArray(result) || typeof result !== "object") return null;
  const outer = result as Record<string, unknown>;
  const source = outer.structuredContent && !Array.isArray(outer.structuredContent) && typeof outer.structuredContent === "object"
    ? outer.structuredContent as Record<string, unknown>
    : outer;
  const output: Record<string, unknown> = { ok: source.ok === true };
  if (typeof source.text === "string") output.text = source.text;
  if (source.structured !== undefined) {
    const spec = job.operationSpec && !Array.isArray(job.operationSpec) && typeof job.operationSpec === "object"
      ? job.operationSpec as Record<string, unknown>
      : undefined;
    const operationId = typeof spec?.operationId === "string" ? spec.operationId : undefined;
    const envelope = repository.executionEnvelope(job.jobId);
    const payload = envelope.payload && !Array.isArray(envelope.payload) && typeof envelope.payload === "object"
      ? envelope.payload as Record<string, unknown>
      : undefined;
    if (!operationId) throw new Error("Stored result has no exact operation binding.");
    output.structured = sanitizeStructuredOutput(
      operationId,
      source.structured,
      knownSecrets([]),
      payload?.arguments
    );
  }
  if (typeof source.code === "string") output.code = source.code;
  if (typeof source.message === "string") output.message = source.message;
  const metadata = source.metadata;
  if (metadata && !Array.isArray(metadata) && typeof metadata === "object") {
    const actualModel = (metadata as Record<string, unknown>).actualModel;
    if (typeof actualModel === "string") output.actualModel = actualModel;
    const metadataSession = (metadata as Record<string, unknown>).session;
    if (metadataSession && !Array.isArray(metadataSession) && typeof metadataSession === "object" &&
        typeof (metadataSession as Record<string, unknown>).gatewaySessionId === "string") {
      output.session = { gatewaySessionId: (metadataSession as Record<string, unknown>).gatewaySessionId };
    }
  }
  const artifact = source.artifact;
  if (artifact && !Array.isArray(artifact) && typeof artifact === "object" &&
      typeof (artifact as Record<string, unknown>).manifestId === "string") {
    output.artifact = { manifestId: (artifact as Record<string, unknown>).manifestId };
  }
  const session = source.session;
  if (session && !Array.isArray(session) && typeof session === "object" &&
      typeof (session as Record<string, unknown>).gatewaySessionId === "string") {
    output.session = { gatewaySessionId: (session as Record<string, unknown>).gatewaySessionId };
  }
  return output;
}

function publicStoredWarnings(result: unknown): Array<{ code: string; message: string }> {
  if (!result || Array.isArray(result) || typeof result !== "object") return [];
  const outer = result as Record<string, unknown>;
  const source = outer.structuredContent && !Array.isArray(outer.structuredContent) && typeof outer.structuredContent === "object"
    ? outer.structuredContent as Record<string, unknown>
    : outer;
  if (!Array.isArray(source.warnings)) return [];
  return source.warnings.flatMap(warning => {
    if (!warning || Array.isArray(warning) || typeof warning !== "object") return [];
    const item = warning as Record<string, unknown>;
    return typeof item.code === "string" && typeof item.message === "string"
      ? [{ code: item.code, message: item.message }]
      : [];
  });
}

function stableJobResult(
  name: string,
  value: Record<string, unknown>,
  warnings: Array<{ code: string; message: string }> = []
): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId: randomUUID(),
    operation: name,
    ok: true,
    warnings,
    value
  });
}

function stableJobError(name: string, message: string, code = "capability_unavailable"): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId: randomUUID(),
    operation: name,
    ok: false,
    code,
    phase: "job",
    message,
    retryable: false,
    warnings: [],
    artifact: null
  });
}

export async function callJobTool(name: string, args: unknown, options: JobToolOptions = {}): Promise<CallToolResult> {
  const stable = Boolean(options.executionService || options.resolveExecutionService);
  try {
    const repository = options.resolveJobRepository
      ? options.resolveJobRepository()
      : options.jobRepository;
    const eventRepository = options.resolveEventRepository
      ? options.resolveEventRepository()
      : options.eventRepository;
    if (name === "job_start") {
      const loose = z.object({ toolName: z.string().min(1), arguments: z.record(z.unknown()).optional() }).parse(args ?? {});
      if (!isRequestToolName(loose.toolName)) {
        return jsonResult(makeGatewayError({ code: "unsupported_field", message: `Unknown request tool: ${loose.toolName}` }), true);
      }
      const provider = providerForRequestTool(loose.toolName)!;
      const policy = resolveRequestToolPolicy(options);
      const registrationError = requestToolRegistrationError(loose.toolName, loose.arguments ?? {}, policy);
      if (registrationError) return registrationError;
      try { preflightRequestSensitivity(loose.toolName, options); } catch (error) {
        if (error instanceof PersistencePolicyError) return requestPersistencePreflightFailure(provider, error);
        throw error;
      }
      const start = JobStartArgsSchema.parse(args ?? {});
      const operationId = operationIdForRequestTool(loose.toolName)!;
      if (stable && !isExactOperationInput(operationId, start.arguments ?? {})) {
        return stable
          ? stableJobError(name, "Job arguments do not match the exact operation schema.", "unsupported_field")
          : jsonResult(makeGatewayError({
              code: "unsupported_field", provider, message: "Job arguments do not match the exact operation schema."
            }), true);
      }
      if (!start.idempotencyKey) {
        return jsonResult(makeGatewayError({
          code: "unsupported_field", provider, message: "Durable asynchronous jobs require idempotencyKey."
        }), true);
      }
      const executionService = options.resolveExecutionService?.() ?? options.executionService;
      if (!executionService) {
        return stableJobError(name, "The durable execution service is unavailable.");
      }
      {
        let boundContinuation;
        try {
          boundContinuation = bindUnifiedContinuation(
            operationId,
            start.arguments ?? {},
            options.sessionStore?.persistentService()
          );
        } catch {
          return stableJobError(name, "The supplied Gateway session is not continuable.", "session_continuation_unavailable");
        }
        const media = requestToolDefinitions.find(definition => definition.name === loose.toolName)?.prepare === "media";
        const configuredModel = media ? undefined : options.config?.providers[provider].model;
        const argumentModel = typeof (start.arguments ?? {}).model === "string"
          ? (start.arguments ?? {}).model as string
          : undefined;
        const requestedModel = argumentModel ?? configuredModel;
        const result = await executionService.execute({
          requestId: randomUUID(),
          publicOperation: name,
          responseMode: "async",
          route: { mode: "manual", provider, operationId },
          arguments: boundContinuation.arguments,
          policy: executionPolicy(loose.toolName, options),
          modelPolicy: requestedModel ? "exact" : "provider_default",
          ...(boundContinuation.sessionBinding ? { sessionBinding: boundContinuation.sessionBinding } : {}),
          ...(requestedModel ? { requestedModel } : {}),
          ...(!media && options.config?.providers[provider].effort
            ? { effort: options.config.providers[provider].effort }
            : {}),
          idempotencyKey: start.idempotencyKey
        });
        return {
          ...(result.ok ? {} : { isError: true }),
          structuredContent: result as unknown as Record<string, unknown>,
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    }

    if (name === "job_list") {
      z.object({}).strict().parse(args ?? {});
      if (!repository) {
        return stable
          ? stableJobError(name, "Durable job state is unavailable.")
          : jsonResult(makeGatewayError({ code: "capability_unavailable", message: "Durable job state is unavailable." }), true);
      }
      return stable ? stableJobResult(name, { jobs: repository.list().map(publicJob) }) : jsonResult(repository.list());
    }

    if (name === "job_events") {
      const input = JobEventsArgsSchema.parse(args ?? {});
      if (!eventRepository) {
        return stable
          ? stableJobError(name, "Durable event state is unavailable.")
          : jsonResult(makeGatewayError({ code: "capability_unavailable", message: "Durable event state is unavailable." }), true);
      }
      const page = eventRepository.list(input);
      return stable ? stableJobResult(name, page as unknown as Record<string, unknown>) : jsonResult(page);
    }

    const { jobId } = JobIdArgsSchema.parse(args ?? {});
    if (!repository) {
      return stable
        ? stableJobError(name, "Durable job state is unavailable.")
        : jsonResult(makeGatewayError({ code: "capability_unavailable", message: "Durable job state is unavailable." }), true);
    }
    if (name === "job_cancel") {
      const job = repository.requestCancellationById(jobId);
      return stable ? stableJobResult(name, { job: publicJob(job) }) : jsonResult(job);
    }
    const job = repository.get(jobId);
    if (!job) {
      return stable
        ? stableJobError(name, `Unknown job: ${jobId}`, "unsupported_field")
        : jsonResult(makeGatewayError({ code: "unsupported_field", message: `Unknown job: ${jobId}` }), true);
    }
    if (name === "job_status") return stable ? stableJobResult(name, { job: publicJob(job) }) : jsonResult(job);
    if (name === "job_result") {
      if (stable) return stableJobResult(
        name,
        { job: publicJob(job), result: publicStoredResult(job.result, job, repository) },
        publicStoredWarnings(job.result)
      );
      return jsonResult(job, ["failed", "cancelled", "incompatible", "orphan_process_unknown"].includes(job.state));
    }
    return jsonResult(makeGatewayError({ code: "unsupported_field", message: `Unknown tool: ${name}` }), true);
  } catch (error) {
    if (error instanceof EventError && error.code === "capability_gated") {
      if (stable) return stableJobError(name, "Sensitive execution is gated in initial v1.", "capability_gated");
      return jsonResult(makeGatewayError({
        code: "capability_gated",
        message: "Sensitive execution is gated in initial v1.",
        details: error.details
      }), true);
    }
    if (stable) {
      return stableJobError(name, error instanceof Error ? error.message : String(error), "unsupported_field");
    }
    return jsonResult(makeGatewayError({
      code: "unsupported_field",
      message: error instanceof Error ? error.message : String(error)
    }), true);
  }
}

export { requestToolDefinitions };
