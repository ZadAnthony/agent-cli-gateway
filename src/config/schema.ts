import { join } from "node:path";

import { z } from "zod";

import { ProviderIdSchema, type ProviderId } from "../types.js";
import { defaultStateDirectory, expandHomePath } from "./paths.js";

export type SupportedPlatform = "darwin" | "linux";

export const MIN_NODE_MAJOR = 22;
export const supportedPlatforms: SupportedPlatform[] = ["darwin", "linux"];

const ProviderConfigSchema = z.object({
  enabled: z.boolean().optional(),
  binary: z.string().min(1).optional(),
  /** Applied centrally to fresh sessions only; continuations retain native state. */
  model: z.string().min(1).optional(),
  /** Applied centrally to fresh sessions only; continuations retain native state. */
  effort: z.string().min(1).optional()
}).strict();

const ToolsConfigSchema = z.object({
  /** Exact MCP facade names. A non-empty list is an explicit global allowlist. */
  allowlist: z.array(z.string().min(1)).optional(),
  /** Exact MCP facade names only. Denial wins over all other tool settings. */
  disabled: z.array(z.string().min(1).refine(value => !value.includes("."), {
    message: "tools.disabled accepts exact MCP facade names, not operation ids"
  })).optional()
}).strict();

/** Node clamps timer delays above this value, so they cannot be durable budgets. */
export const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647;

export function isNodeTimerDelayMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_NODE_TIMER_DELAY_MS;
}

const NodeTimerDelaySchema = z.number().refine(isNodeTimerDelayMs, {
  message: `timeout must be a positive safe integer no greater than ${MAX_NODE_TIMER_DELAY_MS}`
});

const TimeoutsConfigSchema = z.object({
  healthMs: NodeTimerDelaySchema.optional(),
  requestMs: NodeTimerDelaySchema.optional(),
  idleMs: NodeTimerDelaySchema.optional()
}).strict();

const CurrentGatewayConfigSchema = z.object({
  version: z.literal(2),
  stateBaseDir: z.string().min(1).optional(),
  providers: z.record(ProviderIdSchema, ProviderConfigSchema).optional(),
  tools: ToolsConfigSchema.optional(),
  timeouts: TimeoutsConfigSchema.optional(),
  output: z.object({ maxBytes: z.number().int().positive().optional() }).strict().optional()
}).strict();

type ParsedGatewayConfig = z.infer<typeof CurrentGatewayConfigSchema>;

export interface GatewayProviderConfig {
  enabled: boolean;
  binary: string;
  /** Optional delegation defaults. Service code applies them only to new sessions. */
  model?: string;
  effort?: string;
}

export interface NormalizedGatewayConfigV2 {
  version: 2;
  stateBaseDir: string;
  providers: Record<ProviderId, GatewayProviderConfig>;
  tools: { allowlist: string[]; disabled: string[] };
  timeouts: { healthMs: number; requestMs: number; idleMs: number };
  output: { maxBytes: number };
}

/** The only normalized shape. v1 files still load, but they normalize to this. */
export type NormalizedGatewayConfig = NormalizedGatewayConfigV2;

const defaultBinaries: Record<ProviderId, string> = {
  claude: "claude",
  codex: "codex",
  grok: "grok",
  agy: "agy"
};

function migrationError(message: string): Error {
  return new Error(`Gateway config migration required: ${message}`);
}

function legacyV1MigrationError(input: Record<string, unknown>): Error {
  const changes: string[] = [];
  if ("artifactBaseDir" in input) {
    changes.push("remove artifactBaseDir; stateBaseDir controls durable Gateway state");
  }
  const providers = input.providers;
  if (providers && typeof providers === "object") {
    for (const [provider, value] of Object.entries(providers as Record<string, unknown>)) {
      if (value && typeof value === "object" && "driver" in value) changes.push(`remove providers.${provider}.driver`);
    }
  }
  const tools = input.tools;
  if (tools && typeof tools === "object" && "enabled" in tools) {
    changes.push("replace tools.enabled with tools.allowlist (MCP facade names)");
  }
  if (tools && typeof tools === "object" && Array.isArray((tools as { disabled?: unknown }).disabled) &&
      (tools as { disabled: unknown[] }).disabled.some(value => typeof value === "string" && value.includes("."))) {
    changes.push("replace operation ids in tools.disabled with MCP facade names");
  }
  if ("routing" in input) changes.push("remove routing");
  if ("access" in input) changes.push("remove access; supply access policy on each invocation");
  if ("network" in input) changes.push("remove network; supply network policy on each invocation");
  if ("sideEffects" in input) changes.push("remove sideEffects; access is chosen per invocation and agy is enabled with providers.agy.enabled");
  if ("persistence" in input) changes.push("remove persistence; every job is durable");
  if ("context" in input) changes.push("remove context");
  if ("concurrency" in input) changes.push("remove concurrency");
  if ("transport" in input) changes.push("remove transport; the Gateway serves stdio only");
  const next = changes.length > 0 ? ` ${changes.join("; ")}.` : " Review the v2 configuration reference.";
  return migrationError(`version 1 is no longer a public configuration version. Set version to 2.${next}`);
}

