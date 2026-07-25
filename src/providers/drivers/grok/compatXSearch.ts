import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import type { DiscoverySnapshot } from "../../../discovery/types.js";
import type { ProviderWarning } from "../../../types.js";
import { DriverRuntimeError } from "../types.js";
import { GROK_X_SEARCH_SCHEMA, type GrokXSearchResult } from "./xSearch.js";

export const GROK_COMPAT_X_SEARCH_VERSION = "grok 0.2.106 (bde89716f679)" as const;
export const GROK_COMPAT_X_SEARCH_BINARY_SHA256 =
  "7229f5e2a69b05832c86db82bebda541e92b5c24958fbfacf5c8f463394d3027" as const;
export const GROK_COMPAT_X_SEARCH_MODEL = "grok-4.5" as const;
export const GROK_COMPAT_X_SEARCH_POSITIVE_EVIDENCE_SHA256 =
  "6697be7c52c9c7cb3ae08162a37d763ed6b9b566b225179117ec49bddaf4de7e" as const;
export const GROK_COMPAT_X_SEARCH_NEGATIVE_EVIDENCE_SHA256 =
  "29f85b741d357d6cf490cc0d77b3f77dc4eb2c90a34f65c31ff2929f049044d1" as const;

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TRACE_MAX_BYTES = 8 * 1024 * 1024;
const RESULT_FIELDS = new Set(["author", "text", "url", "timestamp"]);
const NATIVE_X_SEARCH_INPUT_FIELDS = new Set(["query", "limit", "mode"]);
const MAX_NATIVE_X_SEARCH_FANOUT = 3;

export interface GrokCompatXSearchBinding {
  readonly query: string;
  readonly limit: number;
  readonly sessionId: string;
}

export interface GrokCompatXSearchTrace {
  readonly toolType: "x_search";
  readonly toolName: "x_keyword_search";
  readonly query: string;
  readonly limit: number;
  readonly mode: "Latest";
  readonly nativeCallCount: number;
}

export interface GrokCompatXSearchRuntimeCheck {
  readonly warnings: readonly ProviderWarning[];
}

function fail(
  code: "capability_unavailable" | "protocol_incompatible",
  message: string,
  reason = "grok_contract_violation"
): never {
  throw new DriverRuntimeError(code, message, Object.freeze({ reason }));
}

