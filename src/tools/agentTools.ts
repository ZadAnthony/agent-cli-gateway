import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { CONTRACT_VERSION, toMcpToolResult, type ProviderId } from "../contracts/index.js";
import {
  type ExecutionCanonicalResult,
  type ExecutionCreateRequest,
  type ExecutionSessionBinding,
  type ExecutionService
} from "../execution/service.js";
import { sanitizeOutputReferences } from "../execution/resultProjection.js";
import type { DurableJobRecord } from "../jobs/types.js";
import { hostPrivilegePolicyPatch, type HostPrivilegedRouting } from "../policy/evaluate.js";
import { normalizeExecutionPolicy } from "../policy/normalize.js";
import { knownSecrets } from "../security/redact.js";
import type { PersistentSession, SessionService } from "../sessions/service.js";
import { nativeResumeForSession, nativeResumeSchema } from "../sessions/nativeResume.js";

const providers = ["claude", "codex", "grok", "agy"] as const;

const AgentArgsSchema = z.object({
  prompt: z.string().min(1),
  responseMode: z.enum(["sync", "async"]).default("async"),
  timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
  provider: z.enum(providers).optional(),
  idempotencyKey: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  access: z.enum(["read_only", "workspace_write", "full_access"]).optional(),
  sessionId: z.string().min(1).optional(),
  policy: z.record(z.unknown()).optional()
}).strict();

const AgentSessionsArgsSchema = z.object({
  provider: z.enum(providers).optional(),
  limit: z.number().int().min(1).max(100).optional()
}).strict();

const AgentReadArgsSchema = z.object({
  sessionId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional()
}).strict();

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
              properties: { gatewaySessionId: { type: "string" }, nativeResume: nativeResumeSchema },
              required: ["gatewaySessionId"],
              additionalProperties: false
            },
            files: {
              type: "array",
              items: {
                type: "object",
                properties: { path: { type: "string" }, mimeType: { type: "string" } },
                required: ["path"],
                additionalProperties: false
              }
            },
            links: { type: "array", items: { type: "string" } }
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

function agentInputSchema(name: "agent_run" | "agent_continue"): Tool["inputSchema"] {
  return {
    type: "object",
    properties: {
      ...(name === "agent_run"
        ? { provider: { type: "string", enum: providers, description: "CLI provider to run." } }
        : {}),
      prompt: { type: "string", minLength: 1 },
      timeoutMs: { type: "integer", minimum: 1, maximum: 2_147_483_647, description: "Execution budget in milliseconds. Defaults to the configured request timeout (10 minutes unless overridden)." },
      cwd: { type: "string", minLength: 1, description: "Working directory for this task." },
      model: { type: "string", minLength: 1, description: "Preferred provider model for this task." },
      effort: { type: "string", minLength: 1, description: "Reasoning effort when supported by the provider." },
      access: {
        type: "string",
        enum: ["read_only", "workspace_write", "full_access"],
        default: "workspace_write",
        description: "Filesystem access for the task. workspace_write is the delegation default; full_access auto-approves all native Antigravity tools and is available only for Antigravity."
      },
      responseMode: {
        type: "string",
        enum: ["sync", "async"],
        default: "async",
        description: "async returns a job id for job_wait or job_result; sync waits for the result."
      },
      idempotencyKey: { type: "string", minLength: 1, description: "Optional key for retry deduplication." },
      ...(name === "agent_continue" ? { sessionId: { type: "string", minLength: 1 } } : {})
    },
    required: name === "agent_run" ? ["provider", "prompt", "cwd"] : ["sessionId", "prompt"],
    additionalProperties: false
  } as Tool["inputSchema"];
}

