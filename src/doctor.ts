import { CapabilityRegistry, unknownDiscoverySnapshot } from "./capabilities/registry.js";
import { isSupportedNode, isSupportedPlatform, type NormalizedGatewayConfig } from "./config/schema.js";
import { FileDiscoveryCache, type DiscoveryCache } from "./discovery/cache.js";
import { fingerprint } from "./discovery/fingerprint.js";
import { DiscoveryManager, type DiscoveryManagerOptions } from "./discovery/manager.js";
import type { DiscoverySnapshot, NativeControlProbe, ProviderDiscovery } from "./discovery/types.js";
import type { CommandRunner } from "./process/runner.js";
import type { ProviderId } from "./contracts/index.js";
import type { JobRepository } from "./jobs/repository.js";
import { GATEWAY_PACKAGE_VERSION } from "./jobs/runtimeRevisions.js";
import type { JobLockRecord } from "./jobs/types.js";
import { createBuiltInExecutionDrivers } from "./providers/drivers/builtins.js";
import type { ProviderDriver } from "./providers/drivers/types.js";
import { VerifiedDriverCatalog } from "./execution/verifiedDriverCatalog.js";

export type DoctorStatus = "ok" | "provider_unavailable" | "runtime_error";

export type DoctorRefreshFailureReason =
  | "refresh_deadline_exceeded"
  | "catalog_publication_failed"
  | "discovery_probe_failed";

export type DoctorExecutionUnavailabilityReason =
  | "no_verified_execution_driver"
  | "verified_execution_catalog_unavailable";

export type DoctorProviderSource = "live" | "cache" | "unknown";

export interface DoctorProviderReport extends ProviderDiscovery {
  enabled: boolean;
  executable: string;
  /** Where this provider's facts came from; one slow CLI never downgrades the others. */
  source: DoctorProviderSource;
  summary: string;
  nextStep?: string;
}

export interface DoctorReport {
  ok: boolean;
  status: DoctorStatus;
  node: { version: string; supported: boolean };
  config: { path: string; loaded: boolean; valid: boolean; error?: string };
  providers: DoctorProviderReport[];
  catalogs?: {
    discoveryRevision: string;
    capabilityRevision: string;
    observedAt: string;
    observed: boolean;
    /** live when every enabled provider was probed now; cache when any fell back to its cached facts. */
    source: DoctorProviderSource;
    /** Discovery eligibility is diagnostic only; it is not execution readiness. */
    eligibleProviders: ProviderId[];
    verifiedExecutionDriverCount: number;
    verifiedExecutionProviders: ProviderId[];
    ready: boolean;
    unavailabilityReason?: DoctorExecutionUnavailabilityReason;
    refreshFailure?: {
      code: "catalog_unavailable";
      reason: DoctorRefreshFailureReason;
    };
  };
  nextSteps: string[];
  warnings: string[];
  jobRecovery?: {
    operatorActionRequired: boolean;
    orphaned: Array<{
      jobId: string;
      state: "orphan_process_unknown";
      quarantinedLocks: JobLockRecord[];
      guidance: string;
    }>;
  };
}

export interface DoctorOptions {
  config: NormalizedGatewayConfig;
  configPath: string;
  loaded: boolean;
  valid: boolean;
  runner?: CommandRunner;
  discovery?: DiscoveryManager;
  discoveryCache?: DiscoveryCache;
  nativeControlProbe?: NativeControlProbe;
  requestedModels?: Partial<Record<ProviderId, string>>;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  jobRepository?: JobRepository;
  /** When true (default for CLI), refresh discovery if no live snapshot. */
  liveProbe?: boolean;
  /** Budget for each provider's own probe. Providers run concurrently. */
  providerProbeMs?: number;
  /** Isolated test seam; product doctor verifies the built-in execution drivers. */
  executionDrivers?: readonly ProviderDriver[];
}

export interface DoctorResult {
  exitCode: 0 | 1 | 2;
  report: DoctorReport;
}

