import {
  OperationDescriptorSchema,
  type OperationDescriptor,
  type SideEffect
} from "../contracts/index.js";
import type { NormalizedGatewayConfig } from "../config/schema.js";
import type { DiscoverySnapshot, ProbeEvidence, ProviderDiscovery } from "../discovery/types.js";
import { agyOperationDescriptors } from "../providers/agy.js";
import { claudeOperationDescriptors } from "../providers/claude.js";
import { codexOperationDescriptors } from "../providers/codex.js";
import { grokOperationDescriptors } from "../providers/grok.js";
import type { ProviderId } from "../types.js";

export const capabilityDescriptors = [
  ...claudeOperationDescriptors,
  ...codexOperationDescriptors,
  ...grokOperationDescriptors,
  ...agyOperationDescriptors
];

export function capabilitySideEffect(operationId: string): SideEffect {
  const descriptor = capabilityDescriptors.find(candidate => candidate.operationId === operationId);
  if (!descriptor) throw new Error(`Unknown capability operation id: ${operationId}`);
  return descriptor.sideEffect;
}

export interface CapabilityRegistryOptions {
  snapshot: DiscoverySnapshot;
  descriptors: OperationDescriptor[];
  experimentalOptIns: ReadonlySet<string>;
}

interface DerivedAvailability {
  availability: OperationDescriptor["availability"];
  reason?: string;
}

function requestAvailability(discovery: ProviderDiscovery): DerivedAvailability {
  if (discovery.policy === "blocked") return { availability: "unavailable", reason: "Provider policy is blocked." };
  if (discovery.binary === "missing") return { availability: "unavailable", reason: "Provider binary is missing." };
  if (discovery.binary === "unknown") return { availability: "unknown", reason: "Provider binary readiness is unknown." };
  if (discovery.authentication === "missing") {
    return { availability: "unavailable", reason: "Provider authentication is missing." };
  }
  if (discovery.requestedModel === "invalid") {
    return { availability: "unavailable", reason: "Requested model is invalid for the discovered catalog." };
  }
  if (discovery.requestEligibility === "eligible") return { availability: "available" };
  if (discovery.requestEligibility === "blocked") {
    return { availability: "unavailable", reason: "Provider request eligibility is blocked." };
  }
  return { availability: "unknown", reason: "Provider request eligibility is unknown." };
}

const AUTH_PROBES: Record<ProviderId, readonly string[]> = {
  claude: ["auth.status"],
  codex: ["login.status"],
  grok: ["inspect"],
  agy: []
};

const CATALOG_PROBES: Record<ProviderId, readonly string[]> = {
  claude: [],
  codex: ["model/list"],
  grok: ["models"],
  agy: ["models"]
};

const SPECIALIZED_PROBES: Readonly<Record<string, readonly string[]>> = {
  "codex.app_server_driver": ["app-server.initialize", "account/read", "model/list"],
  "grok.acp_driver": ["acp.initialize"],
  // Normal execution validates the bound request and structured X sources.
  // Discovery only needs to observe an executable Grok runtime; exact build
  // identity remains diagnostic evidence.
  "grok.x_search": ["version"]
};

function probeIdsFor(
  descriptor: OperationDescriptor,
  discovery: ProviderDiscovery
): readonly string[] {
  if (descriptor.disposition !== "exposed") return [];
  if (descriptor.operationId.endsWith(".request")) {
    return [
      "version",
      ...AUTH_PROBES[descriptor.provider],
      ...(discovery.requestedModel === "unknown" ? [] : CATALOG_PROBES[descriptor.provider])
    ];
  }
  if (descriptor.operationId.endsWith(".auth_status")) return AUTH_PROBES[descriptor.provider];
  if (descriptor.operationId.endsWith(".model_catalog")) return CATALOG_PROBES[descriptor.provider];
  return SPECIALIZED_PROBES[descriptor.operationId] ?? [];
}

function matchingEvidence(descriptor: OperationDescriptor, discovery: ProviderDiscovery): ProbeEvidence[] {
  const probeIds = new Set(probeIdsFor(descriptor, discovery));
  return discovery.evidence.filter(evidence => probeIds.has(evidence.probeId));
}

function matchingProbeAvailability(
  descriptor: OperationDescriptor,
  discovery: ProviderDiscovery
): DerivedAvailability {
  if (discovery.binary === "missing") return { availability: "unavailable", reason: "Provider binary is missing." };
  if (discovery.binary === "unknown") return { availability: "unknown", reason: "Provider binary readiness is unknown." };
  const probeIds = probeIdsFor(descriptor, discovery);
  const evidence = matchingEvidence(descriptor, discovery);
  if (probeIds.length === 0 || evidence.length === 0) {
    return {
      availability: "unknown",
      reason: "No matching operation-specific discovery evidence is available."
    };
  }
  if (evidence.some(item => item.outcome === "failure")) {
    return { availability: "unavailable", reason: "Operation-specific discovery evidence failed." };
  }
  const allSucceeded = probeIds.every(probeId =>
    evidence.some(item => item.probeId === probeId && item.outcome === "success")
  );
  return allSucceeded
    ? { availability: "available" }
    : { availability: "unknown", reason: "Operation-specific discovery evidence is incomplete." };
}

