import { defaultGatewayConfig, type NormalizedGatewayConfig } from "../config/schema.js";
import { GatewayErrorCodeSchema } from "../contracts/errors.js";
import { computeExecutionConfigRevision } from "./bootstrap.js";
import {
  OperationRegistry,
  executionCwdStillCanonical,
  type ResolvedOperation
} from "./operationRegistry.js";
import { JobRepository } from "./repository.js";
import type { JobRuntimeRevisions } from "./runtimeRevisions.js";
import type {
  DurableJobRecord,
  JobFailureDiagnostic,
  JobFailureReason,
  JobFailureStage,
  JobCrashInjector,
  JobCrashPoint,
  ProcessControlStage,
  ProcessIdentity
} from "./types.js";
import { JOB_FAILURE_REASONS, JOB_FAILURE_STAGES, JobError } from "./types.js";

export type { JobCrashPoint } from "./types.js";

function sanitizedFailureDiagnostic(error: unknown): {
  code: string;
  details?: Readonly<JobFailureDiagnostic>;
} {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : undefined;
  const messageToken = error instanceof Error ? error.message.split(":", 1)[0] : undefined;
  const candidate = typeof record?.code === "string" ? record.code : messageToken;
  const parsedCode = GatewayErrorCodeSchema.safeParse(candidate);
  const rawDetails = record?.details && typeof record.details === "object" && !Array.isArray(record.details)
    ? record.details as Record<string, unknown>
    : undefined;
  const stage = typeof rawDetails?.stage === "string" &&
    JOB_FAILURE_STAGES.includes(rawDetails.stage as JobFailureStage)
    ? rawDetails.stage as JobFailureStage
    : undefined;
  const reason = stage === "runtime_binding" && (
      rawDetails?.reason === "runtime_identity_unavailable" ||
      rawDetails?.reason === "runtime_identity_mismatch"
    )
      ? rawDetails.reason
    : stage === "provider_process" && (
      rawDetails?.reason === "spawn_failure" ||
      rawDetails?.reason === "process_close_unconfirmed" ||
      rawDetails?.reason === "zdr_upload_url_required"
    )
      ? rawDetails.reason
    : stage === "output_parse" && typeof rawDetails?.reason === "string" &&
      JOB_FAILURE_REASONS.includes(rawDetails.reason as JobFailureReason)
      ? rawDetails.reason as JobFailureReason
    : undefined;
  const rawIdentity = rawDetails?.identity && typeof rawDetails.identity === "object" &&
    !Array.isArray(rawDetails.identity)
    ? rawDetails.identity as Record<string, unknown>
    : undefined;
  const identityContextAllowed =
    (stage === "runtime_binding" && reason?.startsWith("runtime_identity_")) ||
    (stage !== undefined && rawIdentity?.mode === "compatibility");
  const identity = identityContextAllowed &&
    (rawIdentity?.mode === "compatibility" || rawIdentity?.mode === "strict") &&
    typeof rawIdentity.expectedVersion === "string" && rawIdentity.expectedVersion.length <= 256 &&
    typeof rawIdentity.expectedSha256 === "string" && /^[a-f0-9]{64}$/u.test(rawIdentity.expectedSha256) &&
    (rawIdentity.actualVersion === undefined ||
      (typeof rawIdentity.actualVersion === "string" && rawIdentity.actualVersion.length <= 256)) &&
    (rawIdentity.actualSha256 === undefined ||
      (typeof rawIdentity.actualSha256 === "string" && /^[a-f0-9]{64}$/u.test(rawIdentity.actualSha256)))
    ? Object.freeze({
        mode: rawIdentity.mode,
        expectedVersion: rawIdentity.expectedVersion,
        expectedSha256: rawIdentity.expectedSha256,
        ...(rawIdentity.actualVersion === undefined ? {} : { actualVersion: rawIdentity.actualVersion }),
        ...(rawIdentity.actualSha256 === undefined ? {} : { actualSha256: rawIdentity.actualSha256 })
      })
    : undefined;
  return {
    code: parsedCode.success ? parsedCode.data : "provider_failure",
    ...(stage || reason || identity ? {
      details: Object.freeze({
        ...(stage ? { stage } : {}),
        ...(reason ? { reason } : {}),
        ...(identity ? { identity } : {})
      })
    } : {})
  };
}

