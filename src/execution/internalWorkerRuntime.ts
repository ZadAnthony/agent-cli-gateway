import { randomUUID } from "node:crypto";

import type { NormalizedGatewayConfig } from "../config/schema.js";
import { MemoryDiscoveryCache } from "../discovery/cache.js";
import { DiscoveryManager } from "../discovery/manager.js";
import { EventRepository } from "../events/repository.js";
import type { OperationRegistry } from "../jobs/operationRegistry.js";
import { JobRepository } from "../jobs/repository.js";
import { PROVIDER_ADAPTER_REVISION } from "../jobs/runtimeRevisions.js";
import { createBuiltInExecutionDrivers } from "../providers/drivers/builtins.js";
import { createCodexNativeControlProbe } from "../providers/drivers/codex/appServer.js";
import { SessionRepository } from "../sessions/repository.js";
import { SessionService } from "../sessions/service.js";
import { runDurableInvocationWorker } from "./durableInvocation.js";
import { VerifiedDriverCatalog } from "./verifiedDriverCatalog.js";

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
): Promise<void> {
  const { config, repository } = request;
  const discovery = new DiscoveryManager({
    cache: new MemoryDiscoveryCache(),
    nativeControlProbe: createCodexNativeControlProbe({
      executable: config.providers.codex.binary,
      cwd: process.cwd(),
      timeoutMs: config.timeouts.healthMs,
      enabled: config.providers.codex.enabled
    }),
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
    adapterRevision: PROVIDER_ADAPTER_REVISION
  });
  const drivers = createBuiltInExecutionDrivers({ config, currentDiscovery: () => discovery.current() });
  const catalog = new VerifiedDriverCatalog({ config, resolveDrivers: () => drivers });
  const snapshot = await discovery.startup();
  await catalog.verify(snapshot);
  const sessionService = new SessionService(new SessionRepository(repository.store));
  const eventRepository = new EventRepository(repository.store);
  await runDurableInvocationWorker({
    jobId: request.jobId,
    fence: request.fence,
    ownerId: request.ownerId ?? `internal-worker:${process.pid}:${randomUUID()}`,
    policyRevision: request.policyRevision,
    repository,
    discovery,
    catalog,
    config,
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
