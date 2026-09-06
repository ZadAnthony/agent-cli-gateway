import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import { ProviderIdSchema, type ProviderId } from "../types.js";
import { defaultStateDirectory, expandHomePath } from "./paths.js";

export type SupportedPlatform = "darwin" | "linux";

export const MIN_NODE_MAJOR = 22;
export const supportedPlatforms: SupportedPlatform[] = ["darwin", "linux"];

const LegacyProviderConfigSchema = z.object({
  enabled: z.boolean().optional(),
  binary: z.string().min(1).optional(),
  driver: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional()
}).strict();

const ProviderConfigSchema = z.object({
  enabled: z.boolean().optional(),
  binary: z.string().min(1).optional(),
  /** Applied centrally to fresh sessions only; continuations retain native state. */
  model: z.string().min(1).optional(),
  /** Applied centrally to fresh sessions only; continuations retain native state. */
  effort: z.string().min(1).optional()
}).strict();

const LegacyToolsConfigSchema = z.object({
  enabled: z.array(z.string().min(1)).optional(),
  disabled: z.array(z.string().min(1)).optional(),
  /** Retired setting: still accepted so older config files load. The published
   * tool surface is fixed, so the value is ignored. */
  surface: z.enum(["default", "full"]).optional()
}).strict();

const ToolsConfigSchema = z.object({
  /** Exact capability operation ids whose experimental facades may register. */
  experimental: z.array(z.string().min(1)).optional(),
  /** Exact MCP facade names. A non-empty list is an explicit global allowlist. */
  allowlist: z.array(z.string().min(1)).optional(),
  /** Exact MCP facade names only. Denial wins over all other tool settings. */
  disabled: z.array(z.string().min(1).refine(value => !value.includes("."), {
    message: "tools.disabled accepts exact MCP facade names, not operation ids"
  })).optional(),
  /** Retired setting: still accepted so older config files load. The published
   * tool surface is fixed, so the value is ignored. */
  surface: z.enum(["default", "full"]).optional()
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

const LegacyGatewayConfigSchema = z.object({
  artifactBaseDir: z.string().min(1).optional(),
  providers: z.record(ProviderIdSchema, z.object({
    enabled: z.boolean().optional(),
    binary: z.string().min(1).optional()
  }).strict()).optional(),
  tools: LegacyToolsConfigSchema.optional(),
  timeouts: TimeoutsConfigSchema.pick({ healthMs: true, requestMs: true }).optional()
}).strict();

const TransportConfigSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("stdio") }).strict(),
  z.object({
    kind: z.literal("loopback_http"),
    host: z.literal("127.0.0.1").optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    bearerToken: z.string().min(1),
    allowedOrigins: z.array(z.string().min(1)).min(1).optional()
  }).strict()
]);

/**
 * Provider availability belongs to providers.<id>.enabled. A v2 route order
 * must therefore enumerate every provider exactly once, so it only affects
 * ranking and cannot become an implicit allowlist.
 */
const CurrentProviderOrderSchema = z.array(ProviderIdSchema)
  .length(ProviderIdSchema.options.length, "routing.providerOrder must list every provider exactly once")
  .superRefine((providers, context) => {
    if (new Set(providers).size !== providers.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "routing.providerOrder must not contain duplicate providers"
      });
    }
  });

