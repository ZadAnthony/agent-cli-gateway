import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { CONTRACT_VERSION, toMcpToolResult, type GatewayErrorCode } from "../contracts/index.js";

export function controlSuccess(
  operation: string,
  requestId: string,
  value: unknown
): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId,
    operation,
    ok: true,
    value,
    warnings: []
  });
}

export function controlError(input: {
  operation: string;
  requestId: string;
  code: GatewayErrorCode;
  phase: string;
  message: string;
  retryable?: boolean;
  details?: Record<string, unknown>;
}): CallToolResult {
  return toMcpToolResult({
    contractVersion: CONTRACT_VERSION,
    requestId: input.requestId,
    operation: input.operation,
    ok: false,
    code: input.code,
    phase: input.phase,
    message: input.message,
    retryable: input.retryable ?? false,
    ...(input.details ? { details: input.details } : {}),
    warnings: []
  });
}
