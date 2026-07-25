import { evaluateDriverPolicy } from "./evaluate.js";
import type {
  DriverPolicyDescriptor,
  EnforcementClass,
  NetworkDomain,
  NormalizedExecutionPolicy,
  PolicyEvaluation,
  WorkspaceScope
} from "./types.js";

export type MatrixDriverId = "claude.headless" | "claude.mcp" | "codex.exec_review" | "codex.app_server" | "grok.headless" | "grok.acp" | "agy.headless";

export type MatrixLayer = "adapter_selection" | "provider_policy" | "os_enforced" | "gated" | "unenforceable";

export interface MatrixCell {
  layers: readonly MatrixLayer[];
  enforcement: EnforcementClass;
}

interface DriverMatrixEntry {
  provider: DriverPolicyDescriptor["provider"];
  access: {
    workspaceScope: MatrixCell;
    ambientConfig: MatrixCell;
    memory: MatrixCell;
    toolPolicy: MatrixCell;
    sandbox: MatrixCell;
    writableRoots: MatrixCell;
  };
  network: Record<NetworkDomain, MatrixCell>;
  descriptor: DriverPolicyDescriptor;
}

const gatewayEnforced: MatrixCell = { layers: ["adapter_selection"], enforcement: "gateway_enforced" };
const providerPolicy: MatrixCell = { layers: ["provider_policy"], enforcement: "provider_policy" };
const osEnforced: MatrixCell = { layers: ["os_enforced"], enforcement: "os_sandbox" };
const gated: MatrixCell = { layers: ["gated"], enforcement: "unenforced" };
const unenforceable: MatrixCell = { layers: ["unenforceable"], enforcement: "unenforced" };
const adapterProvider: MatrixCell = { layers: ["adapter_selection", "provider_policy"], enforcement: "provider_policy" };
const adapterOs: MatrixCell = { layers: ["adapter_selection", "os_enforced"], enforcement: "os_sandbox" };
const adapterUnenforceable: MatrixCell = { layers: ["adapter_selection", "unenforceable"], enforcement: "unenforced" };
const spawnedModel: MatrixCell = { layers: ["adapter_selection", "unenforceable"], enforcement: "unenforced" };
const codexModel: MatrixCell = { layers: ["adapter_selection", "gated"], enforcement: "unenforced" };

const allWorkspaceScopes = ["none", "explicit_paths", "workspace", "workspace_plus"] as const;
const allNetworkDomains = ["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"] as const;

function descriptor(
  provider: DriverPolicyDescriptor["provider"],
  driverId: string,
  options: {
    workspaceScope?: readonly WorkspaceScope[];
    ambientConfig: readonly DriverPolicyDescriptor["supports"]["ambientConfig"][number][];
    memory: readonly DriverPolicyDescriptor["supports"]["memory"][number][];
    sandboxStrength: readonly DriverPolicyDescriptor["supports"]["sandboxStrength"][number][];
    writableRoots: EnforcementClass;
    network: Partial<Record<NetworkDomain, EnforcementClass>>;
    toolPolicy: EnforcementClass;
    knownTools: readonly string[];
    hostPrivileged?: boolean;
  }
): DriverPolicyDescriptor {
  return {
    provider,
    driverId,
    ...(options.hostPrivileged ? { hostPrivileged: true } : {}),
    supports: {
      workspaceScope: options.workspaceScope ?? allWorkspaceScopes,
      ambientConfig: options.ambientConfig,
      memory: options.memory,
      sandboxStrength: options.sandboxStrength,
      providerLocalPersistence: "supported",
      providerServiceNoRetention: true,
      networkDenial: Object.entries(options.network)
        .filter(([, enforcement]) => enforcement !== "unenforced")
        .map(([domain]) => domain as NetworkDomain),
      networkEnforcement: options.network,
      toolPolicy: options.toolPolicy,
      knownTools: options.knownTools,
      writableRoots: options.writableRoots
    }
  };
}

function network(agentTool: MatrixCell): Record<NetworkDomain, MatrixCell> {
  return {
    gatewayDiscoveryEgress: gatewayEnforced,
    providerControlEgress: unenforceable,
    modelEgress: spawnedModel,
    agentToolEgress: agentTool
  };
}

