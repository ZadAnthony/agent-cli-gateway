import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import type { NormalizedGatewayConfig } from "../config/schema.js";
import { makeGatewayError } from "../process/errors.js";
import type { ProviderId } from "../types.js";

export interface ToolPolicy {
  isProviderEnabled(provider: ProviderId): boolean;
  isToolEnabled(toolName: string): boolean;
  filterTools(tools: Tool[]): Tool[];
  disabledResult(toolName: string): CallToolResult;
  disabledProviderResult(provider: ProviderId, toolName?: string): CallToolResult;
}

/**
 * The public tool surface is a fixed, provider-neutral set, so policy is only
 * the caller's own allowlist/denylist over tool names.
 */
export function createToolPolicy(config: NormalizedGatewayConfig): ToolPolicy {
  const allowlist = new Set(config.tools.allowlist);
  const disabled = new Set(config.tools.disabled);
  const disabledProviders = new Set(
    Object.entries(config.providers)
      .filter(([, providerConfig]) => providerConfig.enabled === false)
      .map(([provider]) => provider as ProviderId)
  );

  function isToolEnabled(toolName: string): boolean {
    if (disabled.has(toolName)) return false;
    return allowlist.size === 0 || allowlist.has(toolName);
  }

  function errorResult(
    code: Parameters<typeof makeGatewayError>[0]["code"],
    provider: ProviderId | undefined,
    message: string
  ): CallToolResult {
    return {
      isError: true,
      content: [{
        type: "text",
        text: JSON.stringify(makeGatewayError({ code, provider, message }), null, 2)
      }]
    };
  }

  return {
    isProviderEnabled(provider) {
      return !disabledProviders.has(provider);
    },
    isToolEnabled,
    filterTools(tools) {
      return tools.filter(tool => isToolEnabled(tool.name));
    },
    disabledResult(toolName) {
      return errorResult("unsupported_field", undefined, `Tool is disabled by gateway policy: ${toolName}`);
    },
    disabledProviderResult(provider, toolName) {
      return errorResult("unsupported_field", provider, toolName
        ? `Tool is disabled because provider ${provider} is disabled: ${toolName}`
        : `Provider is disabled by gateway policy: ${provider}`);
    }
  };
}