function plain(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail("protocol_incompatible", `${field} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return fail("protocol_incompatible", `${field} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, field: string): void {
  if (Object.keys(value).some(key => !allowed.has(key))) {
    fail("protocol_incompatible", `${field} contains fields outside the closed contract`);
  }
}

function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength ||
      /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function boundedRuntimeVersion(value: string): string {
  return value.length <= 256 && /^[\x20-\x7e]+$/u.test(value)
    ? value
    : "[invalid runtime version]";
}

function boundedRuntimeSha256(value: string): string {
  return /^[0-9a-f]{64}$/u.test(value)
    ? value
    : "[invalid runtime sha256]";
}

export function assertGrokCompatXSearchRuntime(
  snapshot: DiscoverySnapshot | undefined,
  mode: "compatibility" | "strict"
): GrokCompatXSearchRuntimeCheck {
  const identity = snapshot?.providers.grok.binaryIdentity;
  const actualVersion = identity ? boundedRuntimeVersion(identity.version) : undefined;
  const actualSha256 = identity ? boundedRuntimeSha256(identity.sha256) : undefined;
  const details = Object.freeze({
    stage: "runtime_binding",
    reason: identity ? "runtime_identity_mismatch" : "runtime_identity_unavailable",
    identity: Object.freeze({
      mode,
      expectedVersion: GROK_COMPAT_X_SEARCH_VERSION,
      expectedSha256: GROK_COMPAT_X_SEARCH_BINARY_SHA256,
      ...(identity ? { actualVersion, actualSha256 } : {})
    })
  });
  if (!identity) {
    throw new DriverRuntimeError(
      "capability_unavailable",
      "Grok X search requires a discovered CLI runtime identity",
      details
    );
  }
  const drifted = identity.version !== GROK_COMPAT_X_SEARCH_VERSION ||
    identity.sha256 !== GROK_COMPAT_X_SEARCH_BINARY_SHA256;
  if (!drifted) return Object.freeze({ warnings: Object.freeze([]) });
  if (mode === "strict") {
    throw new DriverRuntimeError(
      "capability_drift",
      `Grok X-search runtime identity mismatch: expected version=${GROK_COMPAT_X_SEARCH_VERSION} ` +
      `sha256=${GROK_COMPAT_X_SEARCH_BINARY_SHA256}; actual version=${actualVersion} ` +
      `sha256=${actualSha256}`,
      details
    );
  }
  return Object.freeze({
    warnings: Object.freeze([Object.freeze({
      code: "grok_x_search_runtime_identity_drift",
      message:
        `Grok X-search runtime identity drifted from the live-verified baseline; ` +
        `execution remains fail-closed on the per-request native trace. ` +
        `Expected version=${GROK_COMPAT_X_SEARCH_VERSION} sha256=${GROK_COMPAT_X_SEARCH_BINARY_SHA256}; ` +
        `actual version=${actualVersion} sha256=${actualSha256}.`,
      details: details.identity
    })])
  });
}

export function bindGrokCompatXSearch(
  args: Readonly<Record<string, unknown>>,
  sessionId: string
): GrokCompatXSearchBinding {
  const query = requiredText(args.query, "X-search query", 16_384);
  const limit = args.limit === undefined ? 10 : args.limit;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 25) {
    fail("protocol_incompatible", "X-search limit must be an integer from 1 to 25");
  }
  if (!SESSION_ID.test(sessionId)) {
    fail("protocol_incompatible", "Gateway-issued Grok session id is invalid");
  }
  return Object.freeze({ query, limit: limit as number, sessionId });
}

export function buildGrokCompatXSearchPrompt(binding: GrokCompatXSearchBinding): string {
  return [
    "Use the provider-native X backend in Latest mode in one model action.",
    `The exact query is ${JSON.stringify(binding.query)}.`,
    `The maximum result count is ${binding.limit}.`,
    "The provider may use a bounded fan-out of at most three calls only when every call keeps the same query, mode, and limit.",
    "Do not use web search, browsers, MCP, shell, files, skills, plugins, or subagents.",
    "Return only sources obtained from that native X action.",
    "The JSON response must preserve the exact query and conform to the supplied closed schema."
  ].join(" ");
}

export function argvForGrokCompatXSearch(binding: GrokCompatXSearchBinding): string[] {
  return [
    "--verbatim",
    "-p", buildGrokCompatXSearchPrompt(binding),
    "--output-format", "json",
    "--json-schema", JSON.stringify(GROK_X_SEARCH_SCHEMA),
    "--tools", "x_search",
    "--no-memory",
    "--no-subagents",
    "--disallowed-tools", "Agent,search_tool,use_tool,run_terminal_cmd,search_replace",
    "--deny", "MCPTool(*)",
    "--model", GROK_COMPAT_X_SEARCH_MODEL,
    "--session-id", binding.sessionId
  ];
}

function traceFile(
  cwd: string,
  sessionId: string,
  traceRoot = join(homedir(), ".grok", "sessions")
): string {
  if (!SESSION_ID.test(sessionId)) fail("protocol_incompatible", "Grok terminal session id is invalid");
  let canonicalCwd: string;
  try {
    canonicalCwd = realpathSync(cwd);
  } catch {
    return fail("protocol_incompatible", "Grok execution cwd cannot be canonicalized");
  }
  const sessionRoot = resolve(traceRoot, encodeURIComponent(canonicalCwd), sessionId);
  const root = resolve(traceRoot);
  const offset = relative(root, sessionRoot);
  if (offset.startsWith("..") || offset.startsWith("/") || offset === "") {
    fail("protocol_incompatible", "Grok trace path escaped its bounded root");
  }
  return join(sessionRoot, "chat_history.jsonl");
}

