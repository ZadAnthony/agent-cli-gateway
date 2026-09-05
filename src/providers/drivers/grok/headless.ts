import { PROVIDER_ADAPTER_ID } from "../../../jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../../jobs/types.js";
import { evaluateDriverPolicy } from "../../../policy/evaluate.js";
import type { NormalizedExecutionPolicy } from "../../../policy/types.js";
import type { PreparedCommand, ProviderWarning } from "../../../types.js";
import type { InvocationProcessHost } from "../../../process/invocationProcessHost.js";
import {
  compatibilityEvidenceHashes,
  discoveryEvidenceFromMatch,
  matchDiscoveryEvidence
} from "../registry.js";
import { bindModel, verifyActualModel, type ModelBinding } from "../modelBinding.js";
import {
  type DiscoveryContext,
  type DriverDiscoveryEvidence,
  type DriverEventSink,
  type DriverExecutionContext,
  type DriverRawResult,
  type PreparedInvocation,
  type ProviderDriver,
  type ProviderPublicResult
} from "../types.js";
import {
  createGrokHeadlessDescriptor,
  GROK_HEADLESS_DRIVER_REVISION,
  type GrokHeadlessAcceptedEvidence
} from "./descriptor.js";
import {
  compileGrokStructuredSchema,
  GrokDriverError,
  normalizeGrokOutput,
  type GrokValidatedSchema
} from "./normalize.js";
import {
  GROK_X_SEARCH_OPERATION,
  GROK_X_SEARCH_TOOL_ID,
  normalizeGrokXSearch,
  prepareGrokXSearch,
  type GrokXSearchInput
} from "./xSearch.js";

export interface GrokProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  outputOverflow?: boolean;
  terminationConfirmed?: boolean;
}

export interface GrokProcessExecutor {
  run(command: PreparedCommand, signal: AbortSignal, processHost?: InvocationProcessHost): Promise<GrokProcessResult>;
}

export type GrokSessionInput =
  | { action: "fresh"; requireCapture: boolean; gatewayCreatedId?: string }
  | { action: "resume" | "continue"; verifiedNativeSessionId: string }
  | { action: "fork"; verifiedNativeSessionId: string; gatewayCreatedId?: string };

export interface GrokHeadlessInput {
  operationId: string;
  prompt: string;
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
  structuredSchema?: unknown;
  session: GrokSessionInput;
  addDirs?: readonly string[];
  disableWebSearch?: boolean;
  xSearch?: GrokXSearchInput;
}

export type GrokHeadlessInputResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<GrokHeadlessInput>;

export type GrokHeadlessSessionBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<GrokSessionInput>;

export interface GrokRouteModelBinding {
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
}

export type GrokHeadlessModelBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<GrokRouteModelBinding>;

export interface CreateGrokHeadlessDriverOptions {
  evidence: GrokHeadlessAcceptedEvidence;
  inputResolver: GrokHeadlessInputResolver;
  sessionBindingResolver: GrokHeadlessSessionBindingResolver;
  modelBindingResolver: GrokHeadlessModelBindingResolver;
  executor: GrokProcessExecutor;
  executable?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxSchemaBytes?: number;
  knownSecrets?: readonly string[];
  now?: () => Date;
}

interface PreparedState {
  command: PreparedCommand;
  operationId: string;
  modelBinding: ModelBinding;
  validatedSchema?: GrokValidatedSchema;
  session: GrokSessionInput;
  xSearchQuery?: string;
  xSearchLimit?: number;
  warnings: readonly ProviderWarning[];
}

interface PublicValue {
  operationId: string;
  text?: string;
  structured?: unknown;
  actualModel?: string;
  nativeSessionId?: string;
  warnings: readonly ProviderWarning[];
}

const HEADLESS_OPERATIONS = new Set([
  "grok.request", "grok.structured_request", "grok.exact_model",
  "grok.resume_session", "grok.continue_session", "grok.capture_session",
  "grok.fork_session", "grok.workspace", "grok.web_search", GROK_X_SEARCH_OPERATION
]);
const FRESH_OPERATIONS = new Set([
  "grok.request", "grok.structured_request", "grok.exact_model",
  "grok.workspace", "grok.web_search", GROK_X_SEARCH_OPERATION
]);
const CONTINUATION_OPERATIONS = new Set(["grok.resume_session", "grok.continue_session", "grok.fork_session"]);
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1_000;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_SCHEMA_BYTES = 64 * 1024;

