import type { ProviderId } from "../contracts/index.js";
import type { ProviderModel, ProviderWarning } from "../types.js";

export type BinaryReadiness = "present" | "missing" | "unknown";
export type AuthenticationReadiness = "ready" | "missing" | "unknown" | "not_required";
export type CatalogReadiness = "ready" | "degraded" | "unavailable" | "unknown";
export type RequestedModelReadiness = "eligible" | "invalid" | "unknown";
export type PolicyReadiness = "eligible" | "blocked";
export type RequestEligibility = "eligible" | "blocked" | "unknown";
export type NetworkDomain = "local" | "provider_control";
export type ProbeOutcome = "success" | "failure" | "unknown";

export interface BinaryIdentity {
  realpath: string;
  version: string;
  size: number;
  mtimeMs: number;
  sha256: string;
}

export interface DiscoveryFingerprints {
  help?: string;
  protocol?: string;
  schema?: string;
  config?: string;
  platform?: string;
  adapter?: string;
}

export interface ProbeEvidence {
  provider: ProviderId;
  probeId: string;
  outcome: ProbeOutcome;
  networkDomain: NetworkDomain;
  observedAt: string;
  executable?: string;
  argv?: string[];
  exitCode?: number | null;
  timedOut?: boolean;
  fingerprint?: string;
  summary?: string;
  errorCode?: "binary_not_found" | "probe_failed";
  metadata?: Record<string, unknown>;
}

export interface ProviderDiscovery {
  provider: ProviderId;
  binary: BinaryReadiness;
  authentication: AuthenticationReadiness;
  catalog: CatalogReadiness;
  requestedModel: RequestedModelReadiness;
  policy: PolicyReadiness;
  requestEligibility: RequestEligibility;
  binaryIdentity?: BinaryIdentity;
  fingerprints: DiscoveryFingerprints;
  models: ProviderModel[];
  evidence: ProbeEvidence[];
  warnings: ProviderWarning[];
}

export interface DiscoverySnapshot {
  revision: string;
  observedAt: string;
  providers: Record<ProviderId, ProviderDiscovery>;
}

const NO_PROVIDER_MODELS: readonly ProviderModel[] = Object.freeze([]);

/**
 * Discovery catalogs are advisory data for model selection. Callers can use
 * this helper to present currently known choices without turning a missing or
 * stale catalog into an execution gate.
 */
export function availableModelsForProvider(
  snapshot: DiscoverySnapshot | undefined,
  provider: ProviderId
): readonly ProviderModel[] {
  return snapshot?.providers[provider]?.models ?? NO_PROVIDER_MODELS;
}

export interface CommandProbeDefinition {
  kind: "command";
  provider: ProviderId;
  probeId: string;
  networkDomain: NetworkDomain;
  argv: readonly string[];
}

export interface NativeControlProbeDefinition {
  kind: "native_control";
  provider: "codex" | "grok";
  probeId: string;
  networkDomain: "provider_control";
  operation: string;
}

export interface ProviderProbePlan {
  provider: ProviderId;
  executable: string;
  commands: readonly CommandProbeDefinition[];
  nativeControls: readonly NativeControlProbeDefinition[];
}

export interface NativeControlProbe {
  probe(provider: "codex" | "grok", operation: string): Promise<ProbeEvidence>;
}

export class UnavailableNativeControlProbe implements NativeControlProbe {
  async probe(provider: "codex" | "grok", operation: string): Promise<ProbeEvidence> {
    return {
      provider,
      probeId: operation,
      outcome: "unknown",
      networkDomain: "provider_control",
      observedAt: new Date(0).toISOString()
    };
  }
}
