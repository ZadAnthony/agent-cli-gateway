import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import type { NormalizedGatewayConfig } from "../config/schema.js";
import { makeGatewayError } from "../process/errors.js";
import type { ProviderId } from "../types.js";
import {
  operationIdForRequestTool,
  operationIdsForRequestTool,
  providerForRequestTool as requestToolProvider
} from "./requestTools.js";

export interface ToolPolicy {
  registrationAware: boolean;
  registeredOperations: ReadonlySet<string>;
  isProviderEnabled(provider: ProviderId): boolean;
  isToolEnabled(toolName: string): boolean;
  isOperationEnabled(operationId: string): boolean;
  filterTools(tools: Tool[]): Tool[];
  disabledResult(toolName: string): CallToolResult;
  disabledOperationResult(operationId: string, toolName?: string): CallToolResult;
  disabledProviderResult(provider: ProviderId, toolName?: string): CallToolResult;
  providerForRequestTool(toolName: string): ProviderId | undefined;
}

export function createToolPolicy(
  config: NormalizedGatewayConfig,
  registeredOperations?: ReadonlySet<string>
): ToolPolicy {
  const enabled = new Set(config.tools.enabled);
  const disabled = new Set(config.tools.disabled);
  const registered = new Set(registeredOperations ?? []);
  const disabledProviders = new Set(
    Object.entries(config.providers)
      .filter(([, providerConfig]) => providerConfig.enabled === false)
      .map(([provider]) => provider as ProviderId)
  );

  function isProviderEnabled(provider: ProviderId): boolean {
    return !disabledProviders.has(provider);
  }

  function isToolEnabled(toolName: string): boolean {
    const provider = requestToolProvider(toolName);
    const operationId = operationIdForRequestTool(toolName);
    if (provider && !isProviderEnabled(provider)) return false;
    if (operationId && !registered.has(operationId)) return false;
    if (disabled.has(toolName) || (operationId ? disabled.has(operationId) : false)) return false;
    const enabledOperation = operationIdsForRequestTool(toolName)
      .some(candidate => registered.has(candidate) && enabled.has(candidate));
    if (enabled.size > 0 && !enabled.has(toolName) && !enabledOperation) return false;
    return true;
  }

  function isOperationEnabled(operationId: string): boolean {
    return registered.has(operationId) && !disabled.has(operationId);
  }

  return {
    registrationAware: registeredOperations !== undefined,
    registeredOperations: registered,
    isProviderEnabled,
    isToolEnabled,
    isOperationEnabled,
    filterTools(tools) {
      return tools.filter(tool => isToolEnabled(tool.name));
    },
    disabledResult(toolName) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              makeGatewayError({
                code: "unsupported_field",
                provider: requestToolProvider(toolName),
                message: `Tool is disabled by gateway policy: ${toolName}`
              }),
              null,
              2
            )
          }
        ]
      };
    },
    disabledOperationResult(operationId, toolName) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              makeGatewayError({
                code: "unsupported_field",
                provider: toolName ? requestToolProvider(toolName) : undefined,
                message: toolName
                  ? `Operation is not registered for ${toolName}: ${operationId}`
                  : `Operation is not registered: ${operationId}`
              }),
              null,
              2
            )
          }
        ]
      };
    },
    disabledProviderResult(provider, toolName) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              makeGatewayError({
                code: "unsupported_field",
                provider,
                message: toolName
                  ? `Tool is disabled because provider ${provider} is disabled: ${toolName}`
                  : `Provider is disabled by gateway policy: ${provider}`
              }),
              null,
              2
            )
          }
        ]
      };
    },
    providerForRequestTool(toolName) {
      return requestToolProvider(toolName);
    }
  };
}