export const driverEnforcementMatrix: Record<MatrixDriverId, DriverMatrixEntry> = {
  "claude.headless": {
    provider: "claude",
    access: { workspaceScope: adapterProvider, ambientConfig: gated, memory: providerPolicy, toolPolicy: providerPolicy, sandbox: providerPolicy, writableRoots: providerPolicy },
    network: network(providerPolicy),
    descriptor: descriptor("claude", "claude.headless", {
      ambientConfig: ["native"], memory: ["disabled", "session_only"], sandboxStrength: ["none", "provider_policy"], writableRoots: "provider_policy",
      network: { gatewayDiscoveryEgress: "gateway_enforced", agentToolEgress: "provider_policy" }, toolPolicy: "provider_policy", knownTools: ["request", "stream", "structured_request"]
    })
  },
  "claude.mcp": {
    provider: "claude",
    access: { workspaceScope: gated, ambientConfig: gated, memory: gated, toolPolicy: gated, sandbox: gated, writableRoots: gated },
    network: network(gated),
    descriptor: descriptor("claude", "claude.mcp", {
      ambientConfig: ["native"], memory: [], sandboxStrength: ["none"], writableRoots: "unenforced",
      network: { gatewayDiscoveryEgress: "gateway_enforced" }, toolPolicy: "unenforced", knownTools: []
    })
  },
  "codex.exec_review": {
    provider: "codex",
    access: { workspaceScope: { layers: ["adapter_selection", "gated"], enforcement: "unenforced" }, ambientConfig: providerPolicy, memory: providerPolicy, toolPolicy: providerPolicy, sandbox: gated, writableRoots: gated },
    network: { ...network(gated), modelEgress: codexModel },
    descriptor: descriptor("codex", "codex.exec_review", {
      ambientConfig: ["isolated", "minimal", "native"], memory: ["disabled", "session_only", "native"], sandboxStrength: ["none"], writableRoots: "unenforced",
      network: { gatewayDiscoveryEgress: "gateway_enforced" }, toolPolicy: "provider_policy", knownTools: ["request", "stream", "structured_request", "review"]
    })
  },
  "codex.app_server": {
    provider: "codex",
    access: { workspaceScope: { layers: ["adapter_selection", "gated"], enforcement: "unenforced" }, ambientConfig: providerPolicy, memory: providerPolicy, toolPolicy: providerPolicy, sandbox: gated, writableRoots: gated },
    network: { ...network(gated), modelEgress: codexModel },
    descriptor: descriptor("codex", "codex.app_server", {
      ambientConfig: ["isolated", "minimal", "native"], memory: ["disabled", "session_only", "native"], sandboxStrength: ["none"], writableRoots: "unenforced",
      network: { gatewayDiscoveryEgress: "gateway_enforced" }, toolPolicy: "provider_policy", knownTools: ["request", "stream", "structured_request"]
    })
  },
  "grok.headless": {
    provider: "grok",
    access: { workspaceScope: gated, ambientConfig: gated, memory: providerPolicy, toolPolicy: providerPolicy, sandbox: gated, writableRoots: gated },
    network: network(gated),
    descriptor: descriptor("grok", "grok.headless", {
      workspaceScope: ["workspace"],
      ambientConfig: ["native"], memory: ["disabled", "session_only"], sandboxStrength: ["none"], writableRoots: "unenforced",
      network: { gatewayDiscoveryEgress: "gateway_enforced" }, toolPolicy: "provider_policy", knownTools: ["request", "stream", "structured_request", "web_search"]
    })
  },
  "grok.acp": {
    provider: "grok",
    access: { workspaceScope: gated, ambientConfig: gated, memory: providerPolicy, toolPolicy: unenforceable, sandbox: gated, writableRoots: gated },
    network: network(gated),
    descriptor: descriptor("grok", "grok.acp", {
      workspaceScope: ["workspace"],
      ambientConfig: ["native"], memory: ["disabled", "session_only"], sandboxStrength: ["none"], writableRoots: "unenforced",
      network: { gatewayDiscoveryEgress: "gateway_enforced" }, toolPolicy: "unenforced", knownTools: []
    })
  },
  "agy.headless": {
    provider: "agy",
    access: { workspaceScope: adapterUnenforceable, ambientConfig: unenforceable, memory: gated, toolPolicy: unenforceable, sandbox: unenforceable, writableRoots: unenforceable },
    network: network(unenforceable),
    descriptor: descriptor("agy", "agy.headless", {
      ambientConfig: ["native"], memory: ["native"], sandboxStrength: ["none"], writableRoots: "unenforced",
      network: { gatewayDiscoveryEgress: "gateway_enforced" }, toolPolicy: "unenforced", knownTools: [], hostPrivileged: true
    })
  }
};

export function driverEligibilityForAccess(driverId: MatrixDriverId, policy: NormalizedExecutionPolicy): PolicyEvaluation {
  return evaluateDriverPolicy(driverEnforcementMatrix[driverId].descriptor, policy);
}
