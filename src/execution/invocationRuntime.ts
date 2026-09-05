import type { OperationSpec } from "../jobs/types.js";
import { InvocationProcessHost, type InvocationProcessAuthority } from "../process/invocationProcessHost.js";
import type {
  DriverEventSink,
  ProviderDriver
} from "../providers/drivers/types.js";
import {
  freezeInvocationData,
  type BoundInvocationV1,
  type InvocationOutcome
} from "./invocationTypes.js";

export interface InvocationRuntimeRequest {
  readonly bound: BoundInvocationV1;
  readonly driver: ProviderDriver;
  readonly signal: AbortSignal;
  readonly processAuthority: InvocationProcessAuthority;
  readonly events?: DriverEventSink;
}

/**
 * The single production owner of provider prepare/execute/normalize. Durable
 * callers construct a BoundInvocation and handle persistence around this pure
 * invocation boundary; this class does not know about repositories or jobs.
 */
export class InvocationRuntime {
  async invoke(request: InvocationRuntimeRequest): Promise<InvocationOutcome> {
    const host = new InvocationProcessHost(
      request.processAuthority,
      request.bound.driver.binaryIdentity
    );
    try {
      this.assertDriverBinding(request.bound, request.driver);
      const spec = driverSpecFor(request.bound);
      const invocation = await request.driver.prepare(spec, {
        policy: request.bound.policy,
        workspaceIdentity: request.bound.cwd.cwdIdentity,
        routeDecisionId: request.bound.context.routeDecisionId
      });
      if (invocation.command.timeoutMs !== request.bound.limits.timeoutMs ||
          invocation.command.maxOutputBytes !== request.bound.limits.maxOutputBytes) {
        throw new Error("capability_drift: prepared command limits differ from the frozen invocation");
      }
      const raw = await request.driver.execute(
        invocation,
        request.events ?? { emit() {} },
        request.signal,
        host
      );
      const normalized = await request.driver.normalize(raw, request.bound.operationId);
      if (normalized.provider !== request.bound.provider ||
          normalized.driverId !== request.bound.driver.driverId ||
          normalized.operationId !== request.bound.operationId) {
        throw new Error("capability_drift: normalized driver identity changed");
      }
      return freezeInvocationData({
        ok: true as const,
        result: normalized,
        processDisposition: host.disposition()
      });
    } catch (error) {
      return freezeInvocationData({
        ok: false as const,
        error,
        processDisposition: host.disposition()
      });
    }
  }

  private assertDriverBinding(bound: BoundInvocationV1, driver: ProviderDriver): void {
    if (driver.descriptor.provider !== bound.provider ||
        driver.descriptor.driverId !== bound.driver.driverId ||
        driver.descriptor.revision !== bound.driver.driverRevision ||
        driver.descriptor.evidence.descriptorHash !== bound.driver.descriptorHash ||
        (bound.driver.binarySha256 !== undefined && !driver.descriptor.supportedBuilds.some(build =>
          // Compatibility descriptors intentionally advertise a soft build.
          // DurableInvocationAdapter has already re-resolved that live
          // candidate and re-proven its manifest; strict descriptors still
          // require the frozen SHA to match exactly here.
          (build.binarySha256 === bound.driver.binarySha256 || build.binarySha256 === "compat-any-binary") &&
          build.adapterRevision === bound.driver.adapterRevision
        )) ||
        !driver.descriptor.operations.some(operation => operation.operationId === bound.operationId)) {
      throw new Error("capability_unavailable: the frozen driver binding is unavailable");
    }
  }
}

/**
 * Driver implementations still consume the historic operation-shaped object.
 * This conversion is deliberately internal to InvocationRuntime: the public
 * BoundInvocation contract does not import or expose jobs/* types.
 */
function driverSpecFor(bound: BoundInvocationV1): OperationSpec {
  return freezeInvocationData({
    contractVersion: bound.context.contractVersion,
    stateSchemaVersion: bound.context.stateSchemaVersion,
    version: bound.context.operationSpecVersion,
    gatewayPackageVersion: bound.driver.gatewayPackageVersion,
    workerPackageVersion: bound.driver.workerPackageVersion,
    adapterId: bound.driver.adapterId,
    adapterRevision: bound.driver.adapterRevision,
    operationId: bound.operationId,
    provider: bound.provider,
    driverId: bound.driver.driverId,
    driverRevision: bound.driver.driverRevision,
    catalogRevision: bound.context.catalogRevision,
    routerRevision: bound.context.routerRevision,
    routeDecisionId: bound.context.routeDecisionId,
    contextManifestId: bound.context.contextManifestId,
    policyRevision: bound.context.policyRevision,
    executionConfigRevision: bound.context.executionConfigRevision,
    executionCwd: bound.cwd.executionCwd,
    cwdIdentity: bound.cwd.cwdIdentity,
    payloadId: bound.context.payloadId,
    argumentDigest: bound.context.argumentDigest,
    executionBinding: {
      version: 1 as const,
      arguments: structuredClone(bound.arguments),
      modelPolicy: bound.model.policy,
      requestedModel: bound.model.requestedModel,
      effort: bound.model.effort,
      session: bound.session === null ? null : structuredClone(bound.session)
    }
  }) as OperationSpec;
}
