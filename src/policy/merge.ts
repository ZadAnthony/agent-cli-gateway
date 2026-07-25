import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { expandHomePath } from "../config/paths.js";
import type { NormalizedGatewayConfig } from "../config/schema.js";
import { normalizeExecutionPolicy } from "./normalize.js";
import type {
  AmbientConfig,
  ExecutionPolicyInput,
  GatewayDiscoveryEgressPolicy,
  MemoryPolicy,
  NetworkPolicy,
  PolicyCandidate,
  SandboxStrength,
  WorkspaceScope
} from "./types.js";

export class GatewayPolicyMergeError extends Error {
  constructor(readonly code: "policy_denied" = "policy_denied", message: string = code) {
    super(message);
    this.name = "GatewayPolicyMergeError";
  }
}

const workspaceScopes: readonly WorkspaceScope[] = ["none", "explicit_paths", "workspace", "workspace_plus"];
const ambientConfigs: readonly AmbientConfig[] = ["isolated", "minimal", "native"];
const memoryPolicies: readonly MemoryPolicy[] = ["disabled", "session_only", "native"];
const sandboxStrengths: readonly SandboxStrength[] = ["none", "provider_policy", "os_enforced"];
const sideEffectPolicies = ["read_only", "allow_workspace", "allow_external"] as const;

function moreRestricted<T extends string>(configured: T, invocation: T | undefined, values: readonly T[]): T {
  if (invocation === undefined) return configured;
  return values.indexOf(configured) <= values.indexOf(invocation) ? configured : invocation;
}

function strongerRequirement<T extends string>(configured: T, invocation: T | undefined, values: readonly T[]): T {
  if (invocation === undefined) return configured;
  return values.indexOf(configured) >= values.indexOf(invocation) ? configured : invocation;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

function mergeToolAllowlist(configured: readonly string[], invocation: readonly string[] | undefined): string[] {
  const global = unique(configured);
  const caller = unique(invocation ?? []);
  if (global.length === 0) return caller;
  if (caller.length === 0) return global;

  const callerSet = new Set(caller);
  const intersection = global.filter(tool => callerSet.has(tool));
  if (intersection.length === 0) {
    throw new GatewayPolicyMergeError("policy_denied", "Gateway and invocation tool allowlists have no common tool.");
  }
  return intersection;
}

function mergeEgress(configured: "deny" | "allow" | "require", invocation: "deny" | "allow" | "require" | undefined): "deny" | "allow" | "require" {
  if (invocation === undefined) return configured;
  if (configured === "deny" || invocation === "deny") return "deny";
  if (configured === "require" || invocation === "require") return "require";
  return "allow";
}

function mergeGatewayDiscoveryEgress(
  configured: GatewayDiscoveryEgressPolicy,
  invocation: GatewayDiscoveryEgressPolicy | undefined
): GatewayDiscoveryEgressPolicy {
  if (invocation === undefined) return configured;
  if ((configured === "local_only" && invocation === "require") ||
    (configured === "require" && invocation === "local_only")) {
    throw new GatewayPolicyMergeError("policy_denied", "Local-only gateway discovery cannot satisfy required discovery egress.");
  }
  if (configured === "deny" || invocation === "deny") return "deny";
  if (configured === "local_only" || invocation === "local_only") return "local_only";
  if (configured === "require" || invocation === "require") return "require";
  return "allow";
}

function mergeNetwork(
  configured: NormalizedGatewayConfig["network"],
  invocation: ExecutionPolicyInput["network"]
): NetworkPolicy {
  return {
    gatewayDiscoveryEgress: mergeGatewayDiscoveryEgress(
      configured.gatewayDiscoveryEgress,
      invocation?.gatewayDiscoveryEgress
    ),
    providerControlEgress: mergeEgress(configured.providerControlEgress, invocation?.providerControlEgress),
    modelEgress: mergeEgress(configured.modelEgress, invocation?.modelEgress),
    agentToolEgress: mergeEgress(configured.agentToolEgress, invocation?.agentToolEgress)
  };
}

function canonicalRoot(root: string): string {
  try {
    return realpathSync.native(resolve(expandHomePath(root)));
  } catch {
    throw new GatewayPolicyMergeError("policy_denied", "Writable roots must resolve to physical paths.");
  }
}

function containsRoot(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (
    pathFromRoot !== ".." &&
    !pathFromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromRoot)
  );
}

function mergeWritableRoots(configured: readonly string[], invocation: readonly string[] | undefined): string[] {
  const globalRoots = unique(configured.map(canonicalRoot));
  if (invocation === undefined) return globalRoots;

  const callerRoots = unique(invocation.map(canonicalRoot));
  if (callerRoots.length === 0) return [];
  if (globalRoots.length === 0 || callerRoots.some(root => !globalRoots.some(globalRoot => containsRoot(globalRoot, root)))) {
    throw new GatewayPolicyMergeError("policy_denied", "Invocation writable roots exceed configured writable roots.");
  }
  return callerRoots;
}

/** Merge gateway-wide safety bounds with an invocation before normalizing it. */
export function mergeGatewayExecutionPolicy(
  config: NormalizedGatewayConfig,
  invocation: ExecutionPolicyInput = {},
  candidate: PolicyCandidate = { provider: "codex" }
) {
  normalizeExecutionPolicy(invocation, candidate);
  const access = config.access;
  return normalizeExecutionPolicy({
    ...invocation,
    workspaceScope: moreRestricted(access.workspaceScope, invocation.workspaceScope, workspaceScopes),
    ambientConfig: moreRestricted(access.ambientConfig, invocation.ambientConfig, ambientConfigs),
    memory: moreRestricted(access.memory, invocation.memory, memoryPolicies),
    toolAllowlist: mergeToolAllowlist(access.toolAllowlist, invocation.toolAllowlist),
    toolDenylist: unique([...access.toolDenylist, ...(invocation.toolDenylist ?? [])]),
    requiredSandboxStrength: strongerRequirement(
      access.requiredSandboxStrength,
      invocation.requiredSandboxStrength,
      sandboxStrengths
    ),
    writableRoots: mergeWritableRoots(access.writableRoots, invocation.writableRoots),
    sideEffectPolicy: moreRestricted(config.sideEffects.policy, invocation.sideEffectPolicy, sideEffectPolicies),
    network: mergeNetwork(config.network, invocation.network)
  }, candidate);
}