const publicSessionSchema = {
  type: "object",
  properties: {
    gatewaySessionId: { type: "string" }, provider: { type: "string", enum: providers }, state: { type: "string" },
    nativeIdentityVerified: { type: "boolean" }, modelPolicy: { type: "string" },
    nativeResume: nativeResumeSchema,
    requestedModel: { anyOf: [{ type: "string" }, { type: "null" }] },
    actualModel: { anyOf: [{ type: "string" }, { type: "null" }] },
    effort: { anyOf: [{ type: "string" }, { type: "null" }] },
    access: { type: "string", enum: ["read_only", "workspace_write", "external_write", "full_access"] },
    origin: { type: "string" }, createdAt: { type: "string" }, lastUsedAt: { type: "string" }, closedAt: { type: "string" }
  },
  required: ["gatewaySessionId", "provider", "state", "nativeIdentityVerified", "createdAt", "lastUsedAt"],
  additionalProperties: false
} as const;

const publicSessionJobSchema = {
  type: "object",
  properties: {
    jobId: { type: "string" }, state: { type: "string" }, provider: { type: "string", enum: providers },
    operationId: { type: "string" }, cwd: { type: "string" }, createdAt: { type: "string" }, updatedAt: { type: "string" },
    result: {
      type: "object",
      properties: {
        ok: { type: "boolean" }, text: { type: "string" }, code: { type: "string" }, message: { type: "string" },
        files: {
          type: "array",
          items: {
            type: "object", properties: { path: { type: "string" }, mimeType: { type: "string" } },
            required: ["path"], additionalProperties: false
          }
        },
        links: { type: "array", items: { type: "string" } }
      },
      required: ["ok"],
      additionalProperties: false
    }
  },
  required: ["jobId", "state", "createdAt", "updatedAt"],
  additionalProperties: false
} as const;

function agentReadOutputSchema(name: "agent_sessions" | "agent_read"): Tool["outputSchema"] {
  const value = name === "agent_sessions"
    ? {
        type: "object", properties: { sessions: { type: "array", items: publicSessionSchema } },
        required: ["sessions"], additionalProperties: false
      }
    : {
        type: "object",
        properties: { session: publicSessionSchema, jobs: { type: "array", items: publicSessionJobSchema } },
        required: ["session", "jobs"], additionalProperties: false
      };
  return {
    type: "object",
    oneOf: [
      {
        type: "object",
        properties: {
          contractVersion: { type: "string", const: CONTRACT_VERSION }, requestId: { type: "string" },
          operation: { type: "string", const: name }, ok: { type: "boolean", const: true },
          warnings: { type: "array", items: warningSchema }, value
        },
        required: ["contractVersion", "requestId", "operation", "ok", "warnings", "value"],
        additionalProperties: false
      },
      {
        type: "object",
        properties: {
          contractVersion: { type: "string", const: CONTRACT_VERSION }, requestId: { type: "string" },
          operation: { type: "string", const: name }, ok: { type: "boolean", const: false },
          code: { type: "string" }, phase: { type: "string" }, message: { type: "string" }, retryable: { type: "boolean" },
          warnings: { type: "array", items: warningSchema }, artifact: { type: "null" }
        },
        required: ["contractVersion", "requestId", "operation", "ok", "code", "phase", "message", "retryable", "warnings", "artifact"],
        additionalProperties: false
      }
    ]
  } as Tool["outputSchema"];
}

const executionAgentTools: Tool[] = (["agent_run", "agent_continue"] as const).map(name => ({
  name,
  title: name.split("_").map(part => part[0]!.toUpperCase() + part.slice(1)).join(" "),
  description: name === "agent_run"
    ? "Start a task with a selected installed CLI. Defaults to an asynchronous delegated job."
    : "Continue a prior Gateway session using its bound provider and native identity.",
  inputSchema: agentInputSchema(name),
  outputSchema: stableExecutionOutputSchema as Tool["outputSchema"],
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true
  }
}));

