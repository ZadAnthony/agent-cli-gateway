import { createHash, randomUUID } from "node:crypto";

import { isNodeTimerDelayMs, type NormalizedGatewayConfig } from "../config/schema.js";
import type { DiscoveryManager } from "../discovery/manager.js";
import { EventRepository } from "../events/repository.js";
import { JobRepository } from "../jobs/repository.js";
import { JobError, type DurableJobRecord, type OperationSpec } from "../jobs/types.js";
import type { OperationRegistry } from "../jobs/operationRegistry.js";
import { JobWorker, type JobExecutionContext, type JobPreflightContext } from "../jobs/worker.js";
import { NormalizedExecutionPolicySchema } from "../policy/normalize.js";
import type { NormalizedExecutionPolicy } from "../policy/types.js";
import { SessionService } from "../sessions/service.js";
import { knownSecrets } from "../security/redact.js";
import { sanitizeOutputReferences, sanitizeStructuredOutput } from "./resultProjection.js";
import { executionContextManifestId, type ExecutionSessionBinding } from "./service.js";
import type { DiscoveryDriverGeneration } from "./freshnessGeneration.js";
import { InvocationRuntime } from "./invocationRuntime.js";
import { freezeInvocationData, type BoundInvocationV1 } from "./invocationTypes.js";
import { VerifiedDriverCatalog, type VerifiedExecutionDriver } from "./verifiedDriverCatalog.js";
import type { ProviderId } from "../types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function storedSessionBinding(value: unknown): ExecutionSessionBinding | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("capability_drift: stored session binding is invalid");
  const allowed = [
    "gatewaySessionId", "provider", "providerFingerprint", "nativeSessionId", "nativeConversationId"
  ];
  if (Object.keys(value).some(key => !allowed.includes(key)) ||
      typeof value.gatewaySessionId !== "string" || typeof value.providerFingerprint !== "string" ||
      !["claude", "codex", "grok", "agy"].includes(String(value.provider)) ||
      (value.nativeSessionId !== undefined && typeof value.nativeSessionId !== "string") ||
      (value.nativeConversationId !== undefined && typeof value.nativeConversationId !== "string")) {
    throw new Error("capability_drift: stored session binding is invalid");
  }
  return freezeInvocationData(structuredClone(value) as unknown as ExecutionSessionBinding);
}

function storedExecutionTimeoutMs(payload: Record<string, unknown>): number | undefined {
  if (!("executionLimits" in payload)) return undefined;
  const limits = payload.executionLimits;
  if (!isRecord(limits) || Object.keys(limits).length !== 1 || !isNodeTimerDelayMs(limits.timeoutMs)) {
    incompatible("legacy_binding_incomplete");
  }
  return limits.timeoutMs;
}

function promisedStructuredOutput(operationId: string, args: Record<string, unknown>): boolean {
  return operationId === "claude.structured_request" || operationId === "codex.review" ||
    operationId === "grok.x_search" || typeof args.jsonSchema === "string" ||
    typeof args.outputSchema === "string";
}

function sessionWorkspaceIdentity(cwd: string): string {
  return `sha256:${createHash("sha256").update(cwd, "utf8").digest("hex")}`;
}

function isContinuationOperation(operationId: string): boolean {
  return operationId === "agy.resume_session" || operationId === "claude.resume_session" ||
    operationId === "codex.resume_session" || operationId === "grok.resume_session" ||
    operationId === "codex.fork_session";
}

function incompatible(reason: "legacy_binding_incomplete" | "verified_binding_unavailable" | "binding_manifest_mismatch"): never {
  throw new JobError("operation_incompatible", reason, { reason });
}

export interface DurableInvocationAdapterOptions {
  readonly repository: JobRepository;
  readonly discovery: Pick<DiscoveryManager, "current">;
  readonly catalog: Pick<VerifiedDriverCatalog, "resolveBound">;
  /** Refreshes only this persisted job's provider before current binding proof. */
  readonly acquireFreshness?: (provider: ProviderId) => Promise<DiscoveryDriverGeneration>;
  readonly config: NormalizedGatewayConfig;
  readonly sessionService?: SessionService;
  readonly eventRepository?: EventRepository;
  readonly runtime?: InvocationRuntime;
  /** Explicitly test-only: production execution always proves all_closed. */
  readonly allowProcessFreeSuccessForTest?: boolean;
}

