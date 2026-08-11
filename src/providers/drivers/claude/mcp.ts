import type { OperationSpec } from "../../../jobs/types.js";
import { JobError } from "../../../jobs/types.js";
import { GATEWAY_PACKAGE_VERSION, PROVIDER_ADAPTER_ID } from "../../../jobs/runtimeRevisions.js";
import { evaluateDriverPolicy, isSensitiveExecutionGated, sensitiveExecutionGateReason } from "../../../policy/evaluate.js";
import type { PreparedCommand, ProviderWarning } from "../../../types.js";
import {
  compatibilityEvidenceHashes,
  discoveryEvidenceFromMatch,
  matchDiscoveryEvidence
} from "../registry.js";
import type {
  DiscoveryContext,
  DriverDiscoveryEvidence,
  DriverEvent,
  DriverEventSink,
  DriverExecutionContext,
  DriverRawResult,
  PreparedInvocation,
  ProviderDriver,
  ProviderPublicResult
} from "../types.js";
import { DriverRuntimeError } from "../types.js";
import {
  CLAUDE_MCP_NATIVE_SURFACE_HASH,
  computeClaudeMcpToolListHash,
  createClaudeMcpDescriptor,
  type ClaudeMcpAcceptedEvidence,
  type ClaudeMcpTool
} from "./descriptor.js";
import { ClaudeDriverError } from "./normalize.js";

const CLAUDE_MCP_OPERATION = "claude.native_mcp_driver";
const CLAUDE_MCP_PROTOCOL_VERSION = "2024-11-05";
/** Canonical method mapping owned by the deliberately injected MCP client abstraction. */
export const CLAUDE_MCP_CLIENT_INITIALIZE_METHOD = "initialize" as const;
export const CLAUDE_MCP_CLIENT_INITIALIZED_NOTIFICATION = "notifications/initialized" as const;
export const CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD = "tools/list" as const;
const CLAUDE_MCP_INITIALIZE_INPUT = Object.freeze({
  topLevel: Object.freeze(["protocolVersion", "clientInfo", "capabilities"] as const),
  clientInfo: Object.freeze(["name", "version"] as const)
});
const CLAUDE_MCP_INITIALIZE_OUTPUT = Object.freeze({
  topLevel: Object.freeze(["protocolVersion", "capabilities", "serverInfo"] as const),
  capabilities: Object.freeze(["tools"] as const),
  serverInfo: Object.freeze(["name", "version"] as const)
});
const CLAUDE_MCP_TOOLS_LIST_INPUT = Object.freeze(["cursor"] as const);
const CLAUDE_MCP_TOOLS_LIST_OUTPUT = Object.freeze({
  topLevel: Object.freeze(["tools", "nextCursor"] as const),
  tool: Object.freeze(["name", "description", "inputSchema"] as const)
});

function prefixed(prefix: string, fields: readonly string[]): string[] {
  return fields.map(field => `${prefix}.${field}`);
}

function protocolItem(
  kind: "protocol_method" | "protocol_notification" | "schema_field" | "dynamic_extension",
  method: string,
  direction: "input" | "output" | "inbound" | "outbound",
  name: string
) {
  return Object.freeze({ kind, method, direction, name });
}

const CLAUDE_MCP_INITIALIZE_INPUT_CONTRACT_FIELDS = Object.freeze([
  "protocolVersion", "clientInfo", ...prefixed("clientInfo", CLAUDE_MCP_INITIALIZE_INPUT.clientInfo), "capabilities"
]);
const CLAUDE_MCP_INITIALIZE_OUTPUT_CONTRACT_FIELDS = Object.freeze([
  "protocolVersion", "capabilities", ...prefixed("capabilities", CLAUDE_MCP_INITIALIZE_OUTPUT.capabilities),
  "serverInfo", ...prefixed("serverInfo", CLAUDE_MCP_INITIALIZE_OUTPUT.serverInfo)
]);
const CLAUDE_MCP_TOOLS_LIST_OUTPUT_CONTRACT_FIELDS = Object.freeze([
  ...CLAUDE_MCP_TOOLS_LIST_OUTPUT.topLevel,
  ...CLAUDE_MCP_TOOLS_LIST_OUTPUT.tool.map(field => `tools[].${field}`)
]);