const PROVIDER_IDS: readonly ProviderId[] = ["claude", "codex", "grok", "agy"];
// Antigravity's own probes take ~4.5 s end to end; the budget must cover a healthy slow CLI, not just a fast one.
const DEFAULT_PROVIDER_PROBE_MS = 8_000;

const LOGIN_HINT: Record<ProviderId, string> = {
  claude: "Run `claude` in a terminal and complete login, then re-run doctor.",
  codex: "Run `codex login` (or sign in via the Codex CLI), then re-run doctor.",
  grok: "Run `grok` and complete authentication, then re-run doctor.",
  agy: "Ensure Antigravity (`agy`) is installed and authorized for this workspace."
};

const INSTALL_HINT: Record<ProviderId, string> = {
  claude: "Install Claude Code so `claude` is on PATH (or set providers.claude.binary).",
  codex: "Install Codex CLI so `codex` is on PATH (or set providers.codex.binary).",
  grok: "Install Grok CLI so `grok` is on PATH (or set providers.grok.binary).",
  agy: "Install Antigravity so `agy` is on PATH (or set providers.agy.binary)."
};

function releaseAssetUrl(): string {
  return "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/" +
    `v${GATEWAY_PACKAGE_VERSION}/agent-cli-gateway-${GATEWAY_PACKAGE_VERSION}.tgz`;
}

function refreshFailureReason(error: unknown): DoctorRefreshFailureReason {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (message.includes("deadline") || message.includes("timeout") || message.includes("timed out")) {
    return "refresh_deadline_exceeded";
  }
  if (
    message.includes("publish") ||
    message.includes("publication") ||
    message.includes("cache write") ||
    message.includes("cache replace") ||
    message.includes("cache did not retain")
  ) {
    return "catalog_publication_failed";
  }
  return "discovery_probe_failed";
}

async function verifiedExecutionAvailability(
  config: NormalizedGatewayConfig,
  snapshot: DiscoverySnapshot,
  executionDrivers?: readonly ProviderDriver[]
): Promise<{
  driverCount: number;
  providers: ProviderId[];
  unavailabilityReason?: DoctorExecutionUnavailabilityReason;
}> {
  try {
    const drivers = executionDrivers ?? createBuiltInExecutionDrivers({
      config,
      currentDiscovery: () => snapshot
    });
    const catalog = new VerifiedDriverCatalog({ config, resolveDrivers: () => drivers });
    await catalog.verify(snapshot);
    // A runnable compatibility adapter does not prove a CLI is installed.
    // This diagnostic distinction does not restrict ordinary invocation.
    const verified = catalog.candidates(snapshot).filter(candidate => {
      const provider = snapshot.providers[candidate.driver.descriptor.provider];
      return provider.binary === "present" && provider.authentication !== "missing";
    });
    const providers = [...new Set(verified.map(candidate => candidate.driver.descriptor.provider))];
    return {
      driverCount: verified.length,
      providers,
      ...(verified.length === 0 ? { unavailabilityReason: "no_verified_execution_driver" as const } : {})
    };
  } catch {
    return {
      driverCount: 0,
      providers: [],
      unavailabilityReason: "verified_execution_catalog_unavailable"
    };
  }
}