/**
 * Assembly inputs shared by the in-process server worker and the detached
 * internal worker. Durable queue ownership stays with JobWorker; this helper
 * only guarantees that both callers surround it with the same verified
 * InvocationRuntime-backed adapter.
 */
export interface DurableInvocationWorkerRequest {
  readonly jobId: string;
  readonly fence: number;
  readonly ownerId: string;
  readonly policyRevision?: string;
  readonly repository: JobRepository;
  readonly discovery: Pick<DiscoveryManager, "current">;
  readonly catalog: Pick<VerifiedDriverCatalog, "resolveBound">;
  readonly acquireFreshness?: (provider: ProviderId) => Promise<DiscoveryDriverGeneration>;
  readonly config: NormalizedGatewayConfig;
  /** Keeps OperationRegistry bound to the unscoped runtime config when drivers use a persisted job budget. */
  readonly registryConfig?: NormalizedGatewayConfig;
  readonly sessionService?: SessionService;
  readonly eventRepository?: EventRepository;
  /** Isolated test fixture only; production resolves the canonical registry. */
  readonly registry?: OperationRegistry;
  /** Isolated test fixtures only; production calls must prove all_closed. */
  readonly allowProcessFreeSuccessForTest?: boolean;
}

interface PreparedDurableInvocation {
  readonly spec: OperationSpec;
  readonly bound: BoundInvocationV1;
  readonly verified: VerifiedExecutionDriver;
  readonly policy: NormalizedExecutionPolicy;
  readonly contextTransferMode: "task_only" | "scoped" | "handoff";
  readonly modelPolicy: "exact" | "provider_default";
  readonly requestedModel: string | null;
  readonly effort: string | null;
  readonly sessionBinding?: ExecutionSessionBinding;
}

/**
 * Durable ownership surrounds the one InvocationRuntime call. It reconstructs
 * no binding from a manifest hash: it verifies one live catalog candidate and
 * accepts it only if re-hashing that candidate matches the persisted commitment.
 */
export class DurableInvocationAdapter {
  private readonly runtime: InvocationRuntime;
  private readonly prepared = new Map<string, PreparedDurableInvocation>();

  constructor(private readonly options: DurableInvocationAdapterOptions) {
    this.runtime = options.runtime ?? new InvocationRuntime();
  }

  /**
   * Resolve the current catalog candidate and prove it against the persisted
   * commitment before JobWorker records spawn intent. The frozen plan is then
   * consumed by execute(), so the provider runtime cannot start on an
   * incomplete, unverifiable, or drifted binding.
   */
  async preflight(context: JobPreflightContext): Promise<void> {
    this.prepared.set(this.planKey(context), await this.resolveBoundInvocation(context));
  }