export const CLAUDE_MCP_RUNTIME_PROTOCOL_CONTRACT = Object.freeze({
  provider: "claude" as const,
  surface: "claude-mcp-json-rpc" as const,
  nativeSurfaceHash: CLAUDE_MCP_NATIVE_SURFACE_HASH,
  items: Object.freeze([
    protocolItem("protocol_method", CLAUDE_MCP_CLIENT_INITIALIZE_METHOD, "input", CLAUDE_MCP_CLIENT_INITIALIZE_METHOD),
    protocolItem("protocol_notification", CLAUDE_MCP_CLIENT_INITIALIZED_NOTIFICATION, "outbound", CLAUDE_MCP_CLIENT_INITIALIZED_NOTIFICATION),
    protocolItem("protocol_method", CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD, "input", CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD),
    ...CLAUDE_MCP_INITIALIZE_INPUT_CONTRACT_FIELDS.map(name => protocolItem("schema_field", CLAUDE_MCP_CLIENT_INITIALIZE_METHOD, "input", name)),
    ...CLAUDE_MCP_INITIALIZE_OUTPUT_CONTRACT_FIELDS.map(name => protocolItem("schema_field", CLAUDE_MCP_CLIENT_INITIALIZE_METHOD, "output", name)),
    ...CLAUDE_MCP_TOOLS_LIST_INPUT.map(name => protocolItem("schema_field", CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD, "input", name)),
    ...CLAUDE_MCP_TOOLS_LIST_OUTPUT_CONTRACT_FIELDS.map(name => protocolItem("schema_field", CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD, "output", name)),
    protocolItem("dynamic_extension", CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD, "output", "tools[].dynamic")
  ])
});
const CLAUDE_MCP_TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const DEFAULT_MAX_TOOL_PAGES = 64;
const DEFAULT_MAX_TOOLS = 4_096;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
// JsonRpcProcessClient can require its 100ms grace plus two 1s close bounds.
const DEFAULT_CLOSE_TIMEOUT_MS = 2_500;
const DEFAULT_TERMINATION_CONFIRMATION_MS = 2_500;

export interface ClaudeMcpClientContext {
  readonly command: Readonly<Omit<PreparedCommand, "argv" | "env"> & {
    readonly argv: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  }>;
  readonly signal: AbortSignal;
  readonly maxOutputBytes: number;
}

export type ClaudeMcpTerminationReason = "abort" | "timeout" | "failure" | "close_timeout";

export interface ClaudeMcpClient {
  [CLAUDE_MCP_CLIENT_INITIALIZE_METHOD](params?: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void> | void;
  request(method: string, params?: unknown): Promise<unknown>;
  close(): Promise<void>;
  /** Must synchronously initiate termination of the factory-owned transport. */
  terminate(reason: ClaudeMcpTerminationReason): void;
  /** Resolves only after the owned transport has stopped. */
  waitForTermination(): Promise<void>;
}

export type ClaudeMcpClientFactory = (context: ClaudeMcpClientContext) => ClaudeMcpClient;

export interface InspectClaudeMcpToolsOptions {
  signal?: AbortSignal;
  maxPages?: number;
  maxTools?: number;
  timeoutMs?: number;
  closeTimeoutMs?: number;
  terminationConfirmationMs?: number;
  maxOutputBytes?: number;
  command?: PreparedCommand;
}

export interface ClaudeMcpToolInspection {
  tools: readonly ClaudeMcpTool[];
  toolListHash: string;
}

export interface CreateClaudeMcpDriverOptions {
  evidence: ClaudeMcpAcceptedEvidence;
  clientFactory: ClaudeMcpClientFactory;
  executable?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  closeTimeoutMs?: number;
  terminationConfirmationMs?: number;
  now?: () => Date;
  discoveryCwd?: string;
}

interface ToolsListPage {
  tools: readonly ClaudeMcpTool[];
  nextCursor?: string;
}

interface ClaudeMcpExecutionSnapshot {
  readonly command: PreparedCommand;
  readonly warnings: readonly ProviderWarning[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactRecord(value: unknown, fields: readonly string[], name: string): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some(field => !fields.includes(field))) {
    throw new DriverRuntimeError("protocol_incompatible", `${name} contains unsupported fields`);
  }
  return value;
}

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1) {
    throw new DriverRuntimeError("protocol_incompatible", `${field} must be a positive integer`);
  }
  return selected;
}