const LegacyV1GatewayConfigSchema = z.object({
  version: z.literal(1),
  /** Retired setting: still accepted so older config files load, always normalized to compatibility. */
  executionMode: z.enum(["compatibility", "strict"]).optional(),
  artifactBaseDir: z.string().min(1).optional(),
  stateBaseDir: z.string().min(1).optional(),
  providers: z.record(ProviderIdSchema, LegacyProviderConfigSchema).optional(),
  tools: LegacyToolsConfigSchema.optional(),
  routing: z.object({
    primaryProvider: ProviderIdSchema.optional(),
    offloadPolicy: z.enum(["disabled", "cost_aware", "provider_order"]).optional(),
    providerOrder: z.array(ProviderIdSchema).min(1).optional(),
    costClasses: z.record(ProviderIdSchema, z.enum(["economy", "standard", "premium"])).optional()
  }).strict().optional(),
  context: z.object({
    mode: z.enum(["task_only", "scoped", "handoff", "auto"]).optional(),
    budgetBytes: z.number().int().positive().optional()
  }).strict().optional(),
  access: z.object({
    workspaceScope: z.enum(["none", "explicit_paths", "workspace", "workspace_plus"]).optional(),
    ambientConfig: z.enum(["isolated", "minimal", "native"]).optional(),
    memory: z.enum(["disabled", "session_only", "native"]).optional(),
    toolAllowlist: z.array(z.string().min(1)).optional(),
    toolDenylist: z.array(z.string().min(1)).optional(),
    requiredSandboxStrength: z.enum(["none", "provider_policy", "os_enforced"]).optional(),
    writableRoots: z.array(z.string().min(1)).optional()
  }).strict().optional(),
  network: z.object({
    gatewayDiscoveryEgress: z.enum(["deny", "allow", "require", "local_only"]).optional(),
    providerControlEgress: z.enum(["deny", "allow", "require"]).optional(),
    modelEgress: z.enum(["deny", "allow", "require"]).optional(),
    agentToolEgress: z.enum(["deny", "allow", "require"]).optional()
  }).strict().optional(),
  sideEffects: z.object({
    policy: z.enum(["read_only", "allow_workspace", "allow_external"]).optional(),
    hostPrivilegedRouting: z.enum(["disabled", "manual_only", "trusted_workspace"]).optional()
  }).strict().optional(),
  persistence: z.object({
    gatewayPersistenceMode: z.enum(["auto", "ephemeral", "durable"]).optional()
  }).strict().optional(),
  concurrency: z.object({
    maxConcurrentJobs: z.number().int().positive().optional(),
    maxConcurrentPerProvider: z.number().int().positive().optional()
  }).strict().optional(),
  timeouts: TimeoutsConfigSchema.optional(),
  output: z.object({ maxBytes: z.number().int().positive().optional() }).strict().optional(),
  transport: TransportConfigSchema.optional()
}).strict();

const CurrentGatewayConfigSchema = z.object({
  version: z.literal(2),
  /** Retired setting: still accepted so older config files load, always normalized to compatibility. */
  executionMode: z.enum(["compatibility", "strict"]).optional(),
  stateBaseDir: z.string().min(1).optional(),
  providers: z.record(ProviderIdSchema, ProviderConfigSchema).optional(),
  tools: ToolsConfigSchema.optional(),
  routing: z.object({
    providerOrder: CurrentProviderOrderSchema.optional(),
    costClasses: z.record(ProviderIdSchema, z.enum(["economy", "standard", "premium"])).optional()
  }).strict().optional(),
  sideEffects: z.object({
    hostPrivilegedRouting: z.enum(["disabled", "trusted_workspace"]).optional()
  }).strict().optional(),
  timeouts: TimeoutsConfigSchema.optional(),
  output: z.object({ maxBytes: z.number().int().positive().optional() }).strict().optional()
}).strict();

const VersionedV0ConfigSchema = z.object({
  version: z.literal(0),
  config: LegacyGatewayConfigSchema
}).strict();

type ParsedGatewayConfig = z.infer<typeof CurrentGatewayConfigSchema>;
type ParsedLegacyV1GatewayConfig = z.infer<typeof LegacyV1GatewayConfigSchema>;

export interface GatewayProviderConfig {
  enabled: boolean;
  binary: string;
  /** Optional delegation defaults. Service code applies them only to new sessions. */
  model?: string;
  effort?: string;
}

/** Strict mode is retired; old config files still parse but always normalize here. */
export type ExecutionMode = "compatibility";
type CostClass = "economy" | "standard" | "premium";
/** manual_only is rejected during v1 migration, so it never reaches a normalized config. */
type LegacyHostPrivilegedRouting = "disabled" | "trusted_workspace";

