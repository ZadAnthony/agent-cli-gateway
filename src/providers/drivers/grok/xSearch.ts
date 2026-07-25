import { fingerprint } from "../../../discovery/fingerprint.js";
import { assertJsonValue } from "../../../protocol/jsonValues.js";
import { GrokDriverError, type GrokObservedToolInvocation } from "./normalize.js";

export const GROK_X_SEARCH_OPERATION = "grok.x_search" as const;
export const GROK_X_SEARCH_OPT_IN = GROK_X_SEARCH_OPERATION;
export const GROK_X_SEARCH_TOOL_ID = "x_search" as const;
export const GROK_X_SEARCH_TOOL_METHOD = "x_search" as const;

const QUERY_CONTRACT = Object.freeze({
  version: 1,
  toolId: GROK_X_SEARCH_TOOL_ID,
  method: GROK_X_SEARCH_TOOL_METHOD,
  fields: Object.freeze({ query: "non-empty-string", limit: "integer-1-25" })
});
const SOURCE_CONTRACT = Object.freeze({
  version: 1,
  required: Object.freeze(["text", "url"]),
  optional: Object.freeze(["author", "timestamp"]),
  urlHosts: Object.freeze(["twitter.com", "x.com"])
});
const RESULT_CONTRACT = Object.freeze({
  version: 1,
  required: Object.freeze(["query", "results"]),
  optional: Object.freeze(["notes"]),
  additionalProperties: false
});

export const GROK_X_QUERY_CONTRACT_HASH = fingerprint(QUERY_CONTRACT);
export const GROK_X_SOURCE_CONTRACT_HASH = fingerprint(SOURCE_CONTRACT);
export const GROK_X_RESULT_CONTRACT_HASH = fingerprint(RESULT_CONTRACT);

export const GROK_X_SEARCH_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: Object.freeze({
    query: Object.freeze({ type: "string" }),
    results: Object.freeze({
      type: "array",
      items: Object.freeze({
        type: "object",
        additionalProperties: false,
        properties: Object.freeze({
          author: Object.freeze({ type: "string" }),
          text: Object.freeze({ type: "string" }),
          url: Object.freeze({ type: "string" }),
          timestamp: Object.freeze({ type: "string" })
        }),
        required: Object.freeze(["text", "url"])
      })
    }),
    notes: Object.freeze({ type: "string" })
  }),
  required: Object.freeze(["query", "results"])
});

export interface GrokXSearchAcceptedEvidence {
  readonly toolId: typeof GROK_X_SEARCH_TOOL_ID;
  readonly method: typeof GROK_X_SEARCH_TOOL_METHOD;
  readonly liveVerified: true;
  readonly positiveEvidenceHash: string;
  readonly negativeEvidenceHash: string;
  readonly queryContractHash: typeof GROK_X_QUERY_CONTRACT_HASH;
  readonly sourceContractHash: typeof GROK_X_SOURCE_CONTRACT_HASH;
  readonly resultContractHash: typeof GROK_X_RESULT_CONTRACT_HASH;
}

export interface GrokXSearchInput {
  query: string;
  limit?: number;
  explicitOptIn: typeof GROK_X_SEARCH_OPT_IN;
}

export interface GrokXSearchPreparation {
  prompt: string;
  schema: typeof GROK_X_SEARCH_SCHEMA;
  requestedQuery: string;
  requestedLimit: number;
  evidence: {
    maturity: "experimental";
    selection: "explicit_native_tool";
    liveVerified: true;
    toolId: typeof GROK_X_SEARCH_TOOL_ID;
    method: typeof GROK_X_SEARCH_TOOL_METHOD;
  };
}

export interface GrokXSearchResult {
  query: string;
  canSearchX: true;
  results: ReadonlyArray<{
    author?: string;
    text: string;
    url: string;
    timestamp?: string;
  }>;
  notes?: string;
}

export interface GrokXSearchNormalizationContext {
  requestedQuery: string;
  requestedLimit: number;
  evidence: GrokXSearchAcceptedEvidence;
  observedTools: readonly GrokObservedToolInvocation[];
}

const HASH = /^[a-f0-9]{64}$/u;
const EVIDENCE_FIELDS = Object.freeze([
  "toolId", "method", "liveVerified", "positiveEvidenceHash", "negativeEvidenceHash",
  "queryContractHash", "sourceContractHash", "resultContractHash"
]);

function fail(code: ConstructorParameters<typeof GrokDriverError>[0], message: string): never {
  throw new GrokDriverError(code, message);
}

function text(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail("x_search_malformed", `${field} is invalid`);
  }
  return value;
}