function cancelled(message: string): DriverRuntimeError {
  return new DriverRuntimeError("cancelled", message);
}

function sanitizedRuntimeError(error: unknown, message: string): DriverRuntimeError {
  return error instanceof DriverRuntimeError
    ? error
    : new DriverRuntimeError("provider_failure", message);
}

function terminationUnconfirmed(primary: DriverRuntimeError): DriverRuntimeError {
  return new DriverRuntimeError(
    "provider_failure",
    "Claude MCP process termination was not confirmed",
    { reason: "termination_unconfirmed", primaryCode: primary.code }
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw cancelled("Claude MCP inspection was cancelled");
}

async function waitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<T> {
  throwIfAborted(signal);

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      callback();
    };
    const abort = (): void => {
      finish(() => reject(cancelled("Claude MCP inspection was cancelled")));
    };
    const timeout = setTimeout(() => {
      finish(() => reject(new DriverRuntimeError("timeout", "Claude MCP inspection timed out")));
    }, timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    promise.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error))
    );
  });
}

function cloneJsonValue<T>(value: T, field: string): T {
  try {
    return structuredClone(value);
  } catch {
    throw new DriverRuntimeError("protocol_incompatible", `${field} is not cloneable JSON data`);
  }
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

function immutableCommand(command: PreparedCommand): PreparedCommand {
  return deepFreeze({
    ...command,
    argv: [...command.argv],
    ...(command.env === undefined ? {} : { env: { ...command.env } })
  });
}

function mcpCommand(
  executable: string,
  cwd: string,
  timeoutMs: number,
  maxOutputBytes: number
): PreparedCommand {
  if (typeof executable !== "string" || executable.length === 0 || executable.includes("\0") ||
      typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP executable or cwd is invalid");
  }
  return immutableCommand({
    executable,
    argv: ["mcp", "serve"],
    cwd,
    timeoutMs,
    maxOutputBytes,
    stdin: "pipe",
    expectedOutputFormat: "jsonl"
  });
}

function jsonBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("not JSON");
    return Buffer.byteLength(serialized, "utf8");
  } catch {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP returned non-JSON tool data");
  }
}

function validateJsonValue(
  value: unknown,
  field: string,
  seen = new Set<object>(),
  depth = 0
): void {
  if (depth > 64) {
    throw new DriverRuntimeError("output_overflow", `${field} exceeded the MCP schema depth cap`);
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object") {
    throw new DriverRuntimeError("protocol_incompatible", `${field} is not JSON data`);
  }
  if (seen.has(value)) {
    throw new DriverRuntimeError("protocol_incompatible", `${field} is cyclic`);
  }
  seen.add(value);
  if (Array.isArray(value)) {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new DriverRuntimeError("protocol_incompatible", `${field} contains symbol properties`);
    }
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        throw new DriverRuntimeError("protocol_incompatible", `${field} is a sparse array`);
      }
      validateJsonValue(value[index], `${field}[${index}]`, seen, depth + 1);
    }
  } else {
    if (!isRecord(value) || Object.getOwnPropertySymbols(value).length > 0) {
      throw new DriverRuntimeError("protocol_incompatible", `${field} is not a plain JSON object`);
    }
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor) || descriptor.value === undefined) {
        throw new DriverRuntimeError("protocol_incompatible", `${field} contains a non-data field`);
      }
      validateJsonValue(descriptor.value, `${field}.field`, seen, depth + 1);
    }
  }
  seen.delete(value);
}

