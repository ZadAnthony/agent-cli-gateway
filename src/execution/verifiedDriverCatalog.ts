import type { NormalizedGatewayConfig } from "../config/schema.js";
import type { DiscoverySnapshot } from "../discovery/types.js";
import { providerDiscoveryRevision } from "../discovery/fingerprint.js";
import { isExecutableOperation, type ExecutionDriverBinding } from "./service.js";
import { PROVIDER_ADAPTER_REVISION } from "../jobs/runtimeRevisions.js";
import type { OperationSpec } from "../jobs/types.js";
import { DriverRegistry } from "../providers/drivers/registry.js";
import type {
  DriverOperationDescriptor,
  ProviderDriver
} from "../providers/drivers/types.js";
import type { ProviderId } from "../types.js";

const DURABLE_DRIVER_IDS = new Set([
  "claude.headless", "codex.exec_review", "grok.headless", "agy.headless"
]);

export interface VerifiedExecutionDriver {
  readonly driver: ProviderDriver;
  readonly operation: DriverOperationDescriptor;
  readonly binding: ExecutionDriverBinding;
}

export interface VerifiedDriverCatalogOptions {
  readonly config: NormalizedGatewayConfig;
  readonly resolveDrivers: () => readonly ProviderDriver[];
}

function sameEvidenceHashes(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * One verified catalog is the only source of a driver candidate. It deliberately
 * never attempts to reconstruct a driver binding from a persisted manifest
 * hash: current verified facts are a candidate, and the durable adapter proves
 * that candidate by recomputing the stored manifest before invocation.
 */
export class VerifiedDriverCatalog {
  private registry: DriverRegistry | undefined;
  private verified: readonly VerifiedExecutionDriver[] = [];
  private discoveryRevision: string | undefined;

  constructor(private readonly options: VerifiedDriverCatalogOptions) {}

  clear(): void {
    this.registry = undefined;
    this.verified = [];
    this.discoveryRevision = undefined;
  }

  async verify(snapshot: DiscoverySnapshot): Promise<void> {
    let registry: DriverRegistry;
    try {
      registry = new DriverRegistry(this.options.resolveDrivers());
    } catch {
      this.clear();
      this.discoveryRevision = snapshot.revision;
      return;
    }
    const verified: VerifiedExecutionDriver[] = [];
    for (const driver of registry.list()) {
      if (!this.options.config.providers[driver.descriptor.provider].enabled) continue;
      const providerDiscovery = snapshot.providers[driver.descriptor.provider];
      // Compatibility can run despite stale or incomplete probes, but an
      // explicit binary-not-found result is still a concrete inability to
      // invoke this provider.
      if (providerDiscovery.binary === "missing") continue;
      let discoveryEvidence;
      try {
        discoveryEvidence = await driver.discover({
          snapshot,
          platform: process.platform,
          architecture: process.arch
        });
      } catch { continue; }
      if (discoveryEvidence.provider !== driver.descriptor.provider ||
          discoveryEvidence.driverId !== driver.descriptor.driverId ||
          discoveryEvidence.revision !== driver.descriptor.revision ||
          discoveryEvidence.evidenceHashes.length === 0 ||
          discoveryEvidence.evidenceHashes.some(value => typeof value !== "string" || value.length === 0)) continue;
      for (const operation of driver.descriptor.operations) {
        if (!isExecutableOperation(operation.operationId) || !DURABLE_DRIVER_IDS.has(driver.descriptor.driverId)) continue;
        try {
          const resolved = registry.resolve({
            provider: driver.descriptor.provider,
            driverId: driver.descriptor.driverId,
            driverRevision: driver.descriptor.revision,
            descriptorHash: driver.descriptor.evidence.descriptorHash,
            operationId: operation.operationId,
            platform: process.platform,
            architecture: process.arch,
            ...(providerDiscovery.binaryIdentity ? { binarySha256: providerDiscovery.binaryIdentity.sha256 } : {}),
            adapterRevision: PROVIDER_ADAPTER_REVISION,
            fingerprints: providerDiscovery.fingerprints,
            experimentalOperationOptIns: this.options.config.tools.experimental
          });
          verified.push(Object.freeze({
            driver: resolved,
            operation,
            binding: Object.freeze({
              descriptorHash: resolved.descriptor.evidence.descriptorHash,
              ...(providerDiscovery.binaryIdentity ? { binarySha256: providerDiscovery.binaryIdentity.sha256 } : {}),
              ...(providerDiscovery.binaryIdentity ? {
                binaryIdentity: Object.freeze({ ...providerDiscovery.binaryIdentity })
              } : {}),
              discoveryRevision: providerDiscoveryRevision(providerDiscovery),
              evidenceHashes: Object.freeze([...discoveryEvidence.evidenceHashes])
            })
          }));
        } catch { /* a mismatched current fact is simply unavailable */ }
      }
    }
    this.registry = registry;
    this.verified = Object.freeze(verified);
    this.discoveryRevision = snapshot.revision;
  }

  candidates(snapshot: DiscoverySnapshot | undefined): readonly VerifiedExecutionDriver[] {
    return snapshot && snapshot.revision === this.discoveryRevision ? this.verified : [];
  }

  bindingFor(provider: ProviderId, operationId: string, driverId: string): VerifiedExecutionDriver | undefined {
    return this.verified.find(candidate =>
      candidate.driver.descriptor.provider === provider &&
      candidate.operation.operationId === operationId &&
      candidate.driver.descriptor.driverId === driverId
    );
  }

  /** Return a unique live candidate only after re-verifying discovery evidence. */
  async resolveBound(
    spec: OperationSpec,
    snapshot: DiscoverySnapshot | undefined
  ): Promise<VerifiedExecutionDriver | undefined> {
    if (!snapshot || snapshot.revision !== this.discoveryRevision || !this.registry) return undefined;
    const matches = this.verified.filter(candidate =>
      candidate.driver.descriptor.provider === spec.provider &&
      candidate.operation.operationId === spec.operationId &&
      candidate.driver.descriptor.driverId === spec.driverId &&
      candidate.driver.descriptor.revision === spec.driverRevision
    );
    if (matches.length !== 1) return undefined;
    const candidate = matches[0]!;
    const providerDiscovery = snapshot.providers[spec.provider];
    if (providerDiscovery.binary === "missing") return undefined;
    let driver: ProviderDriver;
    try {
      driver = this.registry.resolve({
        provider: spec.provider,
        driverId: spec.driverId,
        driverRevision: spec.driverRevision,
        descriptorHash: candidate.binding.descriptorHash,
        operationId: spec.operationId,
        platform: process.platform,
        architecture: process.arch,
        ...(candidate.binding.binarySha256 ? { binarySha256: candidate.binding.binarySha256 } : {}),
        adapterRevision: PROVIDER_ADAPTER_REVISION,
        fingerprints: providerDiscovery.fingerprints,
        experimentalOperationOptIns: this.options.config.tools.experimental
      });
    } catch { return undefined; }
    let liveEvidence;
    try {
      liveEvidence = await driver.discover({
        snapshot,
        platform: process.platform,
        architecture: process.arch
      });
    } catch { return undefined; }
    if (liveEvidence.provider !== spec.provider ||
        liveEvidence.driverId !== spec.driverId || liveEvidence.revision !== spec.driverRevision ||
        liveEvidence.evidenceHashes.length === 0) return undefined;
    return Object.freeze({ ...candidate, driver });
  }
}
