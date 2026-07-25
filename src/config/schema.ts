import { dirname, join } from "node:path";

import { z } from "zod";

import { defaultArtifactBaseDir } from "../artifacts/store.js";
import { ProviderIdSchema, type ProviderId } from "../types.js";
import { expandHomePath } from "./paths.js";

export type SupportedPlatform = "darwin" | "linux";

export const MIN_NODE_MAJOR = 22;
export const supportedPlatforms: SupportedPlatform[] = ["darwin", "linux"];

const ProviderConfigSchema = z.object({
  enabled: z.boolean().optional(),
  binary: z.string().min(1).optional(),
  driver: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional()
}).strict();

const ToolsConfigSchema = z.object({
  enabled: z.array(z.string().min(1)).optional(),
  disabled: z.array(z.string().min(1)).optional(),
  /** default = slim product surface; full = catalogs, route_plan, native_invoke, etc. */
  surface: z.enum(["default", "full"]).optional()
}).strict();

const TimeoutsConfigSchema = z.object({
  healthMs: z.number().int().positive().optional(),
  requestMs: z.number().int().positive().optional(),
  idleMs: z.number().int().positive().optional()
}).strict();

const LegacyGatewayConfigSchema = z.object({
  artifactBaseDir: z.string().min(1).optional(),
  providers: z.record(ProviderIdSchema, z.object({
    enabled: z.boolean().optional(),
    binary: z.string().min(1).optional()
  }).strict()).optional(),
  tools: ToolsConfigSchema.optional(),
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

const CurrentGatewayConfigSchema = z.object({
  version: z.literal(1),
  executionMode: z.enum(["compatibility", "strict"]).optional(),
  artifactBaseDir: z.string().min(1).optional(),
  stateBaseDir: z.string().min(1).optional(),
  providers: z.record(ProviderIdSchema, ProviderConfigSchema).optional(),
  tools: ToolsConfigSchema.optional(),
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

const VersionedV0ConfigSchema = z.object({
  version: z.literal(0),
  config: LegacyGatewayConfigSchema
}).strict();

type ParsedGatewayConfig = z.infer<typeof CurrentGatewayConfigSchema>;

export interface GatewayProviderConfig {
  enabled: boolean;
  binary: string;
  driver?: string;
  model?: string;
  effort?: string;
}

export type ExecutionMode = "compatibility" | "strict";

export interface NormalizedGatewayConfigV1 {
  version: 1;
  executionMode: ExecutionMode;
  artifactBaseDir: string;
  stateBaseDir: string;
  providers: Record<ProviderId, GatewayProviderConfig>;
  tools: { enabled: string[]; disabled: string[]; surface: "default" | "full" };
  routing: {
    primaryProvider: ProviderId | null;
    offloadPolicy: "disabled" | "cost_aware" | "provider_order";
    providerOrder: ProviderId[];
    costClasses: Record<ProviderId, "economy" | "standard" | "premium">;
  };
  context: { mode: "task_only" | "scoped" | "handoff" | "auto"; budgetBytes: number };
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
  sideEffects: { policy: "read_only" | "allow_workspace" | "allow_external"; hostPrivilegedRouting: "disabled" | "manual_only" | "trusted_workspace" };
  persistence: { gatewayPersistenceMode: "auto" | "ephemeral" | "durable" };
  concurrency: { maxConcurrentJobs: number; maxConcurrentPerProvider: number };
  timeouts: { healthMs: number; requestMs: number; idleMs: number };
  output: { maxBytes: number };
  transport: { kind: "stdio" } | { kind: "loopback_http"; host: "127.0.0.1"; port: number; bearerToken: string; allowedOrigins: string[] };
}

export type NormalizedGatewayConfig = NormalizedGatewayConfigV1;

const defaultBinaries: Record<ProviderId, string> = {
  claude: "claude",
  codex: "codex",
  grok: "grok",
  agy: "agy"
};

function parseGatewayConfig(input: unknown): ParsedGatewayConfig {
  if (input === null || input === undefined) return CurrentGatewayConfigSchema.parse({ version: 1 });
  if (typeof input === "object" && input !== null && "version" in input && (input as { version?: unknown }).version === 0) {
    const legacy = VersionedV0ConfigSchema.parse(input).config;
    return CurrentGatewayConfigSchema.parse({ version: 1, ...legacy });
  }
  if (typeof input === "object" && input !== null && !("version" in input)) {
    const legacy = LegacyGatewayConfigSchema.parse(input);
    return CurrentGatewayConfigSchema.parse({ version: 1, ...legacy });
  }
  return CurrentGatewayConfigSchema.parse(input);
}

export function defaultGatewayConfig(): NormalizedGatewayConfigV1 {
  return normalizeGatewayConfig({});
}

export function normalizeGatewayConfig(input: unknown): NormalizedGatewayConfigV1 {
  const parsed = parseGatewayConfig(input);
  const providers = Object.fromEntries(ProviderIdSchema.options.map(provider => {
    const override = parsed.providers?.[provider];
    return [provider, {
      enabled: override?.enabled ?? true,
      binary: expandHomePath(override?.binary ?? defaultBinaries[provider]),
      ...(override?.driver === undefined ? {} : { driver: override.driver }),
      ...(override?.model === undefined ? {} : { model: override.model }),
      ...(override?.effort === undefined ? {} : { effort: override.effort })
    }];
  })) as Record<ProviderId, GatewayProviderConfig>;
  const artifactBaseDir = expandHomePath(parsed.artifactBaseDir ?? defaultArtifactBaseDir());

  const executionMode = parsed.executionMode ?? "compatibility";
  return {
    version: 1,
    executionMode,
    artifactBaseDir,
    stateBaseDir: expandHomePath(parsed.stateBaseDir ?? join(dirname(artifactBaseDir), "state")),
    providers,
    tools: {
      enabled: parsed.tools?.enabled ?? [],
      disabled: parsed.tools?.disabled ?? [],
      surface: parsed.tools?.surface ?? "default"
    },
    routing: {
      primaryProvider: parsed.routing?.primaryProvider ?? null,
      offloadPolicy: parsed.routing?.offloadPolicy ?? "disabled",
      providerOrder: parsed.routing?.providerOrder ?? [...ProviderIdSchema.options],
      costClasses: {
        claude: parsed.routing?.costClasses?.claude ?? "standard",
        codex: parsed.routing?.costClasses?.codex ?? "standard",
        grok: parsed.routing?.costClasses?.grok ?? "standard",
        agy: parsed.routing?.costClasses?.agy ?? "standard"
      }
    },
    context: { mode: parsed.context?.mode ?? "auto", budgetBytes: parsed.context?.budgetBytes ?? 262_144 },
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
      // Compatibility product path trusts the workspace for host-privileged
      // Antigravity by default. Strict keeps per-call acknowledgement required.
      hostPrivilegedRouting: parsed.sideEffects?.hostPrivilegedRouting ??
        (executionMode === "strict" ? "disabled" : "trusted_workspace")
    },
    persistence: {
      gatewayPersistenceMode: parsed.persistence?.gatewayPersistenceMode ?? "auto"
    },
    concurrency: {
      maxConcurrentJobs: parsed.concurrency?.maxConcurrentJobs ?? 4,
      maxConcurrentPerProvider: parsed.concurrency?.maxConcurrentPerProvider ?? 1
    },
    timeouts: {
      healthMs: parsed.timeouts?.healthMs ?? 30_000,
      requestMs: parsed.timeouts?.requestMs ?? 180_000,
      idleMs: parsed.timeouts?.idleMs ?? 30_000
    },
    output: { maxBytes: parsed.output?.maxBytes ?? 1_048_576 },
    transport: parsed.transport?.kind === "loopback_http"
      ? {
          kind: "loopback_http",
          host: parsed.transport.host ?? "127.0.0.1",
          port: parsed.transport.port ?? 3_000,
          bearerToken: parsed.transport.bearerToken,
          allowedOrigins: parsed.transport.allowedOrigins ?? []
        }
      : { kind: "stdio" }
  };
}

export function isSupportedPlatform(platform: NodeJS.Platform = process.platform): platform is SupportedPlatform {
  return supportedPlatforms.includes(platform as SupportedPlatform);
}

export function isSupportedNode(version: string = process.versions.node): boolean {
  const major = Number(version.split(".")[0]);
  return Number.isInteger(major) && major >= MIN_NODE_MAJOR;
}