function normalizedTool(value: unknown, index: number): ClaudeMcpTool {
  const source = exactRecord(value, CLAUDE_MCP_TOOLS_LIST_OUTPUT.tool, `tools/list tool ${index}`);
  if (typeof source.name !== "string" || !source.name.trim() || source.inputSchema === undefined) {
    throw new DriverRuntimeError("protocol_incompatible", `tools/list tool ${index} is malformed`);
  }
  if (source.description !== undefined && typeof source.description !== "string") {
    throw new DriverRuntimeError("protocol_incompatible", `tools/list tool ${index} has an invalid description`);
  }
  if (!CLAUDE_MCP_TOOL_NAME.test(source.name)) {
    throw new DriverRuntimeError("protocol_incompatible", `tools/list tool ${index} has an invalid name`);
  }
  validateJsonValue(source.inputSchema, `tools[${index}].inputSchema`);
  if (!isRecord(source.inputSchema)) {
    throw new DriverRuntimeError("protocol_incompatible", `tools/list tool ${index} inputSchema must be an object`);
  }
  return Object.freeze({
    name: source.name,
    inputSchema: deepFreeze(cloneJsonValue(source.inputSchema, `tools[${index}].inputSchema`))
  }) as ClaudeMcpTool;
}

function parseInitializeResult(value: unknown): void {
  const source = exactRecord(value, CLAUDE_MCP_INITIALIZE_OUTPUT.topLevel, "Claude MCP initialize result");
  const capabilities = exactRecord(source.capabilities, CLAUDE_MCP_INITIALIZE_OUTPUT.capabilities, "Claude MCP capabilities");
  const serverInfo = exactRecord(source.serverInfo, CLAUDE_MCP_INITIALIZE_OUTPUT.serverInfo, "Claude MCP server info");
  if (source.protocolVersion !== CLAUDE_MCP_PROTOCOL_VERSION || !isRecord(capabilities.tools) ||
      typeof serverInfo.name !== "string" || typeof serverInfo.version !== "string") {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP initialize result is incompatible");
  }
}

function parseToolsPage(value: unknown): ToolsListPage {
  const source = exactRecord(value, CLAUDE_MCP_TOOLS_LIST_OUTPUT.topLevel, "Claude MCP tools/list result");
  if (!Array.isArray(source.tools)) {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP tools/list result is malformed");
  }
  if (source.nextCursor !== undefined && (typeof source.nextCursor !== "string" || !source.nextCursor)) {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP tools/list cursor is invalid");
  }
  return {
    tools: source.tools.map((tool, index) => normalizedTool(tool, index)),
    ...(typeof source.nextCursor === "string" ? { nextCursor: source.nextCursor } : {})
  };
}

function canonicalTools(tools: readonly ClaudeMcpTool[]): readonly ClaudeMcpTool[] {
  const ordered = [...tools].sort((left, right) => left.name.localeCompare(right.name));
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index - 1]!.name === ordered[index]!.name) {
      throw new DriverRuntimeError("protocol_incompatible", "Claude MCP advertised a duplicate tool name");
    }
  }
  return Object.freeze(ordered);
}

/**
 * Performs the bounded, read-only MCP discovery handshake. A client must be
 * injected deliberately; there is intentionally no PATH-backed default.
 */
