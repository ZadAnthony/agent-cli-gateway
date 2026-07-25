import { fingerprint } from "../../../discovery/fingerprint.js";
import { PROVIDER_ADAPTER_REVISION } from "../../../jobs/runtimeRevisions.js";
import { driverEnforcementMatrix } from "../../../policy/enforcementMatrix.js";
import type { DriverDescriptor, DriverOperationDescriptor } from "../types.js";
import {
  validateGrokXSearchEvidence,
  type GrokXSearchAcceptedEvidence
} from "./xSearch.js";

export const GROK_BASELINE_VERSION = "grok 0.2.93 (f00f96316d4b)" as const;
export const GROK_ADAPTER_REVISION = PROVIDER_ADAPTER_REVISION;
export const GROK_HEADLESS_DRIVER_REVISION = "grok.headless-v1" as const;
export const GROK_ACP_DRIVER_REVISION = "grok.acp-v1" as const;
export const GROK_ACP_PROTOCOL_VERSION = 1 as const;

export const GROK_ACP_PROTOCOL_SURFACE = Object.freeze({
  requests: Object.freeze(["initialize", "session/new", "session/load", "session/prompt"] as const),
  outboundNotifications: Object.freeze(["$/cancelRequest", "initialized", "session/cancel"] as const),
  inboundNotifications: Object.freeze(["session/update"] as const)
});
export const GROK_ACP_METHODS = Object.freeze([
  ...GROK_ACP_PROTOCOL_SURFACE.requests,
  ...GROK_ACP_PROTOCOL_SURFACE.outboundNotifications,
  ...GROK_ACP_PROTOCOL_SURFACE.inboundNotifications
] as const);

const HEADLESS_OPERATIONS = Object.freeze([
  "grok.request", "grok.structured_request", "grok.exact_model", "grok.resume_session",
  "grok.continue_session", "grok.capture_session", "grok.fork_session",
  "grok.workspace", "grok.web_search", "grok.x_search"
] as const);
const ACP_OPERATIONS = Object.freeze([
  "grok.request", "grok.stream", "grok.structured_request",
  "grok.resume_session", "grok.continue_session", "grok.capture_session",
  "grok.workspace", "grok.acp_driver"
] as const);

const HEADLESS_SURFACE = Object.freeze({
  provider: "grok",
  version: GROK_BASELINE_VERSION,
  command: "grok",
  mode: "headless",
  argv: Object.freeze([
    "-p", "--output-format", "--json-schema", "--model", "--session-id", "--resume",
    "--fork-session", "--cwd", "--tools", "--disallowed-tools", "--disable-web-search",
    "--no-memory", "--no-subagents", "--permission-mode"
  ]),
  outputFormats: Object.freeze(["plain", "json", "streaming-json"]),
  operations: HEADLESS_OPERATIONS,
  media: Object.freeze({ image: "gated", edit: "gated", video: "gated" })
});
const ACP_SURFACE = Object.freeze({
  provider: "grok",
  version: GROK_BASELINE_VERSION,
  command: Object.freeze(["grok", "agent", "stdio"]),
  protocol: "agent-client-protocol-json-rpc-2.0-jsonl",
  protocolVersion: GROK_ACP_PROTOCOL_VERSION,
  protocolSurface: GROK_ACP_PROTOCOL_SURFACE,
  operations: ACP_OPERATIONS
});

export const GROK_HEADLESS_NATIVE_SURFACE_HASH = fingerprint(HEADLESS_SURFACE);
export const GROK_ACP_NATIVE_SURFACE_HASH = fingerprint(ACP_SURFACE);

interface CommonEvidence {
  readonly version: typeof GROK_BASELINE_VERSION;
  readonly observedAt: string;
  readonly platform: "darwin";
  readonly architecture: "arm64";
  readonly binarySha256: string;
  readonly adapterRevision: typeof GROK_ADAPTER_REVISION;
  readonly adapterHash: string;
  readonly platformHash: string;
  readonly helpHash: string;
  readonly protocolHash: string;
  readonly schemaHash: string;
  readonly configHash: string;
  readonly nativeSurfaceHash: string;
}

export interface GrokHeadlessAcceptedEvidence extends CommonEvidence {
  readonly nativeFallbackControl: "verified_absent";
  readonly noMemory: true;
  readonly nativeToolIds: readonly string[];
  readonly nativeToolListHash: string;
  readonly xSearch?: GrokXSearchAcceptedEvidence;
}

export interface GrokAcpAcceptedEvidence extends CommonEvidence {
  readonly protocolVersion: typeof GROK_ACP_PROTOCOL_VERSION;
  readonly agentVersion: "0.2.93";
  readonly nativeFallbackControl: "verified_absent";
  readonly authMethodHash: string;
  readonly modelState: {
    readonly currentModelId: string;
    readonly availableModelIds: readonly string[];
  };
  readonly modelStateHash: string;
  readonly capabilityHash: string;
  readonly methods: typeof GROK_ACP_METHODS;
}

const HASH = /^[a-f0-9]{64}$/u;
const SAFE_TOOL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

