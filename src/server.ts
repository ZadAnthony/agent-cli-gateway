import { createHash, randomUUID } from "node:crypto";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { defaultGatewayConfig, type NormalizedGatewayConfig } from "./config/schema.js";
import { CapabilityRegistry, unknownDiscoverySnapshot } from "./capabilities/registry.js";
import { MemoryDiscoveryCache } from "./discovery/cache.js";
import { fingerprint } from "./discovery/fingerprint.js";
import { DiscoveryManager } from "./discovery/manager.js";
import type { DiscoverySnapshot, NativeControlProbe } from "./discovery/types.js";
import type { CommandRunner, ProviderAdapterOptions } from "./providers/base.js";
import { driverEnforcementMatrix, type MatrixDriverId } from "./policy/enforcementMatrix.js";
import { createGatewayRouterAuthority } from "./routing/planStore.js";
import type { RouterCandidateInput, RouterPlanInput } from "./routing/types.js";
import { SessionStore } from "./sessions/store.js";
import { SessionRepository } from "./sessions/repository.js";
import { SessionService } from "./sessions/service.js";
import { EventRepository } from "./events/repository.js";
import {
  ExecutionService,
  ExecutionServiceError,
  type ExecutionCreateRequest,
  type ExecutionSessionBinding
} from "./execution/service.js";
import { runDurableInvocationWorker } from "./execution/durableInvocation.js";
import {
  type VerifiedExecutionDriver
} from "./execution/verifiedDriverCatalog.js";
import {
  DiscoveryGenerationOwner,
  type DiscoveryDriverGeneration
} from "./execution/freshnessGeneration.js";
import { detachedWorkerSpawner, JobDispatcher } from "./jobs/dispatcher.js";
import { computeJobPolicyRevision } from "./jobs/bootstrap.js";
import { JobRepository } from "./jobs/repository.js";
import {
  CATALOG_REVISION_SEED,
  DEFAULT_ROUTER_REVISION,
  GATEWAY_PACKAGE_VERSION,
  PROVIDER_ADAPTER_REVISION
} from "./jobs/runtimeRevisions.js";
import type { OperationSpec, WorkerSpawner } from "./jobs/types.js";
import {
  createBuiltInExecutionDrivers,
  createBuiltInExecutionDriversForTest,
  type BuiltInExecutionDriverTestRuntime
} from "./providers/drivers/builtins.js";
import { createCodexNativeControlProbe } from "./providers/drivers/codex/appServer.js";
import type { ProviderDriver } from "./providers/drivers/types.js";
import type { Router } from "./routing/router.js";
import { StateStore } from "./state/store.js";
import { registerTools } from "./tools/registerTools.js";
import type { ProviderId } from "./types.js";

export type ProviderAdapterOptionsById = Partial<Record<ProviderId, ProviderAdapterOptions>>;

export interface ExecutionBoundProviderSpec extends OperationSpec {
  executionBinding: Readonly<{
    version: 1;
    arguments: Readonly<Record<string, unknown>>;
    modelPolicy: "exact" | "provider_default";
    requestedModel: string | null;
    effort: string | null;
    contextTransferMode: "task_only" | "scoped" | "handoff";
    session: ExecutionSessionBinding | null;
  }>;
}

export interface GatewayServerOptions {
  config?: NormalizedGatewayConfig;
  sessionStore?: SessionStore;
  sessionService?: SessionService;
  eventRepository?: EventRepository;
  runner?: CommandRunner;
  discoveryRunner?: CommandRunner;
  discovery?: DiscoveryManager;
  nativeControlProbe?: NativeControlProbe;
  clock?: () => Date;
  routerRevision?: string;
  routePlanIdFactory?: () => string;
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
  readonly eventRepository: EventRepository | undefined;
  config: NormalizedGatewayConfig;
  discovery: DiscoveryManager;
  readonly stateStore: StateStore | undefined;
  readonly jobRepository: JobRepository | undefined;
  readonly jobDispatcher: JobDispatcher | undefined;
  readonly executionService: ExecutionService | undefined;
  startup(): Promise<DiscoverySnapshot>;
  cancelActiveWorkers(): Promise<void>;
  close(): Promise<void>;
}

function executionOperationIds(input: ExecutionCreateRequest): string[] {
  if (input.route.mode === "manual") return [input.route.operationId];
  if (input.publicOperation === "agent_continue") return ["agy.resume_session"];
  if (input.publicOperation === "agent_fork") return ["codex.fork_session"];
  return ["claude.request", "codex.request", "grok.request", "agy.request"];
}

