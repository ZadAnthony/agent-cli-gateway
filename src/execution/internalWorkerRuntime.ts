import { randomUUID } from "node:crypto";

import { isNodeTimerDelayMs, type NormalizedGatewayConfig } from "../config/schema.js";
import { MemoryDiscoveryCache } from "../discovery/cache.js";
import { DiscoveryManager } from "../discovery/manager.js";
import { EventRepository } from "../events/repository.js";
import type { OperationRegistry } from "../jobs/operationRegistry.js";
import { JobRepository } from "../jobs/repository.js";
import type { DurableJobRecord } from "../jobs/types.js";
import { PROVIDER_ADAPTER_REVISION } from "../jobs/runtimeRevisions.js";
import { createBuiltInExecutionDrivers } from "../providers/drivers/builtins.js";
import { createCodexNativeControlProbe } from "../providers/drivers/codex/appServer.js";
import { SessionRepository } from "../sessions/repository.js";
import { SessionService } from "../sessions/service.js";
import { runDurableInvocationWorker } from "./durableInvocation.js";
import type { DiscoveryDriverGeneration } from "./freshnessGeneration.js";
import { VerifiedDriverCatalog } from "./verifiedDriverCatalog.js";
import type { ProviderId } from "../types.js";

function persistedProvider(repository: JobRepository, jobId: string): ProviderId | undefined {
  const operationSpec = repository.get(jobId)?.operationSpec;
  if (!operationSpec || Array.isArray(operationSpec) || typeof operationSpec !== "object") return undefined;
  const provider = (operationSpec as Record<string, unknown>).provider;
  return provider === "claude" || provider === "codex" || provider === "grok" || provider === "agy"
    ? provider
    : undefined;
}

function persistedExecutionTimeoutMs(repository: JobRepository, jobId: string): number | undefined {
  const payload = repository.executionEnvelope(jobId).payload;
  if (!payload || Array.isArray(payload) || typeof payload !== "object") return undefined;
  const limits = (payload as Record<string, unknown>).executionLimits;
  if (!limits || Array.isArray(limits) || typeof limits !== "object") return undefined;
  const timeoutMs = (limits as Record<string, unknown>).timeoutMs;
  return isNodeTimerDelayMs(timeoutMs) ? timeoutMs : undefined;
}

export interface InternalDurableWorkerRequest {
  readonly jobId: string;
  readonly fence: number;
  readonly config: NormalizedGatewayConfig;
  readonly policyRevision: string;
  readonly repository: JobRepository;
  readonly ownerId?: string;
}

/**
 * Isolated test seam for the detached wrapper. It accepts an already verified
 * fake catalog but still executes the identical durable worker assembly used
 * by server and production internal-worker bootstraps.
 */
export interface InternalDurableWorkerTestRuntime {
  readonly discovery: Pick<DiscoveryManager, "current">;
  readonly catalog: Pick<VerifiedDriverCatalog, "resolveBound">;
  readonly sessionService?: SessionService;
  readonly eventRepository?: EventRepository;
  readonly registry?: OperationRegistry;
}

/**
 * Hidden worker bootstrap deliberately opens an existing durable job only. It
 * uses the same verified catalog, InvocationRuntime-backed adapter, session
 * service, and event owner as the server worker; it never creates a second
 * ExecutionService job and has no legacy request-tool executor fallback.
 */
export async function runInternalDurableWorker(
  request: InternalDurableWorkerRequest
): Promise<DurableJobRecord> {
  const { config, repository } = request;
  // Drivers close over requestMs while they are assembled. New durable jobs
  // persist that value, so reconstruct the driver with the job's immutable
  // budget while retaining the original config for OperationRegistry's bound
  // executionConfigRevision.
  const executionTimeoutMs = persistedExecutionTimeoutMs(repository, request.jobId);
  const driverConfig = executionTimeoutMs === undefined
    ? config
    : {
        ...config,
        timeouts: { ...config.timeouts, requestMs: executionTimeoutMs }
      };
  // A detached turn already has one durable route.  Do not make it wait for
  // discovery or native-control probes for unrelated provider CLIs.
  const selectedProvider = persistedProvider(repository, request.jobId);
  const selectedEnabled = selectedProvider !== undefined && config.providers[selectedProvider].enabled;
  const discovery = new DiscoveryManager({
    cache: new MemoryDiscoveryCache(),
    nativeControlProbe: createCodexNativeControlProbe({
      executable: config.providers.codex.binary,
      cwd: process.cwd(),
      timeoutMs: config.timeouts.healthMs,
      enabled: selectedProvider === "codex" && selectedEnabled
    }),
    executables: Object.fromEntries(
      Object.entries(config.providers).map(([provider, providerConfig]) => [provider, providerConfig.binary])
    ),
    enabled: Object.fromEntries(
      Object.keys(config.providers).map(provider => [
        provider,
        provider === selectedProvider && selectedEnabled
      ])
    ),
    requestedModels: Object.fromEntries(
      Object.entries(config.providers)
        .filter(([provider, providerConfig]) => provider === selectedProvider && providerConfig.model !== undefined)
        .map(([provider, providerConfig]) => [provider, providerConfig.model])
    ),
    timeoutMs: config.timeouts.healthMs,
    adapterRevision: PROVIDER_ADAPTER_REVISION
  });
  const drivers = createBuiltInExecutionDrivers({ config: driverConfig, currentDiscovery: () => discovery.current() })
    .filter(driver => driver.descriptor.provider === selectedProvider);
  const catalog = new VerifiedDriverCatalog({ config: driverConfig, resolveDrivers: () => drivers });
  const sessionService = new SessionService(new SessionRepository(repository.store));
  const eventRepository = new EventRepository(repository.store);
  let freshness: Promise<DiscoveryDriverGeneration> | undefined;
  const acquireFreshness = async (provider: ProviderId): Promise<DiscoveryDriverGeneration> => {
    // Discovery may take longer than the dispatch lease. Start it only from
    // JobWorker preflight, after that worker has exchanged the dispatch lease
    // and installed its short-lease heartbeat. A failed probe then follows the
    // normal preflight failure path to a durable terminal result.
    if (provider !== selectedProvider) {
      throw new Error("capability_unavailable: persisted provider is unavailable to this worker");
    }
    freshness ??= (async () => {
      const snapshot = await discovery.startup();
      await catalog.verify(snapshot);
      return { snapshot, catalog };
    })();
    return await freshness;
  };
  return await runDurableInvocationWorker({
    jobId: request.jobId,
    fence: request.fence,
    ownerId: request.ownerId ?? `internal-worker:${process.pid}:${randomUUID()}`,
    policyRevision: request.policyRevision,
    repository,
    discovery,
    catalog,
    acquireFreshness,
    config: driverConfig,
    registryConfig: config,
    sessionService,
    eventRepository
  });
}

export async function runInternalDurableWorkerForTest(
  request: InternalDurableWorkerRequest,
  runtime: InternalDurableWorkerTestRuntime
) {
  return await runDurableInvocationWorker({
    jobId: request.jobId,
    fence: request.fence,
    ownerId: request.ownerId ?? `internal-worker-test:${process.pid}:${randomUUID()}`,
    policyRevision: request.policyRevision,
    repository: request.repository,
    discovery: runtime.discovery,
    catalog: runtime.catalog,
    config: request.config,
    ...(runtime.sessionService ? { sessionService: runtime.sessionService } : {}),
    ...(runtime.eventRepository ? { eventRepository: runtime.eventRepository } : {}),
    ...(runtime.registry ? { registry: runtime.registry } : {}),
    allowProcessFreeSuccessForTest: true
  });
}