function providerSummary(
  provider: ProviderDiscovery,
  enabled: boolean
): { summary: string; nextStep?: string; ready: boolean } {
  if (!enabled) return { summary: "disabled", ready: false };
  if (provider.binary === "missing") {
    return { summary: "missing binary", nextStep: INSTALL_HINT[provider.provider], ready: false };
  }
  if (provider.binary === "unknown") {
    return {
      summary: "not probed yet",
      nextStep: "Re-run doctor to probe installed CLIs.",
      ready: false
    };
  }
  if (provider.authentication === "missing") {
    return { summary: "not logged in", nextStep: LOGIN_HINT[provider.provider], ready: false };
  }
  if (provider.requestEligibility === "eligible") {
    return { summary: "ready", ready: true };
  }
  if (provider.requestedModel === "invalid") {
    return {
      summary: "blocked (invalid requested model)",
      nextStep: "Correct the exact model requested on the invocation, then re-run that invocation.",
      ready: false
    };
  }
  if (provider.authentication === "unknown" && provider.binary === "present") {
    return {
      summary: "binary present (auth unknown)",
      nextStep: `${LOGIN_HINT[provider.provider]} If already logged in, try a short ${provider.provider} prompt.`,
      ready: false
    };
  }
  if (provider.authentication === "ready" && provider.requestedModel === "unknown") {
    return {
      summary: "not ready (requested model unverified)",
      nextStep: `Re-run the ${provider.provider} model catalog probe, or verify the exact model requested on the invocation.`,
      ready: false
    };
  }
  return {
    summary: provider.requestEligibility === "blocked" ? "blocked" : "not ready",
    nextStep: `Review ${provider.provider} discovery warnings and provider policy, then re-run doctor.`,
    ready: false
  };
}

interface ProbedDiscovery {
  snapshot: DiscoverySnapshot;
  sources: Record<ProviderId, DoctorProviderSource>;
  refreshFailure?: DoctorRefreshFailureReason;
  warnings: string[];
}

/**
 * Each enabled CLI is probed on its own budget, concurrently. A CLI that
 * times out falls back to its own cached facts; the others still report live.
 */
