import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fingerprint, sha256 } from "../discovery/fingerprint.js";
import type { ProviderId } from "../types.js";
import { CLAUDE_MCP_RUNTIME_PROTOCOL_CONTRACT } from "../providers/drivers/claude/mcp.js";
import {
  CODEX_APP_SERVER_METHODS,
  CODEX_APP_SERVER_NATIVE_SURFACE_HASH,
  CODEX_PUBLIC_NOTIFICATIONS
} from "../providers/drivers/codex/descriptor.js";
import {
  CODEX_APP_SERVER_INITIALIZED_NOTIFICATION,
  CODEX_APP_SERVER_INITIALIZE_METHOD,
  CODEX_APP_SERVER_INITIALIZE_OUTPUT_PROTOCOL_FIELDS,
  CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS
} from "../providers/drivers/codex/appServer.js";
import {
  CODEX_APP_SERVER_NOTIFICATION_PROTOCOL_FIELDS,
  CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS
} from "../providers/drivers/codex/normalize.js";
import { GROK_ACP_RUNTIME_PROTOCOL_CONTRACT } from "../providers/drivers/grok/acp.js";
import { AGY_RUNTIME_PROTOCOL_CONTRACT } from "../providers/drivers/agy/descriptor.js";
import { acceptedSurfaceFingerprints } from "./helpInventory.js";
import type {
  NativeProtocolItem,
  NativeSurfaceFingerprint,
  SurfaceClassification,
  SurfaceDisposition,
  SurfaceMaturity,
  SurfaceSideEffect
} from "./types.js";

export interface NativeProtocolInventory {
  provider: ProviderId;
  surface: string;
  fingerprint: NativeSurfaceFingerprint;
  source: { ref: string; sha256: string; observedAt: string };
  runtimeSourceRefs: readonly string[];
  nativeSurfaceHash: string;
  runtimeContractHash: string;
  items: readonly NativeProtocolItem[];
}

export interface ProtocolContractItem {
  kind: NativeProtocolItem["kind"];
  method: string;
  direction: NativeProtocolItem["direction"];
  name: string;
}

export interface ProtocolArtifact {
  artifactVersion: 1;
  provider: ProviderId;
  surface: string;
  observedAt: string;
  provenance: {
    kind: "generated_schema_projection" | "adapter_validator_contract" | "runtime_descriptor_contract";
    claim: string;
    sourceRefs: string[];
    upstreamSchemaHashes?: {
      acceptedTask14SchemaSha256: string;
      acceptedTask14V2SchemaSha256: string;
      currentObservedSchemaSha256: string;
      currentObservedV2SchemaSha256: string;
      acceptedMatch: false;
    };
  };
  nativeSurfaceHash: string;
  items: ProtocolContractItem[];
}

export interface ProtocolContractReference {
  provider: ProviderId;
  surface: string;
  artifactRef: string;
  artifactSha256: string;
  nativeSurfaceHash: string;
  contractHash: string;
  runtimeContractHash: string;
}

export interface ProtocolContractManifest {
  contractVersion: 2;
  observedAt: string;
  providers: ProtocolContractReference[];
}

const PROTOCOL_CONTRACT_REF = "docs/acceptance/native-surface/protocol-contract-manifest.json";
const SURFACE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const protocolContractManifest = JSON.parse(
  readFileSync(resolve(SURFACE_ROOT, PROTOCOL_CONTRACT_REF), "utf8")
) as ProtocolContractManifest;

function artifactFor(contract: ProtocolContractReference): ProtocolArtifact {
  return JSON.parse(
    readFileSync(resolve(SURFACE_ROOT, contract.artifactRef), "utf8")
  ) as ProtocolArtifact;
}

function protocolIdentity(item: ProtocolContractItem): string {
  return [item.kind, item.method, item.direction, item.name].join("\0");
}

interface Options {
  maturity?: SurfaceMaturity;
  disposition?: SurfaceDisposition;
  sideEffect?: SurfaceSideEffect;
  rationale?: string;
}

function mapped(mapping: string, driverIds: readonly string[], options: Options = {}): SurfaceClassification {
  return {
    gatewayMapping: mapping,
    exclusion: null,
    maturity: options.maturity ?? "stable",
    disposition: options.disposition ?? "exposed",
    driverIds,
    sideEffect: options.sideEffect ?? "read_only",
    safety: "control_plane",
    machineCallable: true,
    rationale: options.rationale ?? "Declared protocol item is accepted by the exact fingerprinted driver subset.",
    verification: ["tests/surface-matrix.test.ts", "tests/e2e/client-compatibility.test.ts"]
  };
}

function dynamic(driverIds: readonly string[]): SurfaceClassification {
  return {
    gatewayMapping: null,
    exclusion: "dynamic_extension_entry",
    maturity: "experimental",
    disposition: "catalog_only",
    driverIds,
    sideEffect: "read_only",
    safety: "control_plane",
    machineCallable: false,
    rationale: "Dynamic tool instances are represented by a dated schema/tool-list hash rather than frozen as public operations.",
    verification: ["tests/surface-matrix.test.ts"]
  };
}

