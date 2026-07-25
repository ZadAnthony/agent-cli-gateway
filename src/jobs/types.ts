import type { ProviderId } from "../types.js";
import type { BindRouteAndCreateJobInput } from "../state/store.js";
import type { CONTRACT_VERSION } from "../contracts/index.js";
import type { CURRENT_SCHEMA_VERSION } from "../state/schema.js";
import type { OPERATION_SPEC_VERSION } from "./runtimeRevisions.js";

export interface OperationSpec {
  contractVersion: typeof CONTRACT_VERSION;
  stateSchemaVersion: typeof CURRENT_SCHEMA_VERSION;
  version: typeof OPERATION_SPEC_VERSION;
  gatewayPackageVersion: string;
  workerPackageVersion: string;
  adapterId: string;
  adapterRevision: string;
  operationId: string;
  provider: ProviderId;
  driverId: string;
  driverRevision: string;
  catalogRevision: string;
  routerRevision: string;
  routeDecisionId: string;
  contextManifestId: string;
  policyRevision: string;
  executionConfigRevision: string;
  executionCwd: string;
  cwdIdentity: string;
  payloadId: string;
  argumentDigest: string;
}

export type JobSensitivity = "public" | "internal" | "sensitive" | "restricted";
export const JOB_FAILURE_STAGES = Object.freeze([
  "runtime_binding",
  "provider_process",
  "output_parse",
  "session_binding",
  "model_verification"
] as const);
export type JobFailureStage = typeof JOB_FAILURE_STAGES[number];
export const JOB_FAILURE_REASONS = Object.freeze([
  "runtime_identity_unavailable",
  "runtime_identity_mismatch",
  "spawn_failure",
  "process_close_unconfirmed",
  "zdr_upload_url_required",
  "malformed_frame",
  "missing_frame_type",
  "post_completion_data",
  "thread_identity_invalid",
  "completed_item_missing",
  "missing_item_type",
  "unsupported_item_type",
  "failed_turn",
  "unsupported_frame",
  "turn_not_completed",
  "thread_identity_missing",
  "agent_message_missing",
  "grok_contract_violation",
  "native_call_count_mismatch",
  "native_tool_mismatch",
  "native_input_malformed",
  "native_query_mismatch",
  "native_limit_out_of_bounds",
  "native_mode_mismatch",
  "native_fanout_parameter_mismatch",
  "result_count_exceeds_verified_native_capacity",
  "no_x_sources"
] as const);
export type JobFailureReason = typeof JOB_FAILURE_REASONS[number];
export interface JobRuntimeIdentityDiagnostic {
  mode: "compatibility" | "strict";
  expectedVersion: string;
  expectedSha256: string;
  actualVersion?: string;
  actualSha256?: string;
}
export interface JobFailureDiagnostic {
  stage?: JobFailureStage;
  reason?: JobFailureReason;
  identity?: Readonly<JobRuntimeIdentityDiagnostic>;
}
export type JobState =
  | "queued" | "dispatching" | "running" | "waiting_for_approval" | "cancelling"
  | "succeeded" | "failed" | "cancelled" | "incompatible" | "orphan_process_unknown";
export type JobLockType = "provider" | "cwd" | "conversation";

export interface JobLockRequest {
  type: JobLockType;
  key: string;
}

export interface JobLockRecord extends JobLockRequest {
  jobId: string;
  fence: number;
  quarantined: boolean;
}

export interface DurableJobRequest {
  operationSpec: OperationSpec | Record<string, unknown>;
  requestHash: string;
  sensitivity: JobSensitivity;
  payload: unknown;
  locks?: readonly JobLockRequest[];
  jobId?: string;
}

export interface BoundDurableJobRequest extends Omit<BindRouteAndCreateJobInput, "job"> {
  job: DurableJobRequest & { idempotencyKey: string };
}

export interface ProcessIdentity {
  pid: number;
  pgid: number;
  executableRealpath: string;
  startIdentity: string;
  spawnedAt?: string;
  workerNonce?: string;
}

export type ProcessControlStage = "native_interrupt" | "sigint" | "sigterm" | "sigkill";

export interface DurableJobRecord {
  jobId: string;
  state: JobState;
  operationSpec: unknown;
  requestHash: string;
  routeDecisionId?: string;
  fence: number;
  leaseOwner?: string;
  leaseKind?: "dispatch" | "worker";
  leaseExpiresAtMs?: number;
  dispatchIntentAt?: string;
  spawnIntentAt?: string;
  cancellationRequestedAt?: string;
  terminationConfirmed: boolean;
  processIdentity?: ProcessIdentity;
  result?: unknown;
  createdAt: string;
  updatedAt: string;
  quarantined?: boolean;
}

export interface StoredExecutionEnvelope {
  jobRouteDecisionId?: string;
  payloadId: string;
  payload: unknown;
  locks?: unknown;
  routeDecision?: unknown;
}

export interface JobLeaseClaim extends DurableJobRecord {
  fence: number;
}

export type JobCrashPoint =
  | "before_job_commit" | "at_job_commit" | "after_job_commit"
  | "after_dispatch_claim" | "after_worker_lease" | "after_spawn_intent"
  | "after_provider_spawn" | "after_identity_persist" | "after_result_commit"
  | "after_cancellation";

export type JobCrashInjector = (point: JobCrashPoint, jobId?: string) => void;

export type JobErrorCode =
  | "capability_gated" | "idempotency_conflict" | "stale_fence"
  | "provider_busy" | "resource_busy" | "job_not_found" | "job_state_invalid"
  | "operation_incompatible";

export class JobError extends Error {
  constructor(
    readonly code: JobErrorCode,
    message: string = code,
    readonly details?: Record<string, unknown>,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "JobError";
  }
}

export interface WorkerSpawnRequest {
  jobId: string;
  fence: number;
  detached: true;
  argv: ["internal-job-worker", "--job-id", string, "--fence", string];
  env: {
    AGENT_CLI_GATEWAY_INTERNAL_STATE_PATH: string;
    AGENT_CLI_GATEWAY_INTERNAL_EXECUTION_CONFIG: string;
    AGENT_CLI_GATEWAY_INTERNAL_EXECUTION_CONFIG_FINGERPRINT: string;
  };
}

export type WorkerSpawner = (request: WorkerSpawnRequest) => Promise<void>;
