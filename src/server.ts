import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { defaultGatewayConfig, type NormalizedGatewayConfig } from "./config/schema.js";
import { CapabilityRegistry, unknownDiscoverySnapshot } from "./capabilities/registry.js";
import { FileDiscoveryCache, type DiscoveryCache } from "./discovery/cache.js";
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
  executionContextManifestId,
  isExecutableOperation,
  type ExecutionCreateRequest,
  type ExecutionDriverBinding,
  type ExecutionSessionBinding
} from "./execution/service.js";
import { JobDispatcher } from "./jobs/dispatcher.js";
import { JobWorker } from "./jobs/worker.js";
import { computeJobPolicyRevision } from "./jobs/bootstrap.js";
import { JobRepository } from "./jobs/repository.js";
import {
  CATALOG_REVISION_SEED,
  DEFAULT_ROUTER_REVISION,
  GATEWAY_PACKAGE_VERSION,
  PROVIDER_ADAPTER_REVISION
} from "./jobs/runtimeRevisions.js";
import type { OperationSpec, WorkerSpawner } from "./jobs/types.js";
import { DriverRegistry } from "./providers/drivers/registry.js";
import {
  createBuiltInExecutionDrivers,
  createBuiltInExecutionDriversForTest,
  type BuiltInExecutionDriverTestRuntime
} from "./providers/drivers/builtins.js";
import { createCodexNativeControlProbe } from "./providers/drivers/codex/appServer.js";
import {
  driverFailureProcessCloseConfirmed,
  type DriverOperationDescriptor,
  type ProviderDriver
} from "./providers/drivers/types.js";
import { NormalizedExecutionPolicySchema } from "./policy/normalize.js";
import { knownSecrets } from "./security/redact.js";
import { sanitizeStructuredOutput } from "./tools/requestTools.js";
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
  discoveryCache?: DiscoveryCache;
  discoveryCachePath?: string;
  nativeControlProbe?: NativeControlProbe;
  clock?: () => Date;
  routerRevision?: string;
  routePlanIdFactory?: () => string;
  stateStore?: StateStore;
  jobRepository?: JobRepository;
  workerSpawner?: WorkerSpawner;
  executionDrivers?: readonly ProviderDriver[];
  resolveExecutionDrivers?: () => readonly ProviderDriver[];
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
  close(): Promise<void>;
}

const durableMatrixDrivers = new Set<MatrixDriverId>([
  "claude.headless", "codex.exec_review", "grok.headless", "agy.headless"
]);

function executionOperationIds(input: ExecutionCreateRequest): string[] {
  if (input.route.mode === "manual") return [input.route.operationId];
  if (input.publicOperation === "agent_continue") return ["agy.resume_session"];
  if (input.publicOperation === "agent_fork") return ["codex.fork_session"];
  return ["claude.request", "codex.request", "grok.request", "agy.request"];
}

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