export async function inspectClaudeMcpTools(
  clientFactory: ClaudeMcpClientFactory,
  options: InspectClaudeMcpToolsOptions = {}
): Promise<ClaudeMcpToolInspection> {
  const maxPages = positiveInteger(options.maxPages, DEFAULT_MAX_TOOL_PAGES, "maxPages");
  const maxTools = positiveInteger(options.maxTools, DEFAULT_MAX_TOOLS, "maxTools");
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const closeTimeoutMs = positiveInteger(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, "closeTimeoutMs");
  const terminationConfirmationMs = positiveInteger(
    options.terminationConfirmationMs,
    DEFAULT_TERMINATION_CONFIRMATION_MS,
    "terminationConfirmationMs"
  );
  const maxOutputBytes = positiveInteger(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes");
  const deadline = Date.now() + timeoutMs;
  const wait = async <T>(promise: Promise<T>): Promise<T> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new DriverRuntimeError("timeout", "Claude MCP inspection timed out");
    return await waitWithSignal(promise, options.signal, remaining);
  };
  throwIfAborted(options.signal);

  let client: ClaudeMcpClient | undefined;
  let primaryError: DriverRuntimeError | undefined;
  let terminationStarted = false;
  const lifecycleController = new AbortController();
  const propagateAbort = (): void => lifecycleController.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", propagateAbort, { once: true });
  if (options.signal?.aborted) propagateAbort();
  const transportSignal = lifecycleController.signal;
  const command = immutableCommand(options.command ?? mcpCommand(
    "claude", process.cwd(), timeoutMs, maxOutputBytes
  ));
  if (command.maxOutputBytes !== maxOutputBytes || command.timeoutMs !== timeoutMs || command.stdin !== "pipe") {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP command limits are not bound to the inspection");
  }
  const factoryContext = Object.freeze({ command, signal: transportSignal, maxOutputBytes });
  const beginTermination = (reason: ClaudeMcpTerminationReason): void => {
    if (!client || terminationStarted) return;
    terminationStarted = true;
    lifecycleController.abort(reason);
    try {
      client.terminate(reason);
    } catch {
      // The primary error remains authoritative; confirmation below is bounded.
    }
  };
  try {
    const activeClient = clientFactory(factoryContext);
    client = activeClient;
    const initializeParams = {
      protocolVersion: CLAUDE_MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "agent-cli-gateway", version: GATEWAY_PACKAGE_VERSION }
    };
    exactRecord(initializeParams, CLAUDE_MCP_INITIALIZE_INPUT.topLevel, "Claude MCP initialize params");
    exactRecord(initializeParams.clientInfo, CLAUDE_MCP_INITIALIZE_INPUT.clientInfo, "Claude MCP client info");
    const initialized = await wait(activeClient[CLAUDE_MCP_CLIENT_INITIALIZE_METHOD](initializeParams));
    parseInitializeResult(initialized);
    throwIfAborted(options.signal);
    await wait(Promise.resolve(activeClient.notify(CLAUDE_MCP_CLIENT_INITIALIZED_NOTIFICATION)));

    const tools: ClaudeMcpTool[] = [];
    const cursors = new Set<string>();
    let outputBytes = 0;
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
      throwIfAborted(options.signal);
      const requestParams = cursor === undefined ? {} : { cursor };
      exactRecord(requestParams, CLAUDE_MCP_TOOLS_LIST_INPUT, "Claude MCP tools/list params");
      const rawPage = await wait(activeClient.request(CLAUDE_MCP_CLIENT_TOOLS_LIST_METHOD, requestParams));
      validateJsonValue(rawPage, "tools/list result");
      outputBytes += jsonBytes(rawPage);
      if (outputBytes > maxOutputBytes) {
        throw new DriverRuntimeError("output_overflow", "Claude MCP tool/schema output exceeded its byte cap");
      }
      const page = parseToolsPage(rawPage);
      if (tools.length + page.tools.length > maxTools) {
        throw new DriverRuntimeError("output_overflow", "Claude MCP tool count exceeded its cap");
      }
      tools.push(...page.tools);
      if (page.nextCursor === undefined) {
        const canonical = canonicalTools(tools);
        return Object.freeze({
          tools: canonical,
          toolListHash: computeClaudeMcpToolListHash(canonical)
        });
      }
      if (cursors.has(page.nextCursor)) {
        throw new DriverRuntimeError("protocol_incompatible", "Claude MCP tools/list cursor repeated");
      }
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new DriverRuntimeError("output_overflow", "Claude MCP tools/list page count exceeded its cap");
  } catch (error) {
    primaryError = sanitizedRuntimeError(error, "Claude MCP control process failed");
    beginTermination(primaryError.code === "cancelled"
      ? "abort"
      : primaryError.code === "timeout"
        ? "timeout"
        : "failure");
    throw primaryError;
  } finally {
    try {
      if (client) {
        if (terminationStarted) {
          try {
            await waitWithSignal(client.waitForTermination(), undefined, terminationConfirmationMs);
          } catch {
            throw terminationUnconfirmed(primaryError ??
              new DriverRuntimeError("provider_failure", "Claude MCP process termination was requested"));
          }
        } else {
          let closeError: DriverRuntimeError | undefined;
          try {
            await waitWithSignal(client.close(), undefined, closeTimeoutMs);
          } catch (error) {
            closeError = sanitizedRuntimeError(error, "Claude MCP client close failed");
          }
          if (closeError === undefined) {
            try {
              await waitWithSignal(client.waitForTermination(), undefined, terminationConfirmationMs);
            } catch (error) {
              closeError = sanitizedRuntimeError(error, "Claude MCP normal termination was not confirmed");
            }
          }
          if (closeError !== undefined) {
            beginTermination("close_timeout");
            try {
              await waitWithSignal(client.waitForTermination(), undefined, terminationConfirmationMs);
            } catch {
              throw terminationUnconfirmed(primaryError ?? closeError);
            }
            if (primaryError === undefined) throw closeError;
          }
        }
      }
    } finally {
      options.signal?.removeEventListener("abort", propagateAbort);
    }
  }
}

