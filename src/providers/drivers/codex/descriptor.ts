import { fingerprint } from "../../../discovery/fingerprint.js";
import { PROVIDER_ADAPTER_REVISION } from "../../../jobs/runtimeRevisions.js";
import { driverEnforcementMatrix } from "../../../policy/enforcementMatrix.js";
import type { DriverDescriptor, DriverOperationDescriptor } from "../types.js";

export const CODEX_BASELINE_VERSION = "codex-cli 0.142.5" as const;
export const CODEX_ADAPTER_REVISION = PROVIDER_ADAPTER_REVISION;
export const CODEX_EXEC_REVIEW_DRIVER_REVISION = "codex.exec_review-v1" as const;
export const CODEX_APP_SERVER_DRIVER_REVISION = "codex.app_server-v1" as const;

export const CODEX_APP_SERVER_METHODS = Object.freeze([
  "account/read",
  "model/list",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/interrupt"
] as const);

export const CODEX_PUBLIC_NOTIFICATIONS = Object.freeze([
  "thread/started",
  "turn/started",
  "turn/completed",
  "item/agentMessage/delta",
  "error"
] as const);

/**
 * The app-server variants intentionally stay data-only.  A non-null feature
 * records both its outbound spelling and the native proof it requires; `null`
 * means the executor must reject it before creating a provider client.
 */
export interface CodexAppServerProtocolProfile {
  readonly id: "codex-app-server-strict-0.142.5" | "codex-app-server-compatibility-0.146";
  readonly mode: "strict" | "compatibility";
  readonly version: {
    readonly cli: { readonly match: "exact" | "prefix"; readonly value: string };
    readonly initializeUserAgentPrefix: "codex_app_server/0.142.5" | "codex_app_server/0.146.";
    readonly acceptedEvidenceRequired: boolean;
  };
  readonly rpc: {
    readonly methods: typeof CODEX_APP_SERVER_METHODS;
    readonly publicNotifications: typeof CODEX_PUBLIC_NOTIFICATIONS;
  };
  readonly core: {
    readonly freshTextTurn: true;
    readonly resumeContinue: true;
    readonly ephemeralFresh: true;
  };
  readonly wire: {
    readonly readOnly: {
      readonly threadSandbox: "readOnly" | "read-only";
      readonly turnPolicyType: "readOnly";
      readonly includeNetworkAccess: boolean;
    };
    readonly structuredOutput: null | { readonly turnField: "outputSchema" };
    readonly images: null | { readonly remoteInputType: "image"; readonly localInputType: "localImage" };
    readonly workspaceWrite: null | {
      readonly threadSandbox: "workspace-write";
      readonly turnPolicyType: "workspaceWrite";
      readonly networkField: "networkAccess";
      readonly rootsField: "writableRoots";
      readonly proof: { readonly method: "thread/settings/updated"; readonly payloadField: "threadSettings.sandboxPolicy" };
    };
    readonly webSearch: null | {
      readonly configField: "web_search";
      readonly configValue: "live";
      readonly proof: { readonly method: "item/completed"; readonly itemType: "webSearch" };
    };
  };
  readonly proof: {
    readonly model: { readonly response: "thread/start|thread/resume|thread/fork"; readonly field: "model" };
    readonly threadIdentity: { readonly response: "thread/start|thread/resume|thread/fork"; readonly field: "thread.id" };
    readonly turnIdentity: { readonly response: "turn/start"; readonly field: "turn.id" };
    readonly outputDelta: { readonly method: "item/agentMessage/delta"; readonly field: "delta" };
    readonly terminal: { readonly method: "turn/completed"; readonly status: "completed" };
    readonly error: { readonly method: "error" };
  };
  readonly additiveNotifications: "reject" | "ignore_method_only_warn_once";
}