function createGatewayServerInternal(
  options: GatewayServerOptions = {},
  builtInTestRuntime?: BuiltInExecutionDriverTestRuntime
): GatewayServer {
  if (options.executionDrivers && options.resolveExecutionDrivers) {
    throw new Error("Configure executionDrivers or resolveExecutionDrivers, not both");
  }
  if (options.workerSpawner) {
    throw new Error("Custom workerSpawner is incompatible with the exact unified execution worker");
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
    cache: options.discoveryCache ?? (
      options.discoveryCachePath ? new FileDiscoveryCache(options.discoveryCachePath) : undefined
    ),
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
  const builtInExecutionDrivers = options.executionDrivers || options.resolveExecutionDrivers
    ? undefined
    : builtInTestRuntime
      ? createBuiltInExecutionDriversForTest({ config, currentDiscovery: () => discovery.current() }, builtInTestRuntime)
      : createBuiltInExecutionDrivers({ config, currentDiscovery: () => discovery.current() });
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
      capabilities: {
        tools: {}
      }
    }
  );

  interface VerifiedExecutionDriver {
    driver: ProviderDriver;
    operation: DriverOperationDescriptor;
    binding: ExecutionDriverBinding;
  }
  let verifiedExecutionDrivers: readonly VerifiedExecutionDriver[] = [];
  let verifiedDriverRegistry: DriverRegistry | undefined;
  let verifiedDiscoveryRevision: string | undefined;

  async function verifyExecutionDrivers(snapshot: DiscoverySnapshot): Promise<void> {
    const configured = options.resolveExecutionDrivers?.() ?? options.executionDrivers ?? builtInExecutionDrivers ?? [];
    let registry: DriverRegistry;
    try { registry = new DriverRegistry(configured); } catch {
      verifiedExecutionDrivers = [];
      verifiedDriverRegistry = undefined;
      verifiedDiscoveryRevision = snapshot.revision;
      return;
    }
    const verified: VerifiedExecutionDriver[] = [];
    for (const driver of registry.list()) {
      const providerDiscovery = snapshot.providers[driver.descriptor.provider];
      const authenticationAccepted = providerDiscovery.authentication === "ready" ||
        providerDiscovery.authentication === "not_required" ||
        (driver.descriptor.provider === "agy" && providerDiscovery.authentication === "unknown") ||
        // Compatibility: an inconclusive auth probe must not permanently hide an
        // installed binary. Strict mode still requires ready/not_required (agy unknown).
        (config.executionMode === "compatibility" &&
          providerDiscovery.authentication === "unknown" &&
          providerDiscovery.binary === "present");
      if (!providerDiscovery.binaryIdentity || !authenticationAccepted) continue;
      let discoveryEvidence;
      try {
        discoveryEvidence = await driver.discover({
          snapshot,
          platform: process.platform,
          architecture: process.arch,
          matchMode: config.executionMode
        });
      } catch { continue; }
      if (!discoveryEvidence.supported || discoveryEvidence.provider !== driver.descriptor.provider ||
          discoveryEvidence.driverId !== driver.descriptor.driverId ||
          discoveryEvidence.revision !== driver.descriptor.revision ||
          discoveryEvidence.evidenceHashes.length === 0 ||
          discoveryEvidence.evidenceHashes.some(value => typeof value !== "string" || value.length === 0)) continue;
      for (const operation of driver.descriptor.operations) {
        if (!isExecutableOperation(operation.operationId) ||
            !durableMatrixDrivers.has(driver.descriptor.driverId as MatrixDriverId)) continue;
        try {
          const resolved = registry.resolve({
            provider: driver.descriptor.provider,
            driverId: driver.descriptor.driverId,
            driverRevision: driver.descriptor.revision,
            descriptorHash: driver.descriptor.evidence.descriptorHash,
            operationId: operation.operationId,
            platform: process.platform,
            architecture: process.arch,
            binarySha256: providerDiscovery.binaryIdentity.sha256,
            adapterRevision: PROVIDER_ADAPTER_REVISION,
            fingerprints: providerDiscovery.fingerprints,
            experimentalOperationOptIns: config.tools.enabled.filter(value => value.includes(".")),
            matchMode: config.executionMode
          });
          verified.push({
            driver: resolved,
            operation,
            binding: {
              descriptorHash: resolved.descriptor.evidence.descriptorHash,
              binarySha256: providerDiscovery.binaryIdentity.sha256,
              discoveryRevision: snapshot.revision,
              evidenceHashes: Object.freeze([...discoveryEvidence.evidenceHashes])
            }
          });
        } catch { /* fingerprint mismatch remains unavailable under the active match mode */ }
      }
    }
    verifiedExecutionDrivers = Object.freeze(verified);
    verifiedDriverRegistry = registry;
    verifiedDiscoveryRevision = snapshot.revision;
  }

  function resolvedExecutionDrivers(): readonly VerifiedExecutionDriver[] {
    const snapshot = discovery.current();
    return snapshot && snapshot.revision === verifiedDiscoveryRevision ? verifiedExecutionDrivers : [];
  }

  function executionOperationAvailable(operationId: string): boolean {
    return resolvedExecutionDrivers().some(item => item.operation.operationId === operationId);
  }

  function exactCandidates(snapshot: DiscoverySnapshot, operationIds: ReadonlySet<string>): RouterCandidateInput[] {
    const capabilities = CapabilityRegistry.catalog(snapshot, config);
    const registered = new Set(capabilities.registeredOperations());
    const candidates = new Map<string, RouterCandidateInput>();
    for (const { driver, operation } of resolvedExecutionDrivers()) {
      if (!operationIds.has(operation.operationId)) continue;
      const descriptor = capabilities.get(operation.operationId);
      if (!descriptor || descriptor.provider !== driver.descriptor.provider ||
          descriptor.maturity !== operation.maturity || descriptor.disposition !== operation.disposition) continue;
      const providerDiscovery = snapshot.providers[descriptor.provider];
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
          // Compatibility: prompt-first baseline requests route as read_only so
          // catalog floors that over-declare write side-effects do not block them.
          sideEffect: config.executionMode === "compatibility" && (
            descriptor.operationId === "claude.request" ||
            descriptor.operationId === "codex.request" ||
            descriptor.operationId === "grok.request" ||
            descriptor.operationId === "claude.resume_session" ||
            descriptor.operationId === "codex.resume_session" ||
            descriptor.operationId === "grok.resume_session"
          ) ? "read_only" : descriptor.sideEffect,
          workspaceScope: (
            (config.executionMode === "compatibility" && (
              descriptor.operationId === "claude.request" ||
              descriptor.operationId === "codex.request" ||
              descriptor.operationId === "grok.request" ||
              descriptor.operationId === "claude.resume_session" ||
              descriptor.operationId === "codex.resume_session" ||
              descriptor.operationId === "grok.resume_session"
            )) || descriptor.sideEffect === "read_only"
          ) ? "none" : "workspace",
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

  function executionRouting(input: ExecutionCreateRequest, requestHash: string): RouterPlanInput {
    const snapshot = discovery.current();
    if (!snapshot) throw new Error("capability_unavailable: discovery has not started");
    const operationIds = new Set(executionOperationIds(input));
    const allowedProviders = config.routing.providerOrder.filter(provider => config.providers[provider].enabled);
    return {
      requestHash,
      catalogRevision: snapshot.revision,
      policyRevision,
      requestedPlanStorage: "process_local",
      candidates: exactCandidates(snapshot, operationIds),
      policy: input.policy,
      requiredInputModalities: ["text"],
      modelPolicy: input.modelPolicy,
      ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
      preference: "balanced",
      ...(input.route.mode === "manual" ? { originProvider: input.route.provider } : {}),
      offloadPolicy: "allow_primary",
      allowedProviders,
      deniedProviders: config.routing.providerOrder.filter(provider => !allowedProviders.includes(provider)),
      experimentalOperationOptIns: config.tools.enabled.filter(value => value.includes("."))
    };
  }

  const exactControlRouter = {
    plan(input: RouterPlanInput) {
      const snapshot = discovery.current();
      if (!snapshot) throw new Error("capability_unavailable: discovery has not started");
      const candidates = exactCandidates(snapshot, new Set([
        "claude.request", "codex.request", "grok.request", "agy.request"
      ]));
      if (candidates.length === 0) {
        throw new Error("capability_unavailable: no verified exact execution driver is available");
      }
      return router.plan({
        ...input,
        candidates
      });
    }
  } as unknown as Router;

  registerTools(server, {
    config,
    sessionStore,
    resolveProviderFingerprint: provider => {
      const current = discovery.current()?.providers[provider];
      return fingerprint(current ? {
        binaryIdentity: current.binaryIdentity ?? null,
        fingerprints: current.fingerprints
      } : { provider, state: "unknown" });
    },
    artifactBaseDir: config.artifactBaseDir,
    discovery,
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
      const snapshot = discovery.current() ?? unknownDiscoverySnapshot(config);
      const capabilities = CapabilityRegistry.catalog(snapshot, config);
      // discovery_refresh must re-bind exact/compatibility drivers. Otherwise a new
      // discovery revision makes resolvedExecutionDrivers() return empty forever.
      const discoveryWithDriverReverify = {
        startup: () => discovery.startup(),
        current: () => discovery.current(),
        invalidate: (...args: Parameters<DiscoveryManager["invalidate"]>) => discovery.invalidate(...args),
        refresh: async () => {
          const refreshed = await discovery.refresh();
          await verifyExecutionDrivers(refreshed);
          return refreshed;
        }
      };
      return {
        discovery: discoveryWithDriverReverify as unknown as DiscoveryManager,
        capabilities,
        router: exactControlRouter,
        status: () => {
          const current = discovery.current() ?? snapshot;
          const currentCapabilities = CapabilityRegistry.catalog(current as DiscoverySnapshot, config);
          const providers = Object.values(current.providers);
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
              ready: providers.some(provider => provider.requestEligibility === "eligible"),
              eligibleProviders: providers
                .filter(provider => provider.requestEligibility === "eligible")
                .map(provider => provider.provider),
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
    driverId: string
  ): VerifiedExecutionDriver | undefined {
    return resolvedExecutionDrivers().find(item =>
      item.driver.descriptor.provider === provider && item.operation.operationId === operationId &&
      item.driver.descriptor.driverId === driverId
    );
  }

  async function runExactDriverWorker(request: Parameters<WorkerSpawner>[0]): Promise<void> {
    if (!jobRepository) throw new Error("capability_unavailable: durable job state is unavailable");
    await new JobWorker(jobRepository, {
      ownerId: `exact-worker:${process.pid}:${randomUUID()}`,
      config,
      execute: async context => {
        const spec = context.operation.spec;
        const verified = exactBindingFor(spec.provider, spec.operationId, spec.driverId);
        const snapshot = discovery.current();
        if (!verified || !snapshot || snapshot.revision !== verified.binding.discoveryRevision ||
            verified.driver.descriptor.revision !== spec.driverRevision || !verifiedDriverRegistry) {
          throw new Error("capability_unavailable: the exact bound driver is unavailable");
        }
        const providerDiscovery = snapshot.providers[spec.provider];
        if (!providerDiscovery.binaryIdentity) throw new Error("capability_unavailable: binary evidence is unavailable");
        const driver = verifiedDriverRegistry.resolve({
          provider: spec.provider,
          driverId: spec.driverId,
          driverRevision: spec.driverRevision,
          descriptorHash: verified.binding.descriptorHash,
          operationId: spec.operationId,
          platform: process.platform,
          architecture: process.arch,
          binarySha256: verified.binding.binarySha256,
          adapterRevision: PROVIDER_ADAPTER_REVISION,
          fingerprints: providerDiscovery.fingerprints,
          experimentalOperationOptIns: config.tools.enabled.filter(value => value.includes(".")),
          matchMode: config.executionMode
        });
        const liveEvidence = await driver.discover({
          snapshot,
          platform: process.platform,
          architecture: process.arch,
          matchMode: config.executionMode
        });
        if (!liveEvidence.supported || liveEvidence.provider !== spec.provider ||
            liveEvidence.driverId !== spec.driverId || liveEvidence.revision !== spec.driverRevision ||
            liveEvidence.evidenceHashes.length === 0 ||
            !sameEvidenceHashes(liveEvidence.evidenceHashes, verified.binding.evidenceHashes)) {
          throw new Error("capability_drift: exact driver discovery changed before execution");
        }
        const envelope = jobRepository!.executionEnvelope(context.job.jobId);
        const decision = envelope.routeDecision;
        if (!decision || Array.isArray(decision) || typeof decision !== "object") {
          throw new Error("capability_drift: route decision is unavailable");
        }
        const route = decision as Record<string, unknown>;
        const parsedPolicy = NormalizedExecutionPolicySchema.safeParse(route.executionAccessProfile);
        if (!parsedPolicy.success) throw new Error("capability_drift: route policy is invalid");
        const contextTransferMode = route.contextTransferMode;
        if (contextTransferMode !== "task_only" && contextTransferMode !== "scoped" &&
            contextTransferMode !== "handoff") throw new Error("capability_drift: context binding is invalid");
        const modelPolicy = route.modelPolicy;
        const requestedModel = route.requestedModel;
        const effort = route.effort;
        if ((modelPolicy !== "exact" && modelPolicy !== "provider_default") ||
            (requestedModel !== null && typeof requestedModel !== "string") ||
            (effort !== null && typeof effort !== "string") ||
            (modelPolicy === "exact" ? typeof requestedModel !== "string" : requestedModel !== null)) {
          throw new Error("capability_drift: route model binding is invalid");
        }
        const storedPayload = envelope.payload;
        if (!storedPayload || Array.isArray(storedPayload) || typeof storedPayload !== "object") {
          throw new Error("capability_drift: execution payload is invalid");
        }
        const sessionBinding = storedSessionBinding((storedPayload as Record<string, unknown>).sessionBinding);
        if (sessionBinding) {
          const currentSession = sessionService?.requireContinuable(sessionBinding.gatewaySessionId);
          if (!currentSession || currentSession.provider !== sessionBinding.provider ||
              currentSession.providerFingerprint !== sessionBinding.providerFingerprint ||
              currentSession.nativeSessionId !== sessionBinding.nativeSessionId ||
              currentSession.nativeConversationId !== sessionBinding.nativeConversationId) {
            throw new Error("session_continuation_unavailable: Gateway session binding changed before execution");
          }
        }
        const expectedManifest = executionContextManifestId({
          contextTransferMode,
          policy: parsedPolicy.data,
          modelPolicy,
          ...(requestedModel ? { requestedModel } : {}),
          ...(effort ? { effort } : {}),
          ...(sessionBinding ? { sessionBinding } : {})
        }, spec.executionCwd, context.operation.arguments, verified.binding);
        if (expectedManifest !== spec.contextManifestId) {
          throw new Error("capability_drift: exact driver/context binding changed");
        }
        const preparedSpec = frozenData({
          ...spec,
          executionBinding: {
            version: 1 as const,
            arguments: structuredClone(context.operation.arguments),
            modelPolicy,
            requestedModel,
            effort,
            contextTransferMode,
            session: sessionBinding ?? null
          }
        }) as ExecutionBoundProviderSpec;
        const invocation = await driver.prepare(preparedSpec, {
          policy: parsedPolicy.data,
          workspaceIdentity: spec.cwdIdentity,
          routeDecisionId: spec.routeDecisionId
        });
        let continuation: ReturnType<SessionService["beginContinuation"]> | undefined;
        let renewalTimer: NodeJS.Timeout | undefined;
        let renewalFailure: unknown;
        let renewalTail: Promise<void> = Promise.resolve();
        const continuationAbort = new AbortController();
        const isContinuationOp = spec.operationId === "agy.resume_session" ||
          spec.operationId === "claude.resume_session" ||
          spec.operationId === "codex.resume_session" ||
          spec.operationId === "grok.resume_session" ||
          spec.operationId === "codex.fork_session";
        if (sessionBinding && isContinuationOp) {
          const hasNative = Boolean(sessionBinding.nativeConversationId || sessionBinding.nativeSessionId);
          if (!sessionService || !hasNative) {
            throw new Error("session_continuation_unavailable: durable continuation state is unavailable");
          }
          continuation = sessionService.beginContinuation(sessionBinding.gatewaySessionId);
          if (continuation.session.provider !== sessionBinding.provider ||
              continuation.session.providerFingerprint !== sessionBinding.providerFingerprint ||
              continuation.session.nativeConversationId !== sessionBinding.nativeConversationId ||
              continuation.session.nativeSessionId !== sessionBinding.nativeSessionId) {
            sessionService.endContinuation(continuation);
            throw new Error("session_continuation_unavailable: Gateway session changed before execution");
          }
          renewalTimer = setInterval(() => {
            renewalTail = renewalTail.then(() => {
              if (continuation && renewalFailure === undefined) {
                continuation = sessionService!.renewContinuation(continuation);
              }
            }).catch(error => {
              renewalFailure ??= error;
              continuationAbort.abort(error);
            });
          }, sessionService.continuationRenewIntervalMs());
          renewalTimer.unref?.();
        }
        const executionSignal = continuation
          ? AbortSignal.any([context.signal, continuationAbort.signal])
          : context.signal;
        const assertContinuationLease = async (): Promise<void> => {
          await renewalTail;
          if (renewalFailure !== undefined) {
            throw new Error("session_continuation_unavailable: continuation lease was lost");
          }
        };
        try {
          await assertContinuationLease();
          if (!await context.authorizeProviderSpawn()) {
            throw new Error("capability_unavailable: provider spawn authority was revoked");
          }
          let raw;
          try {
            raw = await driver.execute(invocation, {
              emit: event => {
                // The durable worker owns the one public terminal event after
                // normalization, session persistence, and result storage all
                // succeed. A provider terminal frame is execution evidence,
                // not authority to close the Gateway job early.
                if (event.kind === "completed") return;
                eventRepository?.append({
                  jobId: context.job.jobId,
                  kind: event.kind,
                  observedAt: event.observedAt,
                  ...(event.nativeEventId ? { nativeEventId: event.nativeEventId } : {}),
                  payload: structuredClone(event.payload) as Record<string, unknown>
                });
              }
            }, executionSignal);
          } catch (error) {
            if (driverFailureProcessCloseConfirmed(error)) context.recordProcessCloseConfirmed();
            throw error;
          }
          // Resolution is the ordinary exact-driver lifecycle boundary. A
          // rejected execution reaches this point only through the typed
          // confirmation path above.
          context.recordProcessCloseConfirmed();
          await assertContinuationLease();
          const normalized = await driver.normalize(raw, spec.operationId);
          if (normalized.provider !== spec.provider || normalized.driverId !== spec.driverId ||
              normalized.operationId !== spec.operationId) {
            throw new Error("capability_drift: normalized driver identity changed");
          }
          if (modelPolicy === "exact" && driver.descriptor.model.actualModelVerification &&
              normalized.actualModel !== requestedModel) {
            throw new Error("model_binding_unverifiable: normalized actual model disagrees with the exact route");
          }
          let gatewaySessionId: string | undefined;
          if (normalized.nativeSessionId && !driver.descriptor.sessions.nativeIdCapture) {
            throw new Error("capability_drift: driver returned an unverified native session identity");
          }
          if (sessionBinding && isContinuationOp) {
            if (!sessionService || !continuation) {
              throw new Error("session_continuation_unavailable: continuation state is unavailable");
            }
            const expectedNative = sessionBinding.nativeConversationId ?? sessionBinding.nativeSessionId;
            if (normalized.nativeSessionId !== undefined && expectedNative &&
                normalized.nativeSessionId !== expectedNative) {
              throw new Error("session_continuation_unavailable: continuation identity changed");
            }
            if (renewalTimer) clearInterval(renewalTimer);
            renewalTimer = undefined;
            await assertContinuationLease();
            gatewaySessionId = sessionService.commitContinuationNativeIdentity(continuation, {
              ...(sessionBinding.nativeConversationId
                ? { nativeConversationId: sessionBinding.nativeConversationId }
                : {}),
              ...(sessionBinding.nativeSessionId
                ? { nativeSessionId: sessionBinding.nativeSessionId }
                : {}),
              verified: true
            }).gatewaySessionId;
          } else if (normalized.nativeSessionId) {
          if (spec.operationId === "codex.fork_session" && normalized.nativeSessionId === sessionBinding?.nativeConversationId) {
            throw new Error("session_continuation_unavailable: Codex did not create a distinct fork session");
          }
          const existing = sessionService?.get(context.job.jobId);
          const nativeIds = spec.provider === "codex" || spec.provider === "agy"
            ? { nativeConversationId: normalized.nativeSessionId }
            : { nativeSessionId: normalized.nativeSessionId };
          if (existing) {
            if (existing.provider !== spec.provider || existing.nativeSessionId !== nativeIds.nativeSessionId ||
                existing.nativeConversationId !== nativeIds.nativeConversationId) {
              throw new Error("capability_drift: persisted Gateway session identity changed");
            }
            gatewaySessionId = existing.gatewaySessionId;
          } else {
            if (!sessionService) throw new Error("capability_unavailable: durable session state is unavailable");
            gatewaySessionId = sessionService.create({
              gatewaySessionId: context.job.jobId,
              provider: spec.provider,
              ...nativeIds,
              nativeIdentityVerified: true,
              driverId: spec.driverId,
              workspaceIdentity: sessionWorkspaceIdentity(spec.executionCwd),
              modelPolicy,
              requestedModel,
              actualModel: normalized.actualModel ?? null,
              effort,
              executionAccessProfile: {
                workspaceScope: parsedPolicy.data.workspaceScope,
                memory: parsedPolicy.data.memory,
                sandboxStrength: parsedPolicy.data.requiredSandboxStrength,
                sideEffect: parsedPolicy.data.sideEffect
              },
              policyRevision: spec.policyRevision,
              providerFingerprint: verified.binding.descriptorHash,
              contextManifestId: spec.contextManifestId,
              sensitivity: parsedPolicy.data.sensitivity,
              origin: "gateway_created"
            }).gatewaySessionId;
          }
          }
          const providerWarnings = normalized.warnings.map(warning => ({ code: warning.code, message: warning.message }));
          let publicStructured: unknown;
          if (normalized.structured !== undefined) {
            try {
              publicStructured = sanitizeStructuredOutput(
                spec.operationId,
                normalized.structured,
                knownSecrets([]),
                context.operation.arguments
              );
            } catch (error) {
              if (promisedStructuredOutput(spec.operationId, context.operation.arguments) || typeof normalized.text !== "string") {
                throw error;
              }
              providerWarnings.push({
                code: "structured_output_degraded",
                message: "Optional structured output was invalid and has been omitted."
              });
            }
          }
          const metadata = {
            ...(typeof normalized.actualModel === "string" ? { actualModel: normalized.actualModel } : {}),
            ...(gatewaySessionId ? { session: { gatewaySessionId } } : {})
          };
          return {
            structuredContent: {
              ok: true,
              ...(typeof normalized.text === "string" ? { text: normalized.text } : {}),
              ...(publicStructured === undefined ? {} : { structured: publicStructured }),
              warnings: providerWarnings,
              ...(Object.keys(metadata).length === 0 ? {} : { metadata })
            }
          };
        } finally {
          if (renewalTimer) clearInterval(renewalTimer);
          await renewalTail;
          if (continuation && sessionService) sessionService.endContinuation(continuation);
        }
      }
    }).run(request.jobId, request.fence);
  }

  async function startup(): Promise<DiscoverySnapshot> {
    return serialized(async () => {
      if (lifecycleState === "closed" || lifecycleState === "closing") {
        throw new Error("Gateway runtime is closed");
      }
      if (lifecycleState === "started") return startupSnapshot!;
      lifecycleState = "starting";
      try {
        const snapshot = await discovery.startup();
        await verifyExecutionDrivers(snapshot);
        if (!stateStore) {
          stateStore = StateStore.open({
            path: join(config.stateBaseDir, "state.sqlite"),
            backupDirectory: join(config.stateBaseDir, "backups"),
            clock: options.clock
          });
        }
        jobRepository ??= new JobRepository(stateStore);
        executionService = new ExecutionService({
          repository: jobRepository,
          router,
          routePlanStore,
          routing: executionRouting,
          driverBinding: candidate => {
            const exact = exactBindingFor(candidate.provider, candidate.operationId, candidate.driverId);
            if (!exact) throw new Error("capability_unavailable: exact driver binding is unavailable");
            return exact.binding;
          },
          config
        });
        sessionService ??= new SessionService(new SessionRepository(stateStore));
        eventRepository ??= new EventRepository(stateStore);
        jobDispatcher = new JobDispatcher(
          jobRepository,
          runExactDriverWorker,
          {
            ownerId: `dispatcher:${process.pid}:${randomUUID()}`,
            config
          }
        );
        await jobDispatcher.startupScan();
        jobDispatcher.start();
        sessionStore.useService(sessionService);
        startupSnapshot = snapshot;
        lifecycleState = "started";
        return snapshot;
      } catch (error) {
        await jobDispatcher?.stop();
        jobDispatcher = undefined;
        executionService = undefined;
        verifiedExecutionDrivers = [];
        verifiedDriverRegistry = undefined;
        verifiedDiscoveryRevision = undefined;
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

  async function close(): Promise<void> {
    return serialized(async () => {
      if (lifecycleState === "closed") return;
      lifecycleState = "closing";
      try {
        await jobDispatcher?.stop();
      } finally {
        jobDispatcher = undefined;
        executionService = undefined;
        verifiedExecutionDrivers = [];
        verifiedDriverRegistry = undefined;
        verifiedDiscoveryRevision = undefined;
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
    discovery,
    get stateStore() { return stateStore; },
    get jobRepository() { return jobRepository; },
    get sessionService() { return sessionService; },
    get eventRepository() { return eventRepository; },
    get jobDispatcher() { return jobDispatcher; },
    get executionService() { return executionService; },
    startup,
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
