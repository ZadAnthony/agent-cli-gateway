import { createHash, timingSafeEqual } from "node:crypto";
import { isAbsolute, normalize, resolve } from "node:path";

import {
  normalizeGatewayConfig,
  type NormalizedGatewayConfig
} from "../config/schema.js";
import { fingerprint } from "../discovery/fingerprint.js";
import { canonicalJson } from "./idempotency.js";

export const INTERNAL_WORKER_STATE_PATH_ENV = "AGENT_CLI_GATEWAY_INTERNAL_STATE_PATH";
export const INTERNAL_WORKER_CONFIG_ENV = "AGENT_CLI_GATEWAY_INTERNAL_EXECUTION_CONFIG";
export const INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV = "AGENT_CLI_GATEWAY_INTERNAL_EXECUTION_CONFIG_FINGERPRINT";
const MAX_INTERNAL_WORKER_CONFIG_BYTES = 64 * 1024;

export interface InternalWorkerBootstrap {
  statePath: string;
  config: NormalizedGatewayConfig;
}

export type InternalWorkerBootstrapEnv = Record<
  | typeof INTERNAL_WORKER_STATE_PATH_ENV
  | typeof INTERNAL_WORKER_CONFIG_ENV
  | typeof INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV,
  string
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function equalFingerprint(actual: string, expected: string): boolean {
  if (!/^sha256:[a-f0-9]{64}$/u.test(actual) || !/^sha256:[a-f0-9]{64}$/u.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(expected, "utf8"));
}

export function executionConfigProjection(config: NormalizedGatewayConfig): Record<string, unknown> {
  return {
    version: 2,
    stateBaseDir: config.stateBaseDir,
    // CLI invocations may add a model or effort to the in-memory config while
    // constructing a one-shot request. Those are invocation inputs, not v2
    // configuration fields, so never serialize them into a durable bootstrap.
    providers: Object.fromEntries(Object.entries(config.providers).map(([provider, value]) => [provider, {
      enabled: value.enabled,
      binary: value.binary
    }])),
    tools: config.tools,
    timeouts: config.timeouts,
    output: config.output
  };
}

export function computeExecutionConfigRevision(config: NormalizedGatewayConfig): string {
  return fingerprint(executionConfigProjection(config));
}

function canonicalStatePath(databasePath: string): string {
  const canonical = resolve(databasePath);
  if (canonical.includes("\0") || canonical.length > 4_096) {
    throw new Error("Invalid internal worker state locator");
  }
  return canonical;
}

function internalWorkerStatePath(value: string): string {
  if (value.length === 0 || value.length > 4_096 || value.includes("\0") ||
      !isAbsolute(value) || normalize(value) !== value || resolve(value) !== value) {
    throw new Error("Invalid internal worker state locator");
  }
  return value;
}

export function createInternalWorkerBootstrapEnv(
  config: NormalizedGatewayConfig,
  databasePath: string
): InternalWorkerBootstrapEnv {
  const statePath = canonicalStatePath(databasePath);
  const serialized = canonicalJson({ version: 2, statePath, config: executionConfigProjection(config) });
  if (Buffer.byteLength(serialized, "utf8") > MAX_INTERNAL_WORKER_CONFIG_BYTES) {
    throw new Error("Internal worker bootstrap exceeds size limit");
  }
  return {
    [INTERNAL_WORKER_STATE_PATH_ENV]: statePath,
    [INTERNAL_WORKER_CONFIG_ENV]: serialized,
    [INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV]: digest(serialized)
  };
}

export function parseInternalWorkerBootstrap(env: NodeJS.ProcessEnv): InternalWorkerBootstrap | undefined {
  const stateValue = env[INTERNAL_WORKER_STATE_PATH_ENV];
  const configValue = env[INTERNAL_WORKER_CONFIG_ENV];
  const fingerprintValue = env[INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV];
  const present = [stateValue, configValue, fingerprintValue].filter(value => value !== undefined).length;
  if (present === 0) return undefined;
  if (present !== 3) throw new Error("Incomplete internal worker bootstrap");
  if (Buffer.byteLength(configValue!, "utf8") > MAX_INTERNAL_WORKER_CONFIG_BYTES) {
    throw new Error("Internal worker bootstrap exceeds size limit");
  }
  const statePath = internalWorkerStatePath(stateValue!);
  let parsed: unknown;
  try { parsed = JSON.parse(configValue!); } catch { throw new Error("Invalid internal worker bootstrap"); }
  if (!isRecord(parsed) || Object.keys(parsed).sort().join(",") !== "config,statePath,version" ||
      parsed.version !== 2 || typeof parsed.statePath !== "string" || !isRecord(parsed.config)) {
    throw new Error("Invalid internal worker bootstrap");
  }
  const config = normalizeGatewayConfig(parsed.config);
  const expectedSerialized = canonicalJson({ version: 2, statePath, config: executionConfigProjection(config) });
  if (!equalFingerprint(fingerprintValue!, digest(expectedSerialized))) {
    throw new Error("Invalid internal worker bootstrap fingerprint");
  }
  if (configValue !== expectedSerialized || parsed.statePath !== statePath) {
    throw new Error("Non-canonical internal worker bootstrap config");
  }
  return { statePath, config };
}