function invalid(message: string): never { throw new Error(`invalid_grok_evidence: ${message}`); }
function hash(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !HASH.test(value)) invalid(`${field} must be a lowercase SHA-256 digest`);
}
function timestamp(value: unknown): asserts value is string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || new Date(Date.parse(value)).toISOString() !== value) {
    invalid("observedAt must be a canonical timestamp");
  }
}
function plain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function exactKeys(value: unknown, fields: readonly string[]): void {
  if (!plain(value) || Reflect.ownKeys(value).some(key => typeof key !== "string")) invalid("evidence must be a plain data object");
  const actual = Object.keys(value).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) invalid("evidence fields do not match the exact contract");
}
function validateCommon(evidence: CommonEvidence, fields: readonly string[], surfaceHash: string): void {
  exactKeys(evidence, fields);
  if (evidence.version !== GROK_BASELINE_VERSION || evidence.platform !== "darwin" || evidence.architecture !== "arm64") {
    invalid("unsupported Grok build identity");
  }
  if (evidence.adapterRevision !== GROK_ADAPTER_REVISION) invalid("adapter revision does not match");
  timestamp(evidence.observedAt);
  for (const field of [
    "binarySha256", "adapterHash", "platformHash", "helpHash", "protocolHash",
    "schemaHash", "configHash", "nativeSurfaceHash"
  ] as const) hash(evidence[field], field);
  if (evidence.nativeSurfaceHash !== surfaceHash) invalid("native surface hash does not match the accepted inventory");
}
function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}
function access(driverId: "grok.headless" | "grok.acp", tools: readonly string[]): DriverDescriptor["access"] {
  const source = structuredClone(driverEnforcementMatrix[driverId].descriptor);
  return {
    ...source,
    supports: {
      ...source.supports,
      workspaceScope: ["workspace"],
      ambientConfig: ["native"],
      memory: ["disabled", "session_only"],
      sandboxStrength: ["none"],
      providerLocalPersistence: "unavailable",
      providerServiceNoRetention: false,
      networkDenial: ["gatewayDiscoveryEgress"],
      networkEnforcement: { gatewayDiscoveryEgress: "gateway_enforced" },
      toolPolicy: driverId === "grok.acp" ? "unenforced" : "provider_policy",
      knownTools: driverId === "grok.acp" ? [] : [...tools],
      writableRoots: "unenforced"
    }
  };
}
function operations(ids: readonly string[], xSearchCallable = false): readonly DriverOperationDescriptor[] {
  return Object.freeze(ids.map(operationId => Object.freeze({
    operationId,
    maturity: operationId === "grok.x_search" ? "experimental" as const : "stable" as const,
    disposition: operationId === "grok.x_search" && !xSearchCallable ? "catalog_only" as const : "exposed" as const
  })));
}
export function computeGrokNativeToolListHash(tools: readonly string[]): string {
  if (!Array.isArray(tools) || tools.length === 0 || tools.some(tool => typeof tool !== "string" || !SAFE_TOOL.test(tool))) {
    invalid("native tools must be a non-empty safe allowlist");
  }
  const canonical = [...new Set(tools)].sort((left, right) => left.localeCompare(right));
  if (canonical.length !== tools.length || canonical.some((tool, index) => tool !== tools[index])) invalid("native tools must be unique and sorted");
  return fingerprint({ version: 1, tools: canonical });
}
function finalize(descriptor: DriverDescriptor): DriverDescriptor {
  const { descriptorHash: _discard, ...evidence } = descriptor.evidence;
  return deepFreeze({ ...descriptor, evidence: { ...descriptor.evidence, descriptorHash: fingerprint({ ...descriptor, evidence }) } });
}

const COMMON_FIELDS = [
  "version", "observedAt", "platform", "architecture", "binarySha256", "adapterRevision",
  "adapterHash", "platformHash", "helpHash", "protocolHash", "schemaHash", "configHash", "nativeSurfaceHash"
] as const;