function incompatibleReason(error: JobError):
  | "legacy_binding_incomplete"
  | "verified_binding_unavailable"
  | "binding_manifest_mismatch"
  | undefined {
  const reason = error.details?.reason;
  return reason === "legacy_binding_incomplete" || reason === "verified_binding_unavailable" ||
    reason === "binding_manifest_mismatch"
    ? reason
    : undefined;
}

export interface JobExecutionContext {
  job: DurableJobRecord;
  payload: unknown;
  operation: ResolvedOperation;
  signal: AbortSignal;
  recordSpawnedProcess(identity: ProcessIdentity): void;
  recordProcessCloseConfirmed(): void;
  authorizeProviderSpawn(): Promise<boolean>;
  authorizeProcessControl(stage: ProcessControlStage): Promise<boolean>;
}

/**
 * A durable adapter may reject a persisted binding before the worker records a
 * spawn intent or grants process authority. This is deliberately smaller than
 * JobExecutionContext: preflight has no signal, identity, or process controls.
 */
export interface JobPreflightContext {
  job: DurableJobRecord;
  payload: unknown;
  operation: ResolvedOperation;
}

export interface JobWorkerOptions {
  ownerId: string;
  policyRevision?: string;
  config?: NormalizedGatewayConfig;
  runtimeRevisions?: JobRuntimeRevisions;
  registry?: OperationRegistry;
  preflight?: (context: JobPreflightContext) => Promise<void> | void;
  execute: (context: JobExecutionContext) => Promise<unknown>;
  interrupt?: (job: DurableJobRecord) => Promise<void> | void;
  interruptTimeoutMs?: number;
  signalProcessGroup?: (
    identity: ProcessIdentity,
    signal: "SIGINT" | "SIGTERM" | "SIGKILL"
  ) => Promise<{ closeConfirmed?: boolean } | void> | { closeConfirmed?: boolean } | void;
  cancellationGraceMs?: number;
  heartbeatIntervalMs?: number;
  crashInjector?: JobCrashInjector;
}

export class JobWorker {
  private readonly registry: OperationRegistry;
  private readonly controllers = new Map<string, AbortController>();
  private readonly graceMs: number;
  private readonly interruptTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly cancellationBudgetMs: number;

  constructor(private readonly repository: JobRepository, private readonly options: JobWorkerOptions) {
    this.registry = options.registry ?? new OperationRegistry({
      executionConfigRevision: computeExecutionConfigRevision(options.config ?? defaultGatewayConfig()),
      ...(options.runtimeRevisions ? { runtimeRevisions: options.runtimeRevisions } : {})
    });
    this.graceMs = options.cancellationGraceMs ?? 1_000;
    this.interruptTimeoutMs = options.interruptTimeoutMs ?? this.graceMs;
    const requestedHeartbeatIntervalMs = options.heartbeatIntervalMs ?? 250;
    // A caller may configure a shorter worker lease for prompt recovery. Never
    // let its heartbeat cadence exceed half that lease, including while a
    // durable preflight awaits filesystem or catalog work.
    this.heartbeatIntervalMs = Math.min(
      requestedHeartbeatIntervalMs,
      Math.max(1, Math.floor(this.repository.workerLeaseMs / 2))
    );
    this.cancellationBudgetMs = this.interruptTimeoutMs + (3 * this.graceMs);
    if (!Number.isInteger(this.graceMs) || this.graceMs <= 0 ||
        !Number.isInteger(this.interruptTimeoutMs) || this.interruptTimeoutMs <= 0 ||
        !Number.isInteger(requestedHeartbeatIntervalMs) || requestedHeartbeatIntervalMs <= 0 ||
        this.cancellationBudgetMs > 60_000) {
      throw new RangeError("invalid cancellation bounds");
    }
  }