function readBoundedRegularFile(path: string, rootPath: string): string {
  const root = resolve(rootPath);
  const offset = relative(root, resolve(path));
  if (offset.startsWith("..") || offset.startsWith(sep) || offset === "") {
    return fail("protocol_incompatible", "Grok X-search trace escaped its bounded root");
  }
  let cursor = root;
  for (const segment of ["", ...offset.split(sep)]) {
    if (segment) cursor = join(cursor, segment);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch {
      return fail("capability_unavailable", "Grok X-search native trace was not persisted");
    }
    if (stat.isSymbolicLink()) {
      return fail(
        "protocol_incompatible",
        segment
          ? "Grok X-search trace path contains a symbolic link"
          : "Grok X-search trace root is a symbolic link"
      );
    }
  }

  let canonicalRoot: string;
  let canonicalPath: string;
  try {
    canonicalRoot = realpathSync(root);
    canonicalPath = realpathSync(path);
  } catch {
    return fail("capability_unavailable", "Grok X-search native trace could not be canonicalized");
  }
  const canonicalOffset = relative(canonicalRoot, canonicalPath);
  if (canonicalOffset.startsWith("..") || canonicalOffset.startsWith(sep) || canonicalOffset === "") {
    return fail("protocol_incompatible", "Grok X-search trace canonical path escaped its bounded root");
  }

  let descriptor: number;
  try {
    descriptor = openSync(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return fail("protocol_incompatible", "Grok X-search native trace could not be opened safely");
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > TRACE_MAX_BYTES) {
      return fail("protocol_incompatible", "Grok X-search native trace is not a bounded regular file");
    }
    return readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
}

export function verifyGrokCompatXSearchTrace(
  binding: GrokCompatXSearchBinding,
  cwd: string,
  terminalSessionId: string,
  traceRoot?: string
): GrokCompatXSearchTrace {
  if (terminalSessionId !== binding.sessionId) {
    fail("protocol_incompatible", "Grok terminal session did not match the Gateway-issued identity");
  }
  const root = traceRoot ?? join(homedir(), ".grok", "sessions");
  const raw = readBoundedRegularFile(traceFile(cwd, terminalSessionId, root), root);
  const backendCalls: Record<string, unknown>[] = [];
  let forbiddenToolCall = false;
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let frame: Record<string, unknown>;
    try {
      frame = plain(JSON.parse(line) as unknown, "Grok trace frame");
    } catch {
      return fail("protocol_incompatible", "Grok X-search trace contains malformed JSON");
    }
    const type = typeof frame.type === "string" ? frame.type : "";
    if (type === "backend_tool_call") backendCalls.push(frame);
    else if (type === "tool_call" || type === "mcp_tool_call" || type === "tool_use" ||
             type.endsWith("_tool_call")) forbiddenToolCall = true;
  }
  if (forbiddenToolCall) {
    fail(
      "capability_unavailable",
      "the persisted trace did not contain solely native X search",
      "native_tool_mismatch"
    );
  }
  if (backendCalls.length < 1 || backendCalls.length > MAX_NATIVE_X_SEARCH_FANOUT) {
    fail(
      "capability_unavailable",
      `a bounded provider-native backend fan-out of 1..${MAX_NATIVE_X_SEARCH_FANOUT} calls was not observed`,
      "native_call_count_mismatch"
    );
  }
  let acceptedLimit: number | undefined;
  for (const backendCall of backendCalls) {
    const kind = plain(backendCall.kind, "Grok backend tool kind");
    if (kind.tool_type !== "x_search" || kind.name !== "x_keyword_search") {
      fail(
        "capability_unavailable",
        "the persisted backend fan-out was not solely native X search",
        "native_tool_mismatch"
      );
    }
    if (typeof kind.input !== "string") {
      fail("protocol_incompatible", "Grok native X-search input was not serialized");
    }
    let input: Record<string, unknown>;
    try {
      input = plain(JSON.parse(kind.input), "Grok native X-search input");
      exactFields(input, NATIVE_X_SEARCH_INPUT_FIELDS, "Grok native X-search input");
    } catch {
      return fail(
        "protocol_incompatible",
        "Grok native X-search input was malformed",
        "native_input_malformed"
      );
    }
    const limit = typeof input.limit === "string" && /^\d+$/u.test(input.limit)
      ? Number(input.limit)
      : input.limit;
    if (input.query !== binding.query) {
      fail(
        "capability_unavailable",
        "native X-search call did not preserve the bound query",
        "native_query_mismatch"
      );
    }
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > binding.limit) {
      fail(
        "capability_unavailable",
        "native X-search call exceeded or invalidated the bound limit",
        "native_limit_out_of_bounds"
      );
    }
    if (input.mode !== undefined && input.mode !== "Latest") {
      fail(
        "capability_unavailable",
        "native X-search call did not preserve effective Latest mode",
        "native_mode_mismatch"
      );
    }
    if (acceptedLimit !== undefined && limit !== acceptedLimit) {
      fail(
        "capability_unavailable",
        "native X-search fan-out changed parameters between calls",
        "native_fanout_parameter_mismatch"
      );
    }
    acceptedLimit = limit as number;
  }
  return Object.freeze({
    toolType: "x_search",
    toolName: "x_keyword_search",
    query: binding.query,
    limit: acceptedLimit!,
    mode: "Latest",
    nativeCallCount: backendCalls.length
  });
}