export const STRICT_CODEX_APP_SERVER_01425: CodexAppServerProtocolProfile = deepFreeze({
  id: "codex-app-server-strict-0.142.5",
  mode: "strict",
  version: {
    cli: { match: "exact", value: CODEX_BASELINE_VERSION },
    initializeUserAgentPrefix: "codex_app_server/0.142.5",
    acceptedEvidenceRequired: true
  },
  rpc: { methods: CODEX_APP_SERVER_METHODS, publicNotifications: CODEX_PUBLIC_NOTIFICATIONS },
  core: { freshTextTurn: true, resumeContinue: true, ephemeralFresh: true },
  wire: {
    readOnly: { threadSandbox: "readOnly", turnPolicyType: "readOnly", includeNetworkAccess: false },
    structuredOutput: null,
    images: null,
    workspaceWrite: null,
    webSearch: null
  },
  proof: {
    model: { response: "thread/start|thread/resume|thread/fork", field: "model" },
    threadIdentity: { response: "thread/start|thread/resume|thread/fork", field: "thread.id" },
    turnIdentity: { response: "turn/start", field: "turn.id" },
    outputDelta: { method: "item/agentMessage/delta", field: "delta" },
    terminal: { method: "turn/completed", status: "completed" },
    error: { method: "error" }
  },
  additiveNotifications: "reject"
});

export const COMPAT_CODEX_APP_SERVER_0146: CodexAppServerProtocolProfile = deepFreeze({
  id: "codex-app-server-compatibility-0.146",
  mode: "compatibility",
  version: {
    cli: { match: "prefix", value: "codex-cli 0.146." },
    initializeUserAgentPrefix: "codex_app_server/0.146.",
    acceptedEvidenceRequired: false
  },
  rpc: { methods: CODEX_APP_SERVER_METHODS, publicNotifications: CODEX_PUBLIC_NOTIFICATIONS },
  core: { freshTextTurn: true, resumeContinue: true, ephemeralFresh: true },
  wire: {
    readOnly: { threadSandbox: "read-only", turnPolicyType: "readOnly", includeNetworkAccess: true },
    structuredOutput: { turnField: "outputSchema" },
    images: { remoteInputType: "image", localInputType: "localImage" },
    workspaceWrite: {
      threadSandbox: "workspace-write",
      turnPolicyType: "workspaceWrite",
      networkField: "networkAccess",
      rootsField: "writableRoots",
      proof: { method: "thread/settings/updated", payloadField: "threadSettings.sandboxPolicy" }
    },
    webSearch: {
      configField: "web_search",
      configValue: "live",
      proof: { method: "item/completed", itemType: "webSearch" }
    }
  },
  proof: {
    model: { response: "thread/start|thread/resume|thread/fork", field: "model" },
    threadIdentity: { response: "thread/start|thread/resume|thread/fork", field: "thread.id" },
    turnIdentity: { response: "turn/start", field: "turn.id" },
    outputDelta: { method: "item/agentMessage/delta", field: "delta" },
    terminal: { method: "turn/completed", status: "completed" },
    error: { method: "error" }
  },
  additiveNotifications: "ignore_method_only_warn_once"
});

const EXEC_REVIEW_NATIVE_SURFACE = Object.freeze({
  provider: "codex",
  version: CODEX_BASELINE_VERSION,
  executable: "codex",
  commands: Object.freeze(["exec", "app-server"]),
  argv: Object.freeze([
    "--json", "--model", "--sandbox", "--output-schema", "-C", "--add-dir",
    "-i", "--search", "--ephemeral", "resume", "review", "--uncommitted", "--base",
    "--commit", "--title"
  ]),
  controlMethods: Object.freeze(["account/read", "model/list"]),
  operations: Object.freeze([
    "codex.auth_status", "codex.model_catalog", "codex.request", "codex.stream",
    "codex.structured_request", "codex.exact_model", "codex.resume_session",
    "codex.continue_session", "codex.capture_session", "codex.fork_session",
    "codex.sandbox", "codex.workspace", "codex.web_search", "codex.image_input",
    "codex.review"
  ])
});

const APP_SERVER_NATIVE_SURFACE = Object.freeze({
  provider: "codex",
  version: CODEX_BASELINE_VERSION,
  command: Object.freeze(["codex", "app-server"]),
  protocol: "codex-headerless-json-rpc-2.0-jsonl",
  strictProtocolProfile: STRICT_CODEX_APP_SERVER_01425,
  operation: "codex.app_server_driver"
});

export const CODEX_EXEC_REVIEW_NATIVE_SURFACE_HASH = fingerprint(EXEC_REVIEW_NATIVE_SURFACE);
export const CODEX_APP_SERVER_NATIVE_SURFACE_HASH = fingerprint(APP_SERVER_NATIVE_SURFACE);

