import { randomUUID } from "node:crypto";

import {
  defaultGatewayConfig,
  isNodeTimerDelayMs,
  type NormalizedGatewayConfig
} from "../config/schema.js";
import { CONTRACT_VERSION, type GatewayErrorCode, type ProviderId } from "../contracts/index.js";
import type { BinaryIdentity } from "../discovery/types.js";
import { computeExecutionConfigRevision } from "../jobs/bootstrap.js";
import { immutableRequestHash } from "../jobs/idempotency.js";
import {
  boundOperationDigest,
  canonicalExecutionCwd,
  canonicalOperationLocks,
  cwdIdentityFor,
  materializeOperationArguments
} from "../jobs/operationBinding.js";
import { JobRepository } from "../jobs/repository.js";
import {
  OPERATION_SPEC_VERSION,
  runtimeBindingForDriver
} from "../jobs/runtimeRevisions.js";
import { JobError, type DurableJobRecord, type OperationSpec } from "../jobs/types.js";
import { isSensitiveExecutionGated, sensitiveExecutionGateReason } from "../policy/evaluate.js";
import {
  PolicyDenialRepository,
  policyDenialOperationId,
  policyDenialProvider,
  policyDenialPublicOperation,
  type PolicyDenialInput,
  type PolicyDenialSink
} from "../policy/denials.js";
import type { NormalizedExecutionPolicy } from "../policy/types.js";
import { checkEligibility, type EligibilityInput, type ExecutionCandidate } from "./eligibility.js";
import { CURRENT_SCHEMA_VERSION } from "../state/schema.js";
import { knownSecrets } from "../security/redact.js";
import { assertDurableExternalProcessExecution, EphemeralContainmentError } from "./ephemeral.js";
import type { DiscoveryDriverGeneration } from "./freshnessGeneration.js";
import { sanitizeOutputReferences, sanitizeStructuredOutput } from "./resultProjection.js";

export type ExecutionResponseMode = "sync" | "async";

/** Every dispatch names its CLI: the caller chooses, the Gateway binds it. */
export interface ExecutionRoute {
  provider: ProviderId;
  operationId: string;
}

export interface ExecutionCreateRequest {
  requestId: string;
  publicOperation: string;
  responseMode: ExecutionResponseMode;
  /** Per-job provider execution budget. It becomes immutable once persisted. */
  timeoutMs?: number;
  route: ExecutionRoute;
  arguments: Record<string, unknown>;
  policy: NormalizedExecutionPolicy;
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
  effort?: string;
  contextTransferMode?: "task_only" | "scoped" | "handoff";
  sessionBinding?: ExecutionSessionBinding;
  idempotencyKey?: string;
}

export interface ExecutionJobBinding {
  job: DurableJobRecord;
  provider: ProviderId;
  operationId: string;
}

export interface ExecutionDriverBinding {
  descriptorHash: string;
  /** Strict bindings always carry a SHA; compatibility may bind a present executable without one. */
  binarySha256?: string;
  /** The precise executable identity observed for this provider generation. */
  binaryIdentity?: Readonly<BinaryIdentity>;
  /** Provider-scoped discovery revision; unrelated provider refreshes do not invalidate this binding. */
  discoveryRevision: string;
  evidenceHashes: readonly string[];
}

export interface ExecutionSessionBinding {
  gatewaySessionId: string;
  provider: ProviderId;
  providerFingerprint: string;
  nativeSessionId?: string;
  nativeConversationId?: string;
}

export interface ExecutionCanonicalSuccess {
  contractVersion: typeof CONTRACT_VERSION;
  requestId: string;
  operation: string;
  provider: ProviderId;
  ok: true;
  warnings: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
  job: { jobId: string; state: string };
  value?: unknown;
}

export interface ExecutionCanonicalError {
  contractVersion: typeof CONTRACT_VERSION;
  requestId: string;
  operation: string;
  provider?: ProviderId;
  ok: false;
  code: GatewayErrorCode;
  phase: string;
  message: string;
  retryable: boolean;
  warnings: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
  details?: Record<string, unknown>;
  artifact: null | { manifestId: string };
}

export type ExecutionCanonicalResult = ExecutionCanonicalSuccess | ExecutionCanonicalError;

export class ExecutionServiceError extends Error {
  readonly artifact: null;

  constructor(
    readonly code: GatewayErrorCode,
    readonly phase: string,
    message: string,
    readonly provider?: ProviderId,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ExecutionServiceError";
    this.artifact = null;
  }
}