  async run(jobId: string, dispatchFence: number): Promise<DurableJobRecord> {
    const leased = this.repository.exchangeForWorkerLease(jobId, dispatchFence, this.options.ownerId);
    this.crash("after_worker_lease", jobId);
    let operation: ResolvedOperation | undefined;
    try {
      const persistedRevision = leased.operationSpec && typeof leased.operationSpec === "object" &&
        !Array.isArray(leased.operationSpec)
        ? (leased.operationSpec as Record<string, unknown>).policyRevision
        : undefined;
      if (this.options.policyRevision !== undefined && persistedRevision !== this.options.policyRevision) {
        throw new JobError("operation_incompatible");
      }
      operation = this.registry.resolve(leased.operationSpec, this.repository.executionEnvelope(jobId));
    } catch (error) {
      if (!(error instanceof JobError) || error.code !== "operation_incompatible") throw error;
    }
    if (!operation) {
      return this.repository.incompatible(jobId, leased.fence, this.options.ownerId);
    }
    const payload = { toolName: operation.requestToolName, arguments: operation.arguments };
    if (this.options.preflight) {
      let preflightMonitor: NodeJS.Timeout | undefined;
      let preflightOwnershipLost = false;
      const renewPreflightLease = (): void => {
        try {
          this.repository.heartbeat(jobId, leased.fence, this.options.ownerId);
        } catch {
          preflightOwnershipLost = true;
        }
      };
      try {
        // Preflight is intentionally process-free, but can await durable
        // binding/catalog checks. Renew before its first await and keep the
        // worker lease alive for the entire preflight window.
        renewPreflightLease();
        if (preflightOwnershipLost) return this.repository.reconcile(jobId);
        preflightMonitor = setInterval(renewPreflightLease, this.heartbeatIntervalMs);
        preflightMonitor.unref?.();
        await this.options.preflight({ job: leased, payload, operation });
        if (preflightOwnershipLost) return this.repository.reconcile(jobId);
      } catch (error) {
        if (preflightOwnershipLost || (error instanceof JobError && error.code === "stale_fence")) {
          return this.repository.reconcile(jobId);
        }
        const current = this.repository.get(jobId);
        if (current?.state === "cancelled") return current;
        if (error instanceof JobError && error.code === "operation_incompatible" && current?.state === "running") {
          return this.repository.incompatible(jobId, leased.fence, this.options.ownerId, incompatibleReason(error));
        }
        if (current?.state === "cancelling") {
          return this.repository.markCancelled(jobId, leased.fence, this.options.ownerId, true);
        }
        const failure = sanitizedFailureDiagnostic(error);
        return this.repository.fail(
          jobId,
          leased.fence,
          this.options.ownerId,
          failure.code,
          failure.details
        );
      } finally {
        if (preflightMonitor) clearInterval(preflightMonitor);
      }
    }
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    let announceOwnershipLost!: () => void;
    const ownershipLost = new Promise<void>(resolve => { announceOwnershipLost = resolve; });
    let monitor: NodeJS.Timeout | undefined;
    let execution: Promise<unknown> | undefined;
    let processObserved = false;
    let providerSpawnDeniedForCwd = false;
    let processCloseConfirmed = false;
    let spawnIntentRecorded = false;
    try {
      const locks = operation.locks;
      if (locks.length > 0) this.repository.acquireLocks(jobId, leased.fence, this.options.ownerId, locks);
      if (this.repository.get(jobId)?.state === "cancelling") {
        this.repository.requestWorkerCancellation(
          jobId, leased.fence, this.options.ownerId, this.cancellationBudgetMs
        );
        const cancelled = this.repository.markCancelled(jobId, leased.fence, this.options.ownerId, true);
        this.controllers.delete(jobId);
        return cancelled;
      }
      this.repository.recordSpawnIntent(jobId, leased.fence, this.options.ownerId);
      spawnIntentRecorded = true;
      this.crash("after_spawn_intent", jobId);
      if (this.repository.get(jobId)?.state === "cancelling") controller.abort();
    } catch (error) {
      this.controllers.delete(jobId);
      if (error instanceof JobError && error.code === "stale_fence") return this.repository.reconcile(jobId);
      // 已记录启动意图后的崩溃仍交给原有隔离路径，不能当作确定未启动的失败。
      if (spawnIntentRecorded) throw error;
      const current = this.repository.get(jobId);
      if (current?.state === "cancelled") return current;
      if (current?.state === "cancelling") {
        return this.repository.markCancelled(jobId, leased.fence, this.options.ownerId, true);
      }
      if (error instanceof JobError && (error.code === "provider_busy" || error.code === "resource_busy") &&
          current?.state === "running" && !current.spawnIntentAt && !current.cancellationRequestedAt) {
        // Normal execution only locks a session identity.  A temporarily
        // occupied identity remains queued behind its active turn instead of
        // becoming a permanent failure before any provider process exists.
        return this.repository.requeueUnspawned(jobId, leased.fence, this.options.ownerId);
      }
      const failure = sanitizedFailureDiagnostic(error);
      return this.repository.fail(
        jobId,
        leased.fence,
        this.options.ownerId,
        failure.code,
        failure.details
      );
    }
    monitor = setInterval(() => {
      try {
        this.repository.heartbeat(jobId, leased.fence, this.options.ownerId);
        if (this.repository.get(jobId)?.state === "cancelling") {
          this.repository.requestWorkerCancellation(
            jobId, leased.fence, this.options.ownerId, this.cancellationBudgetMs
          );
          controller.abort();
        }
      } catch {
        announceOwnershipLost();
      }
    }, this.heartbeatIntervalMs);
    monitor.unref?.();
    try {
      execution = this.options.execute({
        job: leased,
        payload,
        operation,
        signal: controller.signal,
        authorizeProviderSpawn: async () => {
          if (!executionCwdStillCanonical(operation.spec)) {
            providerSpawnDeniedForCwd = true;
            return false;
          }
          try {
            const authorized = this.repository.authorizeProviderSpawn(jobId, leased.fence, this.options.ownerId);
            if (!authorized) announceOwnershipLost();
            return authorized;
          } catch (error) {
            announceOwnershipLost();
            throw error;
          }
        },
        authorizeProcessControl: async () => {
          try {
            const authorized = this.repository.authorizeProcessControl(jobId, leased.fence, this.options.ownerId);
            if (!authorized) announceOwnershipLost();
            return authorized;
          } catch (error) {
            announceOwnershipLost();
            throw error;
          }
        },
        recordSpawnedProcess: identity => {
          // This callback is emitted only after a child PID exists. Do not
          // treat authorization or spawn intent as a crossed process boundary.
          processObserved = true;
          this.crash("after_provider_spawn", jobId);
          try {
            this.repository.recordProcessIdentity(jobId, leased.fence, this.options.ownerId, identity);
          } catch (error) {
            if (error instanceof JobError && error.code === "stale_fence") {
              announceOwnershipLost();
              return;
            }
            throw error;
          }
          this.crash("after_identity_persist", jobId);
        },
        recordProcessCloseConfirmed: () => {
          processCloseConfirmed = true;
        }
      });
      const outcome = await Promise.race([
        execution.then(result => ({ kind: "result" as const, result }), error => ({ kind: "error" as const, error })),
        ownershipLost.then(() => ({ kind: "ownership_lost" as const }))
      ]);
      if (outcome.kind === "ownership_lost") {
        void execution.catch(() => undefined);
        return this.repository.reconcile(jobId);
      }
      if (outcome.kind === "error") throw outcome.error;
      const result = outcome.result;
      const current = this.repository.get(jobId);
      if (processObserved && !processCloseConfirmed) {
        return this.repository.quarantineUnconfirmedProcess(
          jobId, leased.fence, this.options.ownerId, "execution_resolved_without_close_confirmation"
        );
      }
      if (current?.state === "cancelling") {
        return this.repository.markCancelled(jobId, leased.fence, this.options.ownerId, true);
      }
      const completed = this.repository.complete(jobId, leased.fence, this.options.ownerId, result);
      this.crash("after_result_commit", jobId);
      return completed;
    } catch (error) {
      if (this.isInjectedCrash(error)) throw error;
      if (error instanceof JobError && error.code === "stale_fence") return this.repository.reconcile(jobId);
      const current = this.repository.get(jobId);
      if (current?.state === "cancelled") return current;
      if (error instanceof JobError && error.code === "operation_incompatible" && !processObserved &&
          current?.state === "running") {
        return this.repository.incompatible(jobId, leased.fence, this.options.ownerId, incompatibleReason(error));
      }
      if (providerSpawnDeniedForCwd && current?.state === "running") {
        // The CWD check happened before any child PID was observed. It is a
        // normal typed failure, not an orphan process condition.
        return this.repository.fail(jobId, leased.fence, this.options.ownerId, "capability_drift");
      }
      if (processObserved && !processCloseConfirmed &&
          (current?.state === "running" || current?.state === "cancelling")) {
        const quarantined = this.repository.quarantineUnconfirmedProcess(
          jobId, leased.fence, this.options.ownerId, "execution_rejected_without_close_confirmation"
        );
        if (current.state === "cancelling") this.crash("after_cancellation", jobId);
        return quarantined;
      }
      if (current?.state === "cancelling") {
        const cancelled = this.repository.markCancelled(jobId, leased.fence, this.options.ownerId, true);
        this.crash("after_cancellation", jobId);
        return cancelled;
      }
      const failure = sanitizedFailureDiagnostic(error);
      return this.repository.fail(
        jobId,
        leased.fence,
        this.options.ownerId,
        failure.code,
        failure.details
      );
    } finally {
      if (monitor) clearInterval(monitor);
      this.controllers.delete(jobId);
    }
  }