// These are the ordinary prompt/continuation entrypoints.  Their route fact
// is the minimum capability needed to begin a turn; the normalized policy and
// provider argv remain the authority for actual workspace access.
const ORDINARY_AGENT_OPERATION_IDS = new Set([
  "claude.request", "codex.request", "grok.request", "agy.request",
  "claude.resume_session", "codex.resume_session", "grok.resume_session", "agy.resume_session"
]);

export function nativeToolRequirementsForOperation(operationId: string): string[] {
  if (operationId === "grok.x_search") {
    return ["x_search"];
  }
  if (operationId === "codex.web_search" || operationId === "grok.web_search") {
    return ["web_search"];
  }
  return [];
}

export function providerOptionsById(config: NormalizedGatewayConfig, runner?: CommandRunner): ProviderAdapterOptionsById {
  return Object.fromEntries(
    Object.entries(config.providers).map(([provider, providerConfig]) => [
      provider,
      {
        executable: providerConfig.binary,
        probeTimeoutMs: config.timeouts.healthMs,
        requestTimeoutMs: config.timeouts.requestMs,
        runner
      }
    ])
  ) as ProviderAdapterOptionsById;
}

function frozenData<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const nested of Reflect.ownKeys(value)) frozenData((value as Record<PropertyKey, unknown>)[nested], seen);
  return Object.freeze(value);
}

function sameEvidenceHashes(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function storedSessionBinding(value: unknown): ExecutionSessionBinding | undefined {
  if (value === undefined) return undefined;
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new Error("capability_drift: stored session binding is invalid");
  }
  const record = value as Record<string, unknown>;
  const allowed = [
    "gatewaySessionId", "provider", "providerFingerprint", "nativeSessionId", "nativeConversationId"
  ];
  if (Object.keys(record).some(key => !allowed.includes(key)) ||
      typeof record.gatewaySessionId !== "string" || typeof record.providerFingerprint !== "string" ||
      !["claude", "codex", "grok", "agy"].includes(String(record.provider)) ||
      (record.nativeSessionId !== undefined && typeof record.nativeSessionId !== "string") ||
      (record.nativeConversationId !== undefined && typeof record.nativeConversationId !== "string")) {
    throw new Error("capability_drift: stored session binding is invalid");
  }
  return frozenData(structuredClone(record) as unknown as ExecutionSessionBinding);
}

function promisedStructuredOutput(operationId: string, args: Record<string, unknown>): boolean {
  return operationId === "claude.structured_request" || operationId === "codex.review" ||
    operationId === "grok.x_search" || typeof args.jsonSchema === "string" ||
    typeof args.outputSchema === "string";
}