async function probeProviders(
  options: DoctorOptions,
  cache: DiscoveryCache,
  cached: DiscoverySnapshot | undefined
): Promise<ProbedDiscovery> {
  const providerProbeMs = options.providerProbeMs ?? DEFAULT_PROVIDER_PROBE_MS;
  const managerOptions: DiscoveryManagerOptions = {
    cache,
    runner: options.runner,
    nativeControlProbe: options.nativeControlProbe,
    requestedModels: options.requestedModels,
    executables: {
      claude: options.config.providers.claude.binary,
      codex: options.config.providers.codex.binary,
      grok: options.config.providers.grok.binary,
      agy: options.config.providers.agy.binary
    },
    enabled: {
      claude: options.config.providers.claude.enabled,
      codex: options.config.providers.codex.enabled,
      grok: options.config.providers.grok.enabled,
      agy: options.config.providers.agy.enabled
    },
    timeoutMs: Math.min(options.config.timeouts.healthMs, providerProbeMs)
  };
  const manager = options.discovery ?? new DiscoveryManager(managerOptions);
  const unknown = unknownDiscoverySnapshot(options.config);
  const providers = {} as Record<ProviderId, ProviderDiscovery>;
  const sources = {} as Record<ProviderId, DoctorProviderSource>;
  const warnings: string[] = [];
  let refreshFailure: DoctorRefreshFailureReason | undefined;
  await Promise.all(PROVIDER_IDS.map(async provider => {
    if (!options.config.providers[provider].enabled) {
      // 禁用的 provider 不探测：既不跑 CLI，也不声称有新鲜观察。
      providers[provider] = unknown.providers[provider];
      sources[provider] = "unknown";
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const live = await Promise.race([
        manager.previewRefresh({ providers: [provider], deadlineMs: providerProbeMs }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`doctor_probe_timeout:${provider}`)), providerProbeMs);
          timer.unref?.();
        })
      ]);
      providers[provider] = live.providers[provider];
      sources[provider] = "live";
    } catch (error) {
      refreshFailure ??= refreshFailureReason(error);
      const fallback = cached?.providers[provider];
      providers[provider] = fallback ?? unknown.providers[provider];
      sources[provider] = fallback ? "cache" : "unknown";
      if (options.config.providers[provider].enabled) {
        warnings.push(`${provider}: live CLI probe timed out or failed; showing ${
          fallback ? `cached state from ${cached!.observedAt}` : "unknown state"}.`);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  const snapshot = manager.assemble(providers);
  try {
    await manager.publish(snapshot);
  } catch {
    warnings.push("Discovery cache could not be updated; this report is still accurate.");
  }
  return { snapshot, sources, ...(refreshFailure ? { refreshFailure } : {}), warnings };
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorResult> {
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const platform = options.platform ?? process.platform;
  const nodeSupported = isSupportedNode(nodeVersion);
  const platformSupported = isSupportedPlatform(platform);
  const warnings: string[] = [];
  const nextSteps: string[] = [];
  const orphaned = options.jobRepository?.list()
    .filter(job => job.state === "orphan_process_unknown" && !job.terminationConfirmed)
    .map(job => ({
      jobId: job.jobId,
      state: "orphan_process_unknown" as const,
      quarantinedLocks: options.jobRepository!.locksFor(job.jobId).filter(lock => lock.quarantined),
      guidance: "Inspect the provider process and locks, then explicitly resolve or retry with a new job."
    })) ?? [];
  const jobRecovery = { operatorActionRequired: orphaned.length > 0, orphaned };

  if (!platformSupported) {
    warnings.push(`Unsupported platform: ${platform} (supported: macOS, Linux).`);
    nextSteps.push("Use macOS or Linux. Windows is not supported yet.");
  }
  if (!nodeSupported) {
    warnings.push(`Unsupported Node.js version: ${nodeVersion} (need 22.13+).`);
    nextSteps.push("Install Node.js 22.13 or newer (nvm/fnm/official installer), then re-run doctor.");
  }
  if (!options.valid) {
    nextSteps.push("Fix the gateway config JSON (see docs/CONFIGURATION.md for advanced overrides only).");
  }

  const baseReport: Omit<DoctorReport, "providers" | "nextSteps"> = {
    ok: false,
    status: "runtime_error",
    node: { version: `v${nodeVersion}`, supported: nodeSupported },
    config: { path: options.configPath, loaded: options.loaded, valid: options.valid },
    warnings,
    jobRecovery
  };

  if (!platformSupported || !nodeSupported || !options.valid) {
    return {
      exitCode: 2,
      report: { ...baseReport, providers: [], nextSteps }
    };
  }

  // liveProbe: true → always probe; false → never; undefined → probe only when cache empty.
  const cache = options.discoveryCache ?? new FileDiscoveryCache();
  const cached = (options.discovery?.current() ?? await cache.load()) as DiscoverySnapshot | undefined;
  const shouldProbe = options.liveProbe === true || (options.liveProbe !== false && !cached);
  let snapshot: DiscoverySnapshot;
  let sources: Record<ProviderId, DoctorProviderSource>;
  let refreshFailure: DoctorRefreshFailureReason | undefined;
  if (shouldProbe) {
    const probed = await probeProviders(options, cache, cached);
    snapshot = probed.snapshot;
    sources = probed.sources;
    refreshFailure = probed.refreshFailure;
    warnings.push(...probed.warnings);
    if (probed.warnings.length > 0) {
      nextSteps.push("If a provider shows cached or unknown state, re-run doctor or verify that CLI binary on PATH.");
    }
  } else {
    snapshot = cached ?? unknownDiscoverySnapshot(options.config);
    const source: DoctorProviderSource = cached ? "cache" : "unknown";
    sources = Object.fromEntries(PROVIDER_IDS.map(provider => [provider, source])) as Record<ProviderId, DoctorProviderSource>;
  }

  const executionAvailability = await verifiedExecutionAvailability(
    options.config,
    snapshot,
    options.executionDrivers
  );
  const verifiedProviders = new Set(executionAvailability.providers);
  const providers: DoctorProviderReport[] = Object.values(snapshot.providers).map(provider => {
    const enabled = options.config.providers[provider.provider].enabled;
    const { summary, nextStep } = providerSummary(provider, enabled);
    const executionUnavailable = enabled && provider.requestEligibility === "eligible" &&
      !verifiedProviders.has(provider.provider);
    const executionNextStep = executionUnavailable
      ? "The current CLI discovery did not produce a verified Gateway execution driver. Update or configure that CLI, then re-run doctor."
      : nextStep;
    const executionSummary = executionUnavailable
      ? "not ready (no verified execution driver)"
      : summary;
    if (executionNextStep && enabled) nextSteps.push(executionNextStep);
    return {
      ...provider,
      enabled,
      executable: options.config.providers[provider.provider].binary,
      source: sources[provider.provider],
      summary: executionSummary,
      ...(executionNextStep ? { nextStep: executionNextStep } : {})
    };
  });

  const enabledProviders = providers.filter(provider => provider.enabled);
  const eligibleProviders = enabledProviders.filter(provider => provider.requestEligibility === "eligible");
  const ok = executionAvailability.driverCount > 0;
  if (!ok) {
    if (nextSteps.length === 0) {
      nextSteps.push("Install and log in to at least one of: claude, codex, grok, agy.");
    }
    nextSteps.push(`After fixing a provider, re-run: npx -y '${releaseAssetUrl()}' doctor`);
  } else {
    nextSteps.push("In your MCP client, try agent_run with a provider and a short prompt.");
  }

  // De-dupe next steps while preserving order
  const uniqueNextSteps = [...new Set(nextSteps)];

  const capabilityRevision = fingerprint({
    discovery: snapshot.revision,
    capabilities: CapabilityRegistry.catalog(snapshot).list()
  });
  const enabledSources = enabledProviders.map(provider => provider.source);
  const source: DoctorProviderSource = enabledSources.length > 0 && enabledSources.every(item => item === "live")
    ? "live"
    : enabledSources.some(item => item !== "unknown") ? "cache" : "unknown";

  return {
    exitCode: ok ? 0 : 1,
    report: {
      ...baseReport,
      providers,
      ok,
      status: ok ? "ok" : "provider_unavailable",
      nextSteps: uniqueNextSteps,
      catalogs: {
        discoveryRevision: snapshot.revision,
        capabilityRevision,
        observedAt: snapshot.observedAt,
        observed: source !== "unknown",
        source,
        eligibleProviders: eligibleProviders.map(provider => provider.provider),
        verifiedExecutionDriverCount: executionAvailability.driverCount,
        verifiedExecutionProviders: executionAvailability.providers,
        ready: ok,
        ...(executionAvailability.unavailabilityReason
          ? { unavailabilityReason: executionAvailability.unavailabilityReason }
          : {}),
        ...(refreshFailure ? { refreshFailure: { code: "catalog_unavailable" as const, reason: refreshFailure } } : {})
      }
    }
  };
}

export function doctorText(report: DoctorReport): string {
  const lines = [
    `agent-cli-gateway doctor: ${report.status}`,
    `Node: ${report.node.version} (${report.node.supported ? "supported" : "unsupported — need 22.13+"})`,
    `Config: ${report.config.loaded ? report.config.path : "not found (using defaults — this is fine)"}`,
    ...(report.catalogs ? [`Discovery: ${report.catalogs.source} (${report.catalogs.observedAt})`] : []),
    "Providers:"
  ];

  for (const provider of report.providers) {
    const summary = provider.summary ?? provider.requestEligibility;
    lines.push(
      `- ${provider.provider}: ${provider.enabled ? summary : "disabled"}` +
      `  [binary=${provider.binary}, auth=${provider.authentication}, source=${provider.source}, path=${provider.executable}]`
    );
  }

  if (report.nextSteps.length > 0) {
    lines.push("Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  for (const warning of report.warnings) {
    lines.push(`Note: ${warning}`);
  }

  for (const orphan of report.jobRecovery?.orphaned ?? []) {
    const locks = orphan.quarantinedLocks.map(lock => `${lock.type}:${lock.key}`).join(", ");
    lines.push(`Recovery: ${orphan.jobId} (${orphan.state}); quarantined locks: ${locks || "none"}`);
    lines.push(`Guidance: ${orphan.guidance}`);
  }

  return `${lines.join("\n")}\n`;
}