function removedV2FieldError(input: Record<string, unknown>): Error | undefined {
  if ("artifactBaseDir" in input) {
    return migrationError("artifactBaseDir has no production effect. Remove it; stateBaseDir controls durable Gateway state.");
  }
  const providers = input.providers;
  if (providers && typeof providers === "object") {
    for (const [provider, value] of Object.entries(providers as Record<string, unknown>)) {
      if (value && typeof value === "object" && "driver" in value) {
        return migrationError(`providers.${provider}.driver is unsupported. Remove it; Gateway selects its built-in driver.`);
      }
    }
  }
  const tools = input.tools;
  if (tools && typeof tools === "object" && "enabled" in tools) {
    return migrationError("tools.enabled is ambiguous. Use tools.allowlist for exact MCP facade names.");
  }
  if (tools && typeof tools === "object" && Array.isArray((tools as { disabled?: unknown }).disabled) &&
      (tools as { disabled: unknown[] }).disabled.some(value => typeof value === "string" && value.includes("."))) {
    return migrationError("tools.disabled accepts exact MCP facade names only, not operation ids.");
  }
  if ("routing" in input) {
    return migrationError("routing is unsupported. Every dispatch names its provider; use providers.<id>.enabled to control availability.");
  }
  if ("executionMode" in input) {
    return migrationError("executionMode is unsupported. The Gateway always runs its compatibility drivers.");
  }
  if (tools && typeof tools === "object" && "surface" in tools) {
    return migrationError("tools.surface is unsupported. The published tool set is fixed.");
  }
  if (tools && typeof tools === "object" && "experimental" in tools) {
    return migrationError("tools.experimental is unsupported. Every cataloged operation is stable and registered.");
  }
  if ("access" in input) {
    return migrationError("access is unsupported as gateway-wide configuration. Supply access policy on the invocation that needs it.");
  }
  if ("network" in input) {
    return migrationError("network is unsupported as gateway-wide configuration. Supply network policy on the invocation that needs it.");
  }
  if ("sideEffects" in input) {
    return migrationError("sideEffects is unsupported. Access is chosen per invocation; enable Antigravity with providers.agy.enabled.");
  }
  if ("persistence" in input) {
    return migrationError("persistence is unsupported. Every Gateway job is durable.");
  }
  if ("context" in input) return migrationError("context is unsupported because it had no production effect. Remove it.");
  if ("concurrency" in input) return migrationError("concurrency is unsupported because it had no production effect. Remove it.");
  if ("transport" in input) return migrationError("transport is unsupported; the Gateway serves stdio only. Remove it.");
  return undefined;
}

function parseGatewayConfig(input: unknown): ParsedGatewayConfig {
  if (input === null || input === undefined) return CurrentGatewayConfigSchema.parse({ version: 2 });
  if (typeof input === "object" && input !== null && "version" in input) {
    const version = (input as { version?: unknown }).version;
    if (version === 1) {
      const legacy = input as Record<string, unknown>;
      if (removedV2FieldError(legacy)) throw legacyV1MigrationError(legacy);
      return CurrentGatewayConfigSchema.parse({ ...legacy, version: 2 });
    }
    const removed = removedV2FieldError(input as Record<string, unknown>);
    if (removed) throw removed;
    return CurrentGatewayConfigSchema.parse(input);
  }
  const unversioned = input as Record<string, unknown>;
  const removed = removedV2FieldError(unversioned);
  if (removed) throw removed;
  return CurrentGatewayConfigSchema.parse({ version: 2, ...unversioned });
}

function normalizeProviderConfigs(
  overrides: ParsedGatewayConfig["providers"]
): Record<ProviderId, GatewayProviderConfig> {
  return Object.fromEntries(ProviderIdSchema.options.map(provider => {
    const override = overrides?.[provider];
    return [provider, {
      // Antigravity is the only full-access CLI, so it opts in explicitly.
      enabled: override?.enabled ?? (provider !== "agy"),
      binary: expandHomePath(override?.binary ?? defaultBinaries[provider]),
      ...(override && "model" in override && override.model !== undefined
        ? { model: override.model }
        : {}),
      ...(override && "effort" in override && override.effort !== undefined
        ? { effort: override.effort }
        : {})
    }];
  })) as Record<ProviderId, GatewayProviderConfig>;
}

function normalizeCommon(
  parsed: Pick<ParsedGatewayConfig, "stateBaseDir" | "timeouts" | "output">
): Omit<NormalizedGatewayConfigV2, "version" | "stateBaseDir" | "providers" | "tools"> {
  return {
    timeouts: {
      healthMs: parsed.timeouts?.healthMs ?? 30_000,
      requestMs: parsed.timeouts?.requestMs ?? 600_000,
      idleMs: parsed.timeouts?.idleMs ?? 30_000
    },
    output: { maxBytes: parsed.output?.maxBytes ?? 1_048_576 }
  };
}

export function defaultGatewayConfig(): NormalizedGatewayConfigV2 {
  return normalizeGatewayConfig({});
}

/** Normalizes the public v2 configuration contract. */
export function normalizeGatewayConfig(input: unknown): NormalizedGatewayConfigV2 {
  const parsed = parseGatewayConfig(input);
  return {
    version: 2,
    ...normalizeCommon(parsed),
    stateBaseDir: expandHomePath(parsed.stateBaseDir ?? defaultStateDirectory()),
    providers: normalizeProviderConfigs(parsed.providers),
    tools: {
      allowlist: parsed.tools?.allowlist ?? [],
      disabled: parsed.tools?.disabled ?? []
    }
  };
}

export function isSupportedNode(version: string = process.versions.node): boolean {
  const major = Number(version.split(".")[0]);
  return Number.isInteger(major) && major >= MIN_NODE_MAJOR;
}

export function isSupportedPlatform(platform: NodeJS.Platform = process.platform): platform is SupportedPlatform {
  return supportedPlatforms.includes(platform as SupportedPlatform);
}