function unavailable(driverIds: readonly string[]): SurfaceClassification {
  return {
    gatewayMapping: null,
    exclusion: "platform_unavailable",
    maturity: "experimental",
    disposition: "unavailable",
    driverIds,
    sideEffect: "read_only",
    safety: "unenforced",
    machineCallable: false,
    rationale: "No native Agent protocol is declared for this accepted fingerprint.",
    verification: ["tests/surface-matrix.test.ts"]
  };
}

export interface RuntimeProtocolContract {
  provider: ProviderId;
  surface: string;
  nativeSurfaceHash: string;
  items: readonly ProtocolContractItem[];
}

function runtimeItem(
  kind: ProtocolContractItem["kind"],
  method: string,
  direction: ProtocolContractItem["direction"],
  name: string
): ProtocolContractItem {
  return Object.freeze({ kind, method, direction, name });
}

function codexRuntimeProtocolContract(): RuntimeProtocolContract {
  const fields = (method: string, direction: ProtocolContractItem["direction"], names: readonly string[]) =>
    names.map(name => runtimeItem("schema_field", method, direction, name));
  return Object.freeze({
    provider: "codex",
    surface: "codex-app-server-json-rpc",
    nativeSurfaceHash: CODEX_APP_SERVER_NATIVE_SURFACE_HASH,
    items: Object.freeze([
      runtimeItem("protocol_method", CODEX_APP_SERVER_INITIALIZE_METHOD, "input", CODEX_APP_SERVER_INITIALIZE_METHOD),
      runtimeItem("protocol_notification", CODEX_APP_SERVER_INITIALIZED_NOTIFICATION, "outbound", CODEX_APP_SERVER_INITIALIZED_NOTIFICATION),
      ...CODEX_APP_SERVER_METHODS.map(name => runtimeItem("protocol_method", name, "input", name)),
      ...CODEX_PUBLIC_NOTIFICATIONS.map(name => runtimeItem("protocol_notification", name, "inbound", name)),
      ...fields("initialize", "input", CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS.initialize),
      ...fields("initialize", "output", CODEX_APP_SERVER_INITIALIZE_OUTPUT_PROTOCOL_FIELDS),
      ...fields("account/read", "input", CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS["account/read"]),
      ...fields("account/read", "output", CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["account/read"]),
      ...fields("model/list", "input", CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS["model/list"]),
      ...fields("model/list", "output", CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["model/list"]),
      ...fields("thread/start", "input", CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS["thread/start"]),
      ...fields("thread/resume", "input", CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS["thread/resume"]),
      ...fields("thread/fork", "input", CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS["thread/fork"]),
      ...fields("thread/start", "output", CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["thread/start"]),
      ...fields("thread/resume", "output", CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["thread/resume"]),
      ...fields("thread/fork", "output", CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["thread/fork"]),
      ...fields("thread", "output", CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS.thread),
      ...fields("turn/start", "input", CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS["turn/start"]),
      ...fields("turn/start", "output", CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS["turn/start"]),
      ...fields("turn", "output", CODEX_APP_SERVER_OUTPUT_PROTOCOL_FIELDS.turn),
      ...fields("turn/interrupt", "input", CODEX_APP_SERVER_INPUT_PROTOCOL_FIELDS["turn/interrupt"]),
      ...CODEX_PUBLIC_NOTIFICATIONS.flatMap(name => fields(
        name,
        "inbound",
        CODEX_APP_SERVER_NOTIFICATION_PROTOCOL_FIELDS[name]
      ))
    ])
  });
}

function fieldMappingPrefix(provider: ProviderId, item: ProtocolContractItem): string {
  if (provider === "claude") {
    return `claude.mcp.${item.method.replace("/", "_")}.${item.direction}`;
  }
  if (provider === "codex") {
    const events: Record<string, string> = {
      "thread/started": "codex.app_server.event.thread_started",
      "turn/started": "codex.app_server.event.turn_started",
      "turn/completed": "codex.app_server.event.turn_completed",
      "item/agentMessage/delta": "codex.app_server.event.message_delta",
      error: "codex.app_server.event.error"
    };
    if (events[item.method]) return events[item.method]!;
    if (item.method === "thread" || item.method === "turn") return `codex.app_server.${item.method}`;
    return `codex.app_server.${item.method.replace("/", "_")}.${item.direction}`;
  }
  const grokFields: Record<string, string> = {
    "session/new:input": "grok.acp.session_new.input",
    "session/load:input": "grok.acp.session_load.input",
    "session/new:output": "grok.acp.session.output",
    "session/load:output": "grok.acp.session.output",
    "session/prompt:input": "grok.acp.session_prompt.input",
    "session/prompt:output": "grok.acp.session_prompt.output",
    "session/update:inbound": "grok.acp.session_update",
    "$/cancelRequest:outbound": "grok.acp.cancel_request",
    "session/cancel:outbound": "grok.acp.session_cancel"
  };
  return grokFields[`${item.method}:${item.direction}`] ?? `grok.acp.${item.method.replace("/", "_")}.${item.direction}`;
}

