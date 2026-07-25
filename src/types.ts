import { z } from "zod";

export { ProviderIdSchema } from "./contracts/common.js";
export type { ProviderId } from "./contracts/common.js";
export * from "./contracts/catalog.js";
export * from "./contracts/execution.js";

import type { ProviderId } from "./contracts/common.js";

export const ProviderStatusSchema = z.enum(["available", "unavailable", "degraded"]);
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

export interface ProviderWarning {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ProviderHealth {
  provider: ProviderId;
  status: ProviderStatus;
  binaryPath?: string;
  version?: string;
  auth?: "available" | "missing" | "unknown";
  warnings: ProviderWarning[];
}

export interface CapabilityField {
  name: string;
  supported: boolean;
  reason?: string;
}

export interface ProviderCapabilities {
  provider: ProviderId;
  supports: Record<string, boolean>;
  fields: CapabilityField[];
  warnings: ProviderWarning[];
}

export interface ProviderModel {
  provider: ProviderId;
  id: string;
  displayName?: string;
  isDefault?: boolean;
}

export interface ProviderResult {
  provider: ProviderId;
  ok: true;
  text?: string;
  structured?: unknown;
  sessionId?: string;
  warnings: ProviderWarning[];
  metadata: Record<string, unknown>;
}

export interface PreparedCommand {
  executable: string;
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes?: number;
  stdin?: "ignore" | "pipe";
  expectedOutputFormat: "text" | "plain" | "json" | "jsonl" | "stream-json" | "streaming-json";
}

export interface CompletedProcess {
  command: PreparedCommand;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  timedOut: boolean;
  termination?: {
    nativeInterruptAttempted: boolean;
    termSent: boolean;
    killSent: boolean;
    closeConfirmed: boolean;
  };
}