function snapshotMatch(
  context: DiscoveryContext,
  evidence: ClaudeMcpAcceptedEvidence,
  driverId: string,
  revision: string,
  descriptorHash: string,
  exactHashes: readonly string[]
): DriverDiscoveryEvidence {
  const discovery = context.snapshot.providers.claude;
  const live = {
    platform: context.platform,
    architecture: context.architecture,
    binaryPresent: discovery.binary === "present",
    version: discovery.binaryIdentity?.version,
    sha256: discovery.binaryIdentity?.sha256,
    fingerprints: discovery.fingerprints
  };
  const match = matchDiscoveryEvidence(context.matchMode ?? "strict", live, evidence);
  return discoveryEvidenceFromMatch(
    { provider: "claude", driverId, revision },
    match,
    exactHashes,
    compatibilityEvidenceHashes(descriptorHash, live)
  );
}

function discoveryHashes(
  descriptorHash: string,
  evidence: ClaudeMcpAcceptedEvidence
): readonly string[] {
  return Object.freeze([
    descriptorHash,
    evidence.binarySha256,
    evidence.adapterHash,
    evidence.platformHash,
    evidence.helpHash,
    evidence.protocolHash,
    evidence.schemaHash,
    evidence.configHash,
    evidence.nativeSurfaceHash,
    evidence.toolListHash
  ]);
}

function assertCallableSpec(spec: OperationSpec, adapterRevision: string): void {
  if (spec.adapterId !== PROVIDER_ADAPTER_ID || spec.provider !== "claude" || spec.driverId !== "claude.mcp" ||
      spec.driverRevision !== "claude.mcp-v1" || spec.adapterRevision !== adapterRevision ||
      spec.operationId !== CLAUDE_MCP_OPERATION) {
    throw new DriverRuntimeError("capability_unavailable", "operation is not bound to the Claude MCP driver");
  }
}

function assertPublicOrInternal(context: DriverExecutionContext): void {
  if (!context.policy || isSensitiveExecutionGated(context.policy)) {
    throw new JobError("capability_gated", "capability_gated", {
      reason: sensitiveExecutionGateReason
    });
  }
}

function assertContextBinding(spec: OperationSpec, context: DriverExecutionContext): void {
  if (context.routeDecisionId !== undefined && context.routeDecisionId !== spec.routeDecisionId) {
    throw new DriverRuntimeError("capability_drift", "Claude MCP route-decision binding changed");
  }
  if (context.workspaceIdentity !== undefined && context.workspaceIdentity !== spec.cwdIdentity) {
    throw new DriverRuntimeError("capability_drift", "Claude MCP workspace binding changed");
  }
}

