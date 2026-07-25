import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { CapabilityRegistry, unknownDiscoverySnapshot } from "./capabilities/registry.js";
import { isSupportedNode, isSupportedPlatform, type NormalizedGatewayConfig } from "./config/schema.js";
import { FileDiscoveryCache, type DiscoveryCache } from "./discovery/cache.js";
import { fingerprint } from "./discovery/fingerprint.js";
import { DiscoveryManager, type DiscoveryManagerOptions } from "./discovery/manager.js";
import type { DiscoverySnapshot, NativeControlProbe, ProviderDiscovery } from "./discovery/types.js";
import type { CommandRunner } from "./providers/base.js";
import type { ProviderId } from "./contracts/index.js";
import type { JobRepository } from "./jobs/repository.js";
import type { JobLockRecord } from "./jobs/types.js";
import { PolicyDenialRepository, type PolicyDenialSummary } from "./policy/denials.js";

export type DoctorStatus = "ok" | "provider_unavailable" | "runtime_error";

export interface DoctorReport {
  ok: boolean;
  status: DoctorStatus;
  node: { version: string; supported: boolean };
  config: { path: string; loaded: boolean; valid: boolean; error?: string };
  executionMode: "compatibility" | "strict";
  artifacts: { path: string; writable: boolean };
  providers: Array<ProviderDiscovery & { enabled: boolean; executable: string; summary: string; nextStep?: string }>;
  catalogs?: {
    discoveryRevision: string;
    capabilityRevision: string;
    observedAt: string;
    observed: boolean;
    source: "live" | "cache" | "unknown";
    eligibleProviders: ProviderId[];
    ready: boolean;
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
  policyDenials?: PolicyDenialSummary;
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
}

export interface DoctorResult {
  exitCode: 0 | 1 | 2;
  report: DoctorReport;
}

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

async function isWritableDirectory(path: string): Promise<boolean> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await access(path, constants.W_OK);
    return true;
  } catch {
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    } catch {
      // ignored; caller reports false
    }
    return false;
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
      nextStep: "Start the MCP server once, or re-run doctor to probe installed CLIs.",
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
      nextStep: `Correct or remove providers.${provider.provider}.model, then re-run doctor.`,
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
      nextStep: `Re-run the ${provider.provider} model catalog probe, or correct/remove providers.${provider.provider}.model.`,
      ready: false
    };
  }
  return {
    summary: provider.requestEligibility === "blocked" ? "blocked" : "not ready",
    nextStep: `Review ${provider.provider} discovery warnings and provider policy, then re-run doctor.`,
    ready: false
  };
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorResult> {
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const platform = options.platform ?? process.platform;
  const nodeSupported = isSupportedNode(nodeVersion);
  const platformSupported = isSupportedPlatform(platform);
  const artifactWritable = await isWritableDirectory(options.config.artifactBaseDir);
  const warnings: string[] = [];
  const nextSteps: string[] = [];
  let policyDenials: PolicyDenialSummary | undefined;
  if (options.jobRepository) {
    try {
      policyDenials = new PolicyDenialRepository(options.jobRepository.store).summary();
    } catch {
      warnings.push("Policy-denial diagnostics are temporarily unavailable.");
    }
  }
  const orphaned = options.jobRepository?.list()
    .filter(job => job.state === "orphan_process_unknown")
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
  if (!artifactWritable) {
    warnings.push(`Artifact directory is not writable: ${options.config.artifactBaseDir}`);
    nextSteps.push(`Create a writable directory or set artifactBaseDir in config: ${options.config.artifactBaseDir}`);
  }
  if (!options.valid) {
    nextSteps.push("Fix the gateway config JSON (see docs/CONFIGURATION.md for advanced overrides only).");
  }

  if (options.config.executionMode === "strict") {
    warnings.push(
      "executionMode=strict: exact accepted evidence is required. Prefer omitting executionMode for normal use."
    );
  }

  const baseReport: Omit<DoctorReport, "providers" | "nextSteps"> = {
    ok: false,
    status: "runtime_error",
    node: { version: `v${nodeVersion}`, supported: nodeSupported },
    config: { path: options.configPath, loaded: options.loaded, valid: options.valid },
    executionMode: options.config.executionMode,
    artifacts: {
      path: options.config.artifactBaseDir,
      writable: artifactWritable
    },
    warnings,
    jobRecovery,
    ...(policyDenials ? { policyDenials } : {})
  };

  if (!platformSupported || !nodeSupported || !artifactWritable || !options.valid) {
    return {
      exitCode: 2,
      report: { ...baseReport, providers: [], nextSteps }
    };
  }

  // liveProbe: true → always probe; false → never; undefined → probe only when cache empty.
  let snapshot: DiscoverySnapshot;
  let observed = false;
  let source: "live" | "cache" | "unknown" = "unknown";

  const cache = options.discoveryCache ?? new FileDiscoveryCache();
  const managerCurrent = options.discovery?.current();
  const cached = managerCurrent ?? await cache.load();
  const shouldProbe = options.liveProbe === true || (options.liveProbe !== false && !cached);

  if (cached && !shouldProbe) {
    snapshot = cached as DiscoverySnapshot;
    observed = true;
    // current() does not prove that this invocation completed a refresh.
    source = "cache";
  } else if (shouldProbe) {
    const deadlineMs = 12_000;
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
      // Some local catalog commands (notably `agy models`) need a few
      // seconds even when healthy. The refresh deadline shortens each command
      // to the remaining total budget.
      timeoutMs: Math.min(options.config.timeouts.healthMs, 5_000)
    };
    const manager = options.discovery ?? new DiscoveryManager(managerOptions);
    const refresh = manager.refresh({ deadlineMs });
    let deadlineTimer: NodeJS.Timeout | undefined;
    try {
      snapshot = await Promise.race([
        refresh,
        new Promise<never>((_, reject) => {
          deadlineTimer = setTimeout(() => reject(new Error("doctor_probe_timeout")), deadlineMs);
          deadlineTimer.unref?.();
        })
      ]);
      observed = true;
      source = "live";
    } catch {
      const fallback = cached
        ? `cached snapshot from ${cached.observedAt}`
        : "unknown provider state";
      warnings.push(`Live CLI probe timed out or failed; showing ${fallback}.`);
      nextSteps.push("If provider status is unknown, re-run doctor after starting MCP, or verify CLI binaries on PATH.");
      snapshot = (cached ?? unknownDiscoverySnapshot(options.config)) as DiscoverySnapshot;
      observed = cached !== undefined;
      source = cached ? "cache" : "unknown";
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
    }
  } else {
    snapshot = (cached ?? unknownDiscoverySnapshot(options.config)) as DiscoverySnapshot;
    observed = cached !== undefined;
    source = cached ? "cache" : "unknown";
  }

  const providers = Object.values(snapshot.providers).map(provider => {
    const enabled = options.config.providers[provider.provider].enabled;
    const { summary, nextStep } = providerSummary(provider, enabled);
    if (nextStep && enabled) nextSteps.push(nextStep);
    return {
      ...provider,
      enabled,
      executable: options.config.providers[provider.provider].binary,
      summary,
      ...(nextStep ? { nextStep } : {})
    };
  });

  const enabledProviders = providers.filter(provider => provider.enabled);
  const eligibleProviders = enabledProviders.filter(provider => provider.requestEligibility === "eligible");
  const ok = eligibleProviders.length > 0;
  if (!ok) {
    if (nextSteps.length === 0) {
      nextSteps.push("Install and log in to at least one of: claude, codex, grok, agy.");
    }
    nextSteps.push("After fixing a provider, re-run: npx -y agent-cli-gateway doctor");
  } else {
    nextSteps.push("In your MCP client, try agent_run with a short prompt (routingMode defaults to auto).");
  }

  // De-dupe next steps while preserving order
  const uniqueNextSteps = [...new Set(nextSteps)];

  const capabilityRevision = fingerprint({
    discovery: snapshot.revision,
    capabilities: CapabilityRegistry.catalog(snapshot, options.config).list()
  });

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
        observed,
        source,
        eligibleProviders: eligibleProviders.map(provider => provider.provider),
        ready: ok
      }
    }
  };
}

export function doctorText(report: DoctorReport): string {
  const lines = [
    `agent-cli-gateway doctor: ${report.status}`,
    `Node: ${report.node.version} (${report.node.supported ? "supported" : "unsupported — need 22.13+"})`,
    `Config: ${report.config.loaded ? report.config.path : "not found (using defaults — this is fine)"}`,
    `Mode: ${report.executionMode}${report.executionMode === "compatibility" ? " (default — CLI upgrades usually OK)" : ""}`,
    `Artifacts: ${report.artifacts.path} (${report.artifacts.writable ? "writable" : "not writable"})`,
    ...(report.catalogs ? [`Discovery: ${report.catalogs.source} (${report.catalogs.observedAt})`] : []),
    ...(report.policyDenials ? [`Policy denials (${report.policyDenials.windowDays}d): ${report.policyDenials.total}`] : []),
    "Providers:"
  ];

  for (const provider of report.providers) {
    const summary = provider.summary ?? provider.requestEligibility;
    lines.push(
      `- ${provider.provider}: ${provider.enabled ? summary : "disabled"}` +
      `  [binary=${provider.binary}, auth=${provider.authentication}, path=${provider.executable}]`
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
