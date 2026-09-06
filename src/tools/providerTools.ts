import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { NormalizedGatewayConfig } from "../config/schema.js";
import type { DiscoveryManager } from "../discovery/manager.js";
import { makeGatewayError, type GatewayErrorCode } from "../process/errors.js";
import { ProviderIdSchema } from "../types.js";
import type { ToolPolicy } from "./policy.js";

const ProviderToolArgsSchema = z.object({
  provider: ProviderIdSchema
});

export interface ProviderToolOptions {
  discovery?: Pick<DiscoveryManager, "current">;
  /** Legacy/runtime defaults are informational only; they never gate invocation. */
  config?: Pick<NormalizedGatewayConfig, "providers">;
  toolPolicy?: ToolPolicy;
}

export const providerTools = [
  {
    name: "provider_models",
    title: "Provider Models",
    description: "Show known model choices and any configured defaults. Informational only; a missing or partial catalog does not block agent_run.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["claude", "codex", "grok", "agy"],
          description: "Provider id to inspect."
        }
      },
      required: ["provider"]
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  }
] satisfies Tool[];

function jsonResult(payload: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    ...(payload && !Array.isArray(payload) && typeof payload === "object"
      ? { structuredContent: payload as Record<string, unknown> }
      : {}),
    content: [
      {
        type: "text",
        text: JSON.stringify(payload)
      }
    ]
  };
}

function errorResult(
  error: unknown,
  code: GatewayErrorCode = "unsupported_field",
  provider?: string,
  details?: Record<string, unknown>
): CallToolResult {
  const payload = makeGatewayError({
    code,
    message: error instanceof Error ? error.message : String(error),
    provider: provider === "claude" || provider === "codex" || provider === "grok" || provider === "agy" ? provider : undefined,
    details
  });

  return jsonResult(payload, true);
}

export async function callProviderTool(
  name: string,
  args: unknown,
  options: ProviderToolOptions = {}
): Promise<CallToolResult> {
  try {
    const { provider } = ProviderToolArgsSchema.parse(args ?? {});
    if (options.toolPolicy && !options.toolPolicy.isProviderEnabled(provider)) {
      return options.toolPolicy.disabledProviderResult(provider, name);
    }

    if (name === "provider_models") {
      const snapshot = options.discovery?.current();
      const discovery = snapshot?.providers[provider];
      return jsonResult({
        provider,
        ...(snapshot ? { revision: snapshot.revision, observedAt: snapshot.observedAt } : {}),
        models: discovery?.models ?? [],
        availability: discovery?.catalog ?? "unknown",
        ...(options.config?.providers[provider].model
          ? { defaultModel: options.config.providers[provider].model }
          : {}),
        ...(options.config?.providers[provider].effort
          ? { defaultEffort: options.config.providers[provider].effort }
          : {}),
        ...(!discovery
          ? { note: "No discovery snapshot is available; shown defaults and models may be incomplete." }
          : discovery.catalog !== "ready" || discovery.models.length === 0
            ? { note: `Model catalog is ${discovery.catalog}; shown models may be incomplete.` }
            : {})
      });
    }

    return errorResult(new Error(`Unknown tool: ${name}`));
  } catch (error) {
    return errorResult(error);
  }
}