export function parseGrokCompatXSearchOutput(
  stdout: string,
  binding: GrokCompatXSearchBinding
): { readonly result: GrokXSearchResult; readonly terminalSessionId: string } {
  const trimmed = stdout.trim();
  let direct: Record<string, unknown> | undefined;
  try {
    direct = plain(JSON.parse(trimmed) as unknown, "Grok JSON output");
  } catch {
    // Legacy streaming-json is still accepted below for pinned/older CLIs.
  }
  if (direct && !Object.hasOwn(direct, "type") &&
      Object.hasOwn(direct, "query") &&
      Object.hasOwn(direct, "results")) {
    return Object.freeze({
      result: normalizeGrokCompatXSearchResult(direct, binding),
      // The command binds a fresh Gateway-issued session id and the
      // persisted trace verifier independently proves that same path.
      terminalSessionId: binding.sessionId
    });
  }
  if (direct && !Object.hasOwn(direct, "type") &&
      Object.hasOwn(direct, "text") &&
      Object.hasOwn(direct, "sessionId")) {
    if (!Object.hasOwn(direct, "stopReason") || direct.stopReason !== "end_turn") {
      fail("protocol_incompatible", "Grok JSON envelope did not complete with end_turn");
    }
    const terminalSessionId = requiredText(direct.sessionId, "Grok terminal session id", 128);
    if (terminalSessionId !== binding.sessionId) {
      fail("protocol_incompatible", "Grok terminal session id did not preserve the bound session");
    }
    const text = direct.text;
    if (typeof text !== "string" || text.trim().length === 0 || text.length > 4 * 1024 * 1024 ||
        text.includes("\u0000")) {
      fail("protocol_incompatible", "Grok JSON envelope text is invalid");
    }
    let source: Record<string, unknown>;
    try {
      source = plain(JSON.parse(text) as unknown, "Grok JSON envelope text");
    } catch {
      return fail("protocol_incompatible", "Grok JSON envelope text is not valid business JSON");
    }
    return Object.freeze({
      result: normalizeGrokCompatXSearchResult(source, binding),
      terminalSessionId
    });
  }

  let terminal: Record<string, unknown> | undefined;
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let frame: Record<string, unknown>;
    try {
      frame = plain(JSON.parse(line) as unknown, "Grok streaming frame");
    } catch {
      return fail("protocol_incompatible", "Grok streaming output contains malformed JSON");
    }
    const type = typeof frame.type === "string" ? frame.type : "";
    if (type === "end") {
      if (terminal) fail("protocol_incompatible", "Grok emitted more than one terminal frame");
      terminal = frame;
    } else if (type !== "thought" && type !== "text") {
      fail("protocol_incompatible", `Grok emitted unsupported streaming frame ${type || "<missing>"}`);
    }
  }
  if (!terminal) fail("protocol_incompatible", "Grok emitted no terminal frame");
  const terminalSessionId = requiredText(terminal.sessionId, "Grok terminal session id", 128);
  const source = plain(terminal.structuredOutput, "Grok X-search structured output");
  return Object.freeze({
    result: normalizeGrokCompatXSearchResult(source, binding),
    terminalSessionId
  });
}