  async execute(context: JobExecutionContext): Promise<unknown> {
    const key = this.planKey(context);
    const prepared = this.prepared.get(key) ?? await this.resolveBoundInvocation(context);
    this.prepared.delete(key);
    const {
      spec,
      bound,
      verified,
      policy,
      contextTransferMode,
      modelPolicy,
      requestedModel,
      effort,
      sessionBinding
    } = prepared;

    let continuation: ReturnType<SessionService["beginContinuation"]> | undefined;
    let renewalTimer: NodeJS.Timeout | undefined;
    let renewalFailure: unknown;
    let renewalTail: Promise<void> = Promise.resolve();
    const continuationAbort = new AbortController();
    const continuationOperation = isContinuationOperation(spec.operationId);
    if (sessionBinding && continuationOperation) {
      const hasNative = Boolean(sessionBinding.nativeConversationId || sessionBinding.nativeSessionId);
      if (!this.options.sessionService || !hasNative) {
        throw new Error("session_continuation_unavailable: durable continuation state is unavailable");
      }
      continuation = this.options.sessionService.beginContinuation(sessionBinding.gatewaySessionId);
      if (continuation.session.provider !== sessionBinding.provider ||
          continuation.session.providerFingerprint !== sessionBinding.providerFingerprint ||
          continuation.session.nativeConversationId !== sessionBinding.nativeConversationId ||
          continuation.session.nativeSessionId !== sessionBinding.nativeSessionId) {
        this.options.sessionService.endContinuation(continuation);
        throw new Error("session_continuation_unavailable: Gateway session changed before execution");
      }
      renewalTimer = setInterval(() => {
        renewalTail = renewalTail.then(() => {
          if (continuation && renewalFailure === undefined) {
            continuation = this.options.sessionService!.renewContinuation(continuation);
          }
        }).catch(error => {
          renewalFailure ??= error;
          continuationAbort.abort(error);
        });
      }, this.options.sessionService.continuationRenewIntervalMs());
      renewalTimer.unref?.();
    }
    const executionSignal = continuation
      ? AbortSignal.any([context.signal, continuationAbort.signal])
      : context.signal;
    const assertContinuationLease = async (): Promise<void> => {
      await renewalTail;
      if (renewalFailure !== undefined) {
        throw new Error("session_continuation_unavailable: continuation lease was lost");
      }
    };
    try {
      await assertContinuationLease();
      const outcome = await this.runtime.invoke({
        bound,
        driver: verified.driver,
        signal: executionSignal,
        processAuthority: {
          authorizeSpawn: context.authorizeProviderSpawn,
          authorizeControlStage: context.authorizeProcessControl,
          onSpawn: context.recordSpawnedProcess
        },
        events: {
          emit: event => {
            // A provider terminal frame is evidence, not authority to publish
            // a durable terminal result before normalization/session commits.
            if (event.kind === "completed") return;
            this.options.eventRepository?.append({
              jobId: context.job.jobId,
              kind: event.kind,
              observedAt: event.observedAt,
              ...(event.nativeEventId ? { nativeEventId: event.nativeEventId } : {}),
              payload: structuredClone(event.payload) as Record<string, unknown>
            });
          }
        }
      });
      if (!outcome.ok) {
        if (outcome.processDisposition === "all_closed") context.recordProcessCloseConfirmed();
        throw outcome.error;
      }
      if (outcome.processDisposition === "all_closed") {
        context.recordProcessCloseConfirmed();
      } else if (!this.options.allowProcessFreeSuccessForTest) {
        throw new Error(outcome.processDisposition === "never_started"
          ? "capability_drift: a production provider completed without a process lifecycle"
          : "orphan_process_unknown: provider closure could not be proven");
      }
      await assertContinuationLease();
      const normalized = outcome.result;
      if (normalized.provider !== spec.provider || normalized.driverId !== spec.driverId ||
          normalized.operationId !== spec.operationId) {
        throw new Error("capability_drift: normalized driver identity changed");
      }
      if (modelPolicy === "exact" && verified.driver.descriptor.model.actualModelVerification &&
          normalized.actualModel !== requestedModel) {
        throw new Error("model_binding_unverifiable: normalized actual model disagrees with the exact route");
      }
      let gatewaySessionId: string | undefined;
      if (normalized.nativeSessionId && !verified.driver.descriptor.sessions.nativeIdCapture) {
        throw new Error("capability_drift: driver returned an unverified native session identity");
      }
      if (sessionBinding && continuationOperation) {
        if (!this.options.sessionService || !continuation) {
          throw new Error("session_continuation_unavailable: continuation state is unavailable");
        }
        const expectedNative = sessionBinding.nativeConversationId ?? sessionBinding.nativeSessionId;
        const fork = spec.operationId === "codex.fork_session";
        if (fork && (!normalized.nativeSessionId || !expectedNative || normalized.nativeSessionId === expectedNative)) {
          throw new Error("session_continuation_unavailable: Codex did not create a distinct fork session");
        }
        if (renewalTimer) clearInterval(renewalTimer);
        renewalTimer = undefined;
        await assertContinuationLease();
        if (fork) {
          gatewaySessionId = this.options.sessionService.commitFork(continuation, {
            // A Gateway session is a distinct durable identity, never a job id.
            gatewaySessionId: randomUUID(),
            provider: spec.provider,
            nativeConversationId: normalized.nativeSessionId,
            nativeIdentityVerified: true,
            driverId: spec.driverId,
            workspaceIdentity: sessionWorkspaceIdentity(spec.executionCwd),
            modelPolicy,
            requestedModel,
            actualModel: normalized.actualModel ?? null,
            effort,
            executionAccessProfile: {
              workspaceScope: policy.workspaceScope,
              memory: policy.memory,
              sandboxStrength: policy.requiredSandboxStrength,
              sideEffect: policy.sideEffect,
              ...(policy.nativePermissions === "full_access" ? { nativePermissions: "full_access" as const } : {}),
              writableRoots: [...policy.writableRoots]
            },
            policyRevision: spec.policyRevision,
            providerFingerprint: verified.binding.descriptorHash,
            contextManifestId: spec.contextManifestId,
            sensitivity: policy.sensitivity,
            origin: "gateway_created"
          }).gatewaySessionId;
        } else {
          if (normalized.nativeSessionId !== undefined && expectedNative && normalized.nativeSessionId !== expectedNative) {
            throw new Error("session_continuation_unavailable: continuation identity changed");
          }
          gatewaySessionId = this.options.sessionService.commitContinuationNativeIdentity(continuation, {
            ...(sessionBinding.nativeConversationId ? { nativeConversationId: sessionBinding.nativeConversationId } : {}),
            ...(sessionBinding.nativeSessionId ? { nativeSessionId: sessionBinding.nativeSessionId } : {}),
            verified: true
          }).gatewaySessionId;
        }
      } else if (normalized.nativeSessionId) {
        const nativeIds = spec.provider === "codex" || spec.provider === "agy"
          ? { nativeConversationId: normalized.nativeSessionId }
          : { nativeSessionId: normalized.nativeSessionId };
        if (!this.options.sessionService) throw new Error("capability_unavailable: durable session state is unavailable");
        gatewaySessionId = this.options.sessionService.create({
          // The terminal result records this association for later history
          // queries; using a job id here would leak execution identity into the
          // public session namespace.
          gatewaySessionId: randomUUID(),
          provider: spec.provider,
          ...nativeIds,
          nativeIdentityVerified: true,
          driverId: spec.driverId,
          workspaceIdentity: sessionWorkspaceIdentity(spec.executionCwd),
          modelPolicy,
          requestedModel,
          actualModel: normalized.actualModel ?? null,
          effort,
          executionAccessProfile: {
            workspaceScope: policy.workspaceScope,
            memory: policy.memory,
            sandboxStrength: policy.requiredSandboxStrength,
            sideEffect: policy.sideEffect,
            ...(policy.nativePermissions === "full_access" ? { nativePermissions: "full_access" as const } : {}),
            writableRoots: [...policy.writableRoots]
          },
          policyRevision: spec.policyRevision,
          providerFingerprint: verified.binding.descriptorHash,
          contextManifestId: spec.contextManifestId,
          sensitivity: policy.sensitivity,
          origin: "gateway_created"
        }).gatewaySessionId;
      }
      const providerWarnings = normalized.warnings.map(warning => ({ code: warning.code, message: warning.message }));
      let publicStructured: unknown;
      if (normalized.structured !== undefined) {
        try {
          publicStructured = sanitizeStructuredOutput(
            spec.operationId,
            normalized.structured,
            knownSecrets([]),
            context.operation.arguments
          );
        } catch (error) {
          if (promisedStructuredOutput(spec.operationId, context.operation.arguments) || typeof normalized.text !== "string") {
            throw error;
          }
          providerWarnings.push({
            code: "structured_output_degraded",
            message: "Optional structured output was invalid and has been omitted."
          });
        }
      }
      const metadata = {
        ...(typeof normalized.actualModel === "string" ? { actualModel: normalized.actualModel } : {}),
        ...(gatewaySessionId ? { session: { gatewaySessionId } } : {})
      };
      const outputReferences = sanitizeOutputReferences(normalized.files, normalized.links, knownSecrets([]));
      return {
        structuredContent: {
          ok: true,
          ...(typeof normalized.text === "string" ? { text: normalized.text } : {}),
          ...(publicStructured === undefined ? {} : { structured: publicStructured }),
          ...outputReferences,
          warnings: providerWarnings,
          ...(Object.keys(metadata).length === 0 ? {} : { metadata })
        }
      };
    } finally {
      if (renewalTimer) clearInterval(renewalTimer);
      await renewalTail;
      if (continuation && this.options.sessionService) this.options.sessionService.endContinuation(continuation);
    }
  }

