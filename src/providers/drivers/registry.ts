import type { ProviderId } from "../../contracts/index.js";
import type { DiscoveryFingerprints } from "../../discovery/types.js";
import type {
  DriverDescriptor,
  DriverResolutionEvidence,
  DriverSupportedBuild,
  ProviderDriver
} from "./types.js";
import { DriverRuntimeError } from "./types.js";

export type ExecutionMatchMode = "compatibility" | "strict";

export type CompatibilityWarningCode =
  | "binary_identity_unavailable"
  | "version_drift"
  | "binary_sha256_drift"
  | "help_fingerprint_drift"
  | "protocol_fingerprint_drift"
  | "schema_fingerprint_drift"
  | "config_fingerprint_drift"
  | "platform_fingerprint_drift"
  | "adapter_fingerprint_drift"
  | "model_catalog_probe_drift";

export interface CompatibilityMatchResult {
  matched: boolean;
  degraded: boolean;
  warnings: CompatibilityWarningCode[];
  reason?: string;
}

export interface CompatibilityEvidenceSlice {
  platform: NodeJS.Platform;
  architecture: NodeJS.Architecture;
  version: string;
  binarySha256: string;
  helpHash?: string;
  protocolHash?: string;
  schemaHash?: string;
  configHash?: string;
  platformHash?: string;
  adapterHash?: string;
  modelCatalogProbeHash?: string;
}

export interface LiveDiscoverySlice {
  platform: NodeJS.Platform;
  architecture: NodeJS.Architecture;
  binaryPresent: boolean;
  version?: string;
  sha256?: string;
  fingerprints: DiscoveryFingerprints;
  modelProbeFingerprint?: string;
  modelProbeSuccess?: boolean;
}

type BuildResolutionInput = Pick<
  DriverResolutionEvidence,
  "platform" | "architecture" | "binarySha256" | "adapterRevision" | "fingerprints"
>;

export function matchExactBuild(build: DriverSupportedBuild, input: BuildResolutionInput): boolean {
  if (
    build.platform !== input.platform ||
    build.architecture !== input.architecture ||
    build.binarySha256 !== input.binarySha256 ||
    build.adapterRevision !== input.adapterRevision
  ) {
    return false;
  }
  const required: Array<[keyof DriverSupportedBuild, keyof DiscoveryFingerprints]> = [
    ["helpHash", "help"],
    ["protocolHash", "protocol"],
    ["schemaHash", "schema"],
    ["configHash", "config"]
  ];
  return required.every(([buildKey, fingerprintKey]) => {
    const expected = build[buildKey];
    return expected === undefined || expected === input.fingerprints[fingerprintKey];
  });
}

export function matchCompatibilityBuild(
  build: DriverSupportedBuild,
  input: BuildResolutionInput
): CompatibilityMatchResult {
  if (
    build.platform !== input.platform ||
    build.architecture !== input.architecture ||
    build.adapterRevision !== input.adapterRevision
  ) {
    return {
      matched: false,
      degraded: false,
      warnings: [],
      reason: "platform, architecture, or adapter revision is unsupported"
    };
  }
  const warnings: CompatibilityWarningCode[] = [];
  if (typeof input.binarySha256 !== "string" || input.binarySha256.length === 0) {
    warnings.push("binary_identity_unavailable");
  } else if (build.binarySha256 !== input.binarySha256) {
    warnings.push("binary_sha256_drift");
  }
  if (build.helpHash !== undefined && build.helpHash !== input.fingerprints.help) {
    warnings.push("help_fingerprint_drift");
  }
  if (build.protocolHash !== undefined && build.protocolHash !== input.fingerprints.protocol) {
    warnings.push("protocol_fingerprint_drift");
  }
  if (build.schemaHash !== undefined && build.schemaHash !== input.fingerprints.schema) {
    warnings.push("schema_fingerprint_drift");
  }
  if (build.configHash !== undefined && build.configHash !== input.fingerprints.config) {
    warnings.push("config_fingerprint_drift");
  }

  return {
    matched: true,
    degraded: warnings.length > 0,
    warnings
  };
}

export function matchBuild(
  mode: ExecutionMatchMode,
  build: DriverSupportedBuild,
  input: BuildResolutionInput
): CompatibilityMatchResult {
  if (mode === "strict") {
    return matchExactBuild(build, input)
      ? { matched: true, degraded: false, warnings: [] }
      : {
        matched: false,
        degraded: false,
        warnings: [],
        reason: "exact build fingerprint mismatch"
      };
  }
  return matchCompatibilityBuild(build, input);
}

