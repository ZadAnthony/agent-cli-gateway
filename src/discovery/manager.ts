import type { ProviderId } from "../contracts/index.js";
import { runProcess, type CommandRunner } from "../process/runner.js";
import { parseLineModels } from "../providers/shared.js";
import type { ProviderModel, ProviderWarning } from "../types.js";
import { MemoryDiscoveryCache, type DiscoveryCache } from "./cache.js";
import { fingerprint, fingerprintBinary } from "./fingerprint.js";
import { runCommandProbe, type CommandProbeResult } from "./probeRunner.js";
import { agyProbePlan, parseAgyModels } from "./probes/agy.js";
import { claudeProbePlan } from "./probes/claude.js";
import { codexProbePlan } from "./probes/codex.js";
import { grokProbePlan } from "./probes/grok.js";
import {
  UnavailableNativeControlProbe,
  type AuthenticationReadiness,
  type BinaryIdentity,
  type BinaryReadiness,
  type CatalogReadiness,
  type DiscoverySnapshot,
  type NativeControlProbe,
  type ProbeEvidence,
  type ProviderDiscovery,
  type ProviderProbePlan,
  type RequestedModelReadiness,
  type RequestEligibility
} from "./types.js";

const ADAPTER_REVISION = "discovery-v1";
const PROVIDER_IDS = ["claude", "codex", "grok", "agy"] as const satisfies readonly ProviderId[];

export interface DiscoveryManagerOptions {
  runner?: CommandRunner;
  cache?: DiscoveryCache;
  nativeControlProbe?: NativeControlProbe;
  executables?: Partial<Record<ProviderId, string>>;
  enabled?: Partial<Record<ProviderId, boolean>>;
  requestedModels?: Partial<Record<ProviderId, string>>;
  cwd?: string;
  timeoutMs?: number;
  now?: () => Date;
  platform?: NodeJS.Platform;
  architecture?: string;
  env?: NodeJS.ProcessEnv;
  adapterRevision?: string;
}

export interface DiscoveryRefreshOptions {
  deadlineMs?: number;
}

/**
 * Build, but do not publish, a replacement snapshot. The resident Gateway
 * uses this seam to verify a matching driver catalog before either half of a
 * new generation becomes visible to request routing.
 */
export interface DiscoveryPreviewOptions extends DiscoveryRefreshOptions {
  providers?: readonly ProviderId[];
}

interface ProviderRun {
  plan: ProviderProbePlan;
  commands: Map<string, CommandProbeResult>;
  controls: ProbeEvidence[];
}

interface RefreshBudget {
  deadlineAtMs?: number;
}

class DiscoveryDeadlineExceededError extends Error {
  constructor() {
    super("capability_unavailable: discovery refresh deadline exceeded");
    this.name = "DiscoveryDeadlineExceededError";
  }
}

class DiscoveryRequiredProbeTimeoutError extends Error {
  constructor(provider: ProviderId, probeId: string) {
    super(`capability_unavailable: discovery required probe timed out (${provider}.${probeId})`);
    this.name = "DiscoveryRequiredProbeTimeoutError";
  }
}

function firstLine(value: string): string | undefined {
  return value.split(/\r?\n/).map(line => line.trim()).find(Boolean);
}

