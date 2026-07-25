import { fingerprint } from "../../../discovery/fingerprint.js";
import { PROVIDER_ADAPTER_REVISION } from "../../../jobs/runtimeRevisions.js";
import { driverEnforcementMatrix } from "../../../policy/enforcementMatrix.js";
import type { DriverDescriptor, DriverOperationDescriptor } from "../types.js";

export const CLAUDE_BASELINE_VERSION = "2.1.202 (Claude Code)" as const;
export const CLAUDE_ADAPTER_REVISION = PROVIDER_ADAPTER_REVISION;
export const CLAUDE_HEADLESS_DRIVER_REVISION = "claude.headless-v1" as const;
export const CLAUDE_MCP_DRIVER_REVISION = "claude.mcp-v1" as const;

const HASH = /^[a-f0-9]{64}$/u;
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

const HEADLESS_NATIVE_SURFACE = Object.freeze({
  provider: "claude",
  version: CLAUDE_BASELINE_VERSION,
  command: "claude",
  mode: "headless",
  argv: Object.freeze([
    "-p", "--verbose", "--output-format", "--json-schema", "--model",
    "--session-id", "--resume", "--fork-session", "--add-dir",
    "--allowedTools", "--disallowedTools", "--effort", "--permission-mode",
    "--mcp-config", "--strict-mcp-config", "--no-session-persistence"
  ]),
  outputFormats: Object.freeze(["text", "json", "stream-json"]),
  operations: Object.freeze([
    "claude.auth_status", "claude.request", "claude.stream",
    "claude.structured_request", "claude.exact_model", "claude.resume_session",
    "claude.continue_session", "claude.capture_session", "claude.fork_session",
    "claude.workspace"
  ])
});

const MCP_NATIVE_SURFACE = Object.freeze({
  provider: "claude",
  version: CLAUDE_BASELINE_VERSION,
  command: Object.freeze(["claude", "mcp", "serve"]),
  protocol: "mcp-json-rpc",
  handshake: Object.freeze(["initialize", "notifications/initialized", "tools/list"]),
  operations: Object.freeze(["claude.native_mcp_driver"])
});

export const CLAUDE_HEADLESS_NATIVE_SURFACE_HASH = fingerprint(HEADLESS_NATIVE_SURFACE);
export const CLAUDE_MCP_NATIVE_SURFACE_HASH = fingerprint(MCP_NATIVE_SURFACE);

interface ClaudeCommonAcceptedEvidence {
  readonly version: typeof CLAUDE_BASELINE_VERSION;
  readonly observedAt: string;
  readonly platform: "darwin";
  readonly architecture: "arm64";
  readonly binarySha256: string;
  readonly adapterRevision: typeof CLAUDE_ADAPTER_REVISION;
  readonly adapterHash: string;
  readonly platformHash: string;
  readonly helpHash: string;
  readonly protocolHash: string;
  readonly schemaHash: string;
  readonly configHash: string;
  readonly nativeSurfaceHash: string;
}

export interface ClaudeAcceptedBuildEvidence extends ClaudeCommonAcceptedEvidence {
  readonly nativeFallbackControl: "suppressed" | "verified_absent" | "unknown";
  readonly noSessionPersistence: boolean;
  /** Exact Claude CLI tool identifiers observed for this accepted build. */
  readonly nativeToolIds: readonly string[];
  readonly nativeToolListHash: string;
}