function plain(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("x_search_malformed", `${field} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail("x_search_malformed", `${field} must be a plain object`);
  if (Reflect.ownKeys(value).some(key => typeof key !== "string")) return fail("x_search_malformed", `${field} contains symbol fields`);
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, fields: readonly string[], field: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    return fail("x_search_malformed", `${field} fields do not match the exact contract`);
  }
}

export function validateGrokXSearchEvidence(value: unknown): GrokXSearchAcceptedEvidence {
  const evidence = plain(value, "Grok X-search evidence");
  exactFields(evidence, EVIDENCE_FIELDS, "Grok X-search evidence");
  if (evidence.toolId !== GROK_X_SEARCH_TOOL_ID || evidence.method !== GROK_X_SEARCH_TOOL_METHOD || evidence.liveVerified !== true) {
    return fail("x_search_unavailable", "Grok X-search native-tool evidence is not live verified");
  }
  for (const field of ["positiveEvidenceHash", "negativeEvidenceHash"] as const) {
    if (typeof evidence[field] !== "string" || !HASH.test(evidence[field])) {
      return fail("x_search_unavailable", `Grok X-search ${field} is invalid`);
    }
  }
  if (evidence.positiveEvidenceHash === evidence.negativeEvidenceHash) {
    return fail("x_search_unavailable", "Grok X-search positive and negative evidence must be distinct");
  }
  if (evidence.queryContractHash !== GROK_X_QUERY_CONTRACT_HASH ||
      evidence.sourceContractHash !== GROK_X_SOURCE_CONTRACT_HASH ||
      evidence.resultContractHash !== GROK_X_RESULT_CONTRACT_HASH) {
    return fail("x_search_unavailable", "Grok X-search native-tool contract evidence drifted");
  }
  return Object.freeze({
    toolId: evidence.toolId,
    method: evidence.method,
    liveVerified: true,
    positiveEvidenceHash: evidence.positiveEvidenceHash as string,
    negativeEvidenceHash: evidence.negativeEvidenceHash as string,
    queryContractHash: evidence.queryContractHash,
    sourceContractHash: evidence.sourceContractHash,
    resultContractHash: evidence.resultContractHash
  });
}

export function prepareGrokXSearch(
  input: GrokXSearchInput,
  acceptedEvidence: GrokXSearchAcceptedEvidence
): GrokXSearchPreparation {
  if (!input || input.explicitOptIn !== GROK_X_SEARCH_OPT_IN) {
    return fail("capability_unavailable", "Grok X search requires the exact experimental operation opt-in");
  }
  const evidence = validateGrokXSearchEvidence(acceptedEvidence);
  const query = text(input.query, "X-search query", 16_384);
  const limit = input.limit ?? 10;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) return fail("x_search_malformed", "X-search limit is invalid");
  return Object.freeze({
    prompt: [
      `Invoke the explicitly selected native tool ${evidence.toolId} exactly once.`,
      `Pass this exact query: ${query}`,
      `Maximum results: ${limit}`,
      "Return only sources obtained by that native invocation and conform to the supplied closed schema."
    ].join(" "),
    schema: GROK_X_SEARCH_SCHEMA,
    requestedQuery: query,
    requestedLimit: limit,
    evidence: Object.freeze({
      maturity: "experimental" as const,
      selection: "explicit_native_tool" as const,
      liveVerified: true as const,
      toolId: evidence.toolId,
      method: evidence.method
    })
  });
}

export function normalizeGrokXSearch(
  value: unknown,
  context: GrokXSearchNormalizationContext
): GrokXSearchResult {
  const evidence = validateGrokXSearchEvidence(context?.evidence);
  const requestedQuery = text(context?.requestedQuery, "requested X-search query", 16_384);
  const requestedLimit = context?.requestedLimit;
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 25) {
    return fail("x_search_malformed", "bound X-search limit is invalid");
  }
  if (!Array.isArray(context?.observedTools)) return fail("x_search_unavailable", "native X-search invocation was not observed");
  const observedXSearchInvocations = context.observedTools.filter(tool =>
    tool.toolId === evidence.toolId || tool.method === evidence.method
  );
  const matches = observedXSearchInvocations.filter(tool =>
    tool.toolId === evidence.toolId && tool.method === evidence.method && tool.query === requestedQuery &&
    tool.queryContractHash === evidence.queryContractHash && tool.sourceContractHash === evidence.sourceContractHash &&
    tool.resultContractHash === evidence.resultContractHash
  );
  if (observedXSearchInvocations.length !== 1 || matches.length !== 1) {
    return fail("x_search_unavailable", "exactly one complete query-bound native X-search invocation was not observed");
  }

  const source = plain(value, "X-search result");
  exactFields(source, ["query", "results", "notes"].filter(field => field !== "notes" || source.notes !== undefined), "X-search result");
  const query = text(source.query, "X-search query", 16_384);
  if (query !== requestedQuery) return fail("x_search_malformed", "X-search result query changed from the bound request");
  if (!Array.isArray(source.results)) return fail("x_search_malformed", "X-search results are invalid");
  if (source.results.length > requestedLimit) return fail("x_search_malformed", "X-search result count exceeds the bound request limit");
  if (source.results.length !== matches[0]!.resultCount) return fail("x_search_malformed", "X-search result count disagrees with native-tool evidence");
  if (source.results.length === 0) return fail("x_search_not_found", "X search returned no normalized sources");
  const results = source.results.map((item, index) => {
    const result = plain(item, `X-search result ${index}`);
    exactFields(result, ["author", "text", "url", "timestamp"].filter(field => result[field] !== undefined), `X-search result ${index}`);
    const url = text(result.url, "X-search source URL", 16_384);
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { return fail("x_search_malformed", "X-search source URL is malformed"); }
    if (parsed.protocol !== "https:" || (parsed.hostname !== "x.com" && parsed.hostname !== "twitter.com")) {
      return fail("x_search_malformed", "X-search source URL is not an X/Twitter URL");
    }
    return Object.freeze({
      ...(result.author === undefined ? {} : { author: text(result.author, "X-search author", 512) }),
      text: text(result.text, "X-search result text", 256 * 1024),
      url,
      ...(result.timestamp === undefined ? {} : { timestamp: text(result.timestamp, "X-search timestamp", 128) })
    });
  });
  const normalized = Object.freeze({
    query,
    canSearchX: true as const,
    results: Object.freeze(results),
    ...(source.notes === undefined ? {} : { notes: text(source.notes, "X-search notes", 16_384) })
  });
  try { assertJsonValue(normalized); }
  catch { return fail("x_search_malformed", "X-search result is not JSON-safe"); }
  return normalized;
}