export function matchDiscoveryEvidence(
  mode: ExecutionMatchMode,
  live: LiveDiscoverySlice,
  evidence: CompatibilityEvidenceSlice,
  options?: { requireModelProbe?: boolean }
): CompatibilityMatchResult {
  if (!live.binaryPresent) {
    return {
      matched: false,
      degraded: false,
      warnings: [],
      reason: "binary is unavailable"
    };
  }
  if (live.platform !== evidence.platform || live.architecture !== evidence.architecture) {
    return {
      matched: false,
      degraded: false,
      warnings: [],
      reason: "platform or architecture is unsupported"
    };
  }
  if (options?.requireModelProbe && live.modelProbeSuccess !== true) {
    return {
      matched: false,
      degraded: false,
      warnings: [],
      reason: "model catalog probe is unavailable"
    };
  }

  if (mode === "strict") {
    if (!live.sha256) {
      return {
        matched: false,
        degraded: false,
        warnings: [],
        reason: "binary identity is unavailable"
      };
    }
    const exact =
      live.version === evidence.version &&
      live.sha256 === evidence.binarySha256 &&
      (evidence.helpHash === undefined || live.fingerprints.help === evidence.helpHash) &&
      (evidence.protocolHash === undefined || live.fingerprints.protocol === evidence.protocolHash) &&
      (evidence.schemaHash === undefined || live.fingerprints.schema === evidence.schemaHash) &&
      (evidence.configHash === undefined || live.fingerprints.config === evidence.configHash) &&
      (evidence.platformHash === undefined || live.fingerprints.platform === evidence.platformHash) &&
      (evidence.adapterHash === undefined || live.fingerprints.adapter === evidence.adapterHash) &&
      (evidence.modelCatalogProbeHash === undefined ||
        live.modelProbeFingerprint === evidence.modelCatalogProbeHash);
    return exact
      ? { matched: true, degraded: false, warnings: [] }
      : {
        matched: false,
        degraded: false,
        warnings: [],
        reason: "capability_drift"
      };
  }

  const warnings: CompatibilityWarningCode[] = [];
  if (!live.sha256) warnings.push("binary_identity_unavailable");
  if (live.version !== evidence.version) warnings.push("version_drift");
  if (live.sha256 && live.sha256 !== evidence.binarySha256) warnings.push("binary_sha256_drift");
  if (evidence.helpHash !== undefined && live.fingerprints.help !== evidence.helpHash) {
    warnings.push("help_fingerprint_drift");
  }
  if (evidence.protocolHash !== undefined && live.fingerprints.protocol !== evidence.protocolHash) {
    warnings.push("protocol_fingerprint_drift");
  }
  if (evidence.schemaHash !== undefined && live.fingerprints.schema !== evidence.schemaHash) {
    warnings.push("schema_fingerprint_drift");
  }
  if (evidence.configHash !== undefined && live.fingerprints.config !== evidence.configHash) {
    warnings.push("config_fingerprint_drift");
  }
  if (evidence.platformHash !== undefined && live.fingerprints.platform !== evidence.platformHash) {
    warnings.push("platform_fingerprint_drift");
  }
  if (evidence.adapterHash !== undefined && live.fingerprints.adapter !== evidence.adapterHash) {
    warnings.push("adapter_fingerprint_drift");
  }
  if (
    evidence.modelCatalogProbeHash !== undefined &&
    live.modelProbeFingerprint !== evidence.modelCatalogProbeHash
  ) {
    warnings.push("model_catalog_probe_drift");
  }

  return {
    matched: true,
    degraded: warnings.length > 0,
    warnings
  };
}

/** Deterministic soft-binding hashes for a live discovery snapshot. */
export function compatibilityEvidenceHashes(
  descriptorHash: string,
  live: Pick<LiveDiscoverySlice, "version" | "sha256" | "fingerprints" | "modelProbeFingerprint">
): readonly string[] {
  return Object.freeze([
    descriptorHash,
    live.sha256 ?? "",
    live.version ?? "",
    live.fingerprints.help ?? "",
    live.fingerprints.protocol ?? "",
    live.fingerprints.schema ?? "",
    live.fingerprints.config ?? "",
    live.fingerprints.platform ?? "",
    live.fingerprints.adapter ?? "",
    live.modelProbeFingerprint ?? ""
  ].filter(value => value.length > 0));
}