function classificationFor(provider: ProviderId, item: ProtocolContractItem): SurfaceClassification {
  if (provider === "agy") return unavailable(["agy.headless"]);
  const driver = provider === "claude" ? ["claude.mcp"] : provider === "codex" ? ["codex.app_server"] : ["grok.acp"];
  const options = provider === "claude" || provider === "codex"
    ? { maturity: "experimental" as const, disposition: "exposed" as const }
    : {};
  if (item.kind === "dynamic_extension") return dynamic(driver);
  if (item.kind === "protocol_method") {
    const mapping = provider === "claude"
      ? `claude.native_mcp_driver.${item.method.replace("/", "_")}`
      : provider === "codex"
        ? `codex.app_server.${item.method.replace("/", "_")}`
        : `grok.acp.${item.method.replace("/", "_")}`;
    return mapped(mapping, driver, options);
  }
  if (item.kind === "protocol_notification") {
    const mapping = provider === "claude"
      ? "claude.native_mcp_driver.initialized"
      : provider === "codex"
        ? item.direction === "outbound"
          ? "codex.app_server.initialized"
          : `codex.app_server.event.${item.method.replaceAll("/", "_")}`
        : item.direction === "outbound"
          ? `grok.acp.control.${item.method.replaceAll("/", "_")}`
          : `grok.acp.event.${item.method.replace("/", "_")}`;
    return mapped(mapping, driver, options);
  }
  return mapped(`${fieldMappingPrefix(provider, item)}.${item.name}`, driver, {
    ...options,
    ...(provider === "grok" && item.method === "session/prompt" && item.direction === "input"
      ? { sideEffect: "workspace_write" as const }
      : {})
  });
}

function inventory(
  runtime: RuntimeProtocolContract,
  runtimeSourceRefs: readonly string[]
): NativeProtocolInventory {
  const fingerprint = acceptedSurfaceFingerprints()[runtime.provider];
  const contract = protocolContractManifest.providers.find(value =>
    value.provider === runtime.provider && value.surface === runtime.surface
  );
  if (!contract) throw new Error(`protocol_contract_drift:missing:${runtime.provider}:${runtime.surface}`);
  const artifact = artifactFor(contract);
  const runtimeContractHash = protocolContractHash(runtime);
  const classification = new Map(runtime.items.map(item => [
    protocolIdentity(item), classificationFor(runtime.provider, item)
  ]));
  const contractItems = artifact.items.map(item => ({
    ...item,
    sourceLine: `${item.method}:${item.name}`,
    classification: classification.get(protocolIdentity(item))
  } satisfies NativeProtocolItem));
  return Object.freeze({
    provider: runtime.provider,
    surface: runtime.surface,
    fingerprint,
    source: Object.freeze({ ref: contract.artifactRef, sha256: contract.artifactSha256, observedAt: artifact.observedAt }),
    runtimeSourceRefs: Object.freeze([...runtimeSourceRefs]),
    nativeSurfaceHash: runtime.nativeSurfaceHash,
    runtimeContractHash,
    items: Object.freeze(contractItems.map(item => Object.freeze(item)))
  });
}

export function acceptedRuntimeProtocolContracts(): readonly RuntimeProtocolContract[] {
  return Object.freeze([
    CLAUDE_MCP_RUNTIME_PROTOCOL_CONTRACT,
    codexRuntimeProtocolContract(),
    GROK_ACP_RUNTIME_PROTOCOL_CONTRACT,
    AGY_RUNTIME_PROTOCOL_CONTRACT
  ]);
}

export function protocolInventoriesFromRuntimeContracts(
  runtimes: readonly RuntimeProtocolContract[]
): NativeProtocolInventory[] {
  const refs: Record<ProviderId, readonly string[]> = {
    claude: ["src/providers/drivers/claude/mcp.ts", "src/providers/drivers/claude/descriptor.ts"],
    codex: [
      "src/protocol/jsonRpcProcess.ts", "src/providers/drivers/codex/appServer.ts",
      "src/providers/drivers/codex/normalize.ts", "src/providers/drivers/codex/descriptor.ts"
    ],
    grok: [
      "src/protocol/jsonRpcProcess.ts", "src/providers/drivers/grok/acp.ts",
      "src/providers/drivers/grok/normalize.ts", "src/providers/drivers/grok/descriptor.ts"
    ],
    agy: ["src/providers/drivers/agy/descriptor.ts"]
  };
  return runtimes.map(runtime => inventory(runtime, refs[runtime.provider]));
}

export function acceptedProtocolInventories(): NativeProtocolInventory[] {
  return protocolInventoriesFromRuntimeContracts(acceptedRuntimeProtocolContracts());
}

export function acceptedProtocolContractManifest(): ProtocolContractManifest {
  return structuredClone(protocolContractManifest);
}

export function protocolContractHash(value: {
  provider: ProviderId;
  surface: string;
  nativeSurfaceHash: string;
  items: readonly ProtocolContractItem[];
}): string {
  return fingerprint(value);
}

export function protocolArtifactHash(value: Buffer | string): string {
  return sha256(value);
}