function sessionWorkspaceIdentity(cwd: string): string {
  return `sha256:${createHash("sha256").update(cwd, "utf8").digest("hex")}`;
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
  const routerRevision = options.routerRevision ?? DEFAULT_ROUTER_REVISION;
  const policyRevision = computeJobPolicyRevision(config);
  const catalogRevision = fingerprint({
    revision: CATALOG_REVISION_SEED,
    providers: config.providers,
    tools: config.tools
  });
  const sessionStore = options.sessionStore ?? new SessionStore();
  const suppliedSessionService = options.sessionService ?? options.sessionStore?.persistentService();
  if (options.sessionService && options.sessionStore?.persistentService() &&
      options.sessionService !== options.sessionStore.persistentService()) {
    throw new Error("Gateway sessionStore and sessionService use different SessionService instances");
  }
  const suppliedStores = [
    options.stateStore,
    options.jobRepository?.store,
    suppliedSessionService?.repository.store,
    options.eventRepository?.store
  ].filter((store): store is StateStore => Boolean(store));
  if (new Set(suppliedStores).size > 1) {
    throw new Error("Gateway durable services use different StateStore instances");
  }
  const ownsStateStore = suppliedStores.length === 0;
  let stateStore: StateStore | undefined = suppliedStores[0];
  let jobRepository = options.jobRepository;
  let sessionService = suppliedSessionService;
  let eventRepository = options.eventRepository;
  if (sessionService) sessionStore.useService(sessionService);
  let jobDispatcher: JobDispatcher | undefined;
  const activeWorkerJobs = new Set<string>();
  let workersCancelled = false;
  let executionService: ExecutionService | undefined;
  type LifecycleState = "new" | "starting" | "started" | "closing" | "closed";
  let lifecycleState: LifecycleState = "new";
  let startupSnapshot: DiscoverySnapshot | undefined;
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
  const { router, routePlanStore } = createGatewayRouterAuthority({
    routerRevision,
    providerOrder: config.routing.providerOrder,
    costClasses: config.routing.costClasses,
    clock: options.clock,
    idFactory: options.routePlanIdFactory
  });
  const server = new Server(
    {
      name: "agent-cli-gateway",
      version: GATEWAY_PACKAGE_VERSION
    },
    {
      instructions: "Delegate to an installed CLI with agent_run and an explicit provider and cwd. Runs are asynchronous by default: retain jobId, use job_wait (up to 60000 ms per wait), then job_result. Continue with the returned Gateway session id via agent_continue. nativeResume provides direct CLI handoff information. Use timeoutMs for a task's execution budget; a job_wait timeout does not cancel the task.",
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
  ): RouterCandidateInput[] {
    const capabilities = CapabilityRegistry.catalog(snapshot, config);
    const registered = new Set(capabilities.registeredOperations());
    const candidates = new Map<string, RouterCandidateInput>();
    for (const { driver, operation } of resolvedExecutionDrivers(generation)) {
      if (!operationIds.has(operation.operationId)) continue;
      const descriptor = capabilities.get(operation.operationId);
      if (!descriptor || descriptor.provider !== driver.descriptor.provider ||
          descriptor.maturity !== operation.maturity || descriptor.disposition !== operation.disposition) continue;
      const providerDiscovery = snapshot.providers[descriptor.provider];
      const ordinaryOperation = ORDINARY_AGENT_OPERATION_IDS.has(descriptor.operationId);
      const candidate: RouterCandidateInput = {
        provider: descriptor.provider,
        operationId: descriptor.operationId,
        driverId: driver.descriptor.driverId,
        availability: "available",
        maturity: operation.maturity,
        driverMaturity: driver.descriptor.driverMaturity,
        disposition: operation.disposition,
        registered: registered.has(descriptor.operationId),
        // Antigravity 1.1.0 has no accepted auth-status probe. Exact driver
        // verification already treats that absence as no auth prerequisite;
        // preserve the same fact at the router boundary.
        // Compatibility product path: inconclusive auth probes must not hard-block
        // routing once a driver was verified. Explicit missing still blocks.
        authentication: providerDiscovery.authentication === "unknown"
          ? "not_required"
          : providerDiscovery.authentication,
        requestedModelEligibility: providerDiscovery.requestedModel,
        inputModalities: descriptor.provider === "codex" ? ["text", "image"] : ["text"],
        operationRequirements: {
          sideEffect: ordinaryOperation ? "read_only" : descriptor.sideEffect,
          workspaceScope: ordinaryOperation || descriptor.sideEffect === "read_only" ? "none" : "workspace",
          networkDomains: ["modelEgress", "agentToolEgress"],
          tools: nativeToolRequirementsForOperation(descriptor.operationId)
        },
        policyDescriptor: driver.descriptor.access,
        nativeFallbackControl: driver.descriptor.model.nativeFallbackControl,
        actualModelVerification: driver.descriptor.model.actualModelVerification,
        uniqueCapabilityFit: 1,
        taskAffinity: 1,
        quality: 0.5,
        speed: 0.5
      };
      candidates.set(`${candidate.provider}\0${candidate.operationId}\0${candidate.driverId}`, candidate);
    }
    return [...candidates.values()];
  }

  function executionRouting(
    input: ExecutionCreateRequest,
    requestHash: string,
    generation?: DiscoveryDriverGeneration
  ): RouterPlanInput {
    const currentGeneration = generation ?? freshness.currentGeneration();
    const snapshot = currentGeneration?.snapshot;
    if (!snapshot) throw new Error("capability_unavailable: discovery has not started");
    const operationIds = new Set(executionOperationIds(input));
    const allowedProviders = config.routing.providerOrder.filter(provider => config.providers[provider].enabled);
    return {
      requestHash,
      catalogRevision: snapshot.revision,
      policyRevision,
      requestedPlanStorage: "process_local",
      candidates: exactCandidates(snapshot, operationIds, currentGeneration),
      policy: input.policy,
      requiredInputModalities: ["text"],
      modelPolicy: input.modelPolicy,
      ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
      preference: "balanced",
      ...(input.route.mode === "manual" ? { originProvider: input.route.provider } : {}),
      offloadPolicy: "allow_primary",
      allowedProviders,
      deniedProviders: config.routing.providerOrder.filter(provider => !allowedProviders.includes(provider)),
      experimentalOperationOptIns: config.tools.experimental
    };
  }

  function planExactControl(input: RouterPlanInput, generation?: DiscoveryDriverGeneration) {
      const currentGeneration = generation ?? freshness.currentGeneration();
      const snapshot = currentGeneration?.snapshot;
      if (!snapshot) throw new Error("capability_unavailable: discovery has not started");
      const candidates = exactCandidates(snapshot, ORDINARY_AGENT_OPERATION_IDS, currentGeneration);
      if (candidates.length === 0) {
        throw new Error("capability_unavailable: no verified exact execution driver is available");
      }
      return router.plan({
        ...input,
        candidates
      });
  }

  const exactControlRouter = {
    plan(input: RouterPlanInput) {
      return planExactControl(input);
    }
  } as unknown as Router;

  registerTools(server, {
    config,
    sessionStore,
    discovery: discoveryFacade,
    resolveJobRepository: () => lifecycleState === "started" ? jobRepository : undefined,
    resolveEventRepository: () => lifecycleState === "started" ? eventRepository : undefined,
    resolveExecutionService: () => lifecycleState === "started" ? executionService : undefined,
    resolveSessionService: () => lifecycleState === "started" ? sessionService : undefined,
    executionOperationAvailable,
    providerOptionsById: providerOptionsById(config, options.runner),
    artifactRevisions: {
      driver: PROVIDER_ADAPTER_REVISION,
      catalog: catalogRevision,
      router: router.routerRevision,
      policy: policyRevision
    },
    controlServices: () => {
      const snapshot = freshness.current() ?? unknownDiscoverySnapshot(config);
      const capabilities = CapabilityRegistry.catalog(snapshot, config);
      return {
        discovery: discoveryFacade,
        freshness: {
          acquire: async (providers: readonly ProviderId[]) => await acquireGeneration(providers),
          refresh: async () => await refreshGeneration()
        },
        planRoute: (input, generation) => planExactControl(input, generation),
        capabilities,
        router: exactControlRouter,
        status: () => {
          const generation = freshness.currentGeneration();
          const current = generation?.snapshot ?? freshness.current() ?? snapshot;
          const currentCapabilities = CapabilityRegistry.catalog(current as DiscoverySnapshot, config);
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
              }),
              router: router.routerRevision,
              policy: policyRevision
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
              ...(lastRefreshFailure ? { lastRefreshFailure } : {}),
              matrixRevision: fingerprint(driverEnforcementMatrix)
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
    if (input.route.mode === "manual") return [input.route.provider];
    return config.routing.providerOrder.filter(provider => config.providers[provider].enabled);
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
        policyRevision,
        repository: jobRepository,
        discovery: discoveryFacade,
        catalog: currentGenerationCatalog,
        acquireFreshness: async provider => await acquireGeneration([provider]),
        config,
        ...(sessionService ? { sessionService } : {}),
        ...(eventRepository ? { eventRepository } : {}),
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

  async function startup(): Promise<DiscoverySnapshot> {
    return serialized(async () => {
      if (lifecycleState === "closed" || lifecycleState === "closing") {
        throw new Error("Gateway runtime is closed");
      }
      if (lifecycleState === "started") return startupSnapshot!;
      lifecycleState = "starting";
      try {
        const snapshot = (await startupGeneration()).snapshot;
        if (!stateStore) {
          stateStore = StateStore.open({
            path: join(config.stateBaseDir, "state.sqlite"),
            backupDirectory: join(config.stateBaseDir, "backups"),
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
          router,
          routePlanStore,
          acquireFreshness: async input => await acquireGeneration(freshnessProvidersFor(input)),
          routing: executionRouting,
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
        eventRepository ??= new EventRepository(stateStore);
        if (!workersCancelled) await jobDispatcher.startupScan();
        if (!workersCancelled) jobDispatcher.start();
        sessionStore.useService(sessionService);
        startupSnapshot = snapshot;
        lifecycleState = "started";
        return snapshot;
      } catch (error) {
        await jobDispatcher?.stop();
        jobDispatcher = undefined;
        executionService = undefined;
        if (ownsStateStore && stateStore) {
          stateStore.close();
          stateStore = undefined;
          jobRepository = undefined;
          sessionService = undefined;
          eventRepository = undefined;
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
            eventRepository = undefined;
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
    get eventRepository() { return eventRepository; },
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