function assertExpectedInvocation(invocation: PreparedInvocation, executable: string): void {
  if (invocation.kind !== "process" || invocation.command.executable !== executable ||
      invocation.command.argv.length !== 2 || invocation.command.argv[0] !== "mcp" ||
      invocation.command.argv[1] !== "serve" || invocation.command.stdin !== "pipe") {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP invocation was not prepared by this driver");
  }
}

function inspectionFromRaw(raw: DriverRawResult, expectedHash: string): ClaudeMcpToolInspection {
  if (!isRecord(raw.value) || !Array.isArray(raw.value.tools) || typeof raw.value.toolListHash !== "string") {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP result is malformed");
  }
  const tools = canonicalTools(raw.value.tools.map((tool, index) => normalizedTool(tool, index)));
  const actualHash = computeClaudeMcpToolListHash(tools);
  if (raw.value.toolListHash !== actualHash || actualHash !== expectedHash) {
    throw new DriverRuntimeError("capability_drift", "Claude MCP tool-list evidence changed");
  }
  return { tools, toolListHash: actualHash };
}

function warningsFromRaw(raw: DriverRawResult): readonly ProviderWarning[] {
  if (!isRecord(raw.value) || !Array.isArray(raw.value.warnings) || raw.value.warnings.length > 128) {
    throw new DriverRuntimeError("protocol_incompatible", "Claude MCP result warnings are malformed");
  }
  return Object.freeze(raw.value.warnings.map(item => {
    if (!isRecord(item) || typeof item.code !== "string" || typeof item.message !== "string" ||
        item.code.length === 0 || item.code.length > 256 || item.message.length > 1_024) {
      throw new DriverRuntimeError("protocol_incompatible", "Claude MCP result warning is malformed");
    }
    return Object.freeze({ code: item.code, message: item.message });
  }));
}