function fail(code: ConstructorParameters<typeof GrokDriverError>[0], message: string): never {
  throw new GrokDriverError(code, message);
}
function positive(value: number | undefined, fallback: number, field: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1) return fail("protocol_incompatible", `${field} must be a positive integer`);
  return selected;
}
function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}
function clone<T>(value: T, field: string): T {
  try { return deepFreeze(structuredClone(value)); }
  catch { return fail("protocol_incompatible", `${field} must be cloneable JSON data`); }
}
function safe(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}
function naturalText(value: unknown, field: string, maximumBytes: number): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > maximumBytes ||
      /[\u0000\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}
function plain(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("capability_drift", `${field} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail("capability_drift", `${field} must be a plain object`);
  if (Reflect.ownKeys(value).some(key => typeof key !== "string")) return fail("capability_drift", `${field} contains symbol fields`);
  return value as Record<string, unknown>;
}
function exactFields(value: Record<string, unknown>, fields: readonly string[], field: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    return fail("capability_drift", `${field} fields do not match the exact contract`);
  }
}
function sensitive(policy: NormalizedExecutionPolicy | undefined): boolean {
  return !policy || policy.sensitivity === "sensitive" || policy.sensitivity === "restricted";
}
function discovery(context: DiscoveryContext, evidence: GrokHeadlessAcceptedEvidence, descriptorHash: string): DriverDiscoveryEvidence {
  const discoveryState = context.snapshot.providers.grok;
  const live = {
    platform: context.platform,
    architecture: context.architecture,
    binaryPresent: discoveryState.binary === "present",
    version: discoveryState.binaryIdentity?.version,
    sha256: discoveryState.binaryIdentity?.sha256,
    fingerprints: discoveryState.fingerprints
  };
  const exactHashes = Object.freeze([
    descriptorHash, evidence.binarySha256, evidence.adapterHash, evidence.platformHash,
    evidence.helpHash, evidence.protocolHash, evidence.schemaHash, evidence.configHash,
    evidence.nativeSurfaceHash, evidence.nativeToolListHash,
    ...(evidence.xSearch === undefined ? [] : [
      evidence.xSearch.positiveEvidenceHash, evidence.xSearch.negativeEvidenceHash,
      evidence.xSearch.queryContractHash, evidence.xSearch.sourceContractHash, evidence.xSearch.resultContractHash
    ])
  ]);
  const match = matchDiscoveryEvidence(context.matchMode ?? "strict", live, evidence);
  return discoveryEvidenceFromMatch(
    { provider: "grok", driverId: "grok.headless", revision: GROK_HEADLESS_DRIVER_REVISION },
    match,
    exactHashes,
    compatibilityEvidenceHashes(descriptorHash, live)
  );
}
function enforceSpec(spec: OperationSpec, context: DriverExecutionContext, evidence: GrokHeadlessAcceptedEvidence): void {
  if (spec.adapterId !== PROVIDER_ADAPTER_ID || spec.adapterRevision !== evidence.adapterRevision ||
      spec.provider !== "grok" || spec.driverId !== "grok.headless" ||
      spec.driverRevision !== GROK_HEADLESS_DRIVER_REVISION || !HEADLESS_OPERATIONS.has(spec.operationId)) {
    return fail("capability_unavailable", "operation is not bound to the Grok headless driver");
  }
  if (context.routeDecisionId !== undefined && context.routeDecisionId !== spec.routeDecisionId) {
    return fail("capability_drift", "Grok route-decision binding changed");
  }
  if (context.workspaceIdentity !== undefined && context.workspaceIdentity !== spec.cwdIdentity) {
    return fail("capability_drift", "Grok workspace binding changed");
  }
}
function expectedSession(operationId: string, value: GrokSessionInput): GrokSessionInput {
  const session = plain(value, "trusted Grok session binding");
  if (FRESH_OPERATIONS.has(operationId) || operationId === "grok.capture_session") {
    const hasGatewayId = Object.hasOwn(session, "gatewayCreatedId");
    exactFields(session, ["action", "requireCapture", ...(hasGatewayId ? ["gatewayCreatedId"] : [])], "trusted Grok session binding");
    const requireCapture = operationId === "grok.capture_session";
    if (session.action !== "fresh" || session.requireCapture !== requireCapture) {
      return fail("capability_drift", "trusted session action disagrees with the operation");
    }
    const gatewayCreatedId = hasGatewayId ? safe(session.gatewayCreatedId, "Gateway-created session identity", 512) : undefined;
    return Object.freeze({ action: "fresh", requireCapture, ...(gatewayCreatedId === undefined ? {} : { gatewayCreatedId }) });
  }
  if (operationId === "grok.resume_session" || operationId === "grok.continue_session") {
    exactFields(session, ["action", "verifiedNativeSessionId"], "trusted Grok session binding");
    const action = operationId === "grok.resume_session" ? "resume" : "continue";
    if (session.action !== action) return fail("capability_drift", "trusted session action disagrees with the operation");
    return Object.freeze({ action, verifiedNativeSessionId: safe(session.verifiedNativeSessionId, "verified native session identity", 512) });
  }
  if (operationId === "grok.fork_session") {
    const hasGatewayId = Object.hasOwn(session, "gatewayCreatedId");
    exactFields(session, ["action", "verifiedNativeSessionId", ...(hasGatewayId ? ["gatewayCreatedId"] : [])], "trusted Grok session binding");
    if (session.action !== "fork") return fail("capability_drift", "trusted session action disagrees with the operation");
    const gatewayCreatedId = hasGatewayId ? safe(session.gatewayCreatedId, "fork session identity", 512) : undefined;
    return Object.freeze({
      action: "fork", verifiedNativeSessionId: safe(session.verifiedNativeSessionId, "verified native session identity", 512),
      ...(gatewayCreatedId === undefined ? {} : { gatewayCreatedId })
    });
  }
  return fail("capability_unavailable", "operation has no Grok session contract");
}
function equalSession(left: GrokSessionInput, right: GrokSessionInput): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
function validateSessionResult(session: GrokSessionInput, nativeSessionId: string | undefined): void {
  if (session.action === "fresh") {
    if (session.requireCapture && !nativeSessionId) return fail("session_continuation_unavailable", "Grok did not report a native session id");
    if (session.gatewayCreatedId && nativeSessionId !== session.gatewayCreatedId) return fail("session_continuation_unavailable", "Grok changed the Gateway-created session id");
    return;
  }
  if (!nativeSessionId) return fail("session_continuation_unavailable", "Grok did not report a native session id");
  if ((session.action === "resume" || session.action === "continue") && nativeSessionId !== session.verifiedNativeSessionId) {
    return fail("session_continuation_unavailable", "Grok resumed a different native session");
  }
  if (session.action === "fork" && nativeSessionId === session.verifiedNativeSessionId) {
    return fail("session_continuation_unavailable", "Grok did not create a distinct fork session");
  }
  if (session.action === "fork" && session.gatewayCreatedId && nativeSessionId !== session.gatewayCreatedId) {
    return fail("session_continuation_unavailable", "Grok changed the bound fork session id");
  }
}
function validateOperationInput(
  input: GrokHeadlessInput,
  policy: NormalizedExecutionPolicy,
  evidence: GrokHeadlessAcceptedEvidence
): void {
  if (input.operationId === "grok.exact_model" && input.modelPolicy !== "exact") {
    return fail("model_binding_unverifiable", "exact-model operation requires an exact requested model");
  }
  if (input.operationId === "grok.structured_request") {
    if (input.structuredSchema === undefined) return fail("structured_output_invalid", "structured request requires a schema");
  } else if (input.structuredSchema !== undefined) {
    return fail("capability_drift", "structured schema was attached to a non-structured operation");
  }
  if (input.operationId === "grok.web_search") {
    if (!evidence.nativeToolIds.includes("web_search")) return fail("capability_unavailable", "native web-search tool is unproven");
    if (input.disableWebSearch === true) return fail("policy_denied", "web search cannot disable its required native tool");
    if (policy.network.agentToolEgress !== "require") return fail("policy_denied", "web search requires explicit native-tool egress");
  }
  if (input.operationId === GROK_X_SEARCH_OPERATION) {
    if (!evidence.xSearch || !evidence.nativeToolIds.includes(GROK_X_SEARCH_TOOL_ID)) {
      return fail("capability_unavailable", "native X-search evidence is unavailable");
    }
    if (!input.xSearch) return fail("capability_unavailable", "Grok X-search input is missing");
    if (input.disableWebSearch === true) return fail("policy_denied", "X search cannot disable search tools");
    if (policy.network.agentToolEgress !== "require") return fail("policy_denied", "X search requires explicit native-tool egress");
  } else if (input.xSearch !== undefined) {
    return fail("capability_drift", "X-search input was attached to another operation");
  }
  if ((input.addDirs?.length ?? 0) > 0) {
    return fail("capability_unavailable", "Grok 0.2.93 does not expose an accepted additional-root contract");
  }
  if (CONTINUATION_OPERATIONS.has(input.operationId) &&
      (!policy.continuationIntent || policy.memory !== "session_only")) {
    return fail("policy_denied", "Grok continuation requires explicit intent and session-only memory");
  }
}
function trustedModelBinding(value: GrokRouteModelBinding): GrokRouteModelBinding {
  const source = plain(value, "trusted Grok model binding");
  const hasRequested = Object.hasOwn(source, "requestedModel");
  exactFields(source, ["modelPolicy", ...(hasRequested ? ["requestedModel"] : [])], "trusted Grok model binding");
  if (source.modelPolicy === "provider_default") {
    return Object.freeze({
      modelPolicy: "provider_default",
      ...(hasRequested ? { requestedModel: safe(source.requestedModel, "trusted requested model", 256) } : {})
    });
  }
  if (source.modelPolicy !== "exact") return fail("capability_drift", "trusted Grok model policy is invalid");
  return Object.freeze({ modelPolicy: "exact", requestedModel: safe(source.requestedModel, "trusted requested model", 256) });
}
function commandFor(
  input: GrokHeadlessInput,
  session: GrokSessionInput,
  validatedSchema: GrokValidatedSchema | undefined,
  policy: NormalizedExecutionPolicy,
  spec: OperationSpec,
  executable: string,
  timeoutMs: number,
  maxOutputBytes: number,
  nativeTools: readonly string[],
  forcedTool?: string
): PreparedCommand {
  const argv = ["-p", naturalText(input.prompt, "prompt", 10 * 1024 * 1024), "--output-format", "streaming-json"];
  if (input.requestedModel !== undefined) argv.push("--model", safe(input.requestedModel, "requested model", 256));
  if (validatedSchema !== undefined) argv.push("--json-schema", validatedSchema.serialized);
  if (session.action === "fresh") {
    if (session.gatewayCreatedId) argv.push("--session-id", session.gatewayCreatedId);
  } else {
    argv.push("--resume", session.verifiedNativeSessionId);
    if (session.action === "fork") {
      argv.push("--fork-session");
      if (session.gatewayCreatedId) argv.push("--session-id", session.gatewayCreatedId);
    }
  }
  if ([...policy.toolAllowlist, ...policy.toolDenylist].some(tool => !nativeTools.includes(tool))) {
    return fail("policy_denied", "route policy names an unproven Grok tool");
  }
  if (forcedTool && policy.toolDenylist.includes(forcedTool)) return fail("policy_denied", "required native tool is denied by route policy");
  if (forcedTool && policy.toolAllowlist.length > 0 && !policy.toolAllowlist.includes(forcedTool)) {
    return fail("policy_denied", "required native tool is absent from the route allowlist");
  }
  const enforcedDenylist = input.operationId === GROK_X_SEARCH_OPERATION || !nativeTools.includes(GROK_X_SEARCH_TOOL_ID)
    ? [...policy.toolDenylist]
    : [...new Set([...policy.toolDenylist, GROK_X_SEARCH_TOOL_ID])];
  const allowed = forcedTool
    ? [forcedTool]
    : policy.toolAllowlist.filter(tool => !enforcedDenylist.includes(tool));
  if (allowed.length > 0) argv.push("--tools", allowed.join(","));
  if (enforcedDenylist.length > 0) argv.push("--disallowed-tools", enforcedDenylist.join(","));
  if (input.disableWebSearch === true) argv.push("--disable-web-search");
  argv.push("--no-memory", "--no-subagents", "--permission-mode", "plan");
  return deepFreeze({
    executable, argv, cwd: spec.executionCwd, timeoutMs, maxOutputBytes,
    stdin: "ignore" as const, expectedOutputFormat: "streaming-json" as const
  });
}
function warnings(value: unknown): readonly ProviderWarning[] {
  if (!Array.isArray(value)) return fail("protocol_incompatible", "Grok warnings are invalid");
  return Object.freeze(value.map(item => {
    if (typeof item !== "object" || item === null || Array.isArray(item) ||
        typeof (item as Record<string, unknown>).code !== "string" || typeof (item as Record<string, unknown>).message !== "string") {
      return fail("protocol_incompatible", "Grok warning is invalid");
    }
    return Object.freeze({ code: (item as { code: string }).code, message: (item as { message: string }).message });
  }));
}

export function createGrokHeadlessDriver(options: CreateGrokHeadlessDriverOptions): ProviderDriver {
  const evidence = clone(options.evidence, "accepted Grok headless evidence");
  const descriptor = createGrokHeadlessDescriptor(evidence);
  const resolver = options.inputResolver;
  const sessionResolver = options.sessionBindingResolver;
  const modelResolver = options.modelBindingResolver;
  const executor = options.executor;
  const executable = options.executable ?? "grok";
  const timeoutMs = positive(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const maxOutputBytes = positive(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes");
  const maxSchemaBytes = positive(options.maxSchemaBytes, DEFAULT_MAX_SCHEMA_BYTES, "maxSchemaBytes");
  const secrets = Object.freeze([...(options.knownSecrets ?? [])]);
  const now = options.now ?? (() => new Date());
  const states = new WeakMap<object, PreparedState>();
  const results = new WeakMap<object, ProviderPublicResult>();
  const driver: ProviderDriver = {
    descriptor,
    async discover(context) { return discovery(context, evidence, descriptor.evidence.descriptorHash); },
    async prepare(spec, context) {
      if (sensitive(context.policy)) return fail("capability_gated", "a verified public or internal Grok policy is required");
      const policy = clone(context.policy!, "normalized Grok policy");
      const evaluation = evaluateDriverPolicy(descriptor.access, policy);
      if (!evaluation.eligible) return fail(evaluation.code ?? "policy_denied", "Grok headless policy is ineligible");
      enforceSpec(spec, context, evidence);
      if (CONTINUATION_OPERATIONS.has(spec.operationId) && (!policy.continuationIntent || policy.memory !== "session_only")) {
        return fail("policy_denied", "Grok continuation requires explicit intent and session-only memory");
      }
      let trustedSession: GrokSessionInput;
      try { trustedSession = expectedSession(spec.operationId, clone(await sessionResolver(spec, context), "trusted Grok session binding")); }
      catch (error) {
        if (error instanceof GrokDriverError) throw error;
        return fail("provider_failure", "the trusted Grok session binding could not be resolved");
      }
      let input: GrokHeadlessInput;
      try { input = clone(await resolver(spec, context), "resolved Grok input"); }
      catch (error) {
        if (error instanceof GrokDriverError) throw error;
        return fail("provider_failure", "the bound Grok input could not be resolved");
      }
      if (input.operationId !== spec.operationId) return fail("capability_drift", "resolved Grok input disagrees with the bound operation");
      validateOperationInput(input, policy, evidence);
      let routeModel: GrokRouteModelBinding;
      try { routeModel = trustedModelBinding(clone(await modelResolver(spec, context), "trusted Grok model binding")); }
      catch (error) {
        if (error instanceof GrokDriverError) throw error;
        return fail("provider_failure", "the trusted Grok model binding could not be resolved");
      }
      const resolvedModel = trustedModelBinding({
        modelPolicy: input.modelPolicy,
        ...(input.requestedModel === undefined ? {} : { requestedModel: input.requestedModel })
      });
      if (JSON.stringify(routeModel) !== JSON.stringify(resolvedModel)) {
        return fail("capability_drift", "resolved Grok model binding differs from the trusted route binding");
      }
      const resolvedSession = expectedSession(spec.operationId, input.session);
      if (!equalSession(resolvedSession, trustedSession)) return fail("capability_drift", "resolved Grok session binding differs from the trusted route binding");
      const modelBinding = bindModel(driver, {
        modelPolicy: input.modelPolicy,
        ...(input.requestedModel === undefined ? {} : { requestedModel: input.requestedModel })
      });
      let prompt = naturalText(input.prompt, "prompt", 10 * 1024 * 1024);
      let schema = input.structuredSchema;
      let xSearchQuery: string | undefined;
      let xSearchLimit: number | undefined;
      let forcedTool: string | undefined;
      if (input.operationId === GROK_X_SEARCH_OPERATION) {
        const prepared = prepareGrokXSearch(input.xSearch!, evidence.xSearch!);
        prompt = prepared.prompt;
        schema = prepared.schema;
        xSearchQuery = prepared.requestedQuery;
        xSearchLimit = prepared.requestedLimit;
        forcedTool = GROK_X_SEARCH_TOOL_ID;
      } else if (input.operationId === "grok.web_search") {
        forcedTool = "web_search";
      }
      const validatedSchema = schema === undefined ? undefined : compileGrokStructuredSchema(schema, maxSchemaBytes);
      const commandInput = Object.freeze({ ...input, prompt });
      const preparedCommand = commandFor(
        commandInput, trustedSession, validatedSchema, policy, spec, executable, timeoutMs,
        maxOutputBytes, evidence.nativeToolIds, forcedTool
      );
      const invocation: PreparedInvocation = deepFreeze({ kind: "process", command: preparedCommand });
      states.set(invocation, deepFreeze({
        command: preparedCommand, operationId: spec.operationId, modelBinding,
        ...(validatedSchema === undefined ? {} : { validatedSchema }),
        session: trustedSession,
        ...(xSearchQuery === undefined ? {} : { xSearchQuery }),
        ...(xSearchLimit === undefined ? {} : { xSearchLimit }),
        warnings: evaluation.warnings
      }));
      return invocation;
    },
    async execute(invocation, sink: DriverEventSink, signal: AbortSignal, processHost?: InvocationProcessHost): Promise<DriverRawResult> {
      const state = states.get(invocation as object);
      if (!state || invocation.command !== state.command) return fail("capability_drift", "Grok headless invocation is not owned");
      states.delete(invocation as object);
      if (signal.aborted) return fail("cancelled", "Grok execution was cancelled before start");
      let completed: GrokProcessResult;
      try { completed = await executor.run(state.command, signal, processHost); }
      catch {
        if (signal.aborted) return fail("cancelled", "Grok execution was cancelled");
        return fail("provider_failure", "Grok process execution failed");
      }
      if (completed.terminationConfirmed !== true) return fail("provider_failure", "Grok process termination was not confirmed");
      try {
        if (completed.cancelled || signal.aborted) return fail("cancelled", "Grok execution was cancelled");
        if (completed.timedOut) return fail("timeout", "Grok execution timed out");
        if (completed.outputOverflow) return fail("output_overflow", "Grok output exceeded the configured cap");
        if (completed.exitCode !== 0) return fail("provider_failure", "Grok exited unsuccessfully");
        const normalized = normalizeGrokOutput(completed.stdout, {
          operationId: state.operationId,
          ...(state.validatedSchema === undefined ? {} : { validatedSchema: state.validatedSchema }),
          observedAt: now().toISOString(), maxBytes: maxOutputBytes, knownSecrets: secrets
        });
        const verified = verifyActualModel(driver, state.modelBinding, normalized.actualModel);
        validateSessionResult(state.session, normalized.nativeSessionId);
        const structured = state.operationId === GROK_X_SEARCH_OPERATION
          ? normalizeGrokXSearch(normalized.structured, {
            requestedQuery: state.xSearchQuery!, requestedLimit: state.xSearchLimit!,
            evidence: evidence.xSearch!, observedTools: normalized.observedTools
          })
          : normalized.structured;
        for (const event of normalized.events) await sink.emit(event);
        const publicValue: PublicValue = deepFreeze({
          operationId: state.operationId,
          ...(normalized.text === undefined ? {} : { text: normalized.text }),
          ...(structured === undefined ? {} : { structured }),
          actualModel: verified.actualModel,
          ...(normalized.nativeSessionId === undefined ? {} : { nativeSessionId: normalized.nativeSessionId }),
          warnings: state.warnings
        });
        const raw: DriverRawResult = deepFreeze({
          value: publicValue, events: normalized.events, actualModel: verified.actualModel,
          ...(normalized.nativeSessionId === undefined ? {} : { nativeSessionId: normalized.nativeSessionId })
        });
        results.set(raw, deepFreeze({
          provider: "grok", driverId: "grok.headless", operationId: state.operationId,
          ...(publicValue.text === undefined ? {} : { text: publicValue.text }),
          ...(publicValue.structured === undefined ? {} : { structured: publicValue.structured }),
          actualModel: publicValue.actualModel,
          ...(publicValue.nativeSessionId === undefined ? {} : { nativeSessionId: publicValue.nativeSessionId }),
          warnings: state.warnings
        }));
        return raw;
      } catch (error) {
        throw error;
      }
    },
    async normalize(raw, operationId) {
      const result = results.get(raw as object);
      if (!result || result.operationId !== operationId) return fail("capability_drift", "Grok normalized result is not owned");
      warnings(result.warnings);
      return result;
    }
  };
  return Object.freeze(driver);
}
