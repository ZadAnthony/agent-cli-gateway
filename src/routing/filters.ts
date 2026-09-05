import type { SideEffect } from "../contracts/index.js";
import { evaluateDriverPolicy } from "../policy/evaluate.js";
import type { WorkspaceScope } from "../policy/types.js";
import type {
  RankedRouteRejection,
  RouterCandidateInput,
  RouterPlanInput,
  RoutingDenialReason
} from "./types.js";

export interface FilterResult {
  eligible: boolean;
  rejection?: RankedRouteRejection;
}

const workspaceRank: Record<WorkspaceScope, number> = {
  none: 0,
  explicit_paths: 1,
  workspace: 2,
  workspace_plus: 3
};

const sideEffectRank: Record<SideEffect, number> = {
  read_only: 0,
  workspace_write: 1,
  external_write: 2
};

function reject(
  candidate: RouterCandidateInput,
  code: string,
  reason: RoutingDenialReason,
  message: string
): FilterResult {
  return {
    eligible: false,
    rejection: { provider: candidate.provider, operationId: candidate.operationId, code, reason, message }
  };
}

function driverPolicyReason(code: string | undefined): RoutingDenialReason {
  if (code === "host_privilege_acknowledgement_required") {
    return "host_privilege_acknowledgement_required";
  }
  if (code === "persistence_required") return "persistence_required";
  return "driver_policy_denied";
}

function sideEffectAllowed(requirement: SideEffect, input: RouterPlanInput): boolean {
  const policy = input.policy;
  // Operation requirements are a minimum. A caller who authorizes a broader
  // write scope can still invoke a read-only or workspace-write operation;
  // the prepared provider argv remains bound to that caller policy.
  if (sideEffectRank[policy.sideEffect] < sideEffectRank[requirement]) return false;
  if (policy.sideEffect === "read_only") return policy.sideEffectPolicy === "read_only";
  if (policy.sideEffect === "workspace_write") return policy.sideEffectPolicy === "allow_workspace";
  return policy.sideEffectPolicy === "allow_external";
}

function requirementsAllowed(candidate: RouterCandidateInput, input: RouterPlanInput): boolean {
  const requirements = candidate.operationRequirements;
  if (workspaceRank[requirements.workspaceScope] > workspaceRank[input.policy.workspaceScope]) return false;
  if (!sideEffectAllowed(requirements.sideEffect, input)) return false;
  if (requirements.networkDomains.some(domain => input.policy.network[domain] === "deny")) return false;
  if (requirements.tools.some(tool => input.policy.toolDenylist.includes(tool))) return false;
  if (input.policy.toolAllowlist.length > 0 && requirements.tools.some(tool => !input.policy.toolAllowlist.includes(tool))) return false;
  return requirements.tools.every(tool => candidate.policyDescriptor.supports.knownTools.includes(tool));
}

export function applyHardFilters(candidate: RouterCandidateInput, input: RouterPlanInput): FilterResult {
  if (input.policy.sensitivity === "sensitive" || input.policy.sensitivity === "restricted") {
    const policy = evaluateDriverPolicy(candidate.policyDescriptor, input.policy);
    if (!policy.eligible) {
      return reject(
        candidate,
        policy.code ?? "policy_denied",
        driverPolicyReason(policy.code),
        `Driver policy rejected ${candidate.driverId}.`
      );
    }
  }
  if (candidate.availability !== "available") {
    return reject(
      candidate,
      "capability_unavailable",
      "availability_unavailable",
      `Availability is ${candidate.availability}.`
    );
  }
  if (candidate.maturity === "gated" || candidate.driverMaturity === "gated") {
    return reject(candidate, "capability_gated", "maturity_gated", "Operation or driver maturity is gated.");
  }
  if (candidate.disposition !== "exposed" || !candidate.registered) {
    return reject(
      candidate,
      "capability_unavailable",
      "operation_unexposed",
      "Operation is not exposed and registered."
    );
  }
  if (
    (candidate.maturity === "experimental" || candidate.driverMaturity === "experimental") &&
    !input.experimentalOperationOptIns.includes(candidate.operationId)
  ) {
    return reject(
      candidate,
      "capability_gated",
      "experimental_opt_in_required",
      "Experimental operation requires exact operation-id opt-in."
    );
  }
  if (candidate.authentication !== "ready" && candidate.authentication !== "not_required") {
    return reject(
      candidate,
      "authentication_required",
      "authentication_required",
      `Authentication readiness is ${candidate.authentication}.`
    );
  }
  // provider_default may carry a native model preference. Discovery catalogs
  // are advisory for that ordinary path; only an explicit exact contract
  // needs catalog eligibility and same-model verification.
  const requiresModelEligibility = input.modelPolicy === "exact";
  if (requiresModelEligibility && candidate.requestedModelEligibility !== "eligible") {
    return reject(
      candidate,
      "model_unavailable",
      "model_unavailable",
      `Requested model eligibility is ${candidate.requestedModelEligibility}.`
    );
  }
  if (input.modelPolicy === "exact" && (
    !input.requestedModel ||
    candidate.nativeFallbackControl === "unknown" ||
    !candidate.actualModelVerification
  )) {
    return reject(
      candidate,
      "model_binding_unverifiable",
      "exact_model_binding_unverifiable",
      "Exact model binding cannot be verified without fallback."
    );
  }
  if (input.requiredInputModalities.some(modality => !candidate.inputModalities.includes(modality))) {
    return reject(
      candidate,
      "capability_unavailable",
      "input_modality_unsupported",
      "Required input modality is unsupported."
    );
  }
  if (!input.allowedProviders.includes(candidate.provider) || input.deniedProviders.includes(candidate.provider)) {
    return reject(candidate, "policy_denied", "provider_denied", "Provider is denied by routing policy.");
  }
  if (input.offloadPolicy === "only_other" && candidate.provider === input.originProvider) {
    return reject(
      candidate,
      "policy_denied",
      "origin_provider_excluded",
      "Offload policy excludes the origin provider."
    );
  }
  if (candidate.policyDescriptor.provider !== candidate.provider || candidate.policyDescriptor.driverId !== candidate.driverId) {
    return reject(
      candidate,
      "capability_unavailable",
      "candidate_policy_mismatch",
      "Candidate and driver policy facts do not match."
    );
  }
  if (!requirementsAllowed(candidate, input)) {
    return reject(
      candidate,
      "policy_denied",
      "operation_requirements_exceed_policy",
      "Trusted operation requirements exceed caller policy."
    );
  }

  const policy = evaluateDriverPolicy(candidate.policyDescriptor, input.policy);
  if (!policy.eligible) {
    return reject(
      candidate,
      policy.code ?? "policy_denied",
      driverPolicyReason(policy.code),
      `Driver policy rejected ${candidate.driverId}.`
    );
  }
  return { eligible: true };
}