export interface NormalizedGatewayConfigV2 {
  version: 2;
  executionMode: ExecutionMode;
  stateBaseDir: string;
  providers: Record<ProviderId, GatewayProviderConfig>;
  tools: { experimental: string[]; allowlist: string[]; disabled: string[] };
  routing: { providerOrder: ProviderId[]; costClasses: Record<ProviderId, CostClass> };
  access: {
    workspaceScope: "none" | "explicit_paths" | "workspace" | "workspace_plus";
    ambientConfig: "isolated" | "minimal" | "native";
    memory: "disabled" | "session_only" | "native";
    toolAllowlist: string[];
    toolDenylist: string[];
    requiredSandboxStrength: "none" | "provider_policy" | "os_enforced";
    writableRoots: string[];
  };
  network: {
    gatewayDiscoveryEgress: "deny" | "allow" | "require" | "local_only";
    providerControlEgress: "deny" | "allow" | "require";
    modelEgress: "deny" | "allow" | "require";
    agentToolEgress: "deny" | "allow" | "require";
  };
  sideEffects: { policy: "read_only" | "allow_workspace" | "allow_external"; hostPrivilegedRouting: "disabled" | "trusted_workspace" };
  persistence: { gatewayPersistenceMode: "auto" | "ephemeral" | "durable" };
  timeouts: { healthMs: number; requestMs: number; idleMs: number };
  output: { maxBytes: number };
}

type LegacySideEffects = {
  policy: "read_only" | "allow_workspace" | "allow_external";
  hostPrivilegedRouting: LegacyHostPrivilegedRouting;
};

export interface LegacyV1ExecutionConfigProjection {
  version: 1;
  artifactBaseDir: string;
  stateBaseDir: string;
  providers: Record<ProviderId, {
    enabled: boolean;
    binary: string;
    driver?: string;
    model?: string;
    effort?: string;
  }>;
  tools: { enabled: string[]; disabled: string[]; surface: "default" | "full" };
  routing: {
    primaryProvider?: ProviderId;
    offloadPolicy: "disabled" | "cost_aware" | "provider_order";
    providerOrder: ProviderId[];
    costClasses: Record<ProviderId, CostClass>;
  };
  context: { mode: "task_only" | "scoped" | "handoff" | "auto"; budgetBytes: number };
  access: NormalizedGatewayConfigV2["access"];
  network: NormalizedGatewayConfigV2["network"];
  sideEffects: LegacySideEffects;
  persistence: NormalizedGatewayConfigV2["persistence"];
  concurrency: { maxConcurrentJobs: number; maxConcurrentPerProvider: number };
  timeouts: NormalizedGatewayConfigV2["timeouts"];
  output: NormalizedGatewayConfigV2["output"];
  transport: { kind: "stdio" };
}

export interface NormalizedGatewayConfigV1 extends Omit<NormalizedGatewayConfigV2, "version" | "sideEffects"> {
  version: 1;
  /** Retained only to decode canonical bootstraps that were queued under v1. */
  artifactBaseDir: string;
  sideEffects: LegacySideEffects;
  legacyV1ExecutionProjection: LegacyV1ExecutionConfigProjection;
}

export type NormalizedGatewayConfig = NormalizedGatewayConfigV1 | NormalizedGatewayConfigV2;

const defaultBinaries: Record<ProviderId, string> = {
  claude: "claude",
  codex: "codex",
  grok: "grok",
  agy: "agy"
};

