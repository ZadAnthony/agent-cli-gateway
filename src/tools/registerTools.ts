import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { CapabilityRegistry, unknownDiscoverySnapshot } from "../capabilities/registry.js";
import { buildToolDefinitions } from "../capabilities/registration.js";
import { defaultGatewayConfig, type NormalizedGatewayConfig } from "../config/schema.js";
import type { ProviderAdapterOptionsById } from "../server.js";
import { callJobTool, jobTools, type JobToolOptions } from "./jobTools.js";
import {
  callControlTool,
  controlToolDefinitions,
  isControlTool,
  type ControlToolServices
} from "./controlTools.js";
import { callProviderTool, type ProviderToolOptions } from "./providerTools.js";
import {
  callRequestTool,
  isRequestToolName,
  type RequestToolOptions
} from "./requestTools.js";
import { createToolPolicy } from "./policy.js";
import {
  agentTools,
  callAgentTool,
  stableExecutionOutputSchema,
  type AgentToolOptions
} from "./agentTools.js";
import {
  buildProviderSemanticTools,
  callProviderSemanticTool,
  isProviderSemanticToolName
} from "./providerSemanticTools.js";

export type ToolRegistrationOptions = ProviderToolOptions &
  RequestToolOptions &
  JobToolOptions & {
    config?: NormalizedGatewayConfig;
    providerOptionsById?: ProviderAdapterOptionsById;
    controlServices?: () => ControlToolServices;
    executionOperationAvailable?: (operationId: string) => boolean;
  } & AgentToolOptions;

export const stableJobToolNames = new Set(["job_list", "job_status", "job_result", "job_cancel", "job_events"]);
export const stableAgentToolNames = new Set(agentTools.map(tool => tool.name));

/** Default product ListTools — hide control-plane / job OS noise. */
const DEFAULT_PUBLIC_CONTROL = new Set(["gateway_status"]);
const DEFAULT_PUBLIC_JOBS = new Set(["job_status", "job_result", "job_cancel"]);
const DEFAULT_HIDDEN_SEMANTIC = new Set([
  "provider_native_invoke",
  "claude_structured_request",
  "codex_review",
  "codex_fork_session"
]);
const DEFAULT_HIDDEN_LEGACY = new Set([
  "provider_health",
  "provider_capabilities",
  "provider_models",
  "job_start",
  "job_list",
  "job_events"
]);

function overlayTools(...groups: Tool[][]): Tool[] {
  const tools = new Map<string, Tool>();
  for (const group of groups) for (const tool of group) tools.set(tool.name, tool);
  return [...tools.values()];
}

function unifiedCompatibilityFacade(tool: Tool): Tool {
  if (!isRequestToolName(tool.name)) return tool;
  const properties = { ...(tool.inputSchema.properties ?? {}) };
  return {
    ...tool,
    inputSchema: { ...tool.inputSchema, properties },
    outputSchema: stableExecutionOutputSchema as Tool["outputSchema"]
  };
}

function applyDefaultSurface(tools: Tool[], surface: "default" | "full"): Tool[] {
  if (surface === "full") return tools;
  return tools.filter(tool => {
    if (DEFAULT_HIDDEN_LEGACY.has(tool.name)) return false;
    if (DEFAULT_HIDDEN_SEMANTIC.has(tool.name)) return false;
    if (tool.name === "agent_fork") return false;
    if (["provider_catalog", "model_catalog", "capability_catalog", "route_plan", "discovery_refresh"]
      .includes(tool.name)) {
      return false;
    }
    if (tool.name.startsWith("job_") && !DEFAULT_PUBLIC_JOBS.has(tool.name)) return false;
    return true;
  });
}

export interface UnifiedToolDefinitionOptions {
  includeControl?: boolean;
  operationAvailable?: (operationId: string) => boolean;
}

