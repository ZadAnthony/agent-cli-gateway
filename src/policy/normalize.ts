import { expandHomePath } from "../config/paths.js";
import { z } from "zod";

import type {
  DriverPolicyDescriptor,
  ExecutionPolicyInput,
  NetworkPolicy,
  NormalizedExecutionPolicy,
  PolicyCandidate
} from "./types.js";

const NetworkPolicyInputSchema = z.object({
  gatewayDiscoveryEgress: z.enum(["deny", "allow", "require", "local_only"]).optional(),
  providerControlEgress: z.enum(["deny", "allow", "require"]).optional(),
  modelEgress: z.enum(["deny", "allow", "require"]).optional(),
  agentToolEgress: z.enum(["deny", "allow", "require"]).optional()
}).strict();

const ExecutionPolicyInputSchema = z.object({
  sensitivity: z.enum(["public", "internal", "sensitive", "restricted"]).optional(),
  continuationIntent: z.boolean().optional(),
  context: z.object({
    mode: z.enum(["task_only", "scoped", "handoff", "auto"]).optional(),
    budgetBytes: z.number().int().positive().optional()
  }).strict().optional(),
  workspaceScope: z.enum(["none", "explicit_paths", "workspace", "workspace_plus"]).optional(),
  ambientConfig: z.enum(["isolated", "minimal", "native"]).optional(),
  memory: z.enum(["disabled", "session_only", "native"]).optional(),
  toolAllowlist: z.array(z.string().min(1)).optional(),
  toolDenylist: z.array(z.string().min(1)).optional(),
  requiredSandboxStrength: z.enum(["none", "provider_policy", "os_enforced"]).optional(),
  writableRoots: z.array(z.string().min(1)).optional(),
  sideEffect: z.enum(["read_only", "workspace_write", "external_write"]).optional(),
  sideEffectPolicy: z.enum(["read_only", "allow_workspace", "allow_external"]).optional(),
  nativePermissions: z.literal("full_access").optional(),
  gatewayPersistenceMode: z.enum(["auto", "ephemeral", "durable"]).optional(),
  inputMaterialization: z.enum(["snapshot", "reference"]).optional(),
  providerLocalPersistencePolicy: z.enum(["native", "suppress_if_supported", "require_suppressed"]).optional(),
  providerServiceRetentionPolicy: z.enum(["accept_provider_terms", "require_no_retention"]).optional(),
  acknowledgeSensitiveStorage: z.boolean().optional(),
  acknowledgeProviderServiceRetention: z.boolean().optional(),
  riskAcknowledgement: z.literal("host_privileged_native_memory").optional(),
  requiresDurablePersistence: z.boolean().optional(),
  network: NetworkPolicyInputSchema.optional()
}).strict();

const NormalizedExecutionPolicyShapeSchema = z.object({
  sensitivity: z.enum(["public", "internal", "sensitive", "restricted"]),
  continuationIntent: z.boolean(),
  context: z.object({
    mode: z.enum(["task_only", "scoped", "handoff", "auto"]),
    budgetBytes: z.number().int().positive()
  }).strict(),
  workspaceScope: z.enum(["none", "explicit_paths", "workspace", "workspace_plus"]),
  ambientConfig: z.enum(["isolated", "minimal", "native"]),
  memory: z.enum(["disabled", "session_only", "native"]),
  toolAllowlist: z.array(z.string().min(1)),
  toolDenylist: z.array(z.string().min(1)),
  requiredSandboxStrength: z.enum(["none", "provider_policy", "os_enforced"]),
  writableRoots: z.array(z.string().min(1)),
  sideEffect: z.enum(["read_only", "workspace_write", "external_write"]),
  sideEffectPolicy: z.enum(["read_only", "allow_workspace", "allow_external"]),
  nativePermissions: z.literal("full_access").optional(),
  gatewayPersistenceMode: z.enum(["auto", "ephemeral", "durable"]),
  gatewayPersistence: z.enum(["ephemeral", "durable"]),
  inputMaterialization: z.enum(["snapshot", "reference"]),
  providerLocalPersistencePolicy: z.enum(["native", "suppress_if_supported", "require_suppressed"]),
  providerServiceRetentionPolicy: z.enum(["accept_provider_terms", "require_no_retention"]),
  acknowledgeSensitiveStorage: z.boolean(),
  acknowledgeProviderServiceRetention: z.boolean(),
  riskAcknowledgement: z.literal("host_privileged_native_memory").optional(),
  requiresDurablePersistence: z.boolean(),
  network: z.object({
    gatewayDiscoveryEgress: z.enum(["deny", "allow", "require", "local_only"]),
    providerControlEgress: z.enum(["deny", "allow", "require"]),
    modelEgress: z.enum(["deny", "allow", "require"]),
    agentToolEgress: z.enum(["deny", "allow", "require"])
  }).strict()
}).strict();

export const NormalizedExecutionPolicySchema = NormalizedExecutionPolicyShapeSchema.superRefine((policy, context) => {
  const { gatewayPersistence: _effectivePersistence, ...canonicalInput } = policy;
  const canonical = normalizeExecutionPolicy(canonicalInput);
  if (JSON.stringify(policy) !== JSON.stringify(canonical)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Normalized execution policy contains contradictory or non-canonical derived facts."
    });
  }
});