function parseRecord(value: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function booleanAt(record: Record<string, unknown> | undefined, paths: string[][]): boolean | undefined {
  for (const path of paths) {
    let current: unknown = record;
    for (const segment of path) {
      if (typeof current !== "object" || current === null || Array.isArray(current)) {
        current = undefined;
        break;
      }
      current = (current as Record<string, unknown>)[segment];
    }
    if (typeof current === "boolean") return current;
    if (typeof current === "string") {
      if (/^(ready|authenticated|logged[_ -]?in|true)$/i.test(current)) return true;
      if (/^(missing|unauthenticated|logged[_ -]?out|false)$/i.test(current)) return false;
    }
  }
  return undefined;
}

function binaryReadiness(version: CommandProbeResult | undefined): BinaryReadiness {
  if (!version) return "unknown";
  if (version.evidence.errorCode === "binary_not_found") return "missing";
  if (version.evidence.exitCode !== undefined) return "present";
  return version.evidence.outcome === "success" ? "present" : "unknown";
}

function authentication(
  provider: ProviderId,
  commands: Map<string, CommandProbeResult>,
  models: ProviderModel[]
): AuthenticationReadiness {
  if (provider === "agy") {
    const modelCommand = commands.get("models");
    return modelCommand?.evidence.outcome === "success" && models.length > 0
      ? "ready"
      : "unknown";
  }

  if (provider === "claude") {
    const result = commands.get("auth.status");
    if (result?.evidence.timedOut) return "unknown";
    const value = booleanAt(parseRecord(result?.stdout ?? ""), [
      ["loggedIn"], ["logged_in"], ["authenticated"], ["auth", "authenticated"]
    ]);
    if (value !== undefined) return value ? "ready" : "missing";
    return "unknown";
  }

  if (provider === "codex") {
    const result = commands.get("login.status");
    if (result?.evidence.timedOut) return "unknown";
    const output = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`;
    if (/not logged|logged out|unauthenticated/i.test(output)) return "missing";
    if (result?.evidence.outcome === "success" && /logged in|authenticated/i.test(output)) return "ready";
    return "unknown";
  }

  const result = commands.get("inspect");
  if (result?.evidence.timedOut) return "unknown";
  const value = booleanAt(parseRecord(result?.stdout ?? ""), [
    ["authenticated"], ["loggedIn"], ["auth", "authenticated"], ["auth", "loggedIn"]
  ]);
  if (value !== undefined) return value ? "ready" : "missing";
  const modelCommand = commands.get("models");
  const modelOutput = `${modelCommand?.stdout ?? ""}\n${modelCommand?.stderr ?? ""}`;
  if (modelCommand?.evidence.outcome === "success" &&
      /\byou are logged in with grok\.com\b/i.test(modelOutput)) return "ready";
  return "unknown";
}

function isValidModelId(provider: ProviderId, value: string): boolean {
  if (provider === "agy") return /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]*$/.test(value);
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value);
}

function validModels(models: ProviderModel[]): ProviderModel[] {
  const seen = new Set<string>();
  return models.filter(model => {
    if (!isValidModelId(model.provider, model.id) || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

function modelsFromControl(provider: ProviderId, controls: ProbeEvidence[]): ProviderModel[] {
  const value = controls.find(evidence => evidence.probeId === "model/list")?.metadata?.models;
  if (!Array.isArray(value)) return [];

  return validModels(value.flatMap(item => {
    if (typeof item !== "object" || item === null) return [];
    const record = item as Record<string, unknown>;
    const id = record.id ?? record.name ?? record.model;
    if (typeof id !== "string" || id.length === 0) return [];
    return [{
      provider,
      id,
      displayName: typeof record.displayName === "string" ? record.displayName : undefined,
      isDefault: typeof record.isDefault === "boolean" ? record.isDefault : undefined
    }];
  }));
}

function modelsFromCommand(provider: ProviderId, result: CommandProbeResult | undefined): ProviderModel[] {
  if (result?.evidence.outcome !== "success") return [];
  const output = provider === "grok"
    ? result.stdout
      .split(/\r?\n/u)
      .filter(line => !/^\s*you are logged in with grok\.com\.?\s*$/iu.test(line))
      .join("\n")
    : result.stdout;
  const models = provider === "agy" ? parseAgyModels(output) : parseLineModels(provider, output);
  return validModels(models);
}

function catalog(
  provider: ProviderId,
  binary: BinaryReadiness,
  commands: Map<string, CommandProbeResult>,
  controls: ProbeEvidence[],
  models: ProviderModel[]
): CatalogReadiness {
  if (binary === "missing") return "unavailable";
  if (binary === "unknown") return "unknown";
  if (provider === "claude") return "unavailable";
  if (provider === "codex") {
    const modelList = controls.find(evidence => evidence.probeId === "model/list");
    return modelList?.outcome === "success" && models.length > 0 ? "ready" : "degraded";
  }
  const modelCommand = commands.get("models");
  if (!modelCommand) return "unknown";
  if (modelCommand.evidence.outcome !== "success") return "unavailable";
  return models.length > 0 ? "ready" : "degraded";
}

// Claude exposes no local model catalog. Keep this compatibility allowlist
// deliberately narrow: each id needs public provider evidence before routing,
// and execution still must report the exact same actual model.
const VERIFIED_CLAUDE_EXACT_MODEL_IDS = new Set(["claude-sonnet-5"]);

function requestedModelReadiness(
  provider: ProviderId,
  requestedModel: string | undefined,
  catalog: CatalogReadiness,
  models: ProviderModel[]
): RequestedModelReadiness {
  if (!requestedModel) return "unknown";
  if (provider === "claude") {
    return VERIFIED_CLAUDE_EXACT_MODEL_IDS.has(requestedModel) ? "eligible" : "invalid";
  }
  if (catalog !== "ready") return "unknown";
  return models.some(model => model.id === requestedModel) ? "eligible" : "invalid";
}

function deriveEligibility(
  binary: BinaryReadiness,
  auth: AuthenticationReadiness,
  requestedModel: RequestedModelReadiness,
  hasRequestedModel: boolean,
  policy: "eligible" | "blocked"
): RequestEligibility {
  if (binary === "missing" || auth === "missing" || requestedModel === "invalid" || policy === "blocked") return "blocked";
  if (
    binary === "present" &&
    (auth === "ready" || auth === "not_required") &&
    (!hasRequestedModel || requestedModel === "eligible")
  ) return "eligible";
  return "unknown";
}

function discoveryWarnings(discovery: Pick<ProviderDiscovery, "provider" | "binary" | "authentication" | "catalog">): ProviderWarning[] {
  const warnings: ProviderWarning[] = [];
  if (discovery.binary === "missing") {
    warnings.push({ code: "binary_not_found", message: `${discovery.provider} binary is not installed or not on PATH` });
  } else if (discovery.binary === "unknown") {
    warnings.push({ code: "binary_unknown", message: `${discovery.provider} binary identity could not be determined` });
  }
  if (discovery.authentication === "missing") {
    warnings.push({ code: "authentication_missing", message: `${discovery.provider} is not authenticated` });
  } else if (discovery.authentication === "unknown") {
    warnings.push({ code: "authentication_unknown", message: `${discovery.provider} authentication could not be determined` });
  }
  if (discovery.catalog === "degraded") {
    warnings.push({ code: "catalog_degraded", message: `${discovery.provider} native catalog probe is unavailable or incomplete` });
  } else if (discovery.catalog === "unavailable") {
    warnings.push({ code: "catalog_unavailable", message: `${discovery.provider} does not expose a verified catalog for this fingerprint` });
  }
  return warnings;
}

function normalizedControlEvidence(
  definition: ProviderProbePlan["nativeControls"][number],
  evidence: ProbeEvidence
): ProbeEvidence {
  return {
    ...evidence,
    provider: definition.provider,
    probeId: definition.probeId,
    networkDomain: definition.networkDomain
  };
}

export class DiscoveryManager {
  private readonly runner: CommandRunner;
  private readonly cache: DiscoveryCache;
  private readonly nativeControlProbe: NativeControlProbe;
  private readonly cwd: string;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly platform: NodeJS.Platform;
  private readonly architecture: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly adapterRevision: string;
  private readonly plans: ProviderProbePlan[];
  private readonly enabled: Record<ProviderId, boolean>;
  private readonly requestedModels: Partial<Record<ProviderId, string>>;
  private startupPromise: Promise<DiscoverySnapshot> | undefined;
  private refreshPromise: Promise<DiscoverySnapshot> | undefined;
  private refreshBudget: RefreshBudget | undefined;

  constructor(options: DiscoveryManagerOptions = {}) {
    this.runner = options.runner ?? runProcess;
    this.cache = options.cache ?? new MemoryDiscoveryCache();
    this.nativeControlProbe = options.nativeControlProbe ?? new UnavailableNativeControlProbe();
    this.cwd = options.cwd ?? process.cwd();
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.now = options.now ?? (() => new Date());
    this.platform = options.platform ?? process.platform;
    this.architecture = options.architecture ?? process.arch;
    this.env = options.env ?? process.env;
    this.adapterRevision = options.adapterRevision ?? ADAPTER_REVISION;
    this.enabled = Object.fromEntries(PROVIDER_IDS.map(provider => [provider, options.enabled?.[provider] ?? true])) as Record<ProviderId, boolean>;
    this.requestedModels = { ...options.requestedModels };
    this.plans = [
      claudeProbePlan(options.executables?.claude),
      codexProbePlan(options.executables?.codex),
      grokProbePlan(options.executables?.grok),
      agyProbePlan(options.executables?.agy)
    ];
  }

  startup(options: DiscoveryRefreshOptions = {}): Promise<DiscoverySnapshot> {
    this.startupPromise ??= this.refresh(options).catch(error => {
      this.startupPromise = undefined;
      throw error;
    });
    return this.startupPromise;
  }

  refresh(options: DiscoveryRefreshOptions = {}): Promise<DiscoverySnapshot> {
    if (!this.refreshPromise) {
      const budget: RefreshBudget = {
        deadlineAtMs: options.deadlineMs === undefined
          ? undefined
          : Date.now() + Math.max(0, options.deadlineMs)
      };
      this.refreshBudget = budget;
      this.refreshPromise = this.performRefresh(budget).finally(() => {
        this.refreshPromise = undefined;
        if (this.refreshBudget === budget) this.refreshBudget = undefined;
      });
    } else if (options.deadlineMs !== undefined && this.refreshBudget) {
      const requestedDeadlineAtMs = Date.now() + Math.max(0, options.deadlineMs);
      if (this.refreshBudget.deadlineAtMs === undefined ||
          requestedDeadlineAtMs < this.refreshBudget.deadlineAtMs) {
        this.refreshBudget.deadlineAtMs = requestedDeadlineAtMs;
      }
    }
    return this.refreshPromise;
  }

  current(): DiscoverySnapshot | undefined {
    return this.cache.current() as DiscoverySnapshot | undefined;
  }

  invalidate(provider: ProviderId): void {
    this.cache.invalidate(provider);
    this.startupPromise = undefined;
  }

  /**
   * Lightweight request-time observation. It only resolves, stats, and hashes
   * the already configured executable; it never runs command, auth, catalog,
   * native-control, or network probes.
   */
  async observeBinaryIdentity(provider: ProviderId): Promise<BinaryIdentity | undefined> {
    const plan = this.plans.find(candidate => candidate.provider === provider);
    if (!plan) throw new Error(`unknown discovery provider: ${provider}`);
    const previous = this.current()?.providers[provider].binaryIdentity;
    return await fingerprintBinary(plan.executable, previous?.version ?? "unknown", this.env);
  }

  /**
   * Produce a full or provider-scoped discovery candidate without changing the
   * published cache. Callers that also own a verified-driver catalog must use
   * publish() only after both pieces of the generation are ready.
   */
  async previewRefresh(options: DiscoveryPreviewOptions = {}): Promise<DiscoverySnapshot> {
    const budget: RefreshBudget = {
      deadlineAtMs: options.deadlineMs === undefined
        ? undefined
        : Date.now() + Math.max(0, options.deadlineMs)
    };
    return await this.buildRefresh(options.providers, budget);
  }

  /** Assemble a snapshot from per-provider results gathered independently (doctor's per-CLI probes). */
  assemble(providers: Record<ProviderId, ProviderDiscovery>): DiscoverySnapshot {
    return this.snapshotOf(providers, this.now().toISOString());
  }

  /** Publish a previously built candidate through the configured cache. */
  async publish(snapshot: DiscoverySnapshot): Promise<DiscoverySnapshot> {
    await this.cache.replace(snapshot);
    const current = this.cache.current();
    if (!current) throw new Error("discovery cache did not retain the refreshed snapshot");
    return current as DiscoverySnapshot;
  }

  private remainingMs(budget: RefreshBudget): number | undefined {
    return budget.deadlineAtMs === undefined
      ? undefined
      : Math.max(0, budget.deadlineAtMs - Date.now());
  }

  private assertWithinBudget(budget: RefreshBudget): void {
    if (this.remainingMs(budget) === 0) throw new DiscoveryDeadlineExceededError();
  }

  /**
   * A step may spend the whole remaining budget. Splitting the budget evenly
   * across the remaining steps pre-empted slow-but-healthy probes (a catalog
   * probe that needs a network round trip) even when the provider had time
   * left; a hung probe now costs the provider its own budget once and the
   * required-probe rule below still fails that provider alone.
   */
  private stepTimeoutMs(budget: RefreshBudget): number {
    const remainingMs = this.remainingMs(budget);
    if (remainingMs === undefined) return this.timeoutMs;
    const reserveMs = Math.min(50, Math.max(0, remainingMs - 1));
    return Math.max(1, Math.min(this.timeoutMs, remainingMs - reserveMs));
  }

  private async executePlan(plan: ProviderProbePlan, budget: RefreshBudget): Promise<ProviderRun> {
    if (!this.enabled[plan.provider]) {
      return {
        plan,
        commands: new Map<string, CommandProbeResult>(),
        controls: plan.nativeControls.map(definition => ({
          provider: definition.provider,
          probeId: definition.probeId,
          outcome: "unknown" as const,
          networkDomain: definition.networkDomain,
          observedAt: this.now().toISOString(),
          summary: "Provider is disabled; external discovery was not executed"
        }))
      };
    }

    this.assertWithinBudget(budget);
    const commandTimeoutMs = this.stepTimeoutMs(budget);
    const commandEntries = await Promise.all(
      plan.commands.map(async definition => [
        definition.probeId,
        await runCommandProbe(plan.executable, definition, {
          runner: this.runner,
          cwd: this.cwd,
          timeoutMs: commandTimeoutMs,
          now: this.now
        })
      ] as const)
    );
    const commands = new Map<string, CommandProbeResult>(commandEntries);

    const controls: ProbeEvidence[] = [];
    for (const [index, definition] of plan.nativeControls.entries()) {
      this.assertWithinBudget(budget);
      let controlTimer: NodeJS.Timeout | undefined;
      try {
        const evidence = await Promise.race([
          this.nativeControlProbe.probe(definition.provider, definition.operation),
          new Promise<never>((_, reject) => {
            controlTimer = setTimeout(
              () => reject(new DiscoveryDeadlineExceededError()),
              this.stepTimeoutMs(budget)
            );
            controlTimer.unref?.();
          })
        ]);
        const normalized = normalizedControlEvidence(definition, evidence);
        controls.push(normalized);
      } catch (error) {
        controls.push({
          provider: definition.provider,
          probeId: definition.probeId,
          outcome: "unknown",
          networkDomain: definition.networkDomain,
          observedAt: this.now().toISOString(),
          summary: error instanceof Error ? error.message : String(error),
          timedOut: error instanceof DiscoveryDeadlineExceededError,
          errorCode: "probe_failed"
        });
      } finally {
        if (controlTimer) clearTimeout(controlTimer);
      }
    }
    return { plan, commands, controls };
  }

  private assertRequiredProbesDidNotTimeout(runs: readonly ProviderRun[]): void {
    for (const run of runs) {
      for (const command of run.commands.values()) {
        if (command.evidence.timedOut) {
          throw new DiscoveryRequiredProbeTimeoutError(run.plan.provider, command.evidence.probeId);
        }
      }
      for (const control of run.controls) {
        if (control.timedOut) {
          throw new DiscoveryRequiredProbeTimeoutError(run.plan.provider, control.probeId);
        }
      }
    }
  }

  private async providerDiscovery(run: ProviderRun): Promise<ProviderDiscovery> {
    const { plan, commands, controls } = run;
    const versionResult = commands.get("version");
    const binary = binaryReadiness(versionResult);
    const policy = this.enabled[plan.provider] ? "eligible" as const : "blocked" as const;
    const version = firstLine(versionResult?.stdout ?? "") ?? "unknown";
    // A timed-out version probe does not prove the executable is absent. Keep
    // the stable filesystem identity for an enabled, non-missing CLI so
    // compatibility execution can bind the actual binary without treating a
    // transient version result as a new executable.
    const binaryIdentity = this.enabled[plan.provider] && binary !== "missing"
      ? await fingerprintBinary(plan.executable, version, this.env)
      : undefined;
    const models = plan.provider === "codex"
      ? modelsFromControl(plan.provider, controls)
      : plan.provider === "claude"
        ? []
        : modelsFromCommand(plan.provider, commands.get("models"));
    const auth = authentication(plan.provider, commands, models);
    const catalogState = catalog(plan.provider, binary, commands, controls, models);
    const requestedModel = requestedModelReadiness(
      plan.provider,
      this.requestedModels[plan.provider],
      catalogState,
      models
    );
    const evidence = [
      ...plan.commands.map(command => commands.get(command.probeId)?.evidence).filter((item): item is ProbeEvidence => Boolean(item)),
      ...controls
    ];
    const help = commands.get("help")?.evidence.fingerprint;
    const protocolFacts = controls.map(item => ({
      probeId: item.probeId,
      outcome: item.outcome,
      fingerprint: item.fingerprint,
      metadata: item.metadata
    }));
    const discovery: ProviderDiscovery = {
      provider: plan.provider,
      binary,
      authentication: auth,
      catalog: catalogState,
      requestedModel,
      policy,
      requestEligibility: deriveEligibility(
        binary,
        auth,
        requestedModel,
        this.requestedModels[plan.provider] !== undefined,
        policy
      ),
      binaryIdentity,
      fingerprints: {
        help,
        protocol: fingerprint(protocolFacts),
        schema: fingerprint(protocolFacts.map(item => item.metadata ?? null)),
        config: fingerprint({
          executable: plan.executable,
          enabled: this.enabled[plan.provider],
          requestedModel: this.requestedModels[plan.provider]
        }),
        platform: fingerprint({ platform: this.platform, architecture: this.architecture }),
        adapter: fingerprint(this.adapterRevision)
      },
      models,
      evidence,
      warnings: []
    };
    discovery.warnings = discoveryWarnings(discovery);
    return discovery;
  }

  private selectedPlans(providerIds: readonly ProviderId[] | undefined): ProviderProbePlan[] {
    if (providerIds === undefined) return this.plans;
    const requested = new Set(providerIds);
    if (requested.size === 0) throw new Error("provider-scoped discovery refresh requires a provider");
    const selected = this.plans.filter(plan => requested.has(plan.provider));
    if (selected.length !== requested.size) throw new Error("provider-scoped discovery refresh contains an unknown provider");
    return selected;
  }

  private async buildRefresh(
    providerIds: readonly ProviderId[] | undefined,
    budget: RefreshBudget
  ): Promise<DiscoverySnapshot> {
    const observedAt = this.now().toISOString();
    this.assertWithinBudget(budget);
    const selectedPlans = this.selectedPlans(providerIds);
    const previous = this.current();
    const providerRuns = await Promise.all(selectedPlans.map(plan => this.executePlan(plan, budget)));

    if (previous) this.assertRequiredProbesDidNotTimeout(providerRuns);
    this.assertWithinBudget(budget);
    const discoveries = await Promise.all(providerRuns.map(run => this.providerDiscovery(run)));
    this.assertWithinBudget(budget);
    // A provider-scoped first refresh leaves the other CLIs unprobed rather
    // than probing every installed CLI for one request.
    const providers = previous
      ? structuredClone(previous.providers)
      : Object.fromEntries(PROVIDER_IDS.map(provider => [provider, this.unprobedProvider(provider)])) as
        Record<ProviderId, ProviderDiscovery>;
    for (const discovery of discoveries) providers[discovery.provider] = discovery;
    return this.snapshotOf(providers, observedAt);
  }

  private snapshotOf(providers: Record<ProviderId, ProviderDiscovery>, observedAt: string): DiscoverySnapshot {
    const revision = fingerprint({
      providers: Object.fromEntries(PROVIDER_IDS.map(provider => [provider, {
        provider,
        binary: providers[provider].binary,
        binaryIdentity: providers[provider].binaryIdentity,
        fingerprints: providers[provider].fingerprints
      }]))
    });
    return { revision, observedAt, providers };
  }

  private unprobedProvider(provider: ProviderId): ProviderDiscovery {
    const enabled = Boolean(this.enabled[provider]);
    return {
      provider,
      binary: "unknown",
      authentication: "unknown",
      catalog: "unknown",
      requestedModel: "unknown",
      policy: enabled ? "eligible" : "blocked",
      requestEligibility: enabled ? "unknown" : "blocked",
      fingerprints: {},
      models: [],
      evidence: [],
      warnings: []
    };
  }

  private async performRefresh(budget: RefreshBudget): Promise<DiscoverySnapshot> {
    const snapshot = await this.buildRefresh(undefined, budget);
    this.assertWithinBudget(budget);
    return await this.publish(snapshot);
  }
}
