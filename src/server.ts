import { randomUUID } from "node:crypto";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { defaultGatewayConfig, type NormalizedGatewayConfig } from "./config/schema.js";
import { CapabilityRegistry, unknownDiscoverySnapshot } from "./capabilities/registry.js";
import { MemoryDiscoveryCache } from "./discovery/cache.js";
import { fingerprint } from "./discovery/fingerprint.js";
import { DiscoveryManager } from "./discovery/manager.js";
import type { DiscoverySnapshot, NativeControlProbe } from "./discovery/types.js";
import type { CommandRunner } from "./process/runner.js";
import { SessionStore } from "./sessions/store.js";
import { SessionRepository } from "./sessions/repository.js";
import { SessionService } from "./sessions/service.js";
import {
  ExecutionService,
  ExecutionServiceError,
  type BindingFacts,
  type ExecutionCreateRequest,
  type ExecutionSessionBinding
} from "./execution/service.js";
import type { ExecutionCandidate } from "./execution/eligibility.js";
import { runDurableInvocationWorker } from "./execution/durableInvocation.js";
import {
  type VerifiedExecutionDriver
} from "./execution/verifiedDriverCatalog.js";
import {
  DiscoveryGenerationOwner,
  type DiscoveryDriverGeneration
} from "./execution/freshnessGeneration.js";
import { detachedWorkerSpawner, JobDispatcher } from "./jobs/dispatcher.js";
import { JobRepository } from "./jobs/repository.js";
import { GATEWAY_PACKAGE_VERSION, PROVIDER_ADAPTER_REVISION } from "./jobs/runtimeRevisions.js";
import type { OperationSpec, WorkerSpawner } from "./jobs/types.js";
import {
  createBuiltInExecutionDrivers,
  createBuiltInExecutionDriversForTest,
  type BuiltInExecutionDriverTestRuntime
} from "./providers/drivers/builtins.js";
import { createCodexNativeControlProbe } from "./providers/drivers/codex/appServer.js";
import type { ProviderDriver } from "./providers/drivers/types.js";
import { stateDatabasePath } from "./state/schema.js";
import { StateStore } from "./state/store.js";
import { registerTools } from "./tools/registerTools.js";
import type { ProviderId } from "./types.js";

export interface ExecutionBoundProviderSpec extends OperationSpec {
  executionBinding: Readonly<{
    version: 1;
    arguments: Readonly<Record<string, unknown>>;
    modelPolicy: "exact" | "provider_default";
    requestedModel: string | null;
    effort: string | null;
    session: ExecutionSessionBinding | null;
  }>;
}

export interface GatewayServerOptions {
  config?: NormalizedGatewayConfig;
  sessionStore?: SessionStore;
  sessionService?: SessionService;
  runner?: CommandRunner;
  discoveryRunner?: CommandRunner;
  discovery?: DiscoveryManager;
  nativeControlProbe?: NativeControlProbe;
  clock?: () => Date;
  stateStore?: StateStore;
  jobRepository?: JobRepository;
  /** Explicit test seam. Product assembly uses the detached internal worker. */
  workerSpawner?: WorkerSpawner;
  executionDrivers?: readonly ProviderDriver[];
  resolveExecutionDrivers?: () => readonly ProviderDriver[];
  /** One-shot caller cancellation; ordinary MCP instances omit this. */
  signal?: AbortSignal;
}

export interface GatewayServer {
  server: Server;
  sessionStore: SessionStore;
  readonly sessionService: SessionService | undefined;
  config: NormalizedGatewayConfig;
  discovery: DiscoveryManager;
  readonly stateStore: StateStore | undefined;
  readonly jobRepository: JobRepository | undefined;
  readonly jobDispatcher: JobDispatcher | undefined;
  readonly executionService: ExecutionService | undefined;
  /** Opens durable state and the dispatcher. Provider discovery stays lazy: the first request for a CLI probes only that CLI. */
  startup(): Promise<void>;
  cancelActiveWorkers(): Promise<void>;
  close(): Promise<void>;
}

function frozenData<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const nested of Reflect.ownKeys(value)) frozenData((value as Record<PropertyKey, unknown>)[nested], seen);
  return Object.freeze(value);
}

