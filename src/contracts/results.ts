import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { CONTRACT_VERSION, type ProviderId } from "./common.js";

export interface CanonicalWarning {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface CanonicalBase {
  contractVersion: typeof CONTRACT_VERSION;
  requestId: string;
  provider?: ProviderId;
  operation?: string;
  warnings: CanonicalWarning[];
}

export interface CanonicalSuccess extends CanonicalBase {
  ok: true;
  value?: unknown;
  job?: { jobId: string; state: string };
  session?: { gatewaySessionId: string; nativeSessionId?: string };
}

export interface CanonicalError extends CanonicalBase {
  ok: false;
  code: string;
  phase: string;
  message: string;
  retryable: boolean;
  userAction?: string;
  details?: Record<string, unknown>;
  artifact?: { manifestId: string } | null;
}

export function toMcpToolResult(payload: CanonicalSuccess | CanonicalError): CallToolResult {
  return {
    ...(payload.ok ? {} : { isError: true }),
    structuredContent: payload as unknown as Record<string, unknown>,
    content: [{ type: "text", text: JSON.stringify(payload) }]
  };
}