function specializedAvailability(
  descriptor: OperationDescriptor,
  discovery: ProviderDiscovery
): DerivedAvailability {
  if (discovery.policy === "blocked") return { availability: "unavailable", reason: "Provider policy is blocked." };
  if (discovery.binary === "missing") return { availability: "unavailable", reason: "Provider binary is missing." };
  if (discovery.binary === "unknown") return { availability: "unknown", reason: "Provider binary readiness is unknown." };
  return matchingProbeAvailability(descriptor, discovery);
}

function availabilityFor(descriptor: OperationDescriptor, discovery: ProviderDiscovery): DerivedAvailability {
  if (descriptor.disposition !== "exposed") {
    return {
      availability: "unavailable",
      reason: descriptor.gateReason ?? descriptor.unavailabilityReason ?? `Operation disposition is ${descriptor.disposition}.`
    };
  }
  if (
    descriptor.operationId.endsWith(".model_catalog") ||
    descriptor.operationId.endsWith(".auth_status")
  ) {
    return matchingProbeAvailability(descriptor, discovery);
  }
  if (descriptor.operationId.endsWith(".request")) return requestAvailability(discovery);
  return specializedAvailability(descriptor, discovery);
}

function evidenceFor(descriptor: OperationDescriptor, discovery: ProviderDiscovery): OperationDescriptor["evidence"] {
  return matchingEvidence(descriptor, discovery).map(evidence => ({
    evidenceId: `${evidence.provider}:${evidence.probeId}`,
    observedAt: evidence.observedAt,
    ...(evidence.summary ? { summary: evidence.summary } : {})
  }));
}

export class CapabilityRegistry {
  private readonly descriptors: OperationDescriptor[];
  private readonly byOperationId: Map<string, OperationDescriptor>;
  private readonly experimentalOptIns: ReadonlySet<string>;

  constructor(options: CapabilityRegistryOptions) {
    const seen = new Set<string>();
    this.descriptors = options.descriptors.map(input => {
      const discovery = options.snapshot.providers[input.provider];
      const derived = availabilityFor(input, discovery);
      const descriptor = OperationDescriptorSchema.parse({
        ...input,
        availability: derived.availability,
        evidence: evidenceFor(input, discovery),
        ...(derived.reason ? { unavailabilityReason: derived.reason } : { unavailabilityReason: undefined })
      });
      if (seen.has(descriptor.operationId)) {
        throw new Error(`Duplicate capability operation id: ${descriptor.operationId}`);
      }
      seen.add(descriptor.operationId);
      return Object.freeze(descriptor);
    });
    this.byOperationId = new Map(this.descriptors.map(descriptor => [descriptor.operationId, descriptor]));
    this.experimentalOptIns = new Set(options.experimentalOptIns);
  }

  static catalog(snapshot: DiscoverySnapshot, config: NormalizedGatewayConfig): CapabilityRegistry {
    return new CapabilityRegistry({
      snapshot,
      descriptors: capabilityDescriptors,
      experimentalOptIns: new Set(config.tools.experimental)
    });
  }

  get(operationId: string): OperationDescriptor | undefined {
    return this.byOperationId.get(operationId);
  }

  list(): OperationDescriptor[] {
    return [...this.descriptors];
  }

  registeredOperations(): string[] {
    return this.descriptors
      .filter(descriptor => descriptor.disposition === "exposed")
      .filter(descriptor => descriptor.maturity === "stable" || (
        descriptor.maturity === "experimental" && this.experimentalOptIns.has(descriptor.operationId)
      ))
      .map(descriptor => descriptor.operationId);
  }

  availability(operationId: string): { available: boolean; reason?: string } {
    const descriptor = this.get(operationId);
    if (!descriptor) return { available: false, reason: `Unknown operation: ${operationId}` };
    if (descriptor.availability === "available") return { available: true };
    return {
      available: false,
      reason: descriptor.unavailabilityReason ?? descriptor.gateReason ?? `Operation availability is ${descriptor.availability}.`
    };
  }
}

export function unknownDiscoverySnapshot(config: NormalizedGatewayConfig): DiscoverySnapshot {
  function unknownProvider(provider: ProviderId): ProviderDiscovery {
    return {
      provider,
      binary: "unknown",
      authentication: "unknown",
      catalog: "unknown",
      requestedModel: "unknown",
      policy: config.providers[provider].enabled ? "eligible" : "blocked",
      requestEligibility: config.providers[provider].enabled ? "unknown" : "blocked",
      fingerprints: {},
      models: [],
      evidence: [],
      warnings: []
    };
  }

  return {
    revision: "discovery-unavailable",
    observedAt: new Date(0).toISOString(),
    providers: {
      claude: unknownProvider("claude"),
      codex: unknownProvider("codex"),
      grok: unknownProvider("grok"),
      agy: unknownProvider("agy")
    }
  };
}