const agentReadTools: Tool[] = [
  {
    name: "agent_sessions",
    title: "Agent Sessions",
    description: "List recent Gateway sessions. Use agent_read to inspect a session's bounded job history.",
    inputSchema: {
      type: "object", properties: {
        provider: { type: "string", enum: providers }, limit: { type: "number", minimum: 1, maximum: 100 }
      }, additionalProperties: false
    },
    outputSchema: agentReadOutputSchema("agent_sessions"),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "agent_read",
    title: "Agent Read",
    description: "Read Gateway session details and a bounded history of its jobs and public result references.",
    inputSchema: {
      type: "object", properties: {
        sessionId: { type: "string", minLength: 1 }, limit: { type: "number", minimum: 1, maximum: 100 }
      }, required: ["sessionId"], additionalProperties: false
    },
    outputSchema: agentReadOutputSchema("agent_read"),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }
];

export const agentTools: Tool[] = [...executionAgentTools, ...agentReadTools];

export interface AgentToolOptions {
  executionService?: Pick<ExecutionService, "execute">;
  resolveExecutionService?: () => Pick<ExecutionService, "execute"> | undefined;
  sessionService?: Pick<SessionService, "requireContinuable" | "get" | "list">;
  resolveSessionService?: () => Pick<SessionService, "requireContinuable" | "get" | "list"> | undefined;
  jobRepository?: AgentJobHistoryRepository;
  resolveJobRepository?: () => AgentJobHistoryRepository | undefined;
  requestId?: () => string;
  hostPrivilegedRouting?: HostPrivilegedRouting;
}

/** Minimal read seam: runtime owns durable job storage and its session index. */
export interface AgentJobHistoryRepository {
  listForSession(gatewaySessionId: string, limit?: number): DurableJobRecord[];
}

function result(payload: ExecutionCanonicalResult, options: AgentToolOptions): CallToolResult {
  const value = payload.ok ? record(payload.value) : undefined;
  const alias = record(value?.session)?.gatewaySessionId;
  if (typeof alias === "string") {
    try {
      const sessions = options.resolveSessionService?.() ?? options.sessionService;
      const jobs = options.resolveJobRepository?.() ?? options.jobRepository;
      const session = sessions?.get(alias);
      const nativeResume = session && jobs ? nativeResumeForSession(session, jobs) : undefined;
      if (nativeResume) {
        return toMcpToolResult({
          ...payload, value: { ...value, session: { gatewaySessionId: alias, nativeResume } }
        } as never);
      }
    } catch {
      // The completed task remains readable if its optional handoff is unavailable.
    }
  }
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

function agentReadError(
  name: "agent_sessions" | "agent_read",
  requestId: string,
  message: string,
  code = "capability_unavailable"
): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId,
    operation: name,
    ok: false,
    code,
    phase: "session",
    message,
    retryable: false,
    warnings: [],
    artifact: null
  });
}

function agentReadResult(
  name: "agent_sessions" | "agent_read",
  requestId: string,
  value: Record<string, unknown>
): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId,
    operation: name,
    ok: true,
    warnings: [],
    value
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && !Array.isArray(value) && typeof value === "object"
    ? value as Record<string, unknown>
    : undefined;
}

function publicSession(session: PersistentSession, jobs?: AgentJobHistoryRepository): Record<string, unknown> {
  const nativeResume = jobs ? nativeResumeForSession(session, jobs) : undefined;
  const access = session.executionAccessProfile.nativePermissions === "full_access"
    ? "full_access"
    : session.executionAccessProfile.sideEffect;
  return {
    gatewaySessionId: session.gatewaySessionId,
    provider: session.provider,
    state: session.state,
    nativeIdentityVerified: session.nativeIdentityVerified,
    ...(nativeResume ? { nativeResume } : {}),
    modelPolicy: session.modelPolicy,
    requestedModel: session.requestedModel,
    actualModel: session.actualModel,
    effort: session.effort,
    ...(access ? { access } : {}),
    origin: session.origin,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    ...(session.closedAt ? { closedAt: session.closedAt } : {})
  };
}