export interface CodexSeatbeltAcceptedEvidence {
  readonly codexVersion: string;
  readonly platform: string;
  readonly architecture: string;
  readonly sandboxExecutable: string;
  readonly profileSource: string;
  readonly defaultAction: string;
  readonly sandboxModes: readonly string[];
  readonly writableRootBindings: readonly string[];
  readonly canonicalRootsRequired: boolean;
  readonly networkBoundary: string;
}

export const CODEX_SEATBELT_BASELINE: CodexSeatbeltAcceptedEvidence = Object.freeze({
  codexVersion: CODEX_BASELINE_VERSION,
  platform: "darwin",
  architecture: "arm64",
  sandboxExecutable: "/usr/bin/sandbox-exec",
  profileSource: "codex-0.142.5-embedded-seatbelt",
  defaultAction: "deny",
  sandboxModes: Object.freeze(["read-only", "workspace-write"]),
  writableRootBindings: Object.freeze(["executionCwd", "addDirs", "providerTemporaryRoots"]),
  canonicalRootsRequired: true,
  networkBoundary: "unverified"
});

type CodexAppServerMethod = typeof CODEX_APP_SERVER_METHODS[number];
type CodexPublicNotification = typeof CODEX_PUBLIC_NOTIFICATIONS[number];

interface CodexCommonAcceptedEvidence {
  readonly version: typeof CODEX_BASELINE_VERSION;
  readonly observedAt: string;
  readonly platform: "darwin";
  readonly architecture: "arm64";
  readonly binarySha256: string;
  readonly adapterRevision: typeof CODEX_ADAPTER_REVISION;
  readonly adapterHash: string;
  readonly platformHash: string;
  readonly helpHash: string;
  readonly protocolHash: string;
  readonly schemaHash: string;
  readonly configHash: string;
  readonly nativeSurfaceHash: string;
}

export interface CodexExecReviewAcceptedEvidence extends CodexCommonAcceptedEvidence {
  readonly nativeFallbackControl: "suppressed" | "verified_absent" | "unknown";
  readonly seatbelt: CodexSeatbeltAcceptedEvidence;
  readonly ephemeralPersistence: boolean;
}

export interface CodexAppServerAcceptedEvidence extends CodexCommonAcceptedEvidence {
  readonly generatedSchemaHash: string;
  readonly generatedV2SchemaHash: string;
  readonly methods: readonly CodexAppServerMethod[];
  readonly publicNotifications: readonly CodexPublicNotification[];
}

const HASH = /^[a-f0-9]{64}$/u;
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

function invalid(message: string): never {
  throw new Error(`invalid_codex_evidence: ${message}`);
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: unknown, expected: readonly string[], field: string): asserts value is Record<string, unknown> {
  if (!plainRecord(value) || Reflect.ownKeys(value).some(key => typeof key !== "string")) {
    invalid(`${field} must be a plain data object`);
  }
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    invalid(`${field} fields do not match the accepted evidence contract`);
  }
  for (const key of actual) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      invalid(`${field}.${key} must be an enumerable data field`);
    }
  }
}

function requireHash(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !HASH.test(value)) invalid(`${field} must be a lowercase SHA-256 digest`);
}

function requireTimestamp(value: unknown): asserts value is string {
  if (typeof value !== "string") invalid("observedAt must be a canonical timestamp");
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) {
    invalid("observedAt must be a canonical timestamp");
  }
}

function validateCommon(
  evidence: CodexCommonAcceptedEvidence,
  fields: readonly string[],
  nativeSurfaceHash: string
): void {
  exactKeys(evidence, fields, "evidence");
  if (evidence.version !== CODEX_BASELINE_VERSION) invalid("unsupported Codex version");
  if (evidence.platform !== "darwin" || evidence.architecture !== "arm64") {
    invalid("the accepted Codex baseline is darwin/arm64 only");
  }
  if (evidence.adapterRevision !== CODEX_ADAPTER_REVISION || !SAFE_TOKEN.test(evidence.adapterRevision)) {
    invalid("adapterRevision does not match the Codex v1 adapter");
  }
  requireTimestamp(evidence.observedAt);
  for (const field of [
    "binarySha256", "adapterHash", "platformHash", "helpHash", "protocolHash",
    "schemaHash", "configHash", "nativeSurfaceHash"
  ] as const) requireHash(evidence[field], field);
  if (evidence.nativeSurfaceHash !== nativeSurfaceHash) invalid("native surface hash does not match the accepted inventory");
}

