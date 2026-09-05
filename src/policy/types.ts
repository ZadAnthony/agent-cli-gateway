import type { SideEffect } from "../contracts/index.js";
import type { ProviderId, ProviderWarning } from "../types.js";

export type ContextTransferMode = "task_only" | "scoped" | "handoff" | "auto";
export type WorkspaceScope = "none" | "explicit_paths" | "workspace" | "workspace_plus";
export type AmbientConfig = "isolated" | "minimal" | "native";
export type MemoryPolicy = "disabled" | "session_only" | "native";
export type SandboxStrength = "none" | "provider_policy" | "os_enforced";
export type GatewayDiscoveryEgressPolicy = "deny" | "allow" | "require" | "local_only";
export type ProviderEgressPolicy = "deny" | "allow" | "require";
export type NetworkDomain = "gatewayDiscoveryEgress" | "providerControlEgress" | "modelEgress" | "agentToolEgress";
export type EnforcementClass = "gateway_enforced" | "os_sandbox" | "provider_policy" | "unenforced";
export type ProviderLocalPersistence = "supported" | "unavailable";

export interface NetworkPolicy {
  gatewayDiscoveryEgress: GatewayDiscoveryEgressPolicy;
  providerControlEgress: ProviderEgressPolicy;
  modelEgress: ProviderEgressPolicy;
  agentToolEgress: ProviderEgressPolicy;
}

export interface NetworkPolicyInput {
  gatewayDiscoveryEgress?: GatewayDiscoveryEgressPolicy;
  providerControlEgress?: ProviderEgressPolicy;
  modelEgress?: ProviderEgressPolicy;
  agentToolEgress?: ProviderEgressPolicy;
}

export interface ExecutionPolicyInput {
  sensitivity?: "public" | "internal" | "sensitive" | "restricted";
  continuationIntent?: boolean;
  context?: Partial<{ mode: ContextTransferMode; budgetBytes: number }>;
  workspaceScope?: WorkspaceScope;
  ambientConfig?: AmbientConfig;
  memory?: MemoryPolicy;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  requiredSandboxStrength?: SandboxStrength;
  writableRoots?: string[];
  sideEffect?: SideEffect;
  sideEffectPolicy?: "read_only" | "allow_workspace" | "allow_external";
  /** Provider-native permission mode. It is intentionally absent unless requested. */
  nativePermissions?: "full_access";
  gatewayPersistenceMode?: "auto" | "ephemeral" | "durable";
  inputMaterialization?: "snapshot" | "reference";
  providerLocalPersistencePolicy?: "native" | "suppress_if_supported" | "require_suppressed";
  providerServiceRetentionPolicy?: "accept_provider_terms" | "require_no_retention";
  acknowledgeSensitiveStorage?: boolean;
  acknowledgeProviderServiceRetention?: boolean;
  riskAcknowledgement?: "host_privileged_native_memory";
  requiresDurablePersistence?: boolean;
  network?: NetworkPolicyInput;
}

export interface PolicyCandidate {
  provider: ProviderId;
  continuation?: boolean;
  sensitivity?: "public" | "internal" | "sensitive" | "restricted";
}

export interface NormalizedExecutionPolicy {
  sensitivity: "public" | "internal" | "sensitive" | "restricted";
  continuationIntent: boolean;
  context: { mode: ContextTransferMode; budgetBytes: number };
  workspaceScope: WorkspaceScope;
  ambientConfig: AmbientConfig;
  memory: MemoryPolicy;
  toolAllowlist: string[];
  toolDenylist: string[];
  requiredSandboxStrength: SandboxStrength;
  writableRoots: string[];
  sideEffect: SideEffect;
  sideEffectPolicy: "read_only" | "allow_workspace" | "allow_external";
  /** Carries an explicitly selected provider-native full-access contract. */
  nativePermissions?: "full_access";
  gatewayPersistenceMode: "auto" | "ephemeral" | "durable";
  gatewayPersistence: "ephemeral" | "durable";
  inputMaterialization: "snapshot" | "reference";
  providerLocalPersistencePolicy: "native" | "suppress_if_supported" | "require_suppressed";
  providerServiceRetentionPolicy: "accept_provider_terms" | "require_no_retention";
  acknowledgeSensitiveStorage: boolean;
  acknowledgeProviderServiceRetention: boolean;
  riskAcknowledgement?: "host_privileged_native_memory";
  requiresDurablePersistence: boolean;
  network: NetworkPolicy;
}

export interface DriverPolicyDescriptor {
  provider: ProviderId;
  driverId: string;
  hostPrivileged?: boolean;
  supports: {
    workspaceScope?: readonly WorkspaceScope[];
    ambientConfig: readonly AmbientConfig[];
    memory: readonly MemoryPolicy[];
    sandboxStrength: readonly SandboxStrength[];
    providerLocalPersistence: ProviderLocalPersistence;
    providerServiceNoRetention: boolean;
    networkDenial: readonly NetworkDomain[];
    networkEnforcement: Partial<Record<NetworkDomain, EnforcementClass>>;
    toolPolicy: EnforcementClass;
    knownTools: readonly string[];
    writableRoots: EnforcementClass;
  };
}

export interface DriverEnforcementReport {
  driverId: string;
  hostPrivileged: boolean;
  ambientConfig: EnforcementClass;
  memory: EnforcementClass;
  sandboxStrength: EnforcementClass;
  toolPolicy: EnforcementClass;
  writableRoots: EnforcementClass;
  network: Record<NetworkDomain, EnforcementClass>;
}

export interface PolicyEvaluation {
  eligible: boolean;
  code?: "capability_gated" | "policy_denied" | "host_privilege_acknowledgement_required" | "persistence_required";
  effective: NormalizedExecutionPolicy;
  enforcement: DriverEnforcementReport;
  warnings: ProviderWarning[];
}