export function createClaudeMcpDriver(options: CreateClaudeMcpDriverOptions): ProviderDriver {
  const evidence = deepFreeze(cloneJsonValue(options.evidence, "accepted Claude MCP evidence"));
  const descriptor = createClaudeMcpDescriptor(evidence);
  const clientFactory = options.clientFactory;
  const executable = options.executable ?? "claude";
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const maxOutputBytes = positiveInteger(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes");
  const closeTimeoutMs = positiveInteger(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, "closeTimeoutMs");
  const terminationConfirmationMs = positiveInteger(
    options.terminationConfirmationMs,
    DEFAULT_TERMINATION_CONFIRMATION_MS,
    "terminationConfirmationMs"
  );
  const now = options.now ?? (() => new Date());
  const discoveryCommand = mcpCommand(executable, options.discoveryCwd ?? process.cwd(), timeoutMs, maxOutputBytes);
  const ownedInvocations = new WeakMap<object, ClaudeMcpExecutionSnapshot>();

  return Object.freeze({
    descriptor,

    async discover(context: DiscoveryContext): Promise<DriverDiscoveryEvidence> {
      const base = snapshotMatch(
        context,
        evidence,
        descriptor.driverId,
        descriptor.revision,
        descriptor.evidence.descriptorHash,
        discoveryHashes(descriptor.evidence.descriptorHash, evidence)
      );
      if (!base.supported) return base;
      const inspected = await inspectClaudeMcpTools(clientFactory, {
        timeoutMs,
        closeTimeoutMs,
        terminationConfirmationMs,
        maxOutputBytes,
        command: discoveryCommand
      });
      if (inspected.toolListHash !== evidence.toolListHash) {
        if ((context.matchMode ?? "strict") === "strict") {
          throw new DriverRuntimeError("capability_drift", "Claude MCP tool list or schema changed", {
            expectedToolListHash: evidence.toolListHash,
            actualToolListHash: inspected.toolListHash
          });
        }
        return {
          ...base,
          degraded: true,
          warnings: Object.freeze([...(base.warnings ?? []), "protocol_fingerprint_drift"])
        };
      }
      return base;
    },

    async prepare(spec: OperationSpec, context: DriverExecutionContext): Promise<PreparedInvocation> {
      // The initial-v1 sensitivity gate deliberately precedes spec inspection
      // and every possible client-factory/process side effect.
      assertPublicOrInternal(context);
      const policy = deepFreeze(cloneJsonValue(context.policy!, "normalized Claude MCP policy"));
      const boundSpec = deepFreeze(cloneJsonValue(spec, "bound Claude MCP operation spec"));
      const boundContext: DriverExecutionContext = Object.freeze({
        policy,
        ...(context.routeDecisionId === undefined ? {} : { routeDecisionId: context.routeDecisionId }),
        ...(context.workspaceIdentity === undefined ? {} : { workspaceIdentity: context.workspaceIdentity })
      });
      const evaluation = evaluateDriverPolicy(descriptor.access, policy);
      if (!evaluation.eligible) {
        throw new ClaudeDriverError(evaluation.code ?? "policy_denied", "the Claude MCP access policy is ineligible");
      }
      if (policy.sideEffect !== "read_only" || policy.sideEffectPolicy !== "read_only") {
        throw new ClaudeDriverError("policy_denied", "Claude MCP discovery is read-only");
      }
      assertContextBinding(boundSpec, boundContext);
      assertCallableSpec(boundSpec, evidence.adapterRevision);
      const command = mcpCommand(executable, boundSpec.executionCwd, timeoutMs, maxOutputBytes);
      const snapshot = deepFreeze({
        command,
        warnings: evaluation.warnings.map(warning => ({ code: warning.code, message: warning.message }))
      });
      const invocation: PreparedInvocation = deepFreeze({ kind: "process", command: snapshot.command });
      ownedInvocations.set(invocation, snapshot);
      return invocation;
    },

    async execute(
      invocation: PreparedInvocation,
      sink: DriverEventSink,
      signal: AbortSignal
    ): Promise<DriverRawResult> {
      const prepared = ownedInvocations.get(invocation as object);
      if (!prepared) {
        throw new DriverRuntimeError("protocol_incompatible", "Claude MCP execute requires a single-use invocation from prepare");
      }
      ownedInvocations.delete(invocation as object);
      assertExpectedInvocation({ kind: "process", command: prepared.command }, executable);
      throwIfAborted(signal);
      const inspected = await inspectClaudeMcpTools(clientFactory, {
        signal,
        timeoutMs,
        closeTimeoutMs,
        terminationConfirmationMs,
        maxOutputBytes,
        command: prepared.command
      });
      if (inspected.toolListHash !== evidence.toolListHash) {
        throw new DriverRuntimeError("capability_drift", "Claude MCP tool list or schema changed", {
          expectedToolListHash: evidence.toolListHash,
          actualToolListHash: inspected.toolListHash
        });
      }
      throwIfAborted(signal);
      const event: DriverEvent = {
        kind: "status",
        observedAt: now().toISOString(),
        payload: Object.freeze({ phase: "mcp_tools_verified", toolCount: inspected.tools.length })
      };
      await sink.emit(event);
      return {
        value: Object.freeze({
          tools: inspected.tools,
          toolListHash: inspected.toolListHash,
          warnings: prepared.warnings
        }),
        events: Object.freeze([event])
      };
    },

    async normalize(raw: DriverRawResult, operationId: string): Promise<ProviderPublicResult> {
      if (operationId !== CLAUDE_MCP_OPERATION) {
        throw new DriverRuntimeError("capability_unavailable", "Claude MCP never substitutes for a headless request");
      }
      const inspected = inspectionFromRaw(raw, evidence.toolListHash);
      const warnings = warningsFromRaw(raw);
      return Object.freeze({
        provider: "claude",
        driverId: descriptor.driverId,
        operationId: CLAUDE_MCP_OPERATION,
        structured: Object.freeze({ tools: inspected.tools, toolListHash: inspected.toolListHash }),
        warnings
      });
    }
  } satisfies ProviderDriver);
}
import { isAbsolute } from "node:path";