export function discoveryEvidenceFromMatch(
  base: {
    provider: ProviderId;
    driverId: string;
    revision: string;
  },
  match: CompatibilityMatchResult,
  exactHashes: readonly string[],
  softHashes: readonly string[]
): {
  provider: ProviderId;
  driverId: string;
  revision: string;
  supported: boolean;
  evidenceHashes: readonly string[];
  degraded?: boolean;
  warnings?: readonly string[];
  reason?: string;
} {
  if (!match.matched) {
    return {
      provider: base.provider,
      driverId: base.driverId,
      revision: base.revision,
      supported: false,
      evidenceHashes: Object.freeze([]),
      reason: match.reason ?? "capability_drift"
    };
  }
  return {
    provider: base.provider,
    driverId: base.driverId,
    revision: base.revision,
    supported: true,
    evidenceHashes: Object.freeze([...(match.degraded ? softHashes : exactHashes)]),
    ...(match.degraded
      ? { degraded: true, warnings: Object.freeze([...match.warnings]) }
      : {})
  };
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function exactKeys(
  value: unknown,
  allowed: readonly string[],
  field: string,
  required: readonly string[] = allowed
): void {
  const keys = Object.keys(record(value, field));
  const unknown = keys.filter(key => !allowed.includes(key));
  if (unknown.length) invalid(`${field} contains unknown fields: ${unknown.join(",")}`);
  const missing = required.filter(key => !keys.includes(key));
  if (missing.length) invalid(`${field} is missing required fields: ${missing.join(",")}`);
}

function invalid(message: string): never {
  throw new Error(`invalid_driver_descriptor: ${message}`);
}

function validateHash(value: string | undefined, field: string): void {
  if (value !== undefined && !SAFE_ID.test(value)) invalid(`${field} is invalid`);
}

function requiredId(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !SAFE_ID.test(value)) invalid(`${field} is invalid`);
}

function enumValue(value: unknown, allowed: readonly string[], field: string): void {
  if (typeof value !== "string" || !allowed.includes(value)) invalid(`${field} is invalid`);
}

function enumArray(value: unknown, allowed: readonly string[], field: string): void {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !allowed.includes(item))) {
    invalid(`${field} is invalid`);
  }
}

function idArray(value: unknown, field: string): void {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !SAFE_ID.test(item))) invalid(`${field} is invalid`);
}

function validateBuild(build: DriverSupportedBuild, index: number): void {
  enumValue(build.platform, [
    "aix", "android", "cygwin", "darwin", "freebsd", "haiku", "linux", "netbsd", "openbsd", "sunos", "win32"
  ], `supportedBuilds[${index}].platform`);
  enumValue(build.architecture, [
    "arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc", "ppc64", "riscv64", "s390", "s390x", "x64"
  ], `supportedBuilds[${index}].architecture`);
  requiredId(build.binarySha256, `supportedBuilds[${index}].binarySha256`);
  requiredId(build.adapterRevision, `supportedBuilds[${index}].adapterRevision`);
  validateHash(build.helpHash, `supportedBuilds[${index}].helpHash`);
  validateHash(build.protocolHash, `supportedBuilds[${index}].protocolHash`);
  validateHash(build.schemaHash, `supportedBuilds[${index}].schemaHash`);
  validateHash(build.configHash, `supportedBuilds[${index}].configHash`);
}

