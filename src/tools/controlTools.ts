import { randomUUID } from "node:crypto";

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { ProviderId } from "../contracts/index.js";
import { controlError, controlSuccess } from "./result.js";

const PROVIDERS = ["claude", "codex", "grok", "agy"] as const satisfies readonly ProviderId[];
const CONTROL_TOOL_NAMES = ["gateway_status"] as const;

type ControlToolName = typeof CONTROL_TOOL_NAMES[number];

export interface GatewayStatus {
  version: string;
  transport: string;
  stateStore: string;
  revisions: {
    discovery: string;
    capability: string;
    router: string;
    policy: string;
  };
  diagnostics?: Record<string, unknown>;
}

export interface ControlToolServices {
  status(): GatewayStatus;
  requestId?(): string;
}

const EmptyInputSchema = z.object({}).strict();

const emptyInputJsonSchema = {
  type: "object",
  properties: {},
  additionalProperties: false
} as Tool["inputSchema"];

function strictObject(
  properties: Record<string, unknown>,
  required: string[] = []
): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}

const providerIdJsonSchema = { type: "string", enum: PROVIDERS };
const warningJsonSchema = strictObject({
  code: { type: "string", minLength: 1 },
  message: { type: "string", minLength: 1 },
  details: { type: "object" }
}, ["code", "message"]);

const valueSchemas: Record<ControlToolName, Record<string, unknown>> = {
  gateway_status: strictObject({
    version: { type: "string", minLength: 1 },
    transport: { type: "string", minLength: 1 },
    stateStore: { type: "string", minLength: 1 },
    revisions: strictObject({
      discovery: { type: "string", minLength: 1 },
      capability: { type: "string", minLength: 1 },
      router: { type: "string", minLength: 1 },
      policy: { type: "string", minLength: 1 }
    }, ["discovery", "capability", "router", "policy"]),
    diagnostics: strictObject({
      ready: { type: "boolean" },
      eligibleProviders: { type: "array", items: providerIdJsonSchema },
      verifiedExecutionDriverCount: { type: "integer", minimum: 0 },
      verifiedExecutionProviders: { type: "array", items: providerIdJsonSchema },
      availability: { type: "string", enum: ["available", "unavailable"] },
      unavailabilityReason: {
        type: "string",
        enum: ["execution_generation_unavailable", "no_verified_execution_driver"]
      },
      lastRefreshFailure: strictObject({
        code: { type: "string", const: "catalog_unavailable" },
        reason: {
          type: "string",
          enum: ["refresh_deadline_exceeded", "catalog_publication_failed", "discovery_probe_failed"]
        }
      }, ["code", "reason"]),
      matrixRevision: { type: "string", minLength: 1 }
    }, [
      "ready", "eligibleProviders", "verifiedExecutionDriverCount", "verifiedExecutionProviders",
      "availability", "matrixRevision"
    ])
  }, ["version", "transport", "stateStore", "revisions"])
};

function controlOutputJsonSchema(name: ControlToolName): Record<string, unknown> {
  const base = {
    contractVersion: { type: "string", const: "1.0" },
    requestId: { type: "string", minLength: 1 },
    operation: { type: "string", const: name },
    warnings: { type: "array", items: warningJsonSchema }
  };
  return {
    type: "object",
    oneOf: [
      strictObject({
        ...base,
        ok: { type: "boolean", const: true },
        value: valueSchemas[name]
      }, ["contractVersion", "requestId", "operation", "ok", "value", "warnings"]),
      strictObject({
        ...base,
        ok: { type: "boolean", const: false },
        provider: providerIdJsonSchema,
        code: { type: "string", minLength: 1 },
        phase: { type: "string", minLength: 1 },
        message: { type: "string", minLength: 1 },
        retryable: { type: "boolean" },
        userAction: { type: "string", minLength: 1 },
        details: { type: "object" },
        artifact: {
          anyOf: [
            { type: "null" },
            strictObject({ manifestId: { type: "string", minLength: 1 } }, ["manifestId"])
          ]
        }
      }, [
        "contractVersion", "requestId", "operation", "ok", "code", "phase", "message",
        "retryable", "warnings"
      ])
    ]
  };
}

const definitions: Tool[] = CONTROL_TOOL_NAMES.map(name => ({
  name,
  title: name.split("_").map(word => word[0]!.toUpperCase() + word.slice(1)).join(" "),
  description: `Read the cached Gateway ${name.replaceAll("_", " ")}.`,
  inputSchema: emptyInputJsonSchema,
  outputSchema: controlOutputJsonSchema(name) as Tool["outputSchema"],
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  }
}));

function isControlToolName(name: string): name is ControlToolName {
  return (CONTROL_TOOL_NAMES as readonly string[]).includes(name);
}

export function controlToolDefinitions(): Tool[] {
  return definitions.map(definition => structuredClone(definition));
}

export function isControlTool(name: string): boolean {
  return isControlToolName(name);
}

export async function callControlTool(
  name: string,
  args: unknown,
  services: ControlToolServices
): Promise<CallToolResult> {
  const id = services.requestId?.() ?? randomUUID();
  if (!isControlToolName(name)) {
    return controlError({
      operation: name,
      requestId: id,
      code: "unsupported_field",
      phase: "validation",
      message: `Unknown control tool: ${name}`
    });
  }
  const parsed = EmptyInputSchema.safeParse(args);
  if (!parsed.success) {
    return controlError({
      operation: name,
      requestId: id,
      code: "unsupported_field",
      phase: "validation",
      message: "Control tool input does not match the schema."
    });
  }
  try {
    return controlSuccess(name, id, services.status());
  } catch (error) {
    return controlError({
      operation: name,
      requestId: id,
      code: "capability_unavailable",
      phase: "control",
      message: error instanceof Error ? error.message : String(error)
    });
  }
}
