import type { ProviderId, ProviderWarning } from "../types.js";

import type {
  DriverEnforcementReport,
  DriverPolicyDescriptor,
  EnforcementClass,
  NetworkDomain,
  NormalizedExecutionPolicy,
  PolicyEvaluation
} from "./types.js";

const networkDomains: NetworkDomain[] = [
  "gatewayDiscoveryEgress",
  "providerControlEgress",
  "modelEgress",
  "agentToolEgress"
];

export type HostPrivilegedRouting = "disabled" | "manual_only" | "trusted_workspace";
export type HostPrivilegeRouteMode = "manual" | "auto" | "agent";

/**
 * Workspace-level Antigravity trust (product-reset Phase 2).
 *
 * - trusted_workspace: any route may omit per-call riskAcknowledgement
 * - manual_only: only explicit manual provider selection may omit it
 * - disabled: every host-privileged invocation must pass riskAcknowledgement
 */
export function shouldAutoAcknowledgeHostPrivilege(
  routing: HostPrivilegedRouting,
  routeMode: HostPrivilegeRouteMode
): boolean {
  if (routing === "trusted_workspace") return true;
  if (routing === "manual_only" && routeMode === "manual") return true;
  return false;
}

/** Inject the invocation-scoped acknowledgement only when missing. */
export function hostPrivilegePolicyPatch(
  provider: ProviderId,
  routing: HostPrivilegedRouting,
  routeMode: HostPrivilegeRouteMode,
  existingRiskAcknowledgement: unknown
): { riskAcknowledgement: "host_privileged_native_memory" } | Record<string, never> {
  if (provider !== "agy") return {};
  if (existingRiskAcknowledgement === "host_privileged_native_memory") return {};
  if (!shouldAutoAcknowledgeHostPrivilege(routing, routeMode)) return {};
  return { riskAcknowledgement: "host_privileged_native_memory" };
}

export const sensitiveExecutionGateReason = "sensitive_execution_gated";

export function isSensitiveExecutionGated(
  policy: Pick<NormalizedExecutionPolicy, "sensitivity">
): boolean {
  return policy.sensitivity === "sensitive" || policy.sensitivity === "restricted";
}

function enforcementForSandbox(value: NormalizedExecutionPolicy["requiredSandboxStrength"]): EnforcementClass {
  if (value === "os_enforced") return "os_sandbox";
  if (value === "provider_policy") return "provider_policy";
  return "unenforced";
}

function meetsRequestedBoundary(
  enforcement: EnforcementClass,
  requiredStrength: NormalizedExecutionPolicy["requiredSandboxStrength"]
): boolean {
  if (enforcement === "unenforced") return false;
  if (requiredStrength === "os_enforced") return enforcement === "os_sandbox";
  return true;
}

function reportFor(descriptor: DriverPolicyDescriptor, policy: NormalizedExecutionPolicy): DriverEnforcementReport {
  const network = Object.fromEntries(networkDomains.map(domain => [
    domain,
    descriptor.supports.networkEnforcement[domain] ?? "unenforced"
  ])) as Record<NetworkDomain, EnforcementClass>;

  return {
    driverId: descriptor.driverId,
    hostPrivileged: descriptor.hostPrivileged ?? false,
    ambientConfig: policy.ambientConfig === "native" ? "unenforced" : "provider_policy",
    memory: policy.memory === "native" ? "unenforced" : "provider_policy",
    sandboxStrength: enforcementForSandbox(policy.requiredSandboxStrength),
    toolPolicy: descriptor.supports.toolPolicy,
    writableRoots: descriptor.supports.writableRoots,
    network
  };
}

function denied(policy: NormalizedExecutionPolicy, descriptor: DriverPolicyDescriptor): boolean {
  if (policy.nativePermissions !== undefined && (
    descriptor.provider !== "agy" ||
    policy.sideEffect !== "external_write" ||
    policy.sideEffectPolicy !== "allow_external"
  )) return true;
  if (!descriptor.supports.ambientConfig.includes(policy.ambientConfig)) return true;
  if (!descriptor.supports.memory.includes(policy.memory)) return true;
  if (!descriptor.supports.sandboxStrength.includes(policy.requiredSandboxStrength)) return true;
  if (descriptor.supports.workspaceScope && !descriptor.supports.workspaceScope.includes(policy.workspaceScope)) return true;
  const requestedToolRestrictions = policy.toolAllowlist.length > 0 || policy.toolDenylist.length > 0;
  const requiredTools = policy.toolAllowlist.filter(tool => !policy.toolDenylist.includes(tool));
  if (requestedToolRestrictions && !meetsRequestedBoundary(descriptor.supports.toolPolicy, policy.requiredSandboxStrength)) return true;
  if (requiredTools.some(tool => !descriptor.supports.knownTools.includes(tool))) return true;
  if (policy.sideEffect === "workspace_write") {
    if (policy.sideEffectPolicy !== "allow_workspace") return true;
    // A caller may request a root-level boundary only when the selected
    // native adapter can honestly enforce it. A bare workspace-write request
    // remains valid for adapters that expose native edit permission but do
    // not claim per-root containment.
    if (policy.writableRoots.length > 0 &&
        !meetsRequestedBoundary(descriptor.supports.writableRoots, policy.requiredSandboxStrength)) {
      return true;
    }
  }
  if (policy.sideEffect === "external_write" && policy.sideEffectPolicy !== "allow_external") return true;
  if (policy.providerLocalPersistencePolicy === "require_suppressed" && descriptor.supports.providerLocalPersistence !== "supported") return true;
  if (policy.providerServiceRetentionPolicy === "require_no_retention" && !descriptor.supports.providerServiceNoRetention) return true;
  return networkDomains.some(domain => policy.network[domain] === "deny" && (
    !descriptor.supports.networkDenial.includes(domain) ||
    !meetsRequestedBoundary(descriptor.supports.networkEnforcement[domain] ?? "unenforced", policy.requiredSandboxStrength)
  ));
}

export function evaluateDriverPolicy(
  descriptor: DriverPolicyDescriptor,
  policy: NormalizedExecutionPolicy
): PolicyEvaluation {
  const enforcement = reportFor(descriptor, policy);
  const warnings: ProviderWarning[] = [];
  if (isSensitiveExecutionGated(policy)) {
    return { eligible: false, code: "capability_gated", effective: policy, enforcement, warnings };
  }
  if (denied(policy, descriptor)) {
    return { eligible: false, code: "policy_denied", effective: policy, enforcement, warnings };
  }
  if (policy.requiresDurablePersistence && policy.gatewayPersistence !== "durable") {
    return { eligible: false, code: "persistence_required", effective: policy, enforcement, warnings };
  }
  if (descriptor.hostPrivileged && policy.riskAcknowledgement !== "host_privileged_native_memory") {
    return { eligible: false, code: "host_privilege_acknowledgement_required", effective: policy, enforcement, warnings };
  }
  if (policy.providerLocalPersistencePolicy === "suppress_if_supported" && descriptor.supports.providerLocalPersistence !== "supported") {
    warnings.push({
      code: "provider_persistence_suppression_unavailable",
      message: `${descriptor.driverId} cannot prove provider-local persistence suppression.`
    });
  }
  return { eligible: true, effective: policy, enforcement, warnings };
}