function validateDescriptor(descriptor: DriverDescriptor): void {
  exactKeys(descriptor, [
    "provider", "driverId", "revision", "driverMaturity", "operations", "supportedBuilds", "model",
    "persistenceSuppression", "access", "sessions", "ephemeralCrashContainment", "evidence"
  ], "descriptor");
  enumValue(descriptor.provider, ["claude", "codex", "grok", "agy"], "provider");
  requiredId(descriptor.driverId, "driverId");
  requiredId(descriptor.revision, "revision");
  if (descriptor.access.provider !== descriptor.provider || descriptor.access.driverId !== descriptor.driverId) {
    invalid("access identity disagrees with driver identity");
  }
  if (!Array.isArray(descriptor.operations) || !Array.isArray(descriptor.supportedBuilds) ||
      descriptor.operations.length === 0 || descriptor.supportedBuilds.length === 0) invalid("operations and builds are required");
  const operations = new Set<string>();
  for (const operation of descriptor.operations) {
    exactKeys(operation, ["operationId", "maturity", "disposition"], "operation");
    requiredId(operation.operationId, "operation.operationId");
    enumValue(operation.maturity, ["stable", "experimental", "gated"], "operation.maturity");
    enumValue(operation.disposition, ["exposed", "catalog_only", "out_of_scope", "unavailable"], "operation.disposition");
    if (operations.has(operation.operationId)) invalid("operation ids must be unique and valid");
    operations.add(operation.operationId);
  }
  const builds = new Set<string>();
  descriptor.supportedBuilds.forEach((build, index) => {
    exactKeys(build, [
      "platform", "architecture", "binarySha256", "adapterRevision", "helpHash", "protocolHash", "schemaHash", "configHash"
    ], `supportedBuilds[${index}]`, ["platform", "architecture", "binarySha256", "adapterRevision"]);
    validateBuild(build, index);
    const key = [build.platform, build.architecture, build.binarySha256, build.adapterRevision].join("\0");
    if (builds.has(key)) invalid("supported build identities must be unique");
    builds.add(key);
  });
  exactKeys(descriptor.model, ["nativeFallbackControl", "actualModelVerification"], "model");
  exactKeys(descriptor.access, ["provider", "driverId", "hostPrivileged", "supports"], "access", ["provider", "driverId", "supports"]);
  exactKeys(descriptor.access.supports, [
    "workspaceScope", "ambientConfig", "memory", "sandboxStrength", "providerLocalPersistence",
    "providerServiceNoRetention", "networkDenial", "networkEnforcement", "toolPolicy", "knownTools", "writableRoots"
  ], "access.supports", [
    "ambientConfig", "memory", "sandboxStrength", "providerLocalPersistence", "providerServiceNoRetention",
    "networkDenial", "networkEnforcement", "toolPolicy", "knownTools", "writableRoots"
  ]);
  exactKeys(descriptor.sessions, ["callerSuppliedId", "gatewayCreated", "nativeIdCapture", "fork"], "sessions");
  exactKeys(
    descriptor.evidence,
    ["descriptorHash", "nativeSurfaceHash", "protocolSchemaHash", "observedAt"],
    "evidence",
    ["descriptorHash", "observedAt"]
  );
  enumValue(descriptor.driverMaturity, ["stable", "experimental", "gated"], "driverMaturity");
  enumValue(descriptor.model.nativeFallbackControl, ["suppressed", "verified_absent", "unknown"], "model.nativeFallbackControl");
  if (typeof descriptor.model.actualModelVerification !== "boolean") invalid("actual-model verification must be boolean");
  enumValue(descriptor.persistenceSuppression, ["verified", "unavailable", "unknown"], "persistenceSuppression");
  enumValue(descriptor.ephemeralCrashContainment, ["verified", "unverified"], "ephemeralCrashContainment");
  if (Object.values(descriptor.sessions).some(value => typeof value !== "boolean")) invalid("session behavior flags must be boolean");
  requiredId(descriptor.evidence.descriptorHash, "evidence.descriptorHash");
  validateHash(descriptor.evidence.nativeSurfaceHash, "evidence.nativeSurfaceHash");
  validateHash(descriptor.evidence.protocolSchemaHash, "evidence.protocolSchemaHash");
  if (typeof descriptor.evidence.observedAt !== "string" || !Number.isFinite(Date.parse(descriptor.evidence.observedAt))) invalid("evidence.observedAt is invalid");

  const supports = descriptor.access.supports;
  if (descriptor.access.hostPrivileged !== undefined && typeof descriptor.access.hostPrivileged !== "boolean") invalid("access.hostPrivileged is invalid");
  if (supports.workspaceScope !== undefined) enumArray(supports.workspaceScope, ["none", "explicit_paths", "workspace", "workspace_plus"], "access.supports.workspaceScope");
  enumArray(supports.ambientConfig, ["isolated", "minimal", "native"], "access.supports.ambientConfig");
  enumArray(supports.memory, ["disabled", "session_only", "native"], "access.supports.memory");
  enumArray(supports.sandboxStrength, ["none", "provider_policy", "os_enforced"], "access.supports.sandboxStrength");
  enumValue(supports.providerLocalPersistence, ["supported", "unavailable"], "access.supports.providerLocalPersistence");
  if (typeof supports.providerServiceNoRetention !== "boolean") invalid("access.supports.providerServiceNoRetention is invalid");
  enumArray(supports.networkDenial, ["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"], "access.supports.networkDenial");
  exactKeys(
    supports.networkEnforcement,
    ["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"],
    "access.supports.networkEnforcement",
    []
  );
  for (const [domain, enforcement] of Object.entries(supports.networkEnforcement)) {
    enumValue(enforcement, ["gateway_enforced", "os_sandbox", "provider_policy", "unenforced"], `access.supports.networkEnforcement.${domain}`);
  }
  enumValue(supports.toolPolicy, ["gateway_enforced", "os_sandbox", "provider_policy", "unenforced"], "access.supports.toolPolicy");
  idArray(supports.knownTools, "access.supports.knownTools");
  enumValue(supports.writableRoots, ["gateway_enforced", "os_sandbox", "provider_policy", "unenforced"], "access.supports.writableRoots");
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const nested of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[nested], seen);
  return Object.freeze(value);
}



