import type { Availability, ModelPolicy, ProviderId } from "../contracts/index.js";
import type { AuthenticationReadiness, RequestedModelReadiness } from "../discovery/types.js";
import { accessDenial, type Access, type DriverAccessDescriptor } from "../policy/access.js";

export type NativeFallbackControl = "suppressed" | "verified_absent" | "unknown";

/** The verified facts about one driver's support for one operation. */
export interface ExecutionCandidate {
  provider: ProviderId;
  operationId: string;
  driverId: string;
  availability: Availability;
  authentication: AuthenticationReadiness;
  requestedModelEligibility: RequestedModelReadiness;
  access: DriverAccessDescriptor;
  nativeFallbackControl: NativeFallbackControl;
  actualModelVerification: boolean;
}

export interface EligibilityInput {
  access: Access;
  modelPolicy: ModelPolicy;
  requestedModel?: string;
  enabledProviders: readonly ProviderId[];
}

export type EligibilityDenialReason =
  | "availability_unavailable"
  | "authentication_required"
  | "model_unavailable"
  | "exact_model_binding_unverifiable"
  | "provider_denied"
  | "access_unsupported";

export interface EligibilityRejection {
  provider: ProviderId;
  operationId: string;
  code: string;
  reason: EligibilityDenialReason;
  message: string;
}

function reject(
  candidate: ExecutionCandidate,
  code: string,
  reason: EligibilityDenialReason,
  message: string
): EligibilityRejection {
  return { provider: candidate.provider, operationId: candidate.operationId, code, reason, message };
}

/**
 * Admission for one named driver+operation. The caller already chose its
 * provider, so this decides whether that choice can run under the request's
 * access — it never picks a different provider on the caller's behalf.
 */
export function checkEligibility(
  candidate: ExecutionCandidate,
  input: EligibilityInput
): EligibilityRejection | undefined {
  if (candidate.availability !== "available") {
    return reject(candidate, "capability_unavailable", "availability_unavailable", `Availability is ${candidate.availability}.`);
  }
  if (candidate.authentication !== "ready" && candidate.authentication !== "not_required") {
    return reject(candidate, "authentication_required", "authentication_required", `Authentication readiness is ${candidate.authentication}.`);
  }
  // provider_default may carry a native model preference. Discovery catalogs
  // are advisory for that ordinary path; only an explicit exact contract
  // needs catalog eligibility and same-model verification.
  if (input.modelPolicy === "exact") {
    if (candidate.requestedModelEligibility !== "eligible") {
      return reject(candidate, "model_unavailable", "model_unavailable", `Requested model eligibility is ${candidate.requestedModelEligibility}.`);
    }
    if (!input.requestedModel || candidate.nativeFallbackControl === "unknown" || !candidate.actualModelVerification) {
      return reject(candidate, "model_binding_unverifiable", "exact_model_binding_unverifiable", "Exact model binding cannot be verified without fallback.");
    }
  }
  if (!input.enabledProviders.includes(candidate.provider)) {
    return reject(candidate, "policy_denied", "provider_denied", "Provider is disabled by configuration.");
  }
  const denial = accessDenial(candidate.access, input.access);
  if (denial) return reject(candidate, "policy_denied", "access_unsupported", denial);
  return undefined;
}
