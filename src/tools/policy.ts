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
  const allowlist = new Set(config.tools.allowlist);
  // A worker that was already queued under v1 must keep the old overloaded
  // tools.enabled behavior. In particular, an operation id could authorize
  // its corresponding facade as well as opt it into registration.
  const legacyEnabled = config.version === 1
    ? new Set(config.legacyV1ExecutionProjection.tools.enabled)
    : undefined;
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
    // v2 deliberately keeps disabled at the MCP facade boundary. Operation
    // registration is controlled only by tools.experimental, while an already
    // queued v1 payload keeps its historical overloaded operation-id denial.
    if (disabled.has(toolName) ||
        (config.version === 1 && operationId !== undefined && disabled.has(operationId))) return false;
    if (legacyEnabled) {
      const enabledOperation = operationIdsForRequestTool(toolName)
        .some(candidate => registered.has(candidate) && legacyEnabled.has(candidate));
      if (legacyEnabled.size > 0 && !legacyEnabled.has(toolName) && !enabledOperation) return false;
    } else if (allowlist.size > 0 && !allowlist.has(toolName)) {
      return false;
    }
    return true;
  }

  function isOperationEnabled(operationId: string): boolean {
    return registered.has(operationId) && (config.version !== 1 || !disabled.has(operationId));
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