function internalWorkerCliPath(): string {
  const current = fileURLToPath(import.meta.url);
  return join(dirname(current), `cli${extname(current)}`);
}

function createGatewayServerInternal(
  options: GatewayServerOptions = {},
  builtInTestRuntime?: BuiltInExecutionDriverTestRuntime
): GatewayServer {
  if (options.executionDrivers && options.resolveExecutionDrivers) {
    throw new Error("Configure executionDrivers or resolveExecutionDrivers, not both");
  }
  const config = options.config ?? defaultGatewayConfig();
  const sessionStore = options.sessionStore ?? new SessionStore();
  const suppliedSessionService = options.sessionService ?? options.sessionStore?.persistentService();
  if (options.sessionService && options.sessionStore?.persistentService() &&
      options.sessionService !== options.sessionStore.persistentService()) {
    throw new Error("Gateway sessionStore and sessionService use different SessionService instances");
  }
  const suppliedStores = [
    options.stateStore,
    options.jobRepository?.store,
    suppliedSessionService?.repository.store
  ].filter((store): store is StateStore => Boolean(store));
  if (new Set(suppliedStores).size > 1) {
    throw new Error("Gateway durable services use different StateStore instances");
  }
  const ownsStateStore = suppliedStores.length === 0;
  let stateStore: StateStore | undefined = suppliedStores[0];
  let jobRepository = options.jobRepository;
  let sessionService = suppliedSessionService;
  if (sessionService) sessionStore.useService(sessionService);
  let jobDispatcher: JobDispatcher | undefined;
  const activeWorkerJobs = new Set<string>();
  let workersCancelled = false;
  let executionService: ExecutionService | undefined;
  type LifecycleState = "new" | "starting" | "started" | "closing" | "closed";
  let lifecycleState: LifecycleState = "new";
  let lifecycleTail: Promise<void> = Promise.resolve();
  const nativeControlProbe = options.nativeControlProbe ?? (
    options.discoveryRunner || options.runner
      ? undefined
      : createCodexNativeControlProbe({
        executable: config.providers.codex.binary,
        cwd: process.cwd(),
        timeoutMs: config.timeouts.healthMs,
        enabled: config.providers.codex.enabled,
        now: options.clock
      })
  );
  const discovery = options.discovery ?? new DiscoveryManager({
    runner: options.discoveryRunner ?? options.runner,
    cache: new MemoryDiscoveryCache(),
    nativeControlProbe,
    executables: Object.fromEntries(
      Object.entries(config.providers).map(([provider, providerConfig]) => [provider, providerConfig.binary])
    ),
    enabled: Object.fromEntries(
      Object.entries(config.providers).map(([provider, providerConfig]) => [provider, providerConfig.enabled])
    ),
    requestedModels: Object.fromEntries(
      Object.entries(config.providers)
        .filter(([, providerConfig]) => providerConfig.model !== undefined)
        .map(([provider, providerConfig]) => [provider, providerConfig.model])
    ),
    timeoutMs: config.timeouts.healthMs,
    adapterRevision: PROVIDER_ADAPTER_REVISION,
    now: options.clock
  });
  let builtInExecutionDrivers: readonly ProviderDriver[] | undefined;
  const freshness = new DiscoveryGenerationOwner({
    discovery,
    config,
    resolveDrivers: () => options.resolveExecutionDrivers?.() ?? options.executionDrivers ?? builtInExecutionDrivers ?? []
  });
  type RefreshFailureReason =
    | "refresh_deadline_exceeded"
    | "catalog_publication_failed"
    | "discovery_probe_failed";
  let lastRefreshFailure: { code: "catalog_unavailable"; reason: RefreshFailureReason } | undefined;

  function classifyRefreshFailure(error: unknown): RefreshFailureReason {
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

  function availabilityError(failure: { code: "catalog_unavailable"; reason: RefreshFailureReason }): Error {
    const publicationFailure = failure.reason === "catalog_publication_failed";
    const error = new Error(
      publicationFailure
        ? "catalog_unavailable: verified execution catalog refresh could not be published"
        : "capability_unavailable: verified execution generation refresh is unavailable"
    );
    Object.assign(error, { details: { reason: failure.reason } });
    return error;
  }

  async function startupGeneration(): Promise<DiscoveryDriverGeneration> {
    try {
      const generation = await freshness.startup();
      lastRefreshFailure = undefined;
      return generation;
    } catch (error) {
      const failure = { code: "catalog_unavailable" as const, reason: classifyRefreshFailure(error) };
      lastRefreshFailure = failure;
      throw availabilityError(failure);
    }
  }

  async function refreshGeneration(): Promise<DiscoveryDriverGeneration> {
    try {
      const generation = await freshness.refresh();
      lastRefreshFailure = undefined;
      return generation;
    } catch (error) {
      const failure = { code: "catalog_unavailable" as const, reason: classifyRefreshFailure(error) };
      lastRefreshFailure = failure;
      throw availabilityError(failure);
    }
  }

  async function acquireGeneration(providers: readonly ProviderId[]): Promise<DiscoveryDriverGeneration> {
    const before = freshness.currentGeneration();
    try {
      const generation = await freshness.acquire(providers);
      if (!before || before.snapshot.revision !== generation.snapshot.revision) lastRefreshFailure = undefined;
      return generation;
    } catch (error) {
      const failure = { code: "catalog_unavailable" as const, reason: classifyRefreshFailure(error) };
      lastRefreshFailure = failure;
      throw availabilityError(failure);
    }
  }
  builtInExecutionDrivers = options.executionDrivers || options.resolveExecutionDrivers
    ? undefined
    : builtInTestRuntime
      ? createBuiltInExecutionDriversForTest({ config, currentDiscovery: () => freshness.current() }, builtInTestRuntime)
      : createBuiltInExecutionDrivers({ config, currentDiscovery: () => freshness.current() });
  const server = new Server(
    {
      name: "agent-cli-gateway",
      version: GATEWAY_PACKAGE_VERSION
    },
    {
      instructions: "Delegate to an installed CLI with agent_run and an explicit provider and cwd. Runs are asynchronous by default: retain jobId, use job_wait (defaults to 60000 ms, up to 300000 ms per wait), then job_result. Continue with the returned Gateway session id via agent_continue. nativeResume provides direct CLI handoff information. Use timeoutMs for a task's execution budget; a job_wait timeout does not cancel the task.",
      capabilities: {
        tools: {}
      }
    }
  );

  const discoveryFacade = {
    startup: async () => (await startupGeneration()).snapshot,
    current: () => freshness.current(),
    invalidate: (provider: ProviderId) => freshness.invalidate(provider),
    refresh: async () => (await refreshGeneration()).snapshot
  } as unknown as DiscoveryManager;

  function enabledProviderIds(): ProviderId[] {
    return (Object.keys(config.providers) as ProviderId[]).filter(provider => config.providers[provider].enabled);
  }

  function resolvedExecutionDrivers(
    generation: DiscoveryDriverGeneration | undefined = freshness.currentGeneration()
  ): readonly VerifiedExecutionDriver[] {
    return generation ? generation.catalog.candidates(generation.snapshot) : [];
  }

  function executionOperationAvailable(operationId: string): boolean {
    return resolvedExecutionDrivers().some(item => item.operation.operationId === operationId);
  }

  function exactCandidates(
    snapshot: DiscoverySnapshot,
    operationIds: ReadonlySet<string>,
    generation?: DiscoveryDriverGeneration
  ): ExecutionCandidate[] {
    const capabilities = CapabilityRegistry.catalog(snapshot);
    const candidates = new Map<string, ExecutionCandidate>();
    for (const { driver, operation } of resolvedExecutionDrivers(generation)) {
      if (!operationIds.has(operation.operationId)) continue;
      const descriptor = capabilities.get(operation.operationId);
      if (!descriptor || descriptor.provider !== driver.descriptor.provider ||
          descriptor.maturity !== operation.maturity || descriptor.disposition !== operation.disposition) continue;
      const providerDiscovery = snapshot.providers[descriptor.provider];
      const candidate: ExecutionCandidate = {
        provider: descriptor.provider,
        operationId: descriptor.operationId,
        driverId: driver.descriptor.driverId,
        availability: "available",
        // Antigravity 1.1.0 has no accepted auth-status probe. Exact driver
        // verification already treats that absence as no auth prerequisite;
        // preserve the same fact at the router boundary.
        // Compatibility product path: inconclusive auth probes must not hard-block
        // routing once a driver was verified. Explicit missing still blocks.
        authentication: providerDiscovery.authentication === "unknown"
          ? "not_required"
          : providerDiscovery.authentication,
        requestedModelEligibility: providerDiscovery.requestedModel,
        access: driver.descriptor.access,
        nativeFallbackControl: driver.descriptor.model.nativeFallbackControl,
        actualModelVerification: driver.descriptor.model.actualModelVerification
      };
      candidates.set(`${candidate.provider}\0${candidate.operationId}\0${candidate.driverId}`, candidate);
    }
    return [...candidates.values()];
  }

  /**
   * The verified facts the binding needs for the provider the caller named.
   * Nothing here ranks or substitutes providers.
   */
  function bindingFacts(
    input: ExecutionCreateRequest,
    generation?: DiscoveryDriverGeneration
  ): BindingFacts {
    const currentGeneration = generation ?? freshness.currentGeneration();
    const snapshot = currentGeneration?.snapshot;
    if (!snapshot) throw new Error("capability_unavailable: discovery has not started");
    return {
      candidates: exactCandidates(snapshot, new Set([input.route.operationId]), currentGeneration),
      enabledProviders: enabledProviderIds()
    };
  }

  registerTools(server, {
    config,
    sessionStore,
    discovery: discoveryFacade,
    resolveJobRepository: () => lifecycleState === "started" ? jobRepository : undefined,
    resolveExecutionService: () => lifecycleState === "started" ? executionService : undefined,
    resolveSessionService: () => lifecycleState === "started" ? sessionService : undefined,
    controlServices: () => {
      const snapshot = freshness.current() ?? unknownDiscoverySnapshot(config);
      return {
        status: () => {
          const generation = freshness.currentGeneration();
          const current = generation?.snapshot ?? freshness.current() ?? snapshot;
          const currentCapabilities = CapabilityRegistry.catalog(current as DiscoverySnapshot);
          const providers = Object.values(current.providers);
          const verified = resolvedExecutionDrivers(generation);
          const verifiedProviders = [...new Set(verified.map(item => item.driver.descriptor.provider))];
          const executionUnavailabilityReason = !generation
            ? "execution_generation_unavailable"
            : verified.length === 0
              ? "no_verified_execution_driver"
              : undefined;
          return {
            version: GATEWAY_PACKAGE_VERSION,
            transport: "stdio",
            stateStore: "sqlite",
            revisions: {
              discovery: current.revision,
              capability: fingerprint({
                discovery: current.revision,
                capabilities: currentCapabilities.list()
              })
            },
            diagnostics: {
              // A discovery-eligible CLI is not sufficient for execution. This
              // only becomes ready after the same published generation owns at
              // least one verified executable driver.
              ready: verified.length > 0,
              eligibleProviders: providers
                .filter(provider => provider.requestEligibility === "eligible")
                .map(provider => provider.provider),
              verifiedExecutionDriverCount: verified.length,
              verifiedExecutionProviders: verifiedProviders,
              availability: verified.length > 0 ? "available" : "unavailable",
              ...(executionUnavailabilityReason ? { unavailabilityReason: executionUnavailabilityReason } : {}),
              ...(lastRefreshFailure ? { lastRefreshFailure } : {})
            }
          };
        }
      };
    }
  });

  function serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = lifecycleTail.then(operation, operation);
    lifecycleTail = result.then(() => undefined, () => undefined);
    return result;
  }

  function exactBindingFor(
    provider: ProviderId,
    operationId: string,
    driverId: string,
    generation?: DiscoveryDriverGeneration
  ): VerifiedExecutionDriver | undefined {
    return resolvedExecutionDrivers(generation).find(item =>
      item.driver.descriptor.provider === provider && item.operation.operationId === operationId &&
      item.driver.descriptor.driverId === driverId
    );
  }

  function freshnessProvidersFor(input: ExecutionCreateRequest): ProviderId[] {
    if (input.sessionBinding) return [input.sessionBinding.provider];
    return [input.route.provider];
  }

  const currentGenerationCatalog = {
    async resolveBound(spec: OperationSpec, _snapshot: DiscoverySnapshot | undefined) {
      const generation = freshness.currentGeneration();
      return generation ? await generation.catalog.resolveBound(spec, generation.snapshot) : undefined;
    }
  };

  async function runExactDriverWorker(request: Parameters<WorkerSpawner>[0]): Promise<void> {
    if (!jobRepository) throw new Error("capability_unavailable: durable job state is unavailable");
    activeWorkerJobs.add(request.jobId);
    try {
      if (workersCancelled) {
        jobRepository.requestCancellationById(request.jobId);
        return;
      }
      await runDurableInvocationWorker({
        jobId: request.jobId,
        fence: request.fence,
        ownerId: `exact-worker:${process.pid}:${randomUUID()}`,
        repository: jobRepository,
        discovery: discoveryFacade,
        catalog: currentGenerationCatalog,
        acquireFreshness: async provider => await acquireGeneration([provider]),
        config,
        ...(sessionService ? { sessionService } : {}),
        // Test-only injected executors may be process-free. Product assembly
        // never enables this escape hatch.
        ...(builtInTestRuntime ? { allowProcessFreeSuccessForTest: true } : {})
      });
    } finally {
      activeWorkerJobs.delete(request.jobId);
    }
  }

  // Injected drivers and the built-in fixture runtime cannot cross a process
  // boundary.  They deliberately keep the old in-process assembly as a test
  // seam; the normal server always hands the durable claim to a detached CLI.
  const runInProcessWorker = options.workerSpawner === undefined && (
    builtInTestRuntime !== undefined || options.executionDrivers !== undefined || options.resolveExecutionDrivers !== undefined
  );
  const externalWorkerSpawner = runInProcessWorker
    ? undefined
    : options.workerSpawner ?? detachedWorkerSpawner(internalWorkerCliPath());

  async function spawnDurableWorker(request: Parameters<WorkerSpawner>[0]): Promise<void> {
    if (!jobRepository) throw new Error("capability_unavailable: durable job state is unavailable");
    if (workersCancelled) {
      jobRepository.requestCancellationById(request.jobId);
      return;
    }
    if (runInProcessWorker) {
      await runExactDriverWorker(request);
      return;
    }
    // A successful detached spawn is the dispatch handoff.  The process owns
    // the turn after this point, so MCP close never awaits or cancels it.
    activeWorkerJobs.add(request.jobId);
    try {
      await externalWorkerSpawner!(request);
    } catch (error) {
      activeWorkerJobs.delete(request.jobId);
      throw error;
    }
  }

  async function handoffAcceptedJob(jobId: string): Promise<void> {
    try {
      if (!jobDispatcher) throw new Error("capability_unavailable: durable dispatcher is unavailable");
      await jobDispatcher.handoffJob(jobId);
    } catch (error) {
      const job = jobRepository?.get(jobId);
      const result = job?.result;
      const failed = job?.state === "failed" && result && !Array.isArray(result) && typeof result === "object" &&
        (result as Record<string, unknown>).code === "spawn_failed";
      if (failed) {
        throw new ExecutionServiceError(
          "spawn_failed",
          "dispatch",
          "The detached job worker could not be started.",
          undefined,
          { jobId: job.jobId, state: job.state }
        );
      }
      throw error;
    }
  }

  async function startup(): Promise<void> {
    return serialized(async () => {
      if (lifecycleState === "closed" || lifecycleState === "closing") {
        throw new Error("Gateway runtime is closed");
      }
      if (lifecycleState === "started") return;
      lifecycleState = "starting";
      try {
        if (!stateStore) {
          stateStore = StateStore.open({
            path: stateDatabasePath(config.stateBaseDir),
            clock: options.clock
          });
        }
        jobRepository ??= new JobRepository(stateStore);
        jobDispatcher = new JobDispatcher(
          jobRepository,
          spawnDurableWorker,
          {
            ownerId: `dispatcher:${process.pid}:${randomUUID()}`,
            config
          }
        );
        executionService = new ExecutionService({
          repository: jobRepository,
          acquireFreshness: async input => await acquireGeneration(freshnessProvidersFor(input)),
          bindingFacts,
          driverBinding: (candidate, generation) => {
            const exact = exactBindingFor(candidate.provider, candidate.operationId, candidate.driverId, generation);
            if (!exact) throw new Error("capability_unavailable: exact driver binding is unavailable");
            return exact.binding;
          },
          config,
          ...(runInProcessWorker ? {} : { handoffJob: handoffAcceptedJob }),
          ...(options.signal ? { signal: options.signal } : {})
        });
        sessionService ??= new SessionService(new SessionRepository(stateStore));
        if (!workersCancelled) await jobDispatcher.startupScan();
        try {
          jobRepository.pruneTerminalJobs?.();
        } catch {
          // Bounded pruning is best-effort startup maintenance; never block startup.
        }
        if (!workersCancelled) jobDispatcher.start();
        sessionStore.useService(sessionService);
        lifecycleState = "started";
      } catch (error) {
        await jobDispatcher?.stop();
        jobDispatcher = undefined;
        executionService = undefined;
        if (ownsStateStore && stateStore) {
          stateStore.close();
          stateStore = undefined;
          jobRepository = undefined;
          sessionService = undefined;
        }
        lifecycleState = "new";
        throw error;
      }
    });
  }

  async function cancelActiveWorkers(): Promise<void> {
    // 在串行等待 startup/scan 之前取消，否则启动重放中的 worker 会阻止退出清理。
    workersCancelled = true;
    const stopping = jobDispatcher?.stop();
    const jobIds = [...activeWorkerJobs];
    for (const jobId of jobIds) jobRepository?.requestCancellationById(jobId);
    await stopping;

    // This is an explicit cancellation path (used by CLI signal handling),
    // unlike ordinary MCP close. Give workers that this server dispatched a
    // short opportunity to observe the durable cancellation and close their
    // owned provider process group before the one-shot process exits.
    const terminal = new Set(["succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"]);
    const deadline = Date.now() + Math.min(5_000, Math.max(1_000, config.timeouts.idleMs + 2_000));
    let pending = jobIds;
    while (pending.length > 0 && Date.now() < deadline) {
      pending = pending.filter(jobId => {
        const current = jobRepository?.get(jobId);
        if (!current || terminal.has(current.state)) {
          activeWorkerJobs.delete(jobId);
          return false;
        }
        return true;
      });
      if (pending.length > 0) await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
  }

  async function close(): Promise<void> {
    return serialized(async () => {
      if (lifecycleState === "closed") return;
      lifecycleState = "closing";
      try {
        await jobDispatcher?.stop();
      } finally {
        jobDispatcher = undefined;
        executionService = undefined;
        try {
          if (ownsStateStore && stateStore) {
            stateStore.close();
            stateStore = undefined;
            jobRepository = undefined;
            sessionService = undefined;
          }
        } finally {
          try {
            await server.close();
          } finally {
            lifecycleState = "closed";
          }
        }
      }
    });
  }

  const gateway: GatewayServer = {
    server,
    sessionStore,
    config,
    discovery: discoveryFacade,
    get stateStore() { return stateStore; },
    get jobRepository() { return jobRepository; },
    get sessionService() { return sessionService; },
    get jobDispatcher() { return jobDispatcher; },
    get executionService() { return executionService; },
    startup,
    cancelActiveWorkers,
    close
  };
  return gateway;
}

export function createGatewayServer(options: GatewayServerOptions = {}): GatewayServer {
  return createGatewayServerInternal(options);
}

/** Test-only process-boundary seam; product callers cannot inject driver plumbing. */
export function createGatewayServerForTest(
  options: GatewayServerOptions,
  runtime: BuiltInExecutionDriverTestRuntime
): GatewayServer {
  if (options.executionDrivers || options.resolveExecutionDrivers) {
    throw new Error("Built-in test runtime cannot be combined with injected execution drivers");
  }
  return createGatewayServerInternal(options, runtime);
}