function legacyV1DefaultArtifactBaseDir(): string {
  return join(homedir(), ".local", "share", "agent-cli-gateway", "runs");
}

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
    changes.push("replace tools.enabled with tools.experimental (operation ids) and/or tools.allowlist (MCP facade names)");
  }
  if (tools && typeof tools === "object" && Array.isArray((tools as { disabled?: unknown }).disabled) &&
      (tools as { disabled: unknown[] }).disabled.some(value => typeof value === "string" && value.includes("."))) {
    changes.push("replace operation ids in tools.disabled with MCP facade names; use tools.experimental for experimental operation registration");
  }
  const routing = input.routing;
  if (routing && typeof routing === "object" && "primaryProvider" in routing) changes.push("remove routing.primaryProvider");
  if (routing && typeof routing === "object" && "offloadPolicy" in routing) changes.push("remove routing.offloadPolicy");
  if (routing && typeof routing === "object" && hasIncompleteProviderOrder(routing)) {
    changes.push("set routing.providerOrder to each provider exactly once; use providers.<id>.enabled to disable a provider");
  }
  if ("access" in input) changes.push("remove access; supply access policy on each invocation");
  if ("network" in input) changes.push("remove network; supply network policy on each invocation");
  const sideEffects = input.sideEffects;
  if (sideEffects && typeof sideEffects === "object" && "policy" in sideEffects) {
    changes.push("remove sideEffects.policy; supply side-effect policy on each invocation");
  }
  if (sideEffects && typeof sideEffects === "object" &&
      (sideEffects as { hostPrivilegedRouting?: unknown }).hostPrivilegedRouting === "manual_only") {
    changes.push("replace sideEffects.hostPrivilegedRouting: manual_only with trusted_workspace or disabled");
  }
  if ("persistence" in input) changes.push("remove persistence; supply gatewayPersistenceMode on each invocation");
  if ("context" in input) changes.push("remove context");
  if ("concurrency" in input) changes.push("remove concurrency");
  if ("transport" in input) changes.push("remove transport; the Gateway serves stdio only");
  const next = changes.length > 0 ? ` ${changes.join("; ")}.` : " Review the v2 configuration reference.";
  return migrationError(`version 1 is no longer a public configuration version. Set version to 2.${next}`);
}

