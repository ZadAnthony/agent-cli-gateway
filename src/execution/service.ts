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
import type { Router } from "../routing/router.js";
import { candidateBindingIdentity, candidateFactsHash } from "../routing/scoring.js";
import type { InMemoryRoutePlanStore } from "../routing/planStore.js";
import type { RouteCandidate } from "../contracts/index.js";
import type { RouterCandidateInput, RouterPlanInput } from "../routing/types.js";
import { CURRENT_SCHEMA_VERSION } from "../state/schema.js";
import { knownSecrets } from "../security/redact.js";
import { isExactOperationInput } from "../tools/requestTools.js";
import { assertDurableExternalProcessExecution, EphemeralContainmentError } from "./ephemeral.js";
import type { DiscoveryDriverGeneration } from "./freshnessGeneration.js";
import { sanitizeOutputReferences, sanitizeStructuredOutput } from "./resultProjection.js";

export type ExecutionResponseMode = "sync" | "async";

export type ExecutionRoute =
  | { mode: "manual"; provider: ProviderId; operationId: string }
  | { mode: "agent"; routePlanId: string; candidateId: string; requestHash: string }
  | { mode: "auto" };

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
  alternatives: RouteCandidate[];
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

export interface ExecutionServiceOptions {
  repository: JobRepository;
  router: Router;
  routePlanStore: InMemoryRoutePlanStore;
  /** A production request receives one generation before route/bind. */
  acquireFreshness?: (input: ExecutionCreateRequest) => Promise<DiscoveryDriverGeneration>;
  routing(
    input: ExecutionCreateRequest,
    requestHash: string,
    generation?: DiscoveryDriverGeneration
  ): RouterPlanInput;
  driverBinding(candidate: RouteCandidate, generation?: DiscoveryDriverGeneration): ExecutionDriverBinding;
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
  executionMode: NormalizedGatewayConfig["executionMode"] = "strict"
): string {
  // Ordinary jobs commit to the executable, not the availability of diagnostic
  // probes. A recovered version or model-list probe must not invalidate work
  // already queued for the same file. Strict execution retains the full proof.
  const manifestBinding = executionMode === "compatibility" ? {
    descriptorHash: driverBinding.descriptorHash,
    binarySha256: driverBinding.binarySha256,
    ...(driverBinding.binaryIdentity ? {
      binaryIdentity: {
        realpath: driverBinding.binaryIdentity.realpath,
        sha256: driverBinding.binaryIdentity.sha256
      }
    } : {})
  } : driverBinding;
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

const OPERATION_TO_TOOL = Object.freeze({
  "claude.request": "claude_request",
  "claude.resume_session": "claude_request",
  "claude.structured_request": "claude_structured_request",
  "codex.request": "codex_exec",
  "codex.resume_session": "codex_exec",
  "codex.review": "codex_review",
  "codex.fork_session": "codex_fork_session",
  "codex.generate_image": "codex_generate_image",
  "grok.request": "grok_request",
  "grok.resume_session": "grok_request",
  "grok.x_search": "grok_x_search",
  "grok.generate_image": "grok_generate_image",
  "grok.edit_image": "grok_edit_image",
  "grok.generate_video": "grok_generate_video",
  "agy.request": "agy_request",
  "agy.resume_session": "agy_resume_conversation"
} as const);

type ExecutableOperationId = keyof typeof OPERATION_TO_TOOL;

function routeHashProjection(route: ExecutionRoute): Record<string, unknown> {
  if (route.mode === "manual") {
    return { mode: route.mode, provider: route.provider, operationId: route.operationId };
  }
  return { mode: route.mode };
}

export function executionRequestHash(input: ExecutionCreateRequest): string {
  return immutableRequestHash({
    version: 1,
    publicOperation: input.publicOperation,
    route: routeHashProjection(input.route),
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

function sourceCandidate(routing: RouterPlanInput, selected: RouteCandidate): RouterCandidateInput {
  const source = routing.candidates.find(candidate =>
    candidate.provider === selected.provider &&
    candidate.operationId === selected.operationId &&
    candidate.driverId === selected.driverId
  );
  if (!source) throw new ExecutionServiceError("route_stale", "routing", "The selected route facts are stale.");
  return source;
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
    routeMode: input.route.mode,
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
    let provider: ProviderId | undefined = input.route.mode === "manual" ? input.route.provider : undefined;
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
      if (input.route.mode === "agent" && input.route.requestHash !== requestHash) {
        throw new ExecutionServiceError("route_stale", "routing", "The Agent route request hash does not match the execution request.");
      }
      const key = input.idempotencyKey ?? `request-${randomUUID()}`;

      const routing = this.options.routing(input, requestHash, generation);
      if (routing.requestHash !== requestHash || JSON.stringify(routing.policy) !== JSON.stringify(input.policy) ||
          routing.modelPolicy !== input.modelPolicy || routing.requestedModel !== input.requestedModel) {
        throw new ExecutionServiceError("route_stale", "routing", "Trusted routing facts do not match the execution request.", provider);
      }
      const ranked = this.options.router.rank(routing);
      let selected: RouteCandidate | undefined;
      let routePlanId: string | undefined;
      let toolName: string;
      if (input.route.mode === "manual") {
        const manualRoute = input.route;
        selected = ranked.candidates.find(candidate =>
          candidate.provider === manualRoute.provider && candidate.operationId === manualRoute.operationId
        );
        if (!selected) {
          const rejection = ranked.rejected.find(item =>
            item.provider === manualRoute.provider && item.operationId === manualRoute.operationId
          );
          throw new ExecutionServiceError(
            (rejection?.code as GatewayErrorCode | undefined) ?? "capability_unavailable",
            "routing",
            rejection?.message ?? "The manual route is unavailable.",
            manualRoute.provider,
            { reason: rejection?.reason ?? "route_unavailable" }
          );
        }
        toolName = executableTool(selected.operationId);
      } else if (input.route.mode === "auto") {
        selected = ranked.candidates[0];
        if (!selected) {
          throw new ExecutionServiceError(
            (ranked.rejected[0]?.code as GatewayErrorCode | undefined) ?? "capability_unavailable",
            "routing",
            ranked.rejected[0]?.message ?? "No eligible route is available.",
            undefined,
            { reason: ranked.rejected[0]?.reason ?? "route_unavailable" }
          );
        }
        toolName = executableTool(selected.operationId);
      } else {
        const agentRoute = input.route;
        selected = ranked.candidates.find(candidate => candidate.candidateId === agentRoute.candidateId);
        if (!selected) throw new ExecutionServiceError("route_stale", "routing", "The Agent-selected candidate is stale.");
        toolName = executableTool(selected.operationId);
        routePlanId = agentRoute.routePlanId;
      }
      provider = selected.provider;
      trustedProvider = selected.provider;
      trustedOperationId = selected.operationId;
      const source = sourceCandidate(routing, selected);
      if (selected.provider === "agy") {
        const argumentModel = typeof input.arguments.model === "string" ? input.arguments.model : undefined;
        if (argumentModel !== undefined && input.requestedModel !== argumentModel) {
          throw new ExecutionServiceError(
            "model_binding_unverifiable", "validation", "Antigravity model input disagrees with the requested model.", selected.provider
          );
        }
        // Strict mode keeps experimental opt-in; compatibility emits --model best-effort.
        if (input.modelPolicy === "exact" && this.config.executionMode === "strict" &&
            !routing.experimentalOperationOptIns.includes("agy.exact_model")) {
          throw new ExecutionServiceError(
            "capability_unavailable", "routing", "Antigravity exact model execution requires the exact Experimental opt-in.", selected.provider
          );
        }
      }
      if (!isExactOperationInput(selected.operationId, input.arguments)) {
        throw new ExecutionServiceError(
          "unsupported_field", "validation", "Execution arguments do not match the exact operation schema.", selected.provider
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
        driverBinding,
        this.config.executionMode
      );
      const argumentDigest = boundOperationDigest(selected.provider, boundArguments, executionCwd, cwdIdentity, input.sessionBinding);
      if (input.route.mode !== "agent") {
        const replay = this.options.repository.findIdempotent(key, requestHash);
        if (replay) {
          const replaySpec = replay.operationSpec as Partial<OperationSpec>;
          if (replaySpec.provider !== selected.provider || replaySpec.operationId !== selected.operationId ||
              replaySpec.driverId !== selected.driverId || replaySpec.driverRevision !== runtime.driverRevision ||
              replaySpec.catalogRevision !== routing.catalogRevision ||
              replaySpec.routerRevision !== this.options.router.routerRevision ||
              replaySpec.policyRevision !== routing.policyRevision ||
              replaySpec.executionConfigRevision !== executionConfigRevision ||
              replaySpec.contextManifestId !== contextManifestId || replaySpec.argumentDigest !== argumentDigest ||
              this.persistedExecutionTimeoutMs(replay) !== executionTimeoutMs) {
            throw new ExecutionServiceError(
              "idempotency_conflict", "job", "The idempotency key is bound to a different exact runtime."
            );
          }
          return {
            job: replay,
            provider: selected.provider,
            operationId: selected.operationId,
            alternatives: []
          };
        }
        routePlanId = this.options.router.plan(routing).routePlanId;
      }
      if (!routePlanId) throw new ExecutionServiceError("route_stale", "routing", "The exact route plan is unavailable.");
      const spec: OperationSpec = {
        contractVersion: CONTRACT_VERSION,
        stateSchemaVersion: CURRENT_SCHEMA_VERSION,
        version: OPERATION_SPEC_VERSION,
        ...runtime,
        operationId: selected.operationId,
        provider: selected.provider,
        driverId: selected.driverId,
        catalogRevision: routing.catalogRevision,
        routerRevision: this.options.router.routerRevision,
        routeDecisionId,
        contextManifestId,
        policyRevision: routing.policyRevision,
        executionConfigRevision,
        executionCwd,
        cwdIdentity,
        payloadId,
        argumentDigest
      };
      const command = {
        routePlanId,
        candidateId: selected.candidateId,
        requestHash,
        expectedRevisions: {
          catalog: routing.catalogRevision,
          router: this.options.router.routerRevision,
          policy: routing.policyRevision
        },
        currentCandidateFactsHash: candidateFactsHash(source)
      };
      let job: DurableJobRecord;
      try {
        job = this.options.repository.createBound({
          routePlanStore: this.options.routePlanStore,
          command,
          decision: {
            routeDecisionId,
            modelPolicy: input.modelPolicy,
            requestedModel: input.requestedModel ?? null,
            actualModel: null,
            effort: input.effort ?? null,
            contextTransferMode: input.contextTransferMode ?? "task_only",
            executionAccessProfile: JSON.parse(JSON.stringify(input.policy)) as Record<string, unknown>,
            gatewayPersistence: "durable",
            sideEffect: input.policy.sideEffect,
            nativeFallbackControl: source.nativeFallbackControl,
            maturity: source.maturity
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
        if (input.route.mode !== "agent" && error instanceof JobError && error.code === "idempotency_conflict") {
          const concurrentReplay = this.options.repository.findIdempotent(key, requestHash);
          if (concurrentReplay) {
            const replaySpec = concurrentReplay.operationSpec as Partial<OperationSpec>;
            if (replaySpec.provider !== selected.provider || replaySpec.operationId !== selected.operationId ||
                replaySpec.driverId !== selected.driverId || replaySpec.driverRevision !== runtime.driverRevision ||
                replaySpec.catalogRevision !== routing.catalogRevision ||
                replaySpec.routerRevision !== this.options.router.routerRevision ||
                replaySpec.policyRevision !== routing.policyRevision ||
                replaySpec.contextManifestId !== contextManifestId ||
                replaySpec.argumentDigest !== argumentDigest ||
                replaySpec.executionConfigRevision !== executionConfigRevision ||
                this.persistedExecutionTimeoutMs(concurrentReplay) !== executionTimeoutMs) throw error;
            return {
              job: concurrentReplay,
              provider: selected.provider,
              operationId: selected.operationId,
              alternatives: []
            };
          }
        }
        throw error;
      }
      return {
        job,
        provider: selected.provider,
        operationId: selected.operationId,
        alternatives: ranked.candidates.filter(candidate => candidate.candidateId !== selected!.candidateId)
      };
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
    if (input.route.mode !== "manual") return input;
    const freshSession = !input.sessionBinding && [
      "claude.request", "claude.structured_request", "codex.request", "grok.request", "agy.request"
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
    const providerPrerequisiteMessage = binding.provider === "grok" &&
      binding.operationId === "grok.generate_video" &&
      failureReason === "zdr_upload_url_required"
      ? "Grok video generation requires output.upload_url for the current Zero Data Retention team, " +
        "but the Grok CLI media tool does not expose that prerequisite."
      : undefined;
    return {
      contractVersion: CONTRACT_VERSION,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: binding.provider,
      ok: false,
      code,
      phase: "execution",
      message: identityMessage ?? providerPrerequisiteMessage ??
        `The bound ${binding.provider} execution ended in state ${terminal.state}.`,
      retryable: false,
      warnings: [],
      details: {
        jobId: terminal.jobId,
        state: terminal.state,
        ...(publicFailureReason ? { reason: publicFailureReason } : {}),
        ...(runtimeIdentity ? { identity: runtimeIdentity } : {}),
        alternatives: binding.alternatives.map(candidate => ({
          provider: candidate.provider,
          operationId: candidate.operationId,
          driverId: candidate.driverId
        }))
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

export function compatibilityToolForOperation(operationId: ExecutableOperationId): string {
  return OPERATION_TO_TOOL[operationId];
}

export function candidateIdentity(candidate: RouterCandidateInput): string {
  return candidateBindingIdentity(candidate);
}