  private planKey(context: Pick<JobPreflightContext, "job">): string {
    return `${context.job.jobId}:${context.job.fence}`;
  }

  private async resolveBoundInvocation(context: JobPreflightContext): Promise<PreparedDurableInvocation> {
    const spec = context.operation.spec;
    const envelope = this.options.repository.executionEnvelope(context.job.jobId);
    if (!isRecord(envelope.routeDecision)) incompatible("legacy_binding_incomplete");
    const route = envelope.routeDecision;
    const accessProfile = route.executionAccessProfile;
    if (!isRecord(accessProfile) || Object.keys(accessProfile).length === 0) {
      incompatible("legacy_binding_incomplete");
    }
    const parsedPolicy = NormalizedExecutionPolicySchema.safeParse(accessProfile);
    if (!parsedPolicy.success) incompatible("legacy_binding_incomplete");
    const contextTransferMode = route.contextTransferMode;
    if (contextTransferMode !== "task_only" && contextTransferMode !== "scoped" && contextTransferMode !== "handoff") {
      incompatible("legacy_binding_incomplete");
    }
    const modelPolicy = route.modelPolicy;
    const requestedModel = route.requestedModel;
    const effort = route.effort;
    if ((modelPolicy !== "exact" && modelPolicy !== "provider_default") ||
        (requestedModel !== null && typeof requestedModel !== "string") ||
        (effort !== null && typeof effort !== "string") ||
        (modelPolicy === "exact" && typeof requestedModel !== "string")) {
      incompatible("legacy_binding_incomplete");
    }
    if (!isRecord(envelope.payload)) incompatible("legacy_binding_incomplete");
    const executionTimeoutMs = storedExecutionTimeoutMs(envelope.payload);
    const continuationOperation = isContinuationOperation(spec.operationId);
    let sessionBinding: ExecutionSessionBinding | undefined;
    try {
      sessionBinding = storedSessionBinding(envelope.payload.sessionBinding);
    } catch {
      // A continuation cannot safely recover native state from raw arguments.
      // Its persisted Gateway binding is the only authoritative identity.
      if (continuationOperation) incompatible("legacy_binding_incomplete");
      throw new Error("capability_drift: stored session binding is invalid");
    }
    if (continuationOperation) {
      const hasNativeIdentity = Boolean(sessionBinding?.nativeConversationId || sessionBinding?.nativeSessionId);
      if (!sessionBinding || !hasNativeIdentity || !this.options.sessionService) {
        incompatible("legacy_binding_incomplete");
      }
      let currentSession;
      try {
        currentSession = this.options.sessionService.requireContinuable(sessionBinding.gatewaySessionId);
      } catch {
        incompatible("legacy_binding_incomplete");
      }
      if (currentSession.provider !== sessionBinding.provider ||
          currentSession.providerFingerprint !== sessionBinding.providerFingerprint ||
          currentSession.nativeSessionId !== sessionBinding.nativeSessionId ||
          currentSession.nativeConversationId !== sessionBinding.nativeConversationId) {
        incompatible("legacy_binding_incomplete");
      }
    } else if (sessionBinding) {
      let currentSession;
      try {
        currentSession = this.options.sessionService?.requireContinuable(sessionBinding.gatewaySessionId);
      } catch {
        throw new Error("session_continuation_unavailable: Gateway session binding changed before execution");
      }
      if (!currentSession || currentSession.provider !== sessionBinding.provider ||
          currentSession.providerFingerprint !== sessionBinding.providerFingerprint ||
          currentSession.nativeSessionId !== sessionBinding.nativeSessionId ||
          currentSession.nativeConversationId !== sessionBinding.nativeConversationId) {
        throw new Error("session_continuation_unavailable: Gateway session binding changed before execution");
      }
    }
    const generation = await this.options.acquireFreshness?.(spec.provider);
    const snapshot = generation?.snapshot ?? this.options.discovery.current();
    const verified = generation
      ? await generation.catalog.resolveBound(spec, snapshot)
      : await this.options.catalog.resolveBound(spec, snapshot);
    if (!verified) incompatible("verified_binding_unavailable");
    const expectedManifest = executionContextManifestId({
      contextTransferMode,
      policy: parsedPolicy.data,
      modelPolicy,
      ...(requestedModel ? { requestedModel } : {}),
      ...(effort ? { effort } : {}),
      ...(sessionBinding ? { sessionBinding } : {}),
      ...(executionTimeoutMs === undefined ? {} : { timeoutMs: executionTimeoutMs })
    }, spec.executionCwd, context.operation.arguments, verified.binding, this.options.config.executionMode);
    if (expectedManifest !== spec.contextManifestId) incompatible("binding_manifest_mismatch");

    const bound: BoundInvocationV1 = freezeInvocationData({
      version: 1 as const,
      provider: spec.provider,
      operationId: spec.operationId,
      driver: {
        driverId: spec.driverId,
        driverRevision: spec.driverRevision,
        descriptorHash: verified.binding.descriptorHash,
        ...(verified.binding.binarySha256 ? { binarySha256: verified.binding.binarySha256 } : {}),
        ...(verified.binding.binaryIdentity ? { binaryIdentity: structuredClone(verified.binding.binaryIdentity) } : {}),
        discoveryRevision: verified.binding.discoveryRevision,
        evidenceHashes: [...verified.binding.evidenceHashes],
        gatewayPackageVersion: spec.gatewayPackageVersion,
        workerPackageVersion: spec.workerPackageVersion,
        adapterId: spec.adapterId,
        adapterRevision: spec.adapterRevision
      },
      arguments: structuredClone(context.operation.arguments),
      cwd: { executionCwd: spec.executionCwd, cwdIdentity: spec.cwdIdentity },
      policy: parsedPolicy.data,
      model: { policy: modelPolicy, requestedModel, effort },
      session: sessionBinding ? structuredClone(sessionBinding) : null,
      context: {
        contractVersion: spec.contractVersion,
        stateSchemaVersion: spec.stateSchemaVersion,
        operationSpecVersion: spec.version,
        catalogRevision: spec.catalogRevision,
        routerRevision: spec.routerRevision,
        routeDecisionId: spec.routeDecisionId,
        contextManifestId: spec.contextManifestId,
        policyRevision: spec.policyRevision,
        executionConfigRevision: spec.executionConfigRevision,
        payloadId: spec.payloadId,
        argumentDigest: spec.argumentDigest,
        contextTransferMode
      },
      limits: {
        timeoutMs: executionTimeoutMs ?? this.options.config.timeouts.requestMs,
        maxOutputBytes: this.options.config.output.maxBytes
      }
    });

    // The bound data is deeply frozen, but the verified driver is executable
    // behavior (not durable data) and must not be recursively frozen here.
    return Object.freeze({
      spec,
      bound,
      verified,
      policy: parsedPolicy.data,
      contextTransferMode,
      modelPolicy,
      requestedModel,
      effort,
      ...(sessionBinding ? { sessionBinding } : {})
    });
  }
}

/**
 * The single durable-worker assembly used by both server and internal worker
 * wrappers. It never creates a job; callers must supply an already leased
 * durable job id/fence.
 */
export async function runDurableInvocationWorker(
  request: DurableInvocationWorkerRequest
): Promise<DurableJobRecord> {
  const adapter = new DurableInvocationAdapter({
    repository: request.repository,
    discovery: request.discovery,
    catalog: request.catalog,
    ...(request.acquireFreshness ? { acquireFreshness: request.acquireFreshness } : {}),
    config: request.config,
    ...(request.sessionService ? { sessionService: request.sessionService } : {}),
    ...(request.eventRepository ? { eventRepository: request.eventRepository } : {}),
    ...(request.allowProcessFreeSuccessForTest ? { allowProcessFreeSuccessForTest: true } : {})
  });
  return await new JobWorker(request.repository, {
    ownerId: request.ownerId,
    ...(request.policyRevision ? { policyRevision: request.policyRevision } : {}),
    config: request.registryConfig ?? request.config,
    ...(request.registry ? { registry: request.registry } : {}),
    preflight: context => adapter.preflight(context),
    execute: context => adapter.execute(context)
  }).run(request.jobId, request.fence);
}