function exactOrderedArray(value: unknown, expected: readonly string[], field: string): void {
  if (!Array.isArray(value) || value.length !== expected.length ||
      value.some((item, index) => item !== expected[index])) {
    invalid(`${field} does not match the exact accepted allowlist`);
  }
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}

export function computeCodexAppServerSchemaHash(
  generatedSchemaHash: string,
  generatedV2SchemaHash: string
): string {
  requireHash(generatedSchemaHash, "generatedSchemaHash");
  requireHash(generatedV2SchemaHash, "generatedV2SchemaHash");
  return fingerprint({
    codexVersion: CODEX_BASELINE_VERSION,
    generatedSchemaHash,
    generatedV2SchemaHash
  });
}

function execAccess(persistence: boolean): DriverDescriptor["access"] {
  const access = structuredClone(driverEnforcementMatrix["codex.exec_review"].descriptor);
  return {
    ...access,
    supports: {
      ...access.supports,
      workspaceScope: ["workspace", "workspace_plus"],
      ambientConfig: ["isolated", "minimal", "native"],
      memory: ["disabled", "session_only", "native"],
      sandboxStrength: ["none", "provider_policy", "os_enforced"],
      providerLocalPersistence: persistence ? "supported" : "unavailable",
      providerServiceNoRetention: false,
      networkDenial: ["gatewayDiscoveryEgress"],
      networkEnforcement: { gatewayDiscoveryEgress: "gateway_enforced" },
      toolPolicy: "provider_policy",
      knownTools: ["web_search"],
      writableRoots: "os_sandbox"
    }
  };
}

function appServerAccess(): DriverDescriptor["access"] {
  const access = structuredClone(driverEnforcementMatrix["codex.app_server"].descriptor);
  return {
    ...access,
    supports: {
      ...access.supports,
      workspaceScope: ["workspace"],
      ambientConfig: ["isolated", "minimal", "native"],
      memory: ["disabled", "session_only", "native"],
      sandboxStrength: ["none"],
      providerLocalPersistence: "unavailable",
      providerServiceNoRetention: false,
      networkDenial: ["gatewayDiscoveryEgress"],
      networkEnforcement: { gatewayDiscoveryEgress: "gateway_enforced" },
      toolPolicy: "provider_policy",
      knownTools: [],
      writableRoots: "unenforced"
    }
  };
}

const EXEC_EXPOSED_OPERATIONS = new Set([
  "codex.auth_status", "codex.model_catalog", "codex.request",
  "codex.fork_session", "codex.review"
]);

const EXEC_OPERATIONS: readonly DriverOperationDescriptor[] = Object.freeze(
  EXEC_REVIEW_NATIVE_SURFACE.operations.map(operationId => Object.freeze({
    operationId,
    maturity: operationId === "codex.structured_request" ? "gated" as const : "stable" as const,
    disposition: operationId === "codex.structured_request" || !EXEC_EXPOSED_OPERATIONS.has(operationId)
      ? "catalog_only" as const
      : "exposed" as const
  }))
);

const APP_SERVER_OPERATIONS: readonly DriverOperationDescriptor[] = Object.freeze([
  Object.freeze({
    operationId: "codex.app_server_driver",
    maturity: "experimental",
    disposition: "exposed"
  })
]);

export function computeCodexDescriptorHash(descriptor: DriverDescriptor): string {
  const { descriptorHash: _descriptorHash, ...evidence } = descriptor.evidence;
  return fingerprint({ ...descriptor, evidence });
}

function finalize(descriptor: DriverDescriptor): DriverDescriptor {
  return deepFreeze({
    ...descriptor,
    evidence: { ...descriptor.evidence, descriptorHash: computeCodexDescriptorHash(descriptor) }
  });
}

const EXEC_FIELDS = [
  "version", "observedAt", "platform", "architecture", "binarySha256", "adapterRevision",
  "adapterHash", "platformHash", "helpHash", "protocolHash", "schemaHash", "configHash",
  "nativeSurfaceHash", "nativeFallbackControl", "seatbelt", "ephemeralPersistence"
] as const;