function publicJobResult(result: unknown): Record<string, unknown> | undefined {
  const outer = record(result);
  const source = record(outer?.structuredContent) ?? outer;
  if (!source || typeof source.ok !== "boolean") return undefined;
  const value: Record<string, unknown> = { ok: source.ok };
  if (typeof source.text === "string") value.text = source.text;
  if (typeof source.code === "string") value.code = source.code;
  if (typeof source.message === "string") value.message = source.message;
  Object.assign(value, sanitizeOutputReferences(source.files, source.links, knownSecrets([])));
  return value;
}

function publicSessionJob(job: DurableJobRecord): Record<string, unknown> {
  const spec = record(job.operationSpec);
  const provider = spec?.provider;
  const operationId = spec?.operationId;
  const cwd = spec?.executionCwd;
  const result = publicJobResult(job.result);
  return {
    jobId: job.jobId,
    state: job.state,
    ...(provider === "claude" || provider === "codex" || provider === "grok" || provider === "agy" ? { provider } : {}),
    ...(typeof operationId === "string" ? { operationId } : {}),
    ...(typeof cwd === "string" ? { cwd } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(result ? { result } : {})
  };
}

async function callAgentSessions(
  args: unknown,
  options: AgentToolOptions,
  requestId: string
): Promise<CallToolResult> {
  const parsed = AgentSessionsArgsSchema.safeParse(args ?? {});
  if (!parsed.success) return validationError("agent_sessions", requestId, "Agent session input does not match the schema.");
  const sessions = options.resolveSessionService?.() ?? options.sessionService;
  if (!sessions) return agentReadError("agent_sessions", requestId, "The durable Gateway session service is unavailable.");
  try {
    return agentReadResult("agent_sessions", requestId, {
      sessions: sessions.list({ provider: parsed.data.provider, limit: parsed.data.limit })
        .map(session => publicSession(session, options.resolveJobRepository?.() ?? options.jobRepository))
    });
  } catch {
    return agentReadError("agent_sessions", requestId, "Gateway sessions could not be read.");
  }
}

async function callAgentRead(
  args: unknown,
  options: AgentToolOptions,
  requestId: string
): Promise<CallToolResult> {
  const parsed = AgentReadArgsSchema.safeParse(args ?? {});
  if (!parsed.success) return validationError("agent_read", requestId, "Agent read input does not match the schema.");
  const sessions = options.resolveSessionService?.() ?? options.sessionService;
  if (!sessions) return agentReadError("agent_read", requestId, "The durable Gateway session service is unavailable.");
  const jobs = options.resolveJobRepository?.() ?? options.jobRepository;
  if (!jobs) return agentReadError("agent_read", requestId, "Durable job history is unavailable.");
  try {
    const session = sessions.get(parsed.data.sessionId);
    if (!session) return agentReadError("agent_read", requestId, "The supplied Gateway session does not exist.", "session_not_found");
    return agentReadResult("agent_read", requestId, {
      session: publicSession(session, jobs),
      jobs: jobs.listForSession(session.gatewaySessionId, parsed.data.limit).map(publicSessionJob)
    });
  } catch {
    return agentReadError("agent_read", requestId, "Gateway session history could not be read.");
  }
}

/** Resolve the durable operation for continue/fork from the session provider. */
export function operationFor(name: string, provider: ProviderId | undefined): string | undefined {
  if (!provider) return undefined;
  if (name === "agent_continue") {
    if (provider === "agy") return "agy.resume_session";
    if (provider === "claude") return "claude.resume_session";
    if (provider === "codex") return "codex.resume_session";
    if (provider === "grok") return "grok.resume_session";
    return undefined;
  }
  return `${provider}.request`;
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

function canonicalCwd(value: string): string | undefined {
  try {
    const cwd = realpathSync.native(resolve(value));
    return statSync(cwd).isDirectory() ? cwd : undefined;
  } catch {
    return undefined;
  }
}

function sessionWorkspaceIdentity(cwd: string): string {
  return `sha256:${createHash("sha256").update(cwd, "utf8").digest("hex")}`;
}

function newestSessionCwd(session: PersistentSession, repository: AgentJobHistoryRepository): string | undefined {
  const latest = repository.listForSession(session.gatewaySessionId, 100).at(-1);
  const spec = record(latest?.operationSpec);
  const cwd = typeof spec?.executionCwd === "string" ? spec.executionCwd : undefined;
  const canonical = cwd ? canonicalCwd(cwd) : undefined;
  return canonical && sessionWorkspaceIdentity(canonical) === session.workspaceIdentity ? canonical : undefined;
}

function continuationCwd(
  session: PersistentSession,
  requestedCwd: string | undefined,
  repository: AgentJobHistoryRepository | undefined
): string {
  if (requestedCwd) {
    const canonical = canonicalCwd(requestedCwd);
    if (!canonical || sessionWorkspaceIdentity(canonical) !== session.workspaceIdentity) {
      throw new Error("The requested cwd does not match this session's original workspace. Start a new session for another directory.");
    }
    return canonical;
  }
  if (repository) {
    const inherited = newestSessionCwd(session, repository);
    if (inherited) return inherited;
  }
  throw new Error("This session has no recoverable working directory. Pass its original cwd to continue it.");
}

type RequestedAccess = "read_only" | "workspace_write" | "external_write" | "full_access";
type ExplicitAccess = Exclude<RequestedAccess, "external_write">;

function accessPolicyPatch(access: RequestedAccess): Record<string, unknown> {
  if (access === "read_only") return { sideEffect: "read_only", sideEffectPolicy: "read_only" };
  if (access === "external_write") return { sideEffect: "external_write", sideEffectPolicy: "allow_external" };
  if (access === "full_access") {
    // Full access makes no per-root containment promise, even when a prior
    // session recorded writable roots for a more constrained turn.
    return {
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external",
      nativePermissions: "full_access",
      writableRoots: []
    };
  }
  return {
    sideEffect: "workspace_write",
    sideEffectPolicy: "allow_workspace"
  };
}

/** Explicit ordinary access removes a stored/native bypass marker for this turn. */
function applyAccessPolicyPatch(
  callerPolicy: Record<string, unknown>,
  access: RequestedAccess
): Record<string, unknown> {
  const { nativePermissions: _discardNativePermissions, ...withoutNativePermissions } = callerPolicy;
  return { ...withoutNativePermissions, ...accessPolicyPatch(access) };
}

function requestedAccess(
  access: ExplicitAccess | undefined,
  callerPolicy: Record<string, unknown>,
  inheritedAccess?: RequestedAccess
): { access: RequestedAccess; applyPatch: boolean } {
  if (access) return { access, applyPatch: true };
  const legacy = callerPolicy.sideEffect;
  if (legacy === "read_only" || legacy === "workspace_write" || legacy === "external_write") {
    return { access: legacy, applyPatch: callerPolicy.sideEffectPolicy === undefined ||
      (legacy === "workspace_write" && callerPolicy.writableRoots === undefined) };
  }
  if (inheritedAccess) return { access: inheritedAccess, applyPatch: true };
  return { access: "workspace_write", applyPatch: true };
}

interface ResolvedModel {
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
}

/**
 * `model` is a preference for this turn, never a Gateway exact binding: it
 * replaces whatever the session stored.  Only an omitted model restores the
 * session's own recorded selection, including an exact binding written before
 * the Gateway stopped issuing them.
 */
function resolvedModel(
  input: { model?: string },
  session?: Pick<PersistentSession, "modelPolicy" | "requestedModel">
): ResolvedModel {
  if (input.model !== undefined) return { modelPolicy: "provider_default" };
  if (!session) return { modelPolicy: "provider_default" };
  const requestedModel = session.requestedModel ?? undefined;
  if (session.modelPolicy === "exact" && requestedModel) {
    return { modelPolicy: "exact", requestedModel };
  }
  return {
    modelPolicy: "provider_default",
    ...(requestedModel ? { requestedModel } : {})
  };
}

function inheritedAccess(session: PersistentSession | undefined): RequestedAccess | undefined {
  if (session?.executionAccessProfile.nativePermissions === "full_access") return "full_access";
  const sideEffect = session?.executionAccessProfile.sideEffect;
  return sideEffect === "read_only" || sideEffect === "workspace_write" || sideEffect === "external_write"
    ? sideEffect
    : undefined;
}

export async function callAgentTool(
  name: string,
  args: unknown,
  options: AgentToolOptions
): Promise<CallToolResult> {
  const requestId = options.requestId?.() ?? randomUUID();
  if (!agentTools.some(tool => tool.name === name)) return validationError(name, requestId, `Unknown Agent tool: ${name}`);
  if (name === "agent_sessions") return callAgentSessions(args, options, requestId);
  if (name === "agent_read") return callAgentRead(args, options, requestId);
  const parsed = AgentArgsSchema.safeParse(args ?? {});
  if (!parsed.success) return validationError(name, requestId, "Agent input does not match the schema.");
  if (parsed.data.policy && Object.hasOwn(parsed.data.policy, "nativePermissions")) {
    return validationError(
      name,
      requestId,
      'policy.nativePermissions is internal. Use access: "full_access" for an explicit Antigravity full-access run.'
    );
  }
  if (name === "agent_continue" && !parsed.data.sessionId) {
    return validationError(name, requestId, `${name} requires a verified Gateway session id.`);
  }
  if (name === "agent_run" && !parsed.data.provider) {
    return validationError(name, requestId, "agent_run requires the CLI provider to run.");
  }
  if (parsed.data.access === "full_access" && name === "agent_run" && parsed.data.provider !== "agy") {
    return validationError(name, requestId, "full_access is available only for Antigravity runs and continuations.");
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
  let continuationSession: PersistentSession | undefined;
  const suppliedCwd = parsed.data.cwd;
  // A fresh run is the caller telling the Gateway where its task lives.  The
  // Gateway process directory is unrelated to that task, and a relative path
  // has no reference point the caller can see, so both are refused here rather
  // than silently resolved against this process.
  if (name === "agent_run") {
    if (!suppliedCwd) {
      return validationError(name, requestId,
        "agent_run needs an explicit cwd: pass the calling agent's current task directory, or another absolute directory this task should work in.");
    }
    if (!isAbsolute(suppliedCwd)) {
      return validationError(name, requestId,
        "cwd must be an absolute path so the task directory does not depend on where the Gateway process was started.");
    }
  }
  let effectiveCwd = suppliedCwd ? canonicalCwd(suppliedCwd) ?? suppliedCwd : undefined;

  if (name === "agent_continue") {
    const sessions = options.resolveSessionService?.() ?? options.sessionService;
    if (!sessions) return sessionError(name, requestId, "The durable Gateway session service is unavailable.");
    try {
      const session = sessions.requireContinuable(parsed.data.sessionId!);
      sessionProvider = session.provider;
      if (provider && provider !== session.provider) {
        return sessionError(name, requestId, `Session belongs to ${session.provider}, not ${provider}.`);
      }
      provider = session.provider;
      if (name === "agent_continue") continuationSession = session;
      if (parsed.data.access === "full_access" && provider !== "agy") {
        return validationError(name, requestId, "full_access is available only for Antigravity runs and continuations.");
      }
      const nativeId = nativeIdForSession(session);
      if (!nativeId) return sessionError(name, requestId, "The Gateway session has no native identity to continue.");
      try {
        effectiveCwd = continuationCwd(
          session,
          suppliedCwd,
          options.resolveJobRepository?.() ?? options.jobRepository
        );
      } catch (error) {
        return sessionError(name, requestId, error instanceof Error ? error.message : "The session working directory is unavailable.");
      }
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

  const operationId = operationFor(name, provider ?? sessionProvider);
  if (!operationId) {
    return validationError(name, requestId, `The selected provider has no ${name} operation.`);
  }

  const model = resolvedModel(parsed.data, continuationSession);
  const effort = parsed.data.effort ?? continuationSession?.effort ?? undefined;
  try {
    const policyProvider = provider ?? (name === "agent_continue" ? "claude" : "codex");
    const storedAccess = continuationSession?.executionAccessProfile;
    const callerPolicy: Record<string, unknown> = {
      ...(storedAccess?.workspaceScope ? { workspaceScope: storedAccess.workspaceScope } : {}),
      ...(storedAccess?.sandboxStrength ? { requiredSandboxStrength: storedAccess.sandboxStrength } : {}),
      ...(storedAccess?.writableRoots ? { writableRoots: [...storedAccess.writableRoots] } : {}),
      // Memory describes context use for this turn, not a permanent session
      // preference. Explicit continuation selects the native continuation
      // default unless the caller supplies policy.memory for this turn.
      ...parsed.data.policy
    };
    const access = requestedAccess(parsed.data.access, callerPolicy, inheritedAccess(continuationSession));
    if (continuationSession && callerPolicy.workspaceScope === "explicit_paths" &&
        callerPolicy.writableRoots === undefined && access.access !== "read_only" && access.access !== "full_access") {
      return sessionError(name, requestId,
        "This session has no stored writable roots. Pass policy.writableRoots with its original allowed paths, or explicitly choose a new workspace scope.");
    }
    const policy = normalizeExecutionPolicy({
      ...(access.applyPatch ? applyAccessPolicyPatch(callerPolicy, access.access) : callerPolicy),
      continuationIntent: name !== "agent_run",
      gatewayPersistenceMode: parsed.data.responseMode === "async"
        ? (callerPolicy.gatewayPersistenceMode ?? "durable") as "auto" | "ephemeral" | "durable"
        : (callerPolicy.gatewayPersistenceMode ?? "auto") as "auto" | "ephemeral" | "durable",
      requiresDurablePersistence: parsed.data.responseMode === "async",
      ...hostPrivilegePolicyPatch(
        policyProvider,
        options.hostPrivilegedRouting ?? "disabled",
        callerPolicy.riskAcknowledgement
      )
    }, { provider: policyProvider, continuation: name !== "agent_run" });

    // Every dispatch names its provider: one-shot from the caller, continuation
    // from the session's own binding.
    const route = { mode: "manual" as const, provider: provider!, operationId };

    const nativeId = sessionBinding
      ? (sessionBinding.nativeConversationId ?? sessionBinding.nativeSessionId)
      : undefined;
    const sessionArguments = name === "agent_continue" && nativeId
      ? (provider === "agy"
          ? { conversation: nativeId }
          : { sessionId: nativeId }) // claude / codex / grok
      : {};

    const execution: ExecutionCreateRequest = {
      requestId,
      publicOperation: name,
      responseMode: parsed.data.responseMode,
      ...(parsed.data.timeoutMs !== undefined ? { timeoutMs: parsed.data.timeoutMs } : {}),
      route,
      arguments: {
        prompt: parsed.data.prompt,
        ...(parsed.data.model ? { model: parsed.data.model } : {}),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(provider === "codex" && effectiveCwd ? { workingDir: effectiveCwd } : {}),
        ...sessionArguments
      },
      policy,
      modelPolicy: model.modelPolicy,
      contextTransferMode: policy.context.mode === "auto" ? "task_only" : policy.context.mode,
      ...(sessionBinding ? { sessionBinding } : {}),
      ...(model.requestedModel ? { requestedModel: model.requestedModel } : {}),
      ...(effort ? { effort } : {}),
      ...(parsed.data.idempotencyKey ? { idempotencyKey: parsed.data.idempotencyKey } : {})
    };
    return result(await service.execute(execution), options);
  } catch {
    return validationError(name, requestId, "Agent policy or execution input is invalid.");
  }
}