export interface ClaudeMcpTool {
  readonly name: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ClaudeMcpAcceptedEvidence extends ClaudeCommonAcceptedEvidence {
  readonly tools: readonly ClaudeMcpTool[];
  readonly toolListHash: string;
}

function invalidEvidence(message: string): never {
  throw new Error(`invalid_claude_evidence: ${message}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: unknown, expected: readonly string[], field: string): asserts value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    invalidEvidence(`${field} must be a plain object`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some(key => typeof key !== "string")) {
    invalidEvidence(`${field} must not contain symbol fields`);
  }
  const actual = (ownKeys as string[]).sort();
  const required = [...expected].sort();
  if (actual.length !== required.length || actual.some((key, index) => key !== required[index])) {
    invalidEvidence(`${field} fields do not match the accepted evidence contract`);
  }
  for (const key of actual) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      invalidEvidence(`${field}.${key} must be an enumerable data field`);
    }
  }
}

function requireHash(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !HASH.test(value)) {
    invalidEvidence(`${field} must be a lowercase SHA-256 digest`);
  }
}

function requireCanonicalTimestamp(value: unknown): asserts value is string {
  if (typeof value !== "string") invalidEvidence("observedAt must be an ISO timestamp");
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) {
    invalidEvidence("observedAt must be a canonical ISO timestamp");
  }
}

function validateCommonEvidence(
  evidence: ClaudeCommonAcceptedEvidence,
  expectedSurfaceHash: string,
  expectedFields: readonly string[]
): void {
  exactKeys(evidence, expectedFields, "evidence");
  if (evidence.version !== CLAUDE_BASELINE_VERSION) invalidEvidence("unsupported Claude version");
  if (evidence.platform !== "darwin" || evidence.architecture !== "arm64") {
    invalidEvidence("the accepted baseline is darwin/arm64 only");
  }
  if (evidence.adapterRevision !== CLAUDE_ADAPTER_REVISION || !SAFE_TOKEN.test(evidence.adapterRevision)) {
    invalidEvidence("adapterRevision does not match the Claude v1 adapter");
  }
  requireCanonicalTimestamp(evidence.observedAt);
  for (const field of [
    "binarySha256", "adapterHash", "platformHash", "helpHash", "protocolHash",
    "schemaHash", "configHash", "nativeSurfaceHash"
  ] as const) {
    requireHash(evidence[field], field);
  }
  if (evidence.nativeSurfaceHash !== expectedSurfaceHash) {
    invalidEvidence("native surface evidence does not match the accepted inventory");
  }
}

function canonicalJsonValue(value: unknown, path: string, seen: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalidEvidence(`non-finite tool schema value at ${path}`);
    return value;
  }
  if (typeof value !== "object") invalidEvidence(`non-JSON tool schema value at ${path}`);
  if (seen.has(value)) invalidEvidence(`cyclic tool schema value at ${path}`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length !== 0) invalidEvidence(`symbol in tool schema at ${path}`);
      const output: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) invalidEvidence(`sparse tool schema array at ${path}`);
        output.push(canonicalJsonValue(value[index], `${path}[${index}]`, seen));
      }
      return output;
    }
    if (!isPlainRecord(value) || Object.getOwnPropertySymbols(value).length !== 0) {
      invalidEvidence(`tool schema must contain plain JSON objects at ${path}`);
    }
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== "string")) invalidEvidence(`symbol in tool schema at ${path}`);
    for (const key of (keys as string[]).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable || descriptor.value === undefined) {
        invalidEvidence(`tool schema contains a non-JSON property at ${path}.${key}`);
      }
      output[key] = canonicalJsonValue(descriptor.value, `${path}.${key}`, seen);
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

function canonicalMcpTools(tools: readonly ClaudeMcpTool[]): unknown[] {
  if (!Array.isArray(tools) || tools.length === 0) invalidEvidence("MCP tool evidence must not be empty");
  const names = new Set<string>();
  const canonical: Array<{ name: string; inputSchema: unknown }> = [];
  for (let index = 0; index < tools.length; index += 1) {
    if (!Object.hasOwn(tools, index)) invalidEvidence("MCP tool evidence must not contain sparse entries");
    const tool = tools[index];
    if (!isPlainRecord(tool)) invalidEvidence(`tools[${index}] must be a plain object`);
    exactKeys(tool, ["name", "inputSchema"], `tools[${index}]`);
    if (typeof tool.name !== "string" || !TOOL_NAME.test(tool.name) || names.has(tool.name)) {
      invalidEvidence("MCP tool names must be unique safe identifiers");
    }
    names.add(tool.name);
    if (!isPlainRecord(tool.inputSchema)) invalidEvidence(`tools[${index}].inputSchema must be an object`);
    canonical.push({
      name: tool.name,
      inputSchema: canonicalJsonValue(tool.inputSchema, `tools[${index}].inputSchema`, new Set())
    });
  }
  return canonical.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

export function computeClaudeMcpToolListHash(tools: readonly ClaudeMcpTool[]): string {
  return fingerprint({ version: 1, tools: canonicalMcpTools(tools) });
}

export function computeClaudeNativeToolListHash(tools: readonly string[]): string {
  return fingerprint({ version: 1, tools: canonicalNativeToolIds(tools) });
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

function canonicalNativeToolIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4_096) {
    invalidEvidence("nativeToolIds must be a non-empty bounded array");
  }
  const tools: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== "string" || !TOOL_NAME.test(value[index])) {
      invalidEvidence("nativeToolIds must contain safe Claude tool identifiers");
    }
    tools.push(value[index]);
  }
  const canonical = [...new Set(tools)].sort((left, right) => left.localeCompare(right));
  if (canonical.length !== tools.length || canonical.some((tool, index) => tool !== tools[index])) {
    invalidEvidence("nativeToolIds must be unique and canonically sorted");
  }
  return Object.freeze(canonical);
}

function cloneAccess(
  driverId: "claude.headless" | "claude.mcp",
  persistenceSupported: boolean,
  nativeToolIds: readonly string[] = []
): DriverDescriptor["access"] {
  const access = structuredClone(driverEnforcementMatrix[driverId].descriptor);
  return {
    ...access,
    supports: {
      ...access.supports,
      providerLocalPersistence: persistenceSupported ? "supported" : "unavailable",
      // Task 13 has no account-bound contractual retention evidence.
      providerServiceNoRetention: false,
      knownTools: [...nativeToolIds],
      ...(driverId === "claude.headless" ? {
        workspaceScope: ["workspace" as const, "workspace_plus" as const],
        networkDenial: access.supports.networkDenial.filter(domain => domain !== "agentToolEgress"),
        networkEnforcement: {
          ...access.supports.networkEnforcement,
          agentToolEgress: "unenforced" as const
        }
      } : {}),
      // The MCP driver only performs read-only discovery and never calls tools.
      ...(driverId === "claude.mcp" ? {
        workspaceScope: ["workspace" as const],
        ambientConfig: ["native" as const],
        memory: ["disabled" as const],
        sandboxStrength: ["none" as const],
        networkDenial: ["gatewayDiscoveryEgress" as const],
        networkEnforcement: { gatewayDiscoveryEgress: "gateway_enforced" as const },
        toolPolicy: "unenforced" as const,
        knownTools: [],
        writableRoots: "unenforced" as const
      } : {})
    }
  };
}

const HEADLESS_OPERATIONS: readonly DriverOperationDescriptor[] = Object.freeze(
  HEADLESS_NATIVE_SURFACE.operations.map(operationId => Object.freeze({
    operationId,
    maturity: "stable" as const,
    disposition: "exposed" as const
  }))
);

const MCP_OPERATIONS: readonly DriverOperationDescriptor[] = Object.freeze([
  Object.freeze({
    operationId: "claude.native_mcp_driver",
    maturity: "experimental",
    disposition: "exposed"
  })
]);

export function computeClaudeDescriptorHash(descriptor: DriverDescriptor): string {
  const { descriptorHash: _descriptorHash, ...evidence } = descriptor.evidence;
  return fingerprint({ ...descriptor, evidence });
}

function finalizeDescriptor(descriptor: DriverDescriptor): DriverDescriptor {
  const descriptorHash = computeClaudeDescriptorHash(descriptor);
  return deepFreeze({
    ...descriptor,
    evidence: { ...descriptor.evidence, descriptorHash }
  });
}

const HEADLESS_EVIDENCE_FIELDS = [
  "version", "observedAt", "platform", "architecture", "binarySha256", "adapterRevision",
  "adapterHash", "platformHash", "helpHash", "protocolHash", "schemaHash", "configHash",
  "nativeSurfaceHash", "nativeFallbackControl", "noSessionPersistence", "nativeToolIds", "nativeToolListHash"
] as const;

export function createClaudeHeadlessDescriptor(evidence: ClaudeAcceptedBuildEvidence): DriverDescriptor {
  validateCommonEvidence(evidence, CLAUDE_HEADLESS_NATIVE_SURFACE_HASH, HEADLESS_EVIDENCE_FIELDS);
  if (evidence.nativeFallbackControl !== "verified_absent") {
    invalidEvidence("Stable exact-model execution requires verified absence of native fallback");
  }
  if (typeof evidence.noSessionPersistence !== "boolean") {
    invalidEvidence("noSessionPersistence evidence must be boolean");
  }
  const nativeToolIds = canonicalNativeToolIds(evidence.nativeToolIds);
  requireHash(evidence.nativeToolListHash, "nativeToolListHash");
  if (evidence.nativeToolListHash !== computeClaudeNativeToolListHash(nativeToolIds)) {
    invalidEvidence("nativeToolIds do not match the bound native-tool hash");
  }
  const persistenceSupported = evidence.noSessionPersistence;
  return finalizeDescriptor({
    provider: "claude",
    driverId: "claude.headless",
    revision: CLAUDE_HEADLESS_DRIVER_REVISION,
    driverMaturity: "stable",
    operations: HEADLESS_OPERATIONS,
    supportedBuilds: [{
      platform: evidence.platform,
      architecture: evidence.architecture,
      binarySha256: evidence.binarySha256,
      adapterRevision: evidence.adapterRevision,
      helpHash: evidence.helpHash,
      protocolHash: evidence.protocolHash,
      schemaHash: evidence.schemaHash,
      configHash: evidence.configHash
    }],
    model: {
      nativeFallbackControl: evidence.nativeFallbackControl,
      actualModelVerification: true
    },
    persistenceSuppression: persistenceSupported ? "verified" : "unavailable",
    access: cloneAccess("claude.headless", persistenceSupported, nativeToolIds),
    sessions: {
      callerSuppliedId: true,
      gatewayCreated: true,
      nativeIdCapture: true,
      fork: true
    },
    ephemeralCrashContainment: "unverified",
    evidence: {
      descriptorHash: "",
      nativeSurfaceHash: evidence.nativeSurfaceHash,
      protocolSchemaHash: fingerprint({
        adapterHash: evidence.adapterHash,
        platformHash: evidence.platformHash,
        protocolHash: evidence.protocolHash,
        schemaHash: evidence.schemaHash,
        nativeToolListHash: evidence.nativeToolListHash
      }),
      observedAt: evidence.observedAt
    }
  });
}

const MCP_EVIDENCE_FIELDS = [
  "version", "observedAt", "platform", "architecture", "binarySha256", "adapterRevision",
  "adapterHash", "platformHash", "helpHash", "protocolHash", "schemaHash", "configHash",
  "nativeSurfaceHash", "tools", "toolListHash"
] as const;

export function createClaudeMcpDescriptor(evidence: ClaudeMcpAcceptedEvidence): DriverDescriptor {
  validateCommonEvidence(evidence, CLAUDE_MCP_NATIVE_SURFACE_HASH, MCP_EVIDENCE_FIELDS);
  requireHash(evidence.toolListHash, "toolListHash");
  const computedToolListHash = computeClaudeMcpToolListHash(evidence.tools);
  if (evidence.toolListHash !== computedToolListHash || evidence.schemaHash !== computedToolListHash) {
    invalidEvidence("MCP tools do not match the bound tool-list/schema hash");
  }
  return finalizeDescriptor({
    provider: "claude",
    driverId: "claude.mcp",
    revision: CLAUDE_MCP_DRIVER_REVISION,
    driverMaturity: "experimental",
    operations: MCP_OPERATIONS,
    supportedBuilds: [{
      platform: evidence.platform,
      architecture: evidence.architecture,
      binarySha256: evidence.binarySha256,
      adapterRevision: evidence.adapterRevision,
      helpHash: evidence.helpHash,
      protocolHash: evidence.protocolHash,
      schemaHash: evidence.schemaHash,
      configHash: evidence.configHash
    }],
    model: { nativeFallbackControl: "unknown", actualModelVerification: false },
    persistenceSuppression: "unavailable",
    access: cloneAccess("claude.mcp", false),
    sessions: { callerSuppliedId: false, gatewayCreated: false, nativeIdCapture: false, fork: false },
    ephemeralCrashContainment: "unverified",
    evidence: {
      descriptorHash: "",
      nativeSurfaceHash: evidence.nativeSurfaceHash,
      protocolSchemaHash: fingerprint({
        adapterHash: evidence.adapterHash,
        platformHash: evidence.platformHash,
        protocolHash: evidence.protocolHash,
        toolListHash: evidence.toolListHash
      }),
      observedAt: evidence.observedAt
    }
  });
}
