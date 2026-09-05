import { fingerprint } from "../../../discovery/fingerprint.js";
import { PROVIDER_ADAPTER_REVISION } from "../../../jobs/runtimeRevisions.js";
import { driverEnforcementMatrix } from "../../../policy/enforcementMatrix.js";
import type { DriverDescriptor, DriverOperationDescriptor } from "../types.js";
import {
  AGY_MODEL_PARSER_HASH,
  AGY_OUTPUT_PARSER_HASH,
  AGY_SESSION_ID_VALIDATOR_HASH
} from "./normalize.js";

export const AGY_BASELINE_VERSION = "1.1.0" as const;
export const AGY_ADAPTER_REVISION = PROVIDER_ADAPTER_REVISION;
export const AGY_HEADLESS_DRIVER_REVISION = "agy.headless-v1" as const;
export const AGY_NATIVE_AGENT_PROTOCOL_METHOD = "native_agent_protocol" as const;

const EXECUTABLE_OPERATIONS = Object.freeze([
  "agy.request",
  "agy.exact_model",
  "agy.resume_session",
  "agy.workspace"
] as const);

const NATIVE_SURFACE = Object.freeze({
  provider: "agy",
  version: AGY_BASELINE_VERSION,
  command: "agy",
  discovery: Object.freeze(["--version", "models", "--help"] as const),
  headless: Object.freeze({
    required: Object.freeze(["--print", "<prompt>"] as const),
    optional: Object.freeze(["--model", "--effort", "--mode", "--conversation", "--add-dir"] as const),
    stdin: "closed",
    output: "bounded-public-text",
    sandbox: "none"
  }),
  executableOperations: EXECUTABLE_OPERATIONS,
  nativeAgentProtocol: "unavailable"
});

export const AGY_NATIVE_SURFACE_HASH = fingerprint(NATIVE_SURFACE);
export const AGY_RUNTIME_PROTOCOL_CONTRACT = Object.freeze({
  provider: "agy" as const,
  surface: "agy-native-agent-protocol" as const,
  nativeSurfaceHash: AGY_NATIVE_SURFACE_HASH,
  items: Object.freeze([Object.freeze({
    kind: "protocol_method" as const,
    method: AGY_NATIVE_AGENT_PROTOCOL_METHOD,
    direction: "none" as const,
    name: AGY_NATIVE_AGENT_PROTOCOL_METHOD
  })])
});

export interface AgyHeadlessAcceptedEvidence {
  readonly version: typeof AGY_BASELINE_VERSION;
  readonly observedAt: string;
  readonly platform: "darwin";
  readonly architecture: "arm64";
  readonly binarySha256: string;
  readonly adapterRevision: typeof AGY_ADAPTER_REVISION;
  readonly adapterHash: string;
  readonly platformHash: string;
  readonly helpHash: string;
  readonly configHash: string;
  readonly nativeSurfaceHash: string;
  readonly modelCatalogHash: string;
  readonly modelCatalogProbeHash: string;
  readonly modelParserHash: typeof AGY_MODEL_PARSER_HASH;
  readonly outputParserHash: typeof AGY_OUTPUT_PARSER_HASH;
  readonly sessionIdValidatorHash: typeof AGY_SESSION_ID_VALIDATOR_HASH;
}

const HASH = /^[a-f0-9]{64}$/u;

function invalid(message: string): never {
  throw new Error(`invalid_agy_evidence: ${message}`);
}

function plain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactEvidence(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!plain(value) || Reflect.ownKeys(value).some(key => typeof key !== "string")) {
    invalid("evidence must be a plain data object");
  }
  const source = value as Record<string, unknown>;
  const actual = Reflect.ownKeys(source).map(String).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    invalid("evidence fields do not match the exact contract");
  }
  const clone: Record<string, unknown> = {};
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(source, field);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      invalid("evidence must contain enumerable data properties only");
    }
    Object.defineProperty(clone, field, {
      value: descriptor.value,
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return clone;
}

function hash(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !HASH.test(value)) invalid(`${field} must be a lowercase SHA-256 digest`);
}

function timestamp(value: unknown): asserts value is string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || new Date(Date.parse(value)).toISOString() !== value) {
    invalid("observedAt must be a canonical timestamp");
  }
}

function freeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) freeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}

function operations(): readonly DriverOperationDescriptor[] {
  const stable = ["agy.request", "agy.resume_session"];
  const stableCatalog = ["agy.workspace"];
  const experimentalExposed = ["agy.exact_model"];
  const experimentalCatalog = [
    "agy.auth_status", "agy.continue_session", "agy.capture_session",
    "agy.web_search", "agy.review", "agy.multi_agent"
  ];
  const gated = [
    "agy.stream", "agy.structured_request", "agy.fork_session",
    "agy.sandbox", "agy.generate_image", "agy.ephemeral_request"
  ];
  return Object.freeze([
    ...stable.map(operationId => Object.freeze({ operationId, maturity: "stable" as const, disposition: "exposed" as const })),
    ...stableCatalog.map(operationId => Object.freeze({ operationId, maturity: "stable" as const, disposition: "catalog_only" as const })),
    ...experimentalExposed.map(operationId => Object.freeze({ operationId, maturity: "experimental" as const, disposition: "exposed" as const })),
    ...experimentalCatalog.map(operationId => Object.freeze({ operationId, maturity: "experimental" as const, disposition: "catalog_only" as const })),
    ...gated.map(operationId => Object.freeze({ operationId, maturity: "gated" as const, disposition: "catalog_only" as const })),
    Object.freeze({ operationId: `agy.${AGY_NATIVE_AGENT_PROTOCOL_METHOD}`, maturity: "experimental" as const, disposition: "unavailable" as const })
  ]);
}