const defaultNetworkPolicy: NetworkPolicy = {
  gatewayDiscoveryEgress: "local_only",
  providerControlEgress: "allow",
  modelEgress: "require",
  agentToolEgress: "allow"
};

function defaultsForSensitivity(sensitivity: NormalizedExecutionPolicy["sensitivity"]): Pick<NormalizedExecutionPolicy, "gatewayPersistence" | "inputMaterialization" | "providerLocalPersistencePolicy" | "providerServiceRetentionPolicy"> {
  if (sensitivity === "sensitive") {
    return {
      gatewayPersistence: "ephemeral",
      inputMaterialization: "reference",
      providerLocalPersistencePolicy: "suppress_if_supported",
      providerServiceRetentionPolicy: "accept_provider_terms"
    };
  }
  if (sensitivity === "restricted") {
    return {
      gatewayPersistence: "ephemeral",
      inputMaterialization: "reference",
      providerLocalPersistencePolicy: "require_suppressed",
      providerServiceRetentionPolicy: "require_no_retention"
    };
  }
  return {
    gatewayPersistence: "durable",
    inputMaterialization: "snapshot",
    providerLocalPersistencePolicy: "native",
    providerServiceRetentionPolicy: "accept_provider_terms"
  };
}

function defaultMemory(candidate: PolicyCandidate): NormalizedExecutionPolicy["memory"] {
  if (candidate.provider === "agy") return "native";
  return candidate.continuation ? "session_only" : "disabled";
}

export function defaultExecutionPolicy(candidate: PolicyCandidate = { provider: "codex" }): NormalizedExecutionPolicy {
  return normalizeExecutionPolicy({}, candidate);
}

export const defaultPolicy = defaultExecutionPolicy;

export function normalizeExecutionPolicy(
  input: ExecutionPolicyInput = {},
  candidate: PolicyCandidate = { provider: "codex" }
): NormalizedExecutionPolicy {
  const parsed = ExecutionPolicyInputSchema.parse(input);
  const sensitivity = parsed.sensitivity ?? candidate.sensitivity ?? "internal";
  const continuationIntent = parsed.continuationIntent ?? candidate.continuation ?? false;
  const defaults = defaultsForSensitivity(sensitivity);
  const sensitiveAutomatic = sensitivity === "sensitive" || sensitivity === "restricted";
  const gatewayPersistenceMode = parsed.gatewayPersistenceMode ?? "auto";
  const gatewayPersistence = gatewayPersistenceMode === "auto"
    ? defaults.gatewayPersistence
    : gatewayPersistenceMode;
  const network: NetworkPolicy = { ...defaultNetworkPolicy, ...parsed.network };
  if (sensitiveAutomatic) {
    network.agentToolEgress = "deny";
  }

  return {
    sensitivity,
    continuationIntent,
    context: {
      mode: parsed.context?.mode ?? "auto",
      budgetBytes: parsed.context?.budgetBytes ?? 262_144
    },
    workspaceScope: parsed.workspaceScope ?? "workspace",
    ambientConfig: sensitiveAutomatic
      ? parsed.ambientConfig === "isolated" ? "isolated" : "minimal"
      : parsed.ambientConfig ?? "native",
    memory: sensitiveAutomatic ? "disabled" : parsed.memory ?? defaultMemory({ ...candidate, continuation: continuationIntent }),
    toolAllowlist: [...(parsed.toolAllowlist ?? [])],
    toolDenylist: [...(parsed.toolDenylist ?? [])],
    requiredSandboxStrength: parsed.requiredSandboxStrength ?? "none",
    writableRoots: (parsed.writableRoots ?? []).map(root => expandHomePath(root)),
    sideEffect: parsed.sideEffect ?? "read_only",
    sideEffectPolicy: parsed.sideEffectPolicy ?? "read_only",
    ...(parsed.nativePermissions === "full_access" ? { nativePermissions: "full_access" as const } : {}),
    gatewayPersistenceMode,
    gatewayPersistence,
    inputMaterialization: parsed.inputMaterialization ?? defaults.inputMaterialization,
    providerLocalPersistencePolicy: parsed.providerLocalPersistencePolicy ?? defaults.providerLocalPersistencePolicy,
    providerServiceRetentionPolicy: parsed.providerServiceRetentionPolicy ?? defaults.providerServiceRetentionPolicy,
    acknowledgeSensitiveStorage: parsed.acknowledgeSensitiveStorage ?? false,
    acknowledgeProviderServiceRetention: parsed.acknowledgeProviderServiceRetention ?? false,
    riskAcknowledgement: parsed.riskAcknowledgement,
    requiresDurablePersistence: parsed.requiresDurablePersistence ?? false,
    network
  };
}

export function parseNormalizedExecutionPolicy(input: unknown): NormalizedExecutionPolicy {
  return NormalizedExecutionPolicySchema.parse(input) as NormalizedExecutionPolicy;
}

export type { DriverPolicyDescriptor } from "./types.js";
