import {
  CONTRACT_VERSION,
  OperationDescriptorSchema,
  type OperationDescriptor,
  type ProviderId,
  type SideEffect
} from "../contracts/index.js";

export interface ProviderCapabilityFloor {
  driverId: string;
  stable: readonly string[];
  catalogOnlyStable?: readonly string[];
  experimental?: readonly string[];
  gated?: Readonly<Record<string, string>>;
  catalogOnlyExperimental?: readonly string[];
  outOfScope?: readonly string[];
  unavailable?: Readonly<Record<string, string>>;
  sideEffects?: Readonly<Record<string, SideEffect>>;
}

function sideEffectFor(operation: string, floor: ProviderCapabilityFloor): SideEffect {
  return floor.sideEffects?.[operation] ?? "read_only";
}

function descriptor(
  provider: ProviderId,
  operation: string,
  floor: ProviderCapabilityFloor,
  classification: Pick<OperationDescriptor, "maturity" | "disposition"> &
    Partial<Pick<OperationDescriptor, "gateReason" | "unavailabilityReason">>
): OperationDescriptor {
  return OperationDescriptorSchema.parse({
    contractVersion: CONTRACT_VERSION,
    provider,
    operationId: `${provider}.${operation}`,
    ...classification,
    availability: classification.disposition === "exposed" ? "unknown" : "unavailable",
    inputSchemaVersion: "1.0",
    outputSchemaVersion: "1.0",
    sideEffect: sideEffectFor(operation, floor),
    driverIds: [floor.driverId],
    evidence: []
  });
}

export function defineProviderCapabilityFloor(
  provider: ProviderId,
  floor: ProviderCapabilityFloor
): OperationDescriptor[] {
  return [
    ...floor.stable.map(operation => descriptor(provider, operation, floor, {
      maturity: "stable",
      disposition: "exposed"
    })),
    ...(floor.catalogOnlyStable ?? []).map(operation => descriptor(provider, operation, floor, {
      maturity: "stable",
      disposition: "catalog_only",
      gateReason: "The exact native binding is cataloged, but no independent v1 product operation exposes it."
    })),
    ...(floor.experimental ?? []).map(operation => descriptor(provider, operation, floor, {
      maturity: "experimental",
      disposition: "exposed"
    })),
    ...Object.entries(floor.gated ?? {}).map(([operation, gateReason]) => descriptor(provider, operation, floor, {
      maturity: "gated",
      disposition: "catalog_only",
      gateReason
    })),
    ...(floor.catalogOnlyExperimental ?? []).map(operation => descriptor(provider, operation, floor, {
      maturity: "experimental",
      disposition: "catalog_only",
      gateReason: "Experimental follow-on operation is not in the v1 callable completion floor."
    })),
    ...(floor.outOfScope ?? []).map(operation => descriptor(provider, operation, floor, {
      maturity: "stable",
      disposition: "out_of_scope",
      unavailabilityReason: "Operation is intentionally outside the Gateway product scope."
    })),
    ...Object.entries(floor.unavailable ?? {}).map(([operation, unavailabilityReason]) => descriptor(
      provider,
      operation,
      floor,
      {
        maturity: "experimental",
        disposition: "unavailable",
        unavailabilityReason
      }
    ))
  ];
}

export const FOLLOW_ON_CATALOG_OPERATIONS = [
  "agent_compare",
  "agent_batch",
  "cross_provider_review_chain",
  "approval_relay",
  "loopback_http"
] as const;

export const COMMON_OUT_OF_SCOPE_OPERATIONS = ["login", "install", "update", "tui"] as const;
