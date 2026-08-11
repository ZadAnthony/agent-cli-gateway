import { createRequire } from "node:module";

const packageMetadata = createRequire(import.meta.url)("../../package.json") as { version: string };

export const OPERATION_SPEC_VERSION = 2 as const;
export const GATEWAY_PACKAGE_VERSION = packageMetadata.version;
export const WORKER_PACKAGE_VERSION = GATEWAY_PACKAGE_VERSION;
export const PROVIDER_ADAPTER_ID = "gateway.provider-cli" as const;
export const PROVIDER_ADAPTER_REVISION = "adapter-v1" as const;
export const CATALOG_REVISION_SEED = "catalog-v1" as const;
export const POLICY_REVISION_SEED = "policy-v1" as const;
export const DEFAULT_ROUTER_REVISION = "router-v1" as const;
export const DEFAULT_JOB_ROUTER_REVISION = "job-router-v1" as const;

export const CURRENT_DRIVER_REVISIONS = Object.freeze({
  "claude.headless": "claude.headless-v1",
  "codex.exec_review": "codex.exec_review-v1",
  "grok.headless": "grok.headless-v1",
  "agy.headless": "agy.headless-v1"
} as const);

export interface JobRuntimeRevisions {
  gatewayPackageVersion: string;
  workerPackageVersion: string;
  adapterId: string;
  adapterRevision: string;
  driverRevisions: Readonly<Record<string, string>>;
}

export const CURRENT_JOB_RUNTIME_REVISIONS: JobRuntimeRevisions = Object.freeze({
  gatewayPackageVersion: GATEWAY_PACKAGE_VERSION,
  workerPackageVersion: WORKER_PACKAGE_VERSION,
  adapterId: PROVIDER_ADAPTER_ID,
  adapterRevision: PROVIDER_ADAPTER_REVISION,
  driverRevisions: CURRENT_DRIVER_REVISIONS
});

export function runtimeBindingForDriver(
  driverId: string,
  revisions: JobRuntimeRevisions = CURRENT_JOB_RUNTIME_REVISIONS
): {
  gatewayPackageVersion: string;
  workerPackageVersion: string;
  adapterId: string;
  adapterRevision: string;
  driverRevision: string;
} {
  const driverRevision = revisions.driverRevisions[driverId];
  if (!driverRevision) throw new Error(`Unsupported durable job driver: ${driverId}`);
  return {
    gatewayPackageVersion: revisions.gatewayPackageVersion,
    workerPackageVersion: revisions.workerPackageVersion,
    adapterId: revisions.adapterId,
    adapterRevision: revisions.adapterRevision,
    driverRevision
  };
}
