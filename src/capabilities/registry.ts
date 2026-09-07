import {
  OperationDescriptorSchema,
  type OperationDescriptor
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

export interface CapabilityRegistryOptions {
  snapshot: DiscoverySnapshot;
  descriptors: OperationDescriptor[];
}

interface DerivedAvailability {
  availability: OperationDescriptor["availability"];
  reason?: string;
}

/**
 * Every declared operation is a turn on one provider CLI, so provider
 * readiness is the whole availability question. There is no second, richer
 * per-operation probe axis to derive.
 */
function providerAvailability(discovery: ProviderDiscovery): DerivedAvailability {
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

function probeIdsFor(descriptor: OperationDescriptor, discovery: ProviderDiscovery): readonly string[] {
  return [
    "version",
    ...AUTH_PROBES[descriptor.provider],
    ...(discovery.requestedModel === "unknown" ? [] : CATALOG_PROBES[descriptor.provider])
  ];
}

function matchingEvidence(descriptor: OperationDescriptor, discovery: ProviderDiscovery): ProbeEvidence[] {
  const probeIds = new Set(probeIdsFor(descriptor, discovery));
  return discovery.evidence.filter(evidence => probeIds.has(evidence.probeId));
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

  constructor(options: CapabilityRegistryOptions) {
    const seen = new Set<string>();
    this.descriptors = options.descriptors.map(input => {
      const discovery = options.snapshot.providers[input.provider];
      const derived = providerAvailability(discovery);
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
  }

  static catalog(snapshot: DiscoverySnapshot): CapabilityRegistry {
    return new CapabilityRegistry({ snapshot, descriptors: capabilityDescriptors });
  }

  get(operationId: string): OperationDescriptor | undefined {
    return this.byOperationId.get(operationId);
  }

  list(): OperationDescriptor[] {
    return [...this.descriptors];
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
