import type { NormalizedExecutionPolicy } from "../policy/types.js";
import type { ProviderId, ProviderWarning } from "../types.js";
import type { BinaryIdentity } from "../discovery/types.js";

/**
 * The only process-lifecycle states an invocation may expose to its durable
 * caller. In particular, a provider leader exiting is not closure proof for
 * its owned process group or protocol children.
 */
export type ProcessDisposition = "never_started" | "all_closed" | "closure_unknown";

/**
 * Immutable driver facts that were selected before a durable job was created.
 * This deliberately contains data, rather than a DriverRegistry, repository,
 * or complete Gateway configuration.
 */
export interface BoundDriverBindingV1 {
  readonly driverId: string;
  readonly driverRevision: string;
  readonly descriptorHash: string;
  /** Strict execution freezes the accepted executable digest; compatibility may omit it. */
  readonly binarySha256?: string;
  /** Current executable facts rechecked immediately before a provider spawn. */
  readonly binaryIdentity?: Readonly<BinaryIdentity>;
  readonly discoveryRevision: string;
  readonly evidenceHashes: readonly string[];
  readonly gatewayPackageVersion: string;
  readonly workerPackageVersion: string;
  readonly adapterId: string;
  readonly adapterRevision: string;
}

export interface BoundInvocationSessionV1 {
  readonly gatewaySessionId: string;
  readonly provider: ProviderId;
  readonly providerFingerprint: string;
  readonly nativeSessionId?: string;
  readonly nativeConversationId?: string;
}

/**
 * A frozen, one-shot provider invocation.  This is intentionally independent
 * of jobs, repositories, and NormalizedGatewayConfig: those owners construct
 * and validate this value before calling InvocationRuntime.
 */
export interface BoundInvocationV1 {
  readonly version: 1;
  readonly provider: ProviderId;
  readonly operationId: string;
  readonly driver: BoundDriverBindingV1;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly cwd: Readonly<{
    executionCwd: string;
    cwdIdentity: string;
  }>;
  readonly policy: NormalizedExecutionPolicy;
  readonly model: Readonly<{
    policy: "exact" | "provider_default";
    requestedModel: string | null;
    effort: string | null;
  }>;
  readonly session: BoundInvocationSessionV1 | null;
  readonly context: Readonly<{
    contractVersion: string;
    stateSchemaVersion: number;
    operationSpecVersion: number;
    catalogRevision: string;
    routerRevision: string;
    routeDecisionId: string;
    contextManifestId: string;
    policyRevision: string;
    executionConfigRevision: string;
    payloadId: string;
    argumentDigest: string;
    contextTransferMode: "task_only" | "scoped" | "handoff";
  }>;
  readonly limits: Readonly<{
    timeoutMs: number;
    maxOutputBytes: number;
  }>;
}

export interface InvocationNormalizedResult {
  readonly provider: ProviderId;
  readonly driverId: string;
  readonly operationId: string;
  readonly text?: string;
  readonly structured?: unknown;
  readonly files?: readonly { path: string; mimeType?: string }[];
  readonly links?: readonly string[];
  readonly actualModel?: string;
  readonly nativeSessionId?: string;
  readonly warnings: readonly ProviderWarning[];
}

export type InvocationOutcome =
  | Readonly<{
      ok: true;
      result: InvocationNormalizedResult;
      processDisposition: ProcessDisposition;
    }>
  | Readonly<{
      ok: false;
      error: unknown;
      processDisposition: ProcessDisposition;
    }>;

export function freezeInvocationData<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) {
    return value;
  }
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    freezeInvocationData((value as Record<PropertyKey, unknown>)[key], seen);
  }
  return Object.freeze(value);
}