export interface BindingFacts {
  catalogRevision: string;
  policyRevision: string;
  candidates: readonly ExecutionCandidate[];
  enabledProviders: readonly ProviderId[];
  experimentalOperationOptIns: readonly string[];
}

export interface ExecutionServiceOptions {
  repository: JobRepository;
  bindingRevision: string;
  /** A production request receives one generation before binding. */
  acquireFreshness?: (input: ExecutionCreateRequest) => Promise<DiscoveryDriverGeneration>;
  /** Verified facts for the named operation, from the current generation. */
  bindingFacts(
    input: ExecutionCreateRequest,
    generation?: DiscoveryDriverGeneration
  ): BindingFacts;
  driverBinding(candidate: ExecutionCandidate, generation?: DiscoveryDriverGeneration): ExecutionDriverBinding;
  config?: NormalizedGatewayConfig;
  /** Production detached assembly uses this to reach the OS spawn barrier. */
  handoffJob?: (jobId: string) => Promise<void>;
  waitForTerminal?: (job: DurableJobRecord) => Promise<DurableJobRecord>;
  requestId?: () => string;
  policyDenials?: PolicyDenialSink;
  /** Optional one-shot cancellation applies only to this instance's sync job. */
  signal?: AbortSignal;
}

export function executionContextManifestId(
  input: Pick<
    ExecutionCreateRequest,
    "contextTransferMode" | "policy" | "sessionBinding" | "modelPolicy" | "requestedModel" | "effort" | "timeoutMs"
  >,
  executionCwd: string,
  boundArguments: Record<string, unknown>,
  driverBinding: ExecutionDriverBinding,
): string {
  // Ordinary jobs commit to the executable, not the availability of diagnostic
  // probes. A recovered version or model-list probe must not invalidate work
  // already queued for the same file.
  const manifestBinding = {
    descriptorHash: driverBinding.descriptorHash,
    binarySha256: driverBinding.binarySha256,
    ...(driverBinding.binaryIdentity ? {
      binaryIdentity: {
        realpath: driverBinding.binaryIdentity.realpath,
        sha256: driverBinding.binaryIdentity.sha256
      }
    } : {})
  };
  return immutableRequestHash({
    mode: input.contextTransferMode ?? "task_only",
    executionAccessProfile: input.policy,
    modelPolicy: input.modelPolicy,
    requestedModel: input.requestedModel ?? null,
    effort: input.effort ?? null,
    executionCwd,
    arguments: boundArguments,
    sessionBinding: input.sessionBinding ?? null,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    driverBinding: manifestBinding
  });
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function executionTimeoutFromPayload(payload: unknown): number | undefined {
  if (!isRecord(payload) || !isRecord(payload.executionLimits)) return undefined;
  const timeoutMs = payload.executionLimits.timeoutMs;
  return isNodeTimerDelayMs(timeoutMs) ? timeoutMs : undefined;
}

function resolvedExecutionTimeoutMs(input: ExecutionCreateRequest, config: NormalizedGatewayConfig): number {
  const timeoutMs = input.timeoutMs ?? config.timeouts.requestMs;
  if (!isNodeTimerDelayMs(timeoutMs)) {
    throw new ExecutionServiceError(
      "unsupported_field",
      "validation",
      "timeoutMs must be a positive safe integer within the Node timer range."
    );
  }
  return timeoutMs;
}

/**
 * The agent tool layer is the only producer of execution arguments, so this is
 * a shape assertion over what it emits, not a second public schema.
 */
const BOUND_ARGUMENT_KEYS = new Set(["prompt", "cwd", "workingDir", "model", "sessionId", "conversation"]);

function isBoundOperationInput(input: Readonly<Record<string, unknown>>): boolean {
  if (typeof input.prompt !== "string" || input.prompt.length === 0) return false;
  return Object.keys(input).every(key => BOUND_ARGUMENT_KEYS.has(key));
}

const OPERATION_TO_TOOL = Object.freeze({
  "claude.request": "claude_request",
  "claude.resume_session": "claude_request",
  "codex.request": "codex_exec",
  "codex.resume_session": "codex_exec",
  "codex.fork_session": "codex_fork_session",
  "grok.request": "grok_request",
  "grok.resume_session": "grok_request",
  "agy.request": "agy_request",
  "agy.resume_session": "agy_resume_conversation"
} as const);

type ExecutableOperationId = keyof typeof OPERATION_TO_TOOL;

export function executionRequestHash(input: ExecutionCreateRequest): string {
  return immutableRequestHash({
    version: 1,
    publicOperation: input.publicOperation,
    route: { provider: input.route.provider, operationId: input.route.operationId },
    arguments: input.arguments,
    policy: input.policy,
    modelPolicy: input.modelPolicy,
    requestedModel: input.requestedModel ?? null,
    effort: input.effort ?? null,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    contextTransferMode: input.contextTransferMode ?? "task_only",
    sessionBinding: input.sessionBinding ?? null,
    ambientCwd: process.cwd()
  });
}

function assertExactSessionBinding(
  operationId: string,
  provider: ProviderId,
  args: Record<string, unknown>,
  binding: ExecutionSessionBinding | undefined,
  driverBinding: ExecutionDriverBinding
): void {
  const continuation = operationId === "agy.resume_session" ||
    operationId === "codex.fork_session" ||
    operationId === "codex.resume_session" ||
    operationId === "claude.resume_session" ||
    operationId === "grok.resume_session";
  if (!continuation) {
    if (binding) throw new ExecutionServiceError("route_stale", "session", "Unexpected continuation session binding.", provider);
    return;
  }
  if (!binding || binding.provider !== provider || !binding.gatewaySessionId ||
      binding.providerFingerprint !== driverBinding.descriptorHash) {
    throw new ExecutionServiceError(
      "session_continuation_unavailable",
      "session",
      "The Gateway session is not bound to the selected exact driver.",
      provider
    );
  }
  if (operationId === "agy.resume_session") {
    if (!binding.nativeConversationId || args.conversation !== binding.nativeConversationId) {
      throw new ExecutionServiceError(
        "session_continuation_unavailable",
        "session",
        "The Antigravity conversation binding is unavailable.",
        provider
      );
    }
    return;
  }
  if (operationId === "claude.resume_session" || operationId === "grok.resume_session") {
    if (!binding.nativeSessionId || args.sessionId !== binding.nativeSessionId) {
      throw new ExecutionServiceError(
        "session_continuation_unavailable",
        "session",
        `The ${provider === "grok" ? "Grok" : "Claude"} session binding is unavailable.`,
        provider
      );
    }
    return;
  }
  // codex.resume_session / codex.fork_session
  if (!binding.nativeConversationId || args.sessionId !== binding.nativeConversationId) {
    throw new ExecutionServiceError(
      "session_continuation_unavailable",
      "session",
      "The Codex session binding is unavailable.",
      provider
    );
  }
}

function executableTool(operationId: string): typeof OPERATION_TO_TOOL[ExecutableOperationId] {
  const name = OPERATION_TO_TOOL[operationId as ExecutableOperationId];
  if (!name) {
    throw new ExecutionServiceError(
      "capability_unavailable",
      "binding",
      `The selected operation has no durable v1 worker binding: ${operationId}`
    );
  }
  return name;
}

function serviceError(error: unknown, provider?: ProviderId): ExecutionServiceError {
  if (error instanceof ExecutionServiceError) return error;
  if (error instanceof EphemeralContainmentError) {
    return new ExecutionServiceError(error.code, "persistence", error.message, provider);
  }
  if (error instanceof JobError) {
    const code = error.code === "idempotency_conflict" ? "idempotency_conflict" : "provider_failure";
    return new ExecutionServiceError(code, "job", error.message, provider);
  }
  const message = error instanceof Error ? error.message : String(error);
  const known = new Set<GatewayErrorCode>([
    "route_stale", "route_plan_expired", "route_plan_consumed", "capability_gated",
    "capability_unavailable", "catalog_unavailable", "policy_denied", "host_privilege_acknowledgement_required",
    "persistence_required", "model_binding_unverifiable", "parse_failed", "unsupported_field",
    "session_continuation_unavailable", "capability_drift"
  ]);
  const token = message.split(":", 1)[0] as GatewayErrorCode;
  const catalogReason = error && typeof error === "object" && !Array.isArray(error) &&
      (error as { details?: unknown }).details &&
      typeof (error as { details?: unknown }).details === "object" &&
      !Array.isArray((error as { details?: unknown }).details)
    ? ((error as { details: { reason?: unknown } }).details.reason)
    : undefined;
  const details = token === "catalog_unavailable" && (
      catalogReason === "refresh_deadline_exceeded" ||
      catalogReason === "catalog_publication_failed" ||
      catalogReason === "discovery_probe_failed"
    )
    ? { reason: catalogReason }
    : undefined;
  return new ExecutionServiceError(
    known.has(token) ? token : "provider_failure",
    "binding",
    message,
    provider,
    details
  );
}

const DIAGNOSTIC_TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;

function diagnosticToken(value: unknown, fallback: string): string {
  return typeof value === "string" && DIAGNOSTIC_TOKEN.test(value) ? value : fallback;
}

function policyDenialInput(
  input: ExecutionCreateRequest,
  failure: ExecutionServiceError,
  trustedProvider?: ProviderId,
  trustedOperationId?: string
): PolicyDenialInput {
  return {
    publicOperation: policyDenialPublicOperation(input.publicOperation),
    operationId: policyDenialOperationId(trustedOperationId),
    ...(trustedProvider ? { provider: policyDenialProvider(trustedProvider) as ProviderId } : {}),
    phase: diagnosticToken(failure.phase, "unknown"),
    code: diagnosticToken(failure.code, "provider_failure"),
    reason: diagnosticToken(failure.details?.reason, diagnosticToken(failure.code, "provider_failure")),
    responseMode: input.responseMode
  };
}

function terminalPublicValue(
  job: DurableJobRecord,
  repository: JobRepository
): { value?: Record<string, unknown>; warnings: ExecutionCanonicalSuccess["warnings"] } {
  const result = job.result;
  if (!result || Array.isArray(result) || typeof result !== "object") return { warnings: [] };
  const stored = result as Record<string, unknown>;
  const structured = stored.structuredContent;
  if (!structured || Array.isArray(structured) || typeof structured !== "object") return { warnings: [] };
  const payload = structured as Record<string, unknown>;
  const value: Record<string, unknown> = {};
  const warnings: ExecutionCanonicalSuccess["warnings"] = [];
  if (Array.isArray(payload.warnings)) {
    for (const warning of payload.warnings) {
      if (!warning || Array.isArray(warning) || typeof warning !== "object" ||
          typeof (warning as Record<string, unknown>).code !== "string" ||
          typeof (warning as Record<string, unknown>).message !== "string") continue;
      warnings.push({
        code: (warning as { code: string }).code,
        message: (warning as { message: string }).message
      });
    }
  }
  if (typeof payload.text === "string") value.text = payload.text;
  Object.assign(value, sanitizeOutputReferences(payload.files, payload.links, knownSecrets([])));
  if (payload.structured !== undefined) {
    const spec = job.operationSpec && !Array.isArray(job.operationSpec) && typeof job.operationSpec === "object"
      ? job.operationSpec as Record<string, unknown>
      : undefined;
    const operationId = typeof spec?.operationId === "string" ? spec.operationId : undefined;
    const envelope = repository.executionEnvelope(job.jobId);
    const storedPayload = envelope.payload && !Array.isArray(envelope.payload) && typeof envelope.payload === "object"
      ? envelope.payload as Record<string, unknown>
      : undefined;
    const args = storedPayload?.arguments;
    if (!operationId) throw new ExecutionServiceError("parse_failed", "output", "Stored output has no exact operation binding.");
    try {
      value.structured = sanitizeStructuredOutput(operationId, payload.structured, knownSecrets([]), args);
    } catch {
      const promisedStructure = operationId === "claude.structured_request" || operationId === "codex.review" ||
        operationId === "grok.x_search" ||
        (args && !Array.isArray(args) && typeof args === "object" &&
          typeof (args as Record<string, unknown>).jsonSchema === "string");
      if (promisedStructure || typeof value.text !== "string") {
        throw new ExecutionServiceError("parse_failed", "output", "Promised structured output is invalid.");
      }
      warnings.push({
        code: "structured_output_degraded",
        message: "Optional structured output was invalid and has been omitted."
      });
    }
  }
  const metadata = payload.metadata;
  if (metadata && !Array.isArray(metadata) && typeof metadata === "object") {
    const actualModel = (metadata as Record<string, unknown>).actualModel;
    if (typeof actualModel === "string") value.actualModel = actualModel;
    const artifacts = (metadata as Record<string, unknown>).artifacts;
    if (artifacts && !Array.isArray(artifacts) && typeof artifacts === "object" &&
        typeof (artifacts as Record<string, unknown>).manifestId === "string") {
      value.artifact = { manifestId: (artifacts as Record<string, unknown>).manifestId };
    }
    const session = (metadata as Record<string, unknown>).session;
    if (session && !Array.isArray(session) && typeof session === "object" &&
        typeof (session as Record<string, unknown>).gatewaySessionId === "string") {
      value.session = { gatewaySessionId: (session as Record<string, unknown>).gatewaySessionId };
    }
  }
  return { ...(Object.keys(value).length === 0 ? {} : { value }), warnings };
}

export class ExecutionService {
  private readonly config: NormalizedGatewayConfig;
  private readonly policyDenials: PolicyDenialSink;

  constructor(private readonly options: ExecutionServiceOptions) {
    this.config = options.config ?? defaultGatewayConfig();
    this.policyDenials = options.policyDenials ?? new PolicyDenialRepository(options.repository.store);
  }

  createJob(input: ExecutionCreateRequest, generation?: DiscoveryDriverGeneration): ExecutionJobBinding {
    let provider: ProviderId | undefined = input.route.provider;
    let trustedProvider: ProviderId | undefined;
    let trustedOperationId: string | undefined;
    try {
      input = this.withProviderDefaults(input);
      if (isSensitiveExecutionGated(input.policy)) {
        throw new ExecutionServiceError(
          "capability_gated",
          "policy",
          "Sensitive and restricted execution is gated for v1.",
          provider,
          { reason: sensitiveExecutionGateReason }
        );
      }
      assertDurableExternalProcessExecution(input.policy);
      if (input.responseMode === "async" && input.policy.gatewayPersistence !== "durable") {
        throw new ExecutionServiceError("persistence_required", "persistence", "Asynchronous execution requires durable persistence.", provider);
      }
      const executionTimeoutMs = resolvedExecutionTimeoutMs(input, this.config);
      const requestHash = executionRequestHash(input);
      const key = input.idempotencyKey ?? `request-${randomUUID()}`;

      const facts = this.options.bindingFacts(input, generation);
      const eligibility: EligibilityInput = {
        policy: input.policy,
        requiredInputModalities: ["text"],
        modelPolicy: input.modelPolicy,
        ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
        enabledProviders: facts.enabledProviders,
        experimentalOperationOptIns: facts.experimentalOperationOptIns
      };
      const named = facts.candidates.filter(candidate =>
        candidate.provider === input.route.provider && candidate.operationId === input.route.operationId
      );
      let selected: ExecutionCandidate | undefined;
      let rejection: ReturnType<typeof checkEligibility>;
      for (const candidate of named) {
        const denial = checkEligibility(candidate, eligibility);
        if (!denial) {
          selected = candidate;
          break;
        }
        rejection ??= denial;
      }
      if (!selected) {
        throw new ExecutionServiceError(
          (rejection?.code as GatewayErrorCode | undefined) ?? "capability_unavailable",
          "binding",
          rejection?.message ?? "The selected provider has no verified driver for this operation.",
          input.route.provider,
          { reason: rejection?.reason ?? "route_unavailable" }
        );
      }
      const toolName = executableTool(selected.operationId);
      provider = selected.provider;
      trustedProvider = selected.provider;
      trustedOperationId = selected.operationId;
      if (selected.provider === "agy") {
        const argumentModel = typeof input.arguments.model === "string" ? input.arguments.model : undefined;
        if (argumentModel !== undefined && input.requestedModel !== argumentModel) {
          throw new ExecutionServiceError(
            "model_binding_unverifiable", "validation", "Antigravity model input disagrees with the requested model.", selected.provider
          );
        }
      }
      if (!isBoundOperationInput(input.arguments)) {
        throw new ExecutionServiceError(
          "unsupported_field", "validation", "Execution arguments do not match the bound operation shape.", selected.provider
        );
      }
      // A missing or unusable task directory is a caller problem, not a
      // provider failure; classify it so the caller sees what to fix.
      let executionCwd: string;
      try {
        executionCwd = canonicalExecutionCwd(selected.provider, input.arguments);
      } catch (error) {
        throw new ExecutionServiceError(
          "unsupported_field", "validation",
          error instanceof Error ? error.message : "This request names no working directory. Supply the task's cwd.",
          selected.provider
        );
      }
      const boundArguments = materializeOperationArguments(selected.provider, input.arguments, executionCwd);
      const cwdIdentity = cwdIdentityFor(executionCwd);
      const runtime = runtimeBindingForDriver(selected.driverId);
      const routeDecisionId = randomUUID();
      const payloadId = randomUUID();
      const executionConfigRevision = computeExecutionConfigRevision(this.config);
      const driverBinding = this.options.driverBinding(selected, generation);
      assertExactSessionBinding(selected.operationId, selected.provider, boundArguments, input.sessionBinding, driverBinding);
      const contextManifestId = executionContextManifestId(
        { ...input, timeoutMs: executionTimeoutMs },
        executionCwd,
        boundArguments,
        driverBinding
      );
      const argumentDigest = boundOperationDigest(selected.provider, boundArguments, executionCwd, cwdIdentity, input.sessionBinding);
      const sameRuntime = (record: DurableJobRecord): boolean => {
        const replaySpec = record.operationSpec as Partial<OperationSpec>;
        return replaySpec.provider === selected!.provider && replaySpec.operationId === selected!.operationId &&
          replaySpec.driverId === selected!.driverId && replaySpec.driverRevision === runtime.driverRevision &&
          replaySpec.catalogRevision === facts.catalogRevision &&
          replaySpec.routerRevision === this.options.bindingRevision &&
          replaySpec.policyRevision === facts.policyRevision &&
          replaySpec.executionConfigRevision === executionConfigRevision &&
          replaySpec.contextManifestId === contextManifestId && replaySpec.argumentDigest === argumentDigest &&
          this.persistedExecutionTimeoutMs(record) === executionTimeoutMs;
      };
      const replay = this.options.repository.findIdempotent(key, requestHash);
      if (replay) {
        if (!sameRuntime(replay)) {
          throw new ExecutionServiceError(
            "idempotency_conflict", "job", "The idempotency key is bound to a different exact runtime."
          );
        }
        return { job: replay, provider: selected.provider, operationId: selected.operationId };
      }
      const spec: OperationSpec = {
        contractVersion: CONTRACT_VERSION,
        stateSchemaVersion: CURRENT_SCHEMA_VERSION,
        version: OPERATION_SPEC_VERSION,
        ...runtime,
        operationId: selected.operationId,
        provider: selected.provider,
        driverId: selected.driverId,
        catalogRevision: facts.catalogRevision,
        routerRevision: this.options.bindingRevision,
        routeDecisionId,
        contextManifestId,
        policyRevision: facts.policyRevision,
        executionConfigRevision,
        executionCwd,
        cwdIdentity,
        payloadId,
        argumentDigest
      };
      let job: DurableJobRecord;
      try {
        job = this.options.repository.createBound({
          requestHash,
          decision: {
            routeDecisionId,
            provider: selected.provider,
            operationId: selected.operationId,
            driverId: selected.driverId,
            modelPolicy: input.modelPolicy,
            requestedModel: input.requestedModel ?? null,
            actualModel: null,
            effort: input.effort ?? null,
            contextTransferMode: input.contextTransferMode ?? "task_only",
            executionAccessProfile: JSON.parse(JSON.stringify(input.policy)) as Record<string, unknown>,
            gatewayPersistence: "durable",
            sideEffect: input.policy.sideEffect,
            revisions: {
              catalog: facts.catalogRevision,
              router: this.options.bindingRevision,
              policy: facts.policyRevision
            },
            nativeFallbackControl: selected.nativeFallbackControl,
            maturity: selected.maturity
          },
          job: {
            operationSpec: spec,
            requestHash,
            sensitivity: input.policy.sensitivity,
            payload: {
              toolName,
              arguments: boundArguments,
              executionLimits: { timeoutMs: executionTimeoutMs },
              ...(input.sessionBinding ? { sessionBinding: structuredClone(input.sessionBinding) } : {})
            },
            idempotencyKey: key,
            locks: canonicalOperationLocks(selected.provider, boundArguments, cwdIdentity, input.sessionBinding)
          }
        });
      } catch (error) {
        if (error instanceof JobError && error.code === "idempotency_conflict") {
          const concurrentReplay = this.options.repository.findIdempotent(key, requestHash);
          if (concurrentReplay) {
            if (!sameRuntime(concurrentReplay)) throw error;
            return {
              job: concurrentReplay,
              provider: selected.provider,
              operationId: selected.operationId
            };
          }
        }
        throw error;
      }
      return { job, provider: selected.provider, operationId: selected.operationId };
    } catch (error) {
      const failure = serviceError(error, provider);
      if (input.policy.sensitivity !== "sensitive" && input.policy.sensitivity !== "restricted") {
        try {
          this.policyDenials.record(policyDenialInput(
            input,
            failure,
            trustedProvider,
            trustedOperationId
          ));
        } catch {
          // Diagnostics must never change the execution result.
        }
      }
      throw failure;
    }
  }

  private withProviderDefaults(input: ExecutionCreateRequest): ExecutionCreateRequest {
    const freshSession = !input.sessionBinding && [
      "claude.request", "codex.request", "grok.request", "agy.request"
    ].includes(input.route.operationId);
    const configured = freshSession ? this.config.providers[input.route.provider] : undefined;
    const argumentModel = typeof input.arguments.model === "string" ? input.arguments.model : undefined;
    const argumentEffort = typeof input.arguments.effort === "string" ? input.arguments.effort : undefined;
    if (input.requestedModel && argumentModel && input.requestedModel !== argumentModel) {
      throw new ExecutionServiceError("unsupported_field", "validation", "Conflicting model parameters.", input.route.provider);
    }
    const requestedModel = input.requestedModel ?? argumentModel ?? configured?.model;
    const effort = input.effort ?? argumentEffort ?? configured?.effort;
    return {
      ...input,
      ...(requestedModel ? { requestedModel } : {}),
      ...(effort ? { effort } : {})
    };
  }

  private persistedExecutionTimeoutMs(job: DurableJobRecord): number | undefined {
    return executionTimeoutFromPayload(this.options.repository.executionEnvelope(job.jobId).payload);
  }

  async execute(input: ExecutionCreateRequest): Promise<ExecutionCanonicalResult> {
    let binding: ExecutionJobBinding | undefined;
    try {
      const generation = await this.options.acquireFreshness?.(input);
      binding = this.createJob(input, generation);
      await this.options.handoffJob?.(binding.job.jobId);
    } catch (error) {
      const failure = serviceError(error, binding?.provider);
      return {
        contractVersion: CONTRACT_VERSION,
        requestId: input.requestId,
        operation: input.publicOperation,
        ...(failure.provider ?? binding?.provider ? { provider: failure.provider ?? binding?.provider } : {}),
        ok: false,
        code: failure.code,
        phase: failure.phase,
        message: failure.message,
        retryable: false,
        warnings: [],
        ...(failure.details ? { details: failure.details } : {}),
        artifact: null
      };
    }
    if (!binding) throw new Error("execution job binding was not created");
    if (input.responseMode === "async") {
      return {
        contractVersion: CONTRACT_VERSION,
        requestId: input.requestId,
        operation: input.publicOperation,
        provider: binding.provider,
        ok: true,
        warnings: [],
        job: { jobId: binding.job.jobId, state: binding.job.state }
      };
    }
    let terminal: DurableJobRecord;
    const cancel = (): void => {
      this.options.repository.requestCancellationById(binding.job.jobId);
    };
    this.options.signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (this.options.signal?.aborted) cancel();
      terminal = await (this.options.waitForTerminal?.(binding.job) ?? this.waitForTerminal(binding.job));
    } catch (error) {
      const failure = serviceError(error, binding.provider);
      let timeoutDetails: Record<string, unknown> | undefined;
      if (failure.code === "timeout") {
        // A synchronous observation deadline never changes the durable job's
        // authority. Explicit caller aborts remain the only sync cancellation
        // path; job_result/job_wait can observe this job afterwards.
        const state = this.options.repository.get(binding.job.jobId)?.state ?? binding.job.state;
        timeoutDetails = {
          jobId: binding.job.jobId,
          state,
          reason: typeof failure.details?.reason === "string"
            ? failure.details.reason
            : "sync_wait_timeout"
        };
      }
      return {
        contractVersion: CONTRACT_VERSION,
        requestId: input.requestId,
        operation: input.publicOperation,
        provider: binding.provider,
        ok: false,
        code: failure.code,
        phase: failure.phase,
        message: failure.message,
        retryable: false,
        warnings: [],
        ...(timeoutDetails ? { details: timeoutDetails } : {}),
        artifact: null
      };
    } finally {
      this.options.signal?.removeEventListener("abort", cancel);
    }
    if (terminal.state === "succeeded") {
      let projection: ReturnType<typeof terminalPublicValue>;
      try {
        projection = terminalPublicValue(terminal, this.options.repository);
      } catch (error) {
        const failure = serviceError(error, binding.provider);
        return {
          contractVersion: CONTRACT_VERSION,
          requestId: input.requestId,
          operation: input.publicOperation,
          provider: binding.provider,
          ok: false,
          code: failure.code,
          phase: failure.phase,
          message: failure.message,
          retryable: false,
          warnings: [],
          artifact: null
        };
      }
      return {
        contractVersion: CONTRACT_VERSION,
        requestId: input.requestId,
        operation: input.publicOperation,
        provider: binding.provider,
        ok: true,
        warnings: projection.warnings,
        job: { jobId: terminal.jobId, state: terminal.state },
        ...(projection.value === undefined ? {} : { value: projection.value })
      };
    }
    const stored = terminal.result && !Array.isArray(terminal.result) && typeof terminal.result === "object"
      ? terminal.result as Record<string, unknown>
      : undefined;
    const code = terminal.state === "cancelled" ? "cancelled"
      : typeof stored?.code === "string" ? stored.code as GatewayErrorCode : "provider_failure";
    const storedFailureDetails = stored?.details && !Array.isArray(stored.details) &&
      typeof stored.details === "object"
      ? stored.details as Record<string, unknown>
      : undefined;
    const failureStage = typeof storedFailureDetails?.stage === "string"
      ? storedFailureDetails.stage
      : undefined;
    const failureReason = typeof storedFailureDetails?.reason === "string"
      ? storedFailureDetails.reason
      : undefined;
    const runtimeIdentity = storedFailureDetails?.identity &&
      typeof storedFailureDetails.identity === "object" &&
      !Array.isArray(storedFailureDetails.identity)
      ? storedFailureDetails.identity as Record<string, unknown>
      : undefined;
    const publicFailureReason = failureReason ?? failureStage;
    const identityMessage = failureStage === "runtime_binding" &&
      failureReason?.startsWith("runtime_identity_") &&
      typeof runtimeIdentity?.expectedVersion === "string" &&
      typeof runtimeIdentity.expectedSha256 === "string"
      ? `The bound ${binding.provider} runtime identity did not satisfy strict binding: ` +
        `expected version=${runtimeIdentity.expectedVersion} sha256=${runtimeIdentity.expectedSha256}; ` +
        `actual version=${typeof runtimeIdentity.actualVersion === "string" ? runtimeIdentity.actualVersion : "<unavailable>"} ` +
        `sha256=${typeof runtimeIdentity.actualSha256 === "string" ? runtimeIdentity.actualSha256 : "<unavailable>"}.`
      : undefined;
    return {
      contractVersion: CONTRACT_VERSION,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: binding.provider,
      ok: false,
      code,
      phase: "execution",
      message: identityMessage ??
        `The bound ${binding.provider} execution ended in state ${terminal.state}.`,
      retryable: false,
      warnings: [],
      details: {
        jobId: terminal.jobId,
        state: terminal.state,
        ...(publicFailureReason ? { reason: publicFailureReason } : {}),
        ...(runtimeIdentity ? { identity: runtimeIdentity } : {})
      },
      artifact: null
    };
  }

  private async waitForTerminal(job: DurableJobRecord): Promise<DurableJobRecord> {
    let current = job;
    const executionTimeoutMs = this.persistedExecutionTimeoutMs(job) ?? this.config.timeouts.requestMs;
    let phase: "queue" | "execution" =
      current.state === "running" || current.state === "cancelling" ? "execution" : "queue";
    let deadline = Date.now() + (phase === "execution"
      ? executionTimeoutMs + this.config.timeouts.idleMs
      : this.config.timeouts.requestMs);
    let pollMs = 25;
    while (true) {
      const now = Date.now();
      if (now >= deadline) {
        throw new ExecutionServiceError(
          "timeout",
          "execution",
          "Timed out waiting for the durable job.",
          undefined,
          {
            jobId: job.jobId,
            state: current.state,
            reason: phase === "queue" ? "queue_wait_timeout" : "execution_settlement_timeout"
          }
        );
      }
      if (TERMINAL.has(current.state)) return current;
      await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, deadline - now)));
      pollMs = Math.min(pollMs * 2, 250);
      current = this.options.repository.get(job.jobId) ?? current;
      if (TERMINAL.has(current.state)) return current;
      if (phase === "queue" && (current.state === "running" || current.state === "cancelling")) {
        phase = "execution";
        // Queueing and provider execution are distinct budgets. The settlement
        // allowance lets the worker persist the provider's typed timeout after
        // its owned process group has closed.
        deadline = Date.now() + executionTimeoutMs + this.config.timeouts.idleMs;
      }
    }
  }
}

export function isExecutableOperation(operationId: string): operationId is ExecutableOperationId {
  return Object.hasOwn(OPERATION_TO_TOOL, operationId);
}