function validateSeatbeltEvidence(evidence: CodexSeatbeltAcceptedEvidence): void {
  exactKeys(evidence, [
    "codexVersion", "platform", "architecture", "sandboxExecutable", "profileSource",
    "defaultAction", "sandboxModes", "writableRootBindings", "canonicalRootsRequired",
    "networkBoundary"
  ], "Seatbelt baseline");
  if (fingerprint(evidence) !== fingerprint(CODEX_SEATBELT_BASELINE)) {
    invalid("Seatbelt baseline does not match the accepted executable/profile/root semantics");
  }
}

export function createCodexExecReviewDescriptor(evidence: CodexExecReviewAcceptedEvidence): DriverDescriptor {
  validateCommon(evidence, EXEC_FIELDS, CODEX_EXEC_REVIEW_NATIVE_SURFACE_HASH);
  if (evidence.nativeFallbackControl !== "verified_absent") {
    invalid("Stable exact-model execution requires verified absence of native fallback");
  }
  validateSeatbeltEvidence(evidence.seatbelt);
  if (typeof evidence.ephemeralPersistence !== "boolean") invalid("ephemeral persistence evidence must be boolean");
  return finalize({
    provider: "codex",
    driverId: "codex.exec_review",
    revision: CODEX_EXEC_REVIEW_DRIVER_REVISION,
    driverMaturity: "stable",
    operations: EXEC_OPERATIONS,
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
    model: { nativeFallbackControl: evidence.nativeFallbackControl, actualModelVerification: true },
    persistenceSuppression: evidence.ephemeralPersistence ? "verified" : "unavailable",
    access: execAccess(evidence.ephemeralPersistence),
    sessions: { callerSuppliedId: true, gatewayCreated: true, nativeIdCapture: true, fork: true },
    ephemeralCrashContainment: "unverified",
    evidence: {
      descriptorHash: "",
      nativeSurfaceHash: evidence.nativeSurfaceHash,
      protocolSchemaHash: fingerprint({
        adapterHash: evidence.adapterHash,
        platformHash: evidence.platformHash,
        protocolHash: evidence.protocolHash,
        schemaHash: evidence.schemaHash,
        seatbelt: evidence.seatbelt,
        ephemeralPersistence: evidence.ephemeralPersistence
      }),
      observedAt: evidence.observedAt
    }
  });
}

const APP_FIELDS = [
  "version", "observedAt", "platform", "architecture", "binarySha256", "adapterRevision",
  "adapterHash", "platformHash", "helpHash", "protocolHash", "schemaHash", "configHash",
  "nativeSurfaceHash", "generatedSchemaHash", "generatedV2SchemaHash", "methods", "publicNotifications"
] as const;

export function createCodexAppServerDescriptor(evidence: CodexAppServerAcceptedEvidence): DriverDescriptor {
  validateCommon(evidence, APP_FIELDS, CODEX_APP_SERVER_NATIVE_SURFACE_HASH);
  exactOrderedArray(evidence.methods, CODEX_APP_SERVER_METHODS, "app-server methods");
  exactOrderedArray(evidence.publicNotifications, CODEX_PUBLIC_NOTIFICATIONS, "app-server notifications");
  requireHash(evidence.generatedSchemaHash, "generatedSchemaHash");
  requireHash(evidence.generatedV2SchemaHash, "generatedV2SchemaHash");
  if (evidence.schemaHash !== computeCodexAppServerSchemaHash(
    evidence.generatedSchemaHash,
    evidence.generatedV2SchemaHash
  )) {
    invalid("app-server schema does not match the accepted generated schema bundle");
  }
  return finalize({
    provider: "codex",
    driverId: "codex.app_server",
    revision: CODEX_APP_SERVER_DRIVER_REVISION,
    driverMaturity: "experimental",
    operations: APP_SERVER_OPERATIONS,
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
    access: appServerAccess(),
    sessions: { callerSuppliedId: true, gatewayCreated: true, nativeIdCapture: true, fork: true },
    ephemeralCrashContainment: "unverified",
    evidence: {
      descriptorHash: "",
      nativeSurfaceHash: evidence.nativeSurfaceHash,
      protocolSchemaHash: fingerprint({
        adapterHash: evidence.adapterHash,
        platformHash: evidence.platformHash,
        protocolHash: evidence.protocolHash,
        schemaHash: evidence.schemaHash
      }),
      observedAt: evidence.observedAt
    }
  });
}