export class DriverRegistry {
  private readonly drivers = new Map<string, ProviderDriver>();

  constructor(drivers: readonly ProviderDriver[] = []) {
    for (const driver of drivers) this.register(driver);
  }

  register(driver: ProviderDriver): void {
    const descriptor = deepFreeze(structuredClone(driver.descriptor));
    validateDescriptor(descriptor);
    const key = `${descriptor.provider}\0${descriptor.driverId}`;
    if (this.drivers.has(key)) throw new Error(`duplicate_driver: ${descriptor.provider}/${descriptor.driverId}`);
    for (const method of ["discover", "prepare", "execute", "normalize"] as const) {
      if (typeof driver[method] !== "function") invalid(`driver.${method} must be a function`);
    }
    const discover = driver.discover.bind(driver);
    const prepare = driver.prepare.bind(driver);
    const execute = driver.execute.bind(driver);
    const normalize = driver.normalize.bind(driver);
    const registered: ProviderDriver = Object.freeze({ descriptor, discover, prepare, execute, normalize });
    this.drivers.set(key, registered);
  }

  list(): readonly ProviderDriver[] {
    return [...this.drivers.values()].sort((left, right) => {
      const provider = left.descriptor.provider.localeCompare(right.descriptor.provider);
      return provider || left.descriptor.driverId.localeCompare(right.descriptor.driverId);
    });
  }

  resolve(input: DriverResolutionEvidence): ProviderDriver {
    const driver = this.drivers.get(`${input.provider}\0${input.driverId}`);
    if (!driver) {
      throw new DriverRuntimeError("capability_unavailable", "the bound driver is not registered", {
        provider: input.provider, driverId: input.driverId
      });
    }
    if (
      driver.descriptor.revision !== input.driverRevision ||
      driver.descriptor.evidence.descriptorHash !== input.descriptorHash
    ) {
      throw new DriverRuntimeError("capability_drift", "the bound driver descriptor evidence is stale", {
        provider: input.provider,
        driverId: input.driverId,
        expectedDriverRevision: driver.descriptor.revision,
        expectedDescriptorHash: driver.descriptor.evidence.descriptorHash
      });
    }
    const operation = driver.descriptor.operations.find(candidate => candidate.operationId === input.operationId);
    if (!operation || operation.maturity === "gated" || operation.disposition !== "exposed") {
      throw new DriverRuntimeError("capability_unavailable", "the bound operation is not callable");
    }
    const requiresOptIn = driver.descriptor.driverMaturity === "experimental" || operation.maturity === "experimental";
    if (requiresOptIn && !input.experimentalOperationOptIns.includes(input.operationId)) {
      throw new DriverRuntimeError("capability_unavailable", "the experimental operation requires exact opt-in");
    }
    if (driver.descriptor.driverMaturity === "gated") {
      throw new DriverRuntimeError("capability_unavailable", "the bound driver is gated");
    }
    const mode = input.matchMode ?? "strict";
    const matched = driver.descriptor.supportedBuilds.some(build => matchBuild(mode, build, input).matched);
    if (!matched) {
      throw new DriverRuntimeError("capability_drift", "the bound driver evidence is stale or unsupported", {
        provider: input.provider, driverId: input.driverId, operationId: input.operationId, matchMode: mode
      });
    }
    return driver;
  }
}