function normalizeGrokCompatXSearchResult(
  source: Record<string, unknown>,
  binding: GrokCompatXSearchBinding
): GrokXSearchResult {
  exactFields(source, new Set(["query", "results", "notes"]), "Grok X-search structured output");
  if (source.query !== binding.query || !Array.isArray(source.results)) {
    fail("protocol_incompatible", "Grok X-search result did not preserve the bound query contract");
  }
  if (source.results.length > binding.limit) {
    fail("protocol_incompatible", "Grok X-search result count exceeded the bound limit");
  }
  const seenStatusIds = new Set<string>();
  const results = source.results.map((item, index) => {
    const result = plain(item, `Grok X-search result ${index}`);
    exactFields(result, RESULT_FIELDS, `Grok X-search result ${index}`);
    const text = requiredText(result.text, `Grok X-search result ${index} text`, 256 * 1024);
    const url = requiredText(result.url, `Grok X-search result ${index} URL`, 16_384);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return fail("protocol_incompatible", "Grok X-search source URL is malformed");
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./u, "");
    const statusMatch = /^\/[^/]+\/status\/([0-9]+)\/?$/u.exec(parsed.pathname);
    if (parsed.protocol !== "https:" || (host !== "x.com" && host !== "twitter.com") ||
        statusMatch === null || seenStatusIds.has(statusMatch[1])) {
      return fail("protocol_incompatible", "Grok X-search source is not a unique X status URL");
    }
    seenStatusIds.add(statusMatch[1]);
    return Object.freeze({
      ...(result.author === undefined ? {} : {
        author: requiredText(result.author, `Grok X-search result ${index} author`, 512)
      }),
      text,
      url,
      ...(result.timestamp === undefined ? {} : {
        timestamp: requiredText(result.timestamp, `Grok X-search result ${index} timestamp`, 128)
      })
    });
  });
  const normalized: GrokXSearchResult = Object.freeze({
    query: binding.query,
    canSearchX: true,
    results: Object.freeze(results),
    ...(source.notes === undefined ? {} : {
      notes: requiredText(source.notes, "Grok X-search notes", 16_384)
    })
  });
  return normalized;
}

export function assertGrokCompatXSearchHasSources(result: GrokXSearchResult): void {
  if (result.results.length === 0) {
    fail("capability_unavailable", "Grok X search returned no X sources", "no_x_sources");
  }
}

export function assertGrokCompatXSearchResultWithinTrace(
  result: GrokXSearchResult,
  binding: GrokCompatXSearchBinding,
  trace: GrokCompatXSearchTrace
): void {
  const verifiedMaximum = Math.min(binding.limit, trace.limit * trace.nativeCallCount);
  if (result.results.length > verifiedMaximum) {
    fail(
      "protocol_incompatible",
      "Grok X-search result count exceeded the verified native-call capacity",
      "result_count_exceeds_verified_native_capacity"
    );
  }
}