  async cancel(jobId: string, fence: number): Promise<DurableJobRecord> {
    let cancelling: DurableJobRecord;
    try {
      cancelling = this.repository.requestWorkerCancellation(
        jobId, fence, this.options.ownerId, this.cancellationBudgetMs
      );
    } catch (error) {
      if (error instanceof JobError && error.code === "stale_fence") return this.repository.reconcile(jobId);
      throw error;
    }
    this.controllers.get(jobId)?.abort();
    let authorityRevoked = false;
    const authorize = async (_stage: ProcessControlStage): Promise<boolean> => {
      if (authorityRevoked) return false;
      const authorized = this.repository.authorizeProcessControl(jobId, fence, this.options.ownerId);
      if (!authorized) authorityRevoked = true;
      return authorized;
    };
    if (this.options.interrupt) {
      if (!await authorize("native_interrupt")) return this.repository.reconcile(jobId);
      await this.boundedAttempt(() => this.options.interrupt!(cancelling), this.interruptTimeoutMs);
    }
    let closeConfirmed = false;
    const identity = cancelling.processIdentity;
    if (identity && this.options.signalProcessGroup) {
      if (!this.options.interrupt) {
        if (!await authorize("sigint")) return this.repository.reconcile(jobId);
        await this.boundedAttempt(
          () => this.options.signalProcessGroup!(identity, "SIGINT"), this.graceMs
        );
      }
      if (!await authorize("sigterm")) return this.repository.reconcile(jobId);
      const term = await this.boundedAttempt(
        () => this.options.signalProcessGroup!(identity, "SIGTERM"), this.graceMs
      );
      closeConfirmed = Boolean(term && term.closeConfirmed);
      if (!closeConfirmed) {
        await new Promise(resolve => setTimeout(resolve, this.graceMs));
        if (!await authorize("sigkill")) return this.repository.reconcile(jobId);
        const killed = await this.boundedAttempt(
          () => this.options.signalProcessGroup!(identity, "SIGKILL"), this.graceMs
        );
        closeConfirmed = Boolean(killed && killed.closeConfirmed);
      }
    } else if (!identity && !cancelling.spawnIntentAt) {
      closeConfirmed = true;
    }
    let cancelled: DurableJobRecord;
    try {
      cancelled = !closeConfirmed
        ? this.repository.quarantineUnconfirmedProcess(
          jobId, fence, this.options.ownerId, "termination_unconfirmed"
        )
        : this.repository.markCancelled(jobId, fence, this.options.ownerId, true);
    } catch (error) {
      if (error instanceof JobError && error.code === "stale_fence") return this.repository.reconcile(jobId);
      throw error;
    }
    this.crash("after_cancellation", jobId);
    return cancelled;
  }

  private async boundedAttempt<T>(operation: () => Promise<T> | T, timeoutMs: number): Promise<T | undefined> {
    return await Promise.race([
      Promise.resolve().then(operation).catch(() => undefined),
      new Promise<undefined>(resolve => { setTimeout(resolve, timeoutMs); })
    ]);
  }

  private crash(point: JobCrashPoint, jobId: string): void {
    this.options.crashInjector?.(point, jobId);
  }

  private isInjectedCrash(error: unknown): boolean {
    return error instanceof Error && error.message.startsWith("crash:");
  }
}
