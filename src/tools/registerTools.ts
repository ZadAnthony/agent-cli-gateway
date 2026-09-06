import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { defaultGatewayConfig, type NormalizedGatewayConfig } from "../config/schema.js";
import { callJobTool, jobTools, type JobToolOptions } from "./jobTools.js";
import {
  callControlTool,
  controlToolDefinitions,
  isControlTool,
  type ControlToolServices
} from "./controlTools.js";
import { callProviderTool, providerTools, type ProviderToolOptions } from "./providerTools.js";
import { createToolPolicy } from "./policy.js";
import { agentTools, callAgentTool, type AgentToolOptions } from "./agentTools.js";

export type ToolRegistrationOptions = ProviderToolOptions &
  JobToolOptions & {
    config?: NormalizedGatewayConfig;
    controlServices?: () => ControlToolServices;
  } & AgentToolOptions;

export const jobToolNames = new Set(jobTools.map(tool => tool.name));
export const agentToolNames = new Set(agentTools.map(tool => tool.name));

/**
 * The public surface is the ordinary delegation lifecycle: read the Gateway's
 * own state, dispatch a task to a CLI, and collect its result.
 */
export function buildPublicToolDefinitions(config: NormalizedGatewayConfig): Tool[] {
  return createToolPolicy(config)
    .filterTools([...controlToolDefinitions(), ...providerTools, ...agentTools, ...jobTools]);
}

export function registerTools(server: Server, options: ToolRegistrationOptions = {}): void {
  const config = options.config ?? defaultGatewayConfig();
  const policy = createToolPolicy(config);
  const definitions = buildPublicToolDefinitions(config);
  const published = new Set(definitions.map(tool => tool.name));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: definitions.map(tool => structuredClone(tool))
  }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const name = request.params.name;
    if (!published.has(name)) return policy.disabledResult(name);
    const args = request.params.arguments ?? {};

    if (options.controlServices && isControlTool(name)) {
      return callControlTool(name, args, options.controlServices());
    }
    if (agentToolNames.has(name)) {
      return callAgentTool(name, args, {
        ...options,
        hostPrivilegedRouting: config.sideEffects.hostPrivilegedRouting
      });
    }
    if (jobToolNames.has(name)) {
      return callJobTool(name, args, { ...options, toolPolicy: policy });
    }
    return callProviderTool(name, args, { ...options, toolPolicy: policy });
  });
}