export function buildUnifiedToolDefinitions(
  registry: CapabilityRegistry,
  config: NormalizedGatewayConfig,
  options: UnifiedToolDefinitionOptions = {}
): Tool[] {
  const policy = createToolPolicy(config, new Set(registry.registeredOperations()));
  const compatibilityFacades = policy.filterTools(buildToolDefinitions(registry))
    // Grok X has an explicit experimental registration contract: once opted
    // in, expose its facade even before runtime availability is known. The
    // semantic dispatcher still rejects execution until the unified verifier
    // reports the operation callable.
    .filter(tool => !isProviderSemanticToolName(tool.name) || tool.name === "grok_x_search")
    .map(unifiedCompatibilityFacade);
  const stableJobs = jobTools.filter(tool => stableJobToolNames.has(tool.name));
  const semantic = buildProviderSemanticTools(registry, options.operationAvailable);
  const control = options.includeControl
    ? controlToolDefinitions().filter(tool =>
        config.tools.surface === "full" || DEFAULT_PUBLIC_CONTROL.has(tool.name)
      )
    : [];
  const executionTools = overlayTools(
    compatibilityFacades,
    agentTools,
    stableJobs,
    semantic
  );
  // The v2 facade policy is a public MCP boundary, not merely a compatibility
  // facade filter. Apply it after every public facade has been assembled.
  return policy.filterTools(applyDefaultSurface([...control, ...executionTools], config.tools.surface));
}

export function registerTools(server: Server, options: ToolRegistrationOptions = {}): void {
  const config = options.config ?? defaultGatewayConfig();
  const unifiedExecutionConfigured = Boolean(options.executionService || options.resolveExecutionService);

  function registryAndPolicy(): { registry: CapabilityRegistry; policy: ReturnType<typeof createToolPolicy> } {
    const snapshot = options.discovery?.current() ?? unknownDiscoverySnapshot(config);
    const registry = CapabilityRegistry.catalog(snapshot, config);
    const policy = createToolPolicy(config, new Set(registry.registeredOperations()));
    return { registry, policy };
  }

  function publicToolDefinitions(
    registry: CapabilityRegistry,
    policy: ReturnType<typeof createToolPolicy>
  ): Tool[] {
    if (!unifiedExecutionConfigured) return policy.filterTools(buildToolDefinitions(registry));
    return buildUnifiedToolDefinitions(registry, config, {
      includeControl: Boolean(options.controlServices),
      operationAvailable: options.executionOperationAvailable
    });
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { registry, policy } = registryAndPolicy();
    return { tools: publicToolDefinitions(registry, policy) };
  });

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const { registry, policy } = registryAndPolicy();
    if (unifiedExecutionConfigured &&
        !publicToolDefinitions(registry, policy).some(tool => tool.name === request.params.name)) {
      const provider = policy.providerForRequestTool(request.params.name);
      if (provider && !policy.isProviderEnabled(provider)) {
        return policy.disabledProviderResult(provider, request.params.name);
      }
      return policy.disabledResult(request.params.name);
    }
    if (!policy.isToolEnabled(request.params.name)) {
      const provider = policy.providerForRequestTool(request.params.name);
      if (provider && !policy.isProviderEnabled(provider)) {
        return policy.disabledProviderResult(provider, request.params.name);
      }
      return policy.disabledResult(request.params.name);
    }

    if (options.controlServices && isControlTool(request.params.name)) {
      return callControlTool(
        request.params.name,
        request.params.arguments ?? {},
        options.controlServices()
      );
    }

    if (unifiedExecutionConfigured && stableAgentToolNames.has(request.params.name)) {
      return callAgentTool(request.params.name, request.params.arguments ?? {}, {
        ...options,
        hostPrivilegedRouting: config.sideEffects.hostPrivilegedRouting
      });
    }
    if (unifiedExecutionConfigured && stableJobToolNames.has(request.params.name)) {
      return callJobTool(request.params.name, request.params.arguments ?? {}, { ...options, toolPolicy: policy });
    }
    if (unifiedExecutionConfigured && isProviderSemanticToolName(request.params.name)) {
      return callProviderSemanticTool(request.params.name, request.params.arguments ?? {}, {
        capabilities: registry,
        operationAvailable: options.executionOperationAvailable,
        executionService: options.executionService,
        resolveExecutionService: options.resolveExecutionService,
        sessionService: options.sessionService,
        resolveSessionService: options.resolveSessionService,
        executionMode: config.executionMode,
        hostPrivilegedRouting: config.sideEffects.hostPrivilegedRouting
      });
    }
    if (request.params.name === "job_start") {
      return callJobTool(request.params.name, request.params.arguments ?? {}, { ...options, toolPolicy: policy });
    }

    const providerResult = await callProviderTool(request.params.name, request.params.arguments ?? {}, {
      ...options,
      toolPolicy: policy
    });
    if (!providerResult.isError || request.params.name.startsWith("provider_")) {
      return providerResult;
    }
    return callRequestTool(request.params.name, request.params.arguments ?? {}, {
      ...options,
      toolPolicy: policy
    });
  });
}
