import type { Disposition, Maturity, ProviderId } from "../../contracts/index.js";
import type { DiscoveryFingerprints, DiscoverySnapshot } from "../../discovery/types.js";
import type { PublicJobEventKind } from "../../events/types.js";
import type { OperationSpec } from "../../jobs/types.js";
import type { DriverPolicyDescriptor, NormalizedExecutionPolicy } from "../../policy/types.js";
import type { NativeFallbackControl } from "../../routing/types.js";
import type { PreparedCommand, ProviderWarning } from "../../types.js";
import type { InvocationProcessHost } from "../../process/invocationProcessHost.js";

export type DriverRuntimeErrorCode =
  | "capability_unavailable"
  | "capability_drift"
  | "model_binding_unverifiable"
  | "protocol_incompatible"
  | "timeout"
  | "cancelled"
  | "output_overflow"
  | "provider_failure";

export class DriverRuntimeError extends Error {
  constructor(
    readonly code: DriverRuntimeErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(`${code}: ${message}`);
    this.name = "DriverRuntimeError";
  }
}

export interface DriverOperationDescriptor {
  operationId: string;
  maturity: Maturity;
  disposition: Disposition;
}

export interface DriverSupportedBuild {
  platform: NodeJS.Platform;
  architecture: NodeJS.Architecture;
  binarySha256: string;
  adapterRevision: string;
  helpHash?: string;
  protocolHash?: string;
  schemaHash?: string;
  configHash?: string;
}

export interface DriverModelDescriptor {
  nativeFallbackControl: NativeFallbackControl;
  actualModelVerification: boolean;
}

export interface DriverSessionDescriptor {
  callerSuppliedId: boolean;
  gatewayCreated: boolean;
  nativeIdCapture: boolean;
  fork: boolean;
}

export interface DriverEvidenceDescriptor {
  descriptorHash: string;
  nativeSurfaceHash?: string;
  protocolSchemaHash?: string;
  observedAt: string;
}

export interface DriverDescriptor {
  provider: ProviderId;
  driverId: string;
  revision: string;
  driverMaturity: Maturity;
  operations: readonly DriverOperationDescriptor[];
  supportedBuilds: readonly DriverSupportedBuild[];
  model: DriverModelDescriptor;
  persistenceSuppression: "verified" | "unavailable" | "unknown";
  access: DriverPolicyDescriptor;
  sessions: DriverSessionDescriptor;
  ephemeralCrashContainment: "verified" | "unverified";
  evidence: DriverEvidenceDescriptor;
}

export interface DriverDiscoveryEvidence {
  provider: ProviderId;
  driverId: string;
  revision: string;
  supported: boolean;
  evidenceHashes: readonly string[];
  reason?: string;
  degraded?: boolean;
  warnings?: readonly string[];
}

export interface DiscoveryContext {
  snapshot: DiscoverySnapshot;
  platform: NodeJS.Platform;
  architecture: NodeJS.Architecture;
  /** Product path passes config.executionMode; omitted defaults to strict in drivers. */
  matchMode?: "compatibility" | "strict";
}

export interface DriverExecutionContext {
  policy?: NormalizedExecutionPolicy;
  workspaceIdentity?: string;
  routeDecisionId?: string;
}

export interface PreparedInvocation {
  kind: "process";
  command: PreparedCommand;
}

export interface DriverEvent {
  kind: PublicJobEventKind;
  observedAt: string;
  nativeEventId?: string;
  payload: Readonly<Record<string, unknown>>;
}

export interface DriverEventSink {
  emit(event: DriverEvent): Promise<void> | void;
}

export interface DriverRawResult {
  value: unknown;
  events: readonly unknown[];
  actualModel?: string;
  nativeSessionId?: string;
}

export interface ProviderPublicResult {
  provider: ProviderId;
  driverId: string;
  operationId: string;
  text?: string;
  structured?: unknown;
  /** Provider-reported local artifacts. Projection validates every path before surfacing it. */
  files?: Array<{ path: string; mimeType?: string }>;
  /** Provider-reported public links. Projection validates every URL before surfacing it. */
  links?: string[];
  actualModel?: string;
  nativeSessionId?: string;
  warnings: readonly ProviderWarning[];
}

export const DRIVER_PROCESS_CLOSE_CONFIRMED: unique symbol = Symbol("driverProcessCloseConfirmed");

export type DriverFailureWithConfirmedProcessClose = Error & {
  readonly [DRIVER_PROCESS_CLOSE_CONFIRMED]: true;
};

export function driverFailureProcessCloseConfirmed(
  error: unknown
): error is DriverFailureWithConfirmedProcessClose {
  if (!(error instanceof Error)) return false;
  const confirmation = Object.getOwnPropertyDescriptor(error, DRIVER_PROCESS_CLOSE_CONFIRMED);
  return Boolean(confirmation && "value" in confirmation && confirmation.value === true);
}

export function throwDriverFailureWithConfirmedProcessClose(error: unknown): never {
  if (error instanceof Error && Reflect.defineProperty(error, DRIVER_PROCESS_CLOSE_CONFIRMED, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false
  })) throw error;
  const fallback = new DriverRuntimeError(
    "provider_failure",
    "the provider failed after its process close was confirmed"
  );
  Object.defineProperty(fallback, DRIVER_PROCESS_CLOSE_CONFIRMED, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false
  });
  throw fallback;
}

export interface ProviderDriver {
  readonly descriptor: DriverDescriptor;
  discover(context: DiscoveryContext): Promise<DriverDiscoveryEvidence>;
  prepare(spec: OperationSpec, context: DriverExecutionContext): Promise<PreparedInvocation>;
  /**
   * Product execution receives the invocation-scoped owner for every provider
   * process.  It is optional only for isolated driver tests that inject an
   * in-memory executor and therefore never spawn a provider process.
   */
  execute(
    invocation: PreparedInvocation,
    sink: DriverEventSink,
    signal: AbortSignal,
    processHost?: InvocationProcessHost
  ): Promise<DriverRawResult>;
  normalize(raw: DriverRawResult, operationId: string): Promise<ProviderPublicResult>;
}

export interface DriverResolutionEvidence {
  provider: ProviderId;
  driverId: string;
  driverRevision: string;
  descriptorHash: string;
  operationId: string;
  platform: NodeJS.Platform;
  architecture: NodeJS.Architecture;
  /** Missing only for compatibility bindings whose executable is runnable but cannot be hashed. */
  binarySha256?: string;
  adapterRevision: string;
  fingerprints: DiscoveryFingerprints;
  experimentalOperationOptIns: readonly string[];
  /**
   * Product path passes config.executionMode.
   * Omitted defaults to strict so unit tests remain fail-closed.
   */
  matchMode?: "compatibility" | "strict";
}