function hasIncompleteProviderOrder(routing: object): boolean {
  if (!("providerOrder" in routing)) return false;
  const providerOrder = (routing as { providerOrder?: unknown }).providerOrder;
  return Array.isArray(providerOrder) &&
    (providerOrder.length !== ProviderIdSchema.options.length || new Set(providerOrder).size !== providerOrder.length);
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
    return migrationError("tools.enabled is ambiguous. Use tools.experimental for operation ids and tools.allowlist for MCP facade names.");
  }
  if (tools && typeof tools === "object" && Array.isArray((tools as { disabled?: unknown }).disabled) &&
      (tools as { disabled: unknown[] }).disabled.some(value => typeof value === "string" && value.includes("."))) {
    return migrationError("tools.disabled accepts exact MCP facade names only. Use tools.experimental to opt into experimental operation ids.");
  }
  const routing = input.routing;
  if (routing && typeof routing === "object" && "primaryProvider" in routing) {
    return migrationError("routing.primaryProvider is unsupported. Use the provider argument on the invocation.");
  }
  if (routing && typeof routing === "object" && "offloadPolicy" in routing) {
    return migrationError("routing.offloadPolicy is unsupported. Use routing.providerOrder and costClasses only.");
  }
  if (routing && typeof routing === "object" && hasIncompleteProviderOrder(routing)) {
    return migrationError("routing.providerOrder must list every provider exactly once. Use providers.<id>.enabled to disable a provider; providerOrder only controls ranking.");
  }
  if ("access" in input) {
    return migrationError("access is unsupported as gateway-wide configuration. Supply access policy on the invocation that needs it.");
  }
  if ("network" in input) {
    return migrationError("network is unsupported as gateway-wide configuration. Supply network policy on the invocation that needs it.");
  }
  const sideEffects = input.sideEffects;
  if (sideEffects && typeof sideEffects === "object" && "policy" in sideEffects) {
    return migrationError("sideEffects.policy is unsupported as gateway-wide configuration. Supply side-effect policy on the invocation that needs it.");
  }
  if (sideEffects && typeof sideEffects === "object" &&
      (sideEffects as { hostPrivilegedRouting?: unknown }).hostPrivilegedRouting === "manual_only") {
    return migrationError("sideEffects.hostPrivilegedRouting: manual_only is unsupported. Use trusted_workspace or disabled; acknowledgements remain invocation-scoped.");
  }
  if ("persistence" in input) {
    return migrationError("persistence is unsupported as gateway-wide configuration. Supply gatewayPersistenceMode on the invocation that needs it.");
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
    if (version === 0) {
      const legacy = VersionedV0ConfigSchema.parse(input).config;
      if (legacy.artifactBaseDir !== undefined) {
        throw migrationError("v0 artifactBaseDir has no production effect. Remove it before migrating to version 2.");
      }
      if (legacy.tools?.enabled?.length) {
        throw migrationError("v0 tools.enabled is ambiguous. Replace it with tools.experimental for operation ids and/or tools.allowlist for MCP facade names, then set version to 2.");
      }
      if (legacy.tools?.disabled?.some(value => value.includes("."))) {
        throw migrationError("v0 tools.disabled contains operation ids. Replace them with MCP facade names; use tools.experimental for experimental operation registration, then set version to 2.");
      }
      return CurrentGatewayConfigSchema.parse({
        version: 2,
        providers: legacy.providers,
        ...(legacy.tools ? { tools: { disabled: legacy.tools.disabled } } : {}),
        timeouts: legacy.timeouts
      });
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
  overrides: ParsedGatewayConfig["providers"] | ParsedLegacyV1GatewayConfig["providers"]
): Record<ProviderId, GatewayProviderConfig> {
  return Object.fromEntries(ProviderIdSchema.options.map(provider => {
    const override = overrides?.[provider];
    return [provider, {
      enabled: override?.enabled ?? true,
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
  parsed: Pick<ParsedLegacyV1GatewayConfig, "executionMode" | "artifactBaseDir" | "stateBaseDir" | "routing" | "access" | "network" | "sideEffects" | "persistence" | "timeouts" | "output">
): Omit<NormalizedGatewayConfigV1, "version" | "providers" | "tools" | "legacyV1ExecutionProjection"> {
  const artifactBaseDir = expandHomePath(parsed.artifactBaseDir ?? legacyV1DefaultArtifactBaseDir());
  const executionMode = "compatibility" as const;
  return {
    executionMode,
    artifactBaseDir,
    stateBaseDir: expandHomePath(parsed.stateBaseDir ?? join(dirname(artifactBaseDir), "state")),
    routing: {
      providerOrder: parsed.routing?.providerOrder ?? [...ProviderIdSchema.options],
      costClasses: {
        claude: parsed.routing?.costClasses?.claude ?? "standard",
        codex: parsed.routing?.costClasses?.codex ?? "standard",
        grok: parsed.routing?.costClasses?.grok ?? "standard",
        agy: parsed.routing?.costClasses?.agy ?? "standard"
      }
    },
    access: {
      workspaceScope: parsed.access?.workspaceScope ?? "workspace",
      ambientConfig: parsed.access?.ambientConfig ?? "native",
      memory: parsed.access?.memory ?? "disabled",
      toolAllowlist: parsed.access?.toolAllowlist ?? [],
      toolDenylist: parsed.access?.toolDenylist ?? [],
      requiredSandboxStrength: parsed.access?.requiredSandboxStrength ?? "none",
      writableRoots: (parsed.access?.writableRoots ?? []).map(root => expandHomePath(root))
    },
    network: {
      gatewayDiscoveryEgress: parsed.network?.gatewayDiscoveryEgress ?? "local_only",
      providerControlEgress: parsed.network?.providerControlEgress ?? "allow",
      modelEgress: parsed.network?.modelEgress ?? "require",
      agentToolEgress: parsed.network?.agentToolEgress ?? "allow"
    },
    sideEffects: {
      policy: parsed.sideEffects?.policy ?? "read_only",
      hostPrivilegedRouting: parsed.sideEffects?.hostPrivilegedRouting === "disabled"
        ? "disabled"
        : "trusted_workspace"
    },
    persistence: { gatewayPersistenceMode: parsed.persistence?.gatewayPersistenceMode ?? "auto" },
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
  const common = normalizeCommon(parsed);
  const { artifactBaseDir: _legacyArtifactBaseDir, ...currentCommon } = common;
  return {
    version: 2,
    ...currentCommon,
    stateBaseDir: expandHomePath(parsed.stateBaseDir ?? defaultStateDirectory()),
    sideEffects: {
      policy: "read_only",
      hostPrivilegedRouting: parsed.sideEffects?.hostPrivilegedRouting === "disabled"
        ? "disabled"
        : "trusted_workspace"
    },
    providers: normalizeProviderConfigs(parsed.providers),
    tools: {
      experimental: parsed.tools?.experimental ?? [],
      allowlist: parsed.tools?.allowlist ?? [],
      disabled: parsed.tools?.disabled ?? []
    }
  };
}

/**
 * v1 was an overloaded public contract. Only already-queued worker payloads
 * use this parser so their serialized policy remains byte-for-byte canonical.
 */
export function normalizeQueuedV1GatewayConfig(input: unknown): NormalizedGatewayConfigV1 {
  const parsed = LegacyV1GatewayConfigSchema.parse(input);
  const common = normalizeCommon(parsed);
  const providers = normalizeProviderConfigs(parsed.providers);
  const legacyProviders = Object.fromEntries(ProviderIdSchema.options.map(provider => {
    const override = parsed.providers?.[provider];
    return [provider, {
      enabled: override?.enabled ?? true,
      binary: expandHomePath(override?.binary ?? defaultBinaries[provider]),
      ...(override?.driver === undefined ? {} : { driver: override.driver }),
      ...(override?.model === undefined ? {} : { model: override.model }),
      ...(override?.effort === undefined ? {} : { effort: override.effort })
    }];
  })) as LegacyV1ExecutionConfigProjection["providers"];
  const legacyTools = {
    enabled: parsed.tools?.enabled ?? [],
    disabled: parsed.tools?.disabled ?? [],
    // Frozen v1 wire field: the published surface no longer varies, but queued
    // v1 worker bootstraps are fingerprinted over this exact projection.
    surface: parsed.tools?.surface ?? "default" as const
  };
  const legacyRouting: LegacyV1ExecutionConfigProjection["routing"] = {
    ...(parsed.routing?.primaryProvider === undefined ? {} : { primaryProvider: parsed.routing.primaryProvider }),
    offloadPolicy: parsed.routing?.offloadPolicy ?? "disabled",
    providerOrder: common.routing.providerOrder,
    costClasses: common.routing.costClasses
  };
  const legacyV1ExecutionProjection: LegacyV1ExecutionConfigProjection = {
    version: 1,
    artifactBaseDir: common.artifactBaseDir,
    stateBaseDir: common.stateBaseDir,
    providers: legacyProviders,
    tools: legacyTools,
    routing: legacyRouting,
    context: {
      mode: parsed.context?.mode ?? "auto",
      budgetBytes: parsed.context?.budgetBytes ?? 262_144
    },
    access: common.access,
    network: common.network,
    sideEffects: common.sideEffects,
    persistence: common.persistence,
    concurrency: {
      maxConcurrentJobs: parsed.concurrency?.maxConcurrentJobs ?? 4,
      maxConcurrentPerProvider: parsed.concurrency?.maxConcurrentPerProvider ?? 1
    },
    timeouts: common.timeouts,
    output: common.output,
    // Historic worker bootstraps always projected stdio, including when the
    // original v1 file contained a loopback_http object. Preserve that exact
    // queued representation rather than reviving an unused transport path.
    transport: { kind: "stdio" }
  };
  return {
    version: 1,
    ...common,
    providers,
    tools: {
      experimental: legacyTools.enabled,
      allowlist: legacyTools.enabled,
      disabled: legacyTools.disabled
    },
    legacyV1ExecutionProjection
  };
}

export function isSupportedPlatform(platform: NodeJS.Platform = process.platform): platform is SupportedPlatform {
  return supportedPlatforms.includes(platform as SupportedPlatform);
}

export function isSupportedNode(version: string = process.versions.node): boolean {
  const major = Number(version.split(".")[0]);
  return Number.isInteger(major) && major >= MIN_NODE_MAJOR;
}