export function createGrokHeadlessDescriptor(evidence: GrokHeadlessAcceptedEvidence): DriverDescriptor {
  validateCommon(evidence, [
    ...COMMON_FIELDS, "nativeFallbackControl", "noMemory", "nativeToolIds", "nativeToolListHash",
    ...(evidence.xSearch === undefined ? [] : ["xSearch"])
  ], GROK_HEADLESS_NATIVE_SURFACE_HASH);
  if (evidence.nativeFallbackControl !== "verified_absent" || evidence.noMemory !== true) invalid("fallback and memory suppression are not proven");
  hash(evidence.nativeToolListHash, "nativeToolListHash");
  if (evidence.nativeToolListHash !== computeGrokNativeToolListHash(evidence.nativeToolIds)) invalid("native tool allowlist hash changed");
  if (!evidence.nativeToolIds.includes("web_search")) invalid("required baseline web-search tool evidence is missing");
  let xSearch: GrokXSearchAcceptedEvidence | undefined;
  if (evidence.xSearch !== undefined) {
    try { xSearch = validateGrokXSearchEvidence(evidence.xSearch); }
    catch { return invalid("X-search evidence is not accepted"); }
    if (!evidence.nativeToolIds.includes(xSearch.toolId)) invalid("X-search native tool is missing from the accepted allowlist");
  }
  return finalize({
    provider: "grok", driverId: "grok.headless", revision: GROK_HEADLESS_DRIVER_REVISION,
    driverMaturity: "stable", operations: operations(HEADLESS_OPERATIONS, xSearch !== undefined),
    supportedBuilds: [{
      platform: evidence.platform, architecture: evidence.architecture,
      binarySha256: evidence.binarySha256, adapterRevision: evidence.adapterRevision,
      helpHash: evidence.helpHash, protocolHash: evidence.protocolHash,
      schemaHash: evidence.schemaHash, configHash: evidence.configHash
    }],
    model: { nativeFallbackControl: "verified_absent", actualModelVerification: true },
    persistenceSuppression: "unavailable", access: access("grok.headless", evidence.nativeToolIds),
    sessions: { callerSuppliedId: true, gatewayCreated: true, nativeIdCapture: true, fork: true },
    ephemeralCrashContainment: "unverified",
    evidence: {
      descriptorHash: "", nativeSurfaceHash: evidence.nativeSurfaceHash,
      protocolSchemaHash: fingerprint({
        adapterHash: evidence.adapterHash, platformHash: evidence.platformHash,
        protocolHash: evidence.protocolHash, schemaHash: evidence.schemaHash,
        nativeToolListHash: evidence.nativeToolListHash,
        ...(xSearch === undefined ? {} : { xSearch })
      }),
      observedAt: evidence.observedAt
    }
  });
}

export function createGrokAcpDescriptor(evidence: GrokAcpAcceptedEvidence): DriverDescriptor {
  validateCommon(evidence, [
    ...COMMON_FIELDS, "protocolVersion", "agentVersion", "nativeFallbackControl", "authMethodHash", "modelState",
    "modelStateHash", "capabilityHash", "methods"
  ], GROK_ACP_NATIVE_SURFACE_HASH);
  if (evidence.protocolVersion !== GROK_ACP_PROTOCOL_VERSION || evidence.agentVersion !== "0.2.93") invalid("ACP protocol or agent version changed");
  if (evidence.nativeFallbackControl !== "verified_absent") invalid("ACP native fallback absence is not proven");
  for (const field of ["authMethodHash", "modelStateHash", "capabilityHash"] as const) hash(evidence[field], field);
  exactKeys(evidence.modelState, ["currentModelId", "availableModelIds"]);
  if (!plain(evidence.modelState) || typeof evidence.modelState.currentModelId !== "string" ||
      !Array.isArray(evidence.modelState.availableModelIds) || evidence.modelState.availableModelIds.length === 0 ||
      evidence.modelState.availableModelIds.some(model => typeof model !== "string") ||
      !evidence.modelState.availableModelIds.includes(evidence.modelState.currentModelId) ||
      fingerprint(evidence.modelState) !== evidence.modelStateHash) invalid("ACP model-state evidence changed");
  const canonicalModels = [...new Set(evidence.modelState.availableModelIds)].sort((left, right) => left.localeCompare(right));
  if (canonicalModels.length !== evidence.modelState.availableModelIds.length ||
      canonicalModels.some((model, index) => model !== evidence.modelState.availableModelIds[index]) ||
      canonicalModels.some(model => !SAFE_TOOL.test(model))) invalid("ACP model-state identifiers are not canonical");
  if (!Array.isArray(evidence.methods) || evidence.methods.some((method, index) => method !== GROK_ACP_METHODS[index]) ||
      evidence.methods.length !== GROK_ACP_METHODS.length) invalid("ACP method allowlist changed");
  return finalize({
    provider: "grok", driverId: "grok.acp", revision: GROK_ACP_DRIVER_REVISION,
    driverMaturity: "stable", operations: operations(ACP_OPERATIONS),
    supportedBuilds: [{
      platform: evidence.platform, architecture: evidence.architecture,
      binarySha256: evidence.binarySha256, adapterRevision: evidence.adapterRevision,
      helpHash: evidence.helpHash, protocolHash: evidence.protocolHash,
      schemaHash: evidence.schemaHash, configHash: evidence.configHash
    }],
    model: { nativeFallbackControl: "verified_absent", actualModelVerification: true },
    persistenceSuppression: "unavailable", access: access("grok.acp", ["request", "stream", "structured_request"]),
    sessions: { callerSuppliedId: true, gatewayCreated: true, nativeIdCapture: true, fork: false },
    ephemeralCrashContainment: "unverified",
    evidence: {
      descriptorHash: "", nativeSurfaceHash: evidence.nativeSurfaceHash,
      protocolSchemaHash: fingerprint({
        adapterHash: evidence.adapterHash, platformHash: evidence.platformHash,
        protocolHash: evidence.protocolHash, schemaHash: evidence.schemaHash,
        authMethodHash: evidence.authMethodHash, modelStateHash: evidence.modelStateHash,
        capabilityHash: evidence.capabilityHash
      }),
      observedAt: evidence.observedAt
    }
  });
}