function access(): DriverDescriptor["access"] {
  const source = structuredClone(driverEnforcementMatrix["agy.headless"].descriptor);
  return {
    ...source,
    hostPrivileged: true,
    supports: {
      ...source.supports,
      workspaceScope: ["workspace", "workspace_plus"],
      ambientConfig: ["native"],
      memory: ["native"],
      sandboxStrength: ["none"],
      providerLocalPersistence: "unavailable",
      providerServiceNoRetention: false,
      networkDenial: ["gatewayDiscoveryEgress"],
      networkEnforcement: { gatewayDiscoveryEgress: "gateway_enforced" },
      toolPolicy: "unenforced",
      knownTools: [],
      writableRoots: "unenforced"
    }
  };
}

function finalize(descriptor: DriverDescriptor): DriverDescriptor {
  const { descriptorHash: _discard, ...evidence } = descriptor.evidence;
  return freeze({
    ...descriptor,
    evidence: {
      ...descriptor.evidence,
      descriptorHash: fingerprint({ ...descriptor, evidence })
    }
  });
}

export function validateAgyHeadlessEvidence(input: AgyHeadlessAcceptedEvidence): AgyHeadlessAcceptedEvidence {
  const evidence = exactEvidence(input, [
    "version", "observedAt", "platform", "architecture", "binarySha256", "adapterRevision",
    "adapterHash", "platformHash", "helpHash", "configHash", "nativeSurfaceHash",
    "modelCatalogHash", "modelCatalogProbeHash", "modelParserHash", "outputParserHash",
    "sessionIdValidatorHash"
  ]) as unknown as AgyHeadlessAcceptedEvidence;
  if (evidence.version !== AGY_BASELINE_VERSION || evidence.platform !== "darwin" || evidence.architecture !== "arm64") {
    invalid("unsupported Antigravity build identity");
  }
  if (evidence.adapterRevision !== AGY_ADAPTER_REVISION) invalid("adapter revision changed");
  timestamp(evidence.observedAt);
  for (const field of [
    "binarySha256", "adapterHash", "platformHash", "helpHash", "configHash", "nativeSurfaceHash",
    "modelCatalogHash", "modelCatalogProbeHash", "modelParserHash", "outputParserHash",
    "sessionIdValidatorHash"
  ] as const) hash(evidence[field], field);
  if (evidence.nativeSurfaceHash !== AGY_NATIVE_SURFACE_HASH) invalid("native surface inventory changed");
  if (evidence.modelParserHash !== AGY_MODEL_PARSER_HASH ||
      evidence.outputParserHash !== AGY_OUTPUT_PARSER_HASH ||
      evidence.sessionIdValidatorHash !== AGY_SESSION_ID_VALIDATOR_HASH) {
    invalid("version-bound parser or session validator evidence changed");
  }
  return freeze(evidence);
}

export function createAgyHeadlessDescriptor(input: AgyHeadlessAcceptedEvidence): DriverDescriptor {
  const evidence = validateAgyHeadlessEvidence(input);
  return finalize({
    provider: "agy",
    driverId: "agy.headless",
    revision: AGY_HEADLESS_DRIVER_REVISION,
    driverMaturity: "stable",
    operations: operations(),
    supportedBuilds: [{
      platform: evidence.platform,
      architecture: evidence.architecture,
      binarySha256: evidence.binarySha256,
      adapterRevision: evidence.adapterRevision,
      helpHash: evidence.helpHash,
      configHash: evidence.configHash
    }],
    model: { nativeFallbackControl: "unknown", actualModelVerification: false },
    persistenceSuppression: "unavailable",
    access: access(),
    sessions: { callerSuppliedId: true, gatewayCreated: false, nativeIdCapture: false, fork: false },
    ephemeralCrashContainment: "unverified",
    evidence: {
      descriptorHash: "",
      nativeSurfaceHash: evidence.nativeSurfaceHash,
      protocolSchemaHash: fingerprint({
        adapterHash: evidence.adapterHash,
        platformHash: evidence.platformHash,
        modelCatalogHash: evidence.modelCatalogHash,
        modelCatalogProbeHash: evidence.modelCatalogProbeHash,
        modelParserHash: evidence.modelParserHash,
        outputParserHash: evidence.outputParserHash,
        sessionIdValidatorHash: evidence.sessionIdValidatorHash
      }),
      observedAt: evidence.observedAt
    }
  });
}

export { AGY_MODEL_PARSER_HASH, AGY_OUTPUT_PARSER_HASH, AGY_SESSION_ID_VALIDATOR_HASH };
