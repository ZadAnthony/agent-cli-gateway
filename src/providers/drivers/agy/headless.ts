import { isAbsolute } from "node:path";

import { PROVIDER_ADAPTER_ID } from "../../../jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../../jobs/types.js";
import { evaluateDriverPolicy } from "../../../policy/evaluate.js";
import type { NormalizedExecutionPolicy } from "../../../policy/types.js";
import type { PreparedCommand, ProviderModel, ProviderWarning } from "../../../types.js";
import type { InvocationProcessHost } from "../../../process/invocationProcessHost.js";
import {
  compatibilityEvidenceHashes,
  discoveryEvidenceFromMatch,
  matchDiscoveryEvidence
} from "../registry.js";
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
  AGY_HEADLESS_DRIVER_REVISION,
  createAgyHeadlessDescriptor,
  type AgyHeadlessAcceptedEvidence
} from "./descriptor.js";
import {
  AGY_MODEL_PARSER_HASH,
  AGY_OUTPUT_PARSER_HASH,
  AGY_SESSION_ID_VALIDATOR_HASH,
  AgyDriverError,
  computeAgyModelCatalogHash,
  computeAgyModelCatalogProbeHash,
  normalizeAgyOutput,
  parseAgyModelCatalog,
  validateAgyConversationId,
  validateAgyModelLabel
} from "./normalize.js";

export interface AgyProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  outputOverflow?: boolean;
  terminationConfirmed?: boolean;
}

export interface AgyProcessExecutor {
  run(command: PreparedCommand, signal: AbortSignal, processHost?: InvocationProcessHost): Promise<AgyProcessResult>;
}

export type AgySessionInput =
  | { action: "fresh" }
  | {
    action: "resume";
    origin: "known_native";
    verifiedNativeConversationId: string;
    providerFingerprint: string;
  }
  | {
    action: "gateway_created";
    origin: "gateway_created";
    nativeIdentityVerified: boolean;
    verifiedNativeConversationId?: string;
    providerFingerprint: string;
  };

export interface AgyHeadlessInput {
  operationId: string;
  prompt: string;
  modelLabel?: string;
  effort?: string;
  mode?: "accept-edits" | "plan";
  session: AgySessionInput;
  addDirs?: readonly string[];
}

export type AgyHeadlessInputResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<AgyHeadlessInput>;

export type AgyHeadlessSessionBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<AgySessionInput>;

export interface AgyRouteModelSelection {
  modelLabel?: string;
}

export type AgyModelSelectionResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<AgyRouteModelSelection>;

export interface AgyWorkspaceBinding {
  executionCwd: string;
  addDirs: readonly string[];
}

export type AgyWorkspaceBindingResolver = (
  spec: OperationSpec,
  context: DriverExecutionContext
) => Promise<AgyWorkspaceBinding>;

export interface CreateAgyHeadlessDriverOptions {
  evidence: AgyHeadlessAcceptedEvidence;
  modelCatalogText: string;
  inputResolver: AgyHeadlessInputResolver;
  sessionBindingResolver: AgyHeadlessSessionBindingResolver;
  modelSelectionResolver: AgyModelSelectionResolver;
  workspaceBindingResolver: AgyWorkspaceBindingResolver;
  executor: AgyProcessExecutor;
  executable?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  knownSecrets?: readonly string[];
  now?: () => Date;
}

interface PreparedState {
  command: PreparedCommand;
  operationId: string;
  warnings: readonly ProviderWarning[];
}

const EXECUTABLE_OPERATIONS = new Set([
  "agy.request", "agy.exact_model", "agy.resume_session", "agy.workspace"
]);
const FRESH_OPERATIONS = new Set(["agy.request", "agy.exact_model", "agy.workspace"]);
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1_000;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/u;

function fail(code: ConstructorParameters<typeof AgyDriverError>[0], message: string): never {
  throw new AgyDriverError(code, message);
}

function positive(value: number | undefined, fallback: number, field: string, maximum: number): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1 || selected > maximum) {
    return fail("protocol_incompatible", `${field} must be a bounded positive integer`);
  }
  return selected;
}

function freeze<T>(value: T, seen = new Set<object>()): T {
  if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) freeze((value as Record<PropertyKey, unknown>)[key], seen);
  return Object.freeze(value);
}

function strictClone<T>(value: T, field: string): T {
  const active = new Set<object>();
  const copies = new Map<object, unknown>();

  const visit = (current: unknown): unknown => {
    if (current === null || typeof current === "string" || typeof current === "boolean" ||
        typeof current === "number" || typeof current === "bigint" || typeof current === "undefined") {
      return current;
    }
    if (typeof current !== "object") {
      return fail("capability_drift", `${field} contains non-data values`);
    }
    if (active.has(current)) return fail("capability_drift", `${field} contains a cycle`);
    const prior = copies.get(current);
    if (prior !== undefined) return prior;

    const prototype = Object.getPrototypeOf(current);
    if (Array.isArray(current)) {
      if (prototype !== Array.prototype) return fail("capability_drift", `${field} contains a non-plain array`);
      const keys = Reflect.ownKeys(current);
      if (keys.some(key => typeof key !== "string")) {
        return fail("capability_drift", `${field} contains a symbol key`);
      }
      const expected = new Set(["length", ...Array.from({ length: current.length }, (_, index) => String(index))]);
      if (keys.length !== expected.size || keys.some(key => !expected.has(key as string))) {
        return fail("capability_drift", `${field} contains a sparse or custom array property`);
      }
      const output: unknown[] = new Array(current.length);
      copies.set(current, output);
      active.add(current);
      try {
        for (let index = 0; index < current.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(current, String(index));
          if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
            return fail("capability_drift", `${field} arrays must contain enumerable data properties only`);
          }
          output[index] = visit(descriptor.value);
        }
      } finally {
        active.delete(current);
      }
      return output;
    }

    if (prototype !== Object.prototype && prototype !== null) {
      return fail("capability_drift", `${field} contains a non-plain object`);
    }
    const keys = Reflect.ownKeys(current);
    if (keys.some(key => typeof key !== "string")) {
      return fail("capability_drift", `${field} contains a symbol key`);
    }
    const output: Record<string, unknown> = prototype === null ? Object.create(null) : {};
    copies.set(current, output);
    active.add(current);
    try {
      for (const key of keys as string[]) {
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
          return fail("capability_drift", `${field} must contain enumerable data properties only`);
        }
        Object.defineProperty(output, key, {
          value: visit(descriptor.value),
          enumerable: true,
          configurable: true,
          writable: true
        });
      }
    } finally {
      active.delete(current);
    }
    return output;
  };

  return freeze(visit(value)) as T;
}

function plain(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail("capability_drift", `${field} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null || Reflect.ownKeys(value).some(key => typeof key !== "string")) {
    return fail("capability_drift", `${field} must be a plain data object`);
  }
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, fields: readonly string[], field: string): void {
  const actual = Reflect.ownKeys(value).map(String).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    return fail("capability_drift", `${field} fields changed`);
  }
}

function exactInput(value: AgyHeadlessInput): AgyHeadlessInput {
  const source = plain(value, "resolved Antigravity input");
  const fields = ["operationId", "prompt", "session"];
  for (const optional of ["modelLabel", "effort", "mode", "addDirs"] as const) {
    if (Object.hasOwn(source, optional)) fields.push(optional);
  }
  exactFields(source, fields, "resolved Antigravity input");
  return value;
}

function naturalText(value: unknown, field: string, maximumBytes: number): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > maximumBytes ||
      /[\u0000\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    return fail("protocol_incompatible", `${field} is invalid`);
  }
  return value;
}

function sensitive(policy: NormalizedExecutionPolicy | undefined): boolean {
  return !policy || policy.sensitivity === "sensitive" || policy.sensitivity === "restricted";
}

function enforceHostPrivilegedAuthorization(policy: NormalizedExecutionPolicy): void {
  if (policy.sideEffect !== "external_write" || policy.sideEffectPolicy !== "allow_external" ||
      policy.writableRoots.length !== 0) {
    return fail(
      "policy_denied",
      "Antigravity requires explicit unrestricted external-write authorization without writable-root claims"
    );
  }
}

function discovery(
  context: DiscoveryContext,
  evidence: AgyHeadlessAcceptedEvidence,
  descriptorHash: string
): DriverDiscoveryEvidence {
  const discoveryState = context.snapshot.providers.agy;
  const modelProbe = discoveryState.evidence.find(item => item.probeId === "models");
  const live = {
    platform: context.platform,
    architecture: context.architecture,
    binaryPresent: discoveryState.binary === "present",
    version: discoveryState.binaryIdentity?.version,
    sha256: discoveryState.binaryIdentity?.sha256,
    fingerprints: discoveryState.fingerprints,
    modelProbeFingerprint: modelProbe?.fingerprint,
    modelProbeSuccess: modelProbe?.outcome === "success"
  };
  const exactHashes = freeze([
    descriptorHash,
    evidence.binarySha256,
    evidence.adapterHash,
    evidence.platformHash,
    evidence.helpHash,
    evidence.configHash,
    evidence.nativeSurfaceHash,
    evidence.modelCatalogHash,
    evidence.modelCatalogProbeHash,
    AGY_MODEL_PARSER_HASH,
    AGY_OUTPUT_PARSER_HASH,
    AGY_SESSION_ID_VALIDATOR_HASH
  ]);
  const match = matchDiscoveryEvidence(context.matchMode ?? "strict", live, evidence, {
    requireModelProbe: true
  });
  return discoveryEvidenceFromMatch(
    { provider: "agy", driverId: "agy.headless", revision: AGY_HEADLESS_DRIVER_REVISION },
    match,
    exactHashes,
    compatibilityEvidenceHashes(descriptorHash, live)
  );
}

function enforceSpec(spec: OperationSpec, context: DriverExecutionContext, evidence: AgyHeadlessAcceptedEvidence): void {
  if (spec.adapterId !== PROVIDER_ADAPTER_ID || spec.adapterRevision !== evidence.adapterRevision ||
      spec.provider !== "agy" || spec.driverId !== "agy.headless" ||
      spec.driverRevision !== AGY_HEADLESS_DRIVER_REVISION || !EXECUTABLE_OPERATIONS.has(spec.operationId)) {
    return fail("capability_unavailable", "operation is not bound to the Antigravity headless driver");
  }
  if (context.routeDecisionId !== undefined && context.routeDecisionId !== spec.routeDecisionId) {
    return fail("capability_drift", "Antigravity route-decision binding changed");
  }
  if (context.workspaceIdentity !== undefined && context.workspaceIdentity !== spec.cwdIdentity) {
    return fail("capability_drift", "Antigravity workspace binding changed");
  }
}

function session(value: AgySessionInput, operationId: string, descriptorHash: string): AgySessionInput {
  const source = plain(value, "trusted Antigravity session binding");
  if (FRESH_OPERATIONS.has(operationId)) {
    exactFields(source, ["action"], "trusted Antigravity session binding");
    if (source.action !== "fresh") return fail("capability_drift", "fresh operation received a continuation binding");
    return Object.freeze({ action: "fresh" });
  }
  if (source.action === "gateway_created") {
    const hasId = Object.hasOwn(source, "verifiedNativeConversationId");
    exactFields(source, [
      "action", "origin", "nativeIdentityVerified", "providerFingerprint",
      ...(hasId ? ["verifiedNativeConversationId"] : [])
    ], "trusted Antigravity session binding");
    return fail("session_continuation_unavailable", "Gateway-created Antigravity continuation has no accepted id-capture contract");
  }
  exactFields(source, [
    "action", "origin", "verifiedNativeConversationId", "providerFingerprint"
  ], "trusted Antigravity session binding");
  if (source.action !== "resume" || source.origin !== "known_native" ||
      typeof source.providerFingerprint !== "string" || !HASH.test(source.providerFingerprint) ||
      source.providerFingerprint !== descriptorHash) {
    return fail("session_continuation_unavailable", "caller-native Antigravity session is not bound to the accepted fingerprint");
  }
  return Object.freeze({
    action: "resume",
    origin: "known_native",
    verifiedNativeConversationId: validateAgyConversationId(source.verifiedNativeConversationId),
    providerFingerprint: source.providerFingerprint
  });
}

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function modelSelection(
  value: AgyRouteModelSelection,
  operationId: string,
  models: readonly ProviderModel[]
): Readonly<AgyRouteModelSelection> {
  const source = plain(value, "trusted Antigravity model selection");
  const hasLabel = Object.hasOwn(source, "modelLabel");
  exactFields(source, hasLabel ? ["modelLabel"] : [], "trusted Antigravity model selection");
  if (operationId === "agy.exact_model") {
    return Object.freeze({ modelLabel: validateAgyModelLabel(source.modelLabel, models) });
  }
  if (hasLabel) return fail("capability_drift", "route model label was attached to a non-model operation");
  return Object.freeze({});
}

function adapterDirs(value: readonly string[] | undefined, operationId: string, policy: NormalizedExecutionPolicy): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || value.some(item => typeof item !== "string")) {
    return fail("protocol_incompatible", "Antigravity additional directories are invalid");
  }
  if (value.length > 0 && operationId !== "agy.workspace") {
    return fail("capability_drift", "additional directories are bound only to the workspace operation");
  }
  if (value.length > 0 && policy.workspaceScope !== "workspace_plus") {
    return fail("policy_denied", "additional directories require the route-owned workspace_plus selection");
  }
  const unique = new Set<string>();
  for (const directory of value) {
    if (!isAbsolute(directory) || directory.length > 4096 || /[\u0000-\u001f\u007f]/u.test(directory) || unique.has(directory)) {
      return fail("protocol_incompatible", "Antigravity additional directory is invalid");
    }
    unique.add(directory);
  }
  return [...unique];
}

function workspaceBinding(
  value: AgyWorkspaceBinding,
  operationId: string,
  policy: NormalizedExecutionPolicy,
  spec: OperationSpec
): Readonly<AgyWorkspaceBinding> {
  const source = plain(value, "trusted Antigravity workspace binding");
  exactFields(source, ["executionCwd", "addDirs"], "trusted Antigravity workspace binding");
  if (typeof source.executionCwd !== "string" || !isAbsolute(source.executionCwd) ||
      source.executionCwd !== spec.executionCwd || /[\u0000-\u001f\u007f]/u.test(source.executionCwd)) {
    return fail("capability_drift", "Antigravity execution cwd differs from the trusted operation binding");
  }
  const addDirs = adapterDirs(source.addDirs as readonly string[], operationId, policy);
  return freeze({ executionCwd: source.executionCwd, addDirs });
}

function commandFor(
  input: AgyHeadlessInput,
  boundSession: AgySessionInput,
  selectedModel: Readonly<AgyRouteModelSelection>,
  workspace: Readonly<AgyWorkspaceBinding>,
  policy: NormalizedExecutionPolicy,
  executable: string,
  timeoutMs: number,
  maxOutputBytes: number
): PreparedCommand {
  const argv = ["--print", naturalText(input.prompt, "prompt", 10 * 1024 * 1024)];
  if (input.operationId === "agy.exact_model") {
    const inputLabel = typeof input.modelLabel === "string" ? input.modelLabel : undefined;
    if (inputLabel !== selectedModel.modelLabel) return fail("capability_drift", "resolved model differs from the trusted route selection");
    argv.push("--model", selectedModel.modelLabel!);
  } else if (input.modelLabel !== undefined) {
    return fail("capability_drift", "model label was attached to a non-model operation");
  }
  if (input.effort !== undefined) {
    const effort = naturalText(input.effort, "Antigravity effort", 128);
    if (!new Set(["low", "medium", "high"]).has(effort)) {
      return fail("protocol_incompatible", "Antigravity effort is invalid");
    }
    argv.push("--effort", effort);
  }
  if (input.mode !== undefined) {
    if (input.mode !== "plan" && input.mode !== "accept-edits") return fail("protocol_incompatible", "Antigravity mode is invalid");
    argv.push("--mode", input.mode);
  }
  if (boundSession.action === "resume") argv.push("--conversation", boundSession.verifiedNativeConversationId);
  const inputDirs = adapterDirs(input.addDirs, input.operationId, policy);
  if (!equal(inputDirs, workspace.addDirs)) return fail("capability_drift", "resolved roots differ from the trusted workspace binding");
  for (const directory of workspace.addDirs) argv.push("--add-dir", directory);
  return freeze({
    executable,
    argv,
    cwd: workspace.executionCwd,
    timeoutMs,
    maxOutputBytes,
    stdin: "ignore" as const,
    expectedOutputFormat: "text" as const
  });
}

function fixedWarnings(): readonly ProviderWarning[] {
  return Object.freeze([
    Object.freeze({
      code: "host_privileged_native_memory",
      message: "Antigravity runs with host privilege and provider-native ambient memory."
    }),
    Object.freeze({
      code: "unenforced_isolation",
      message: "Workspace roots, provider tools, writable roots, and agent-tool egress are adapter inputs or unenforced."
    })
  ]);
}

export function createAgyHeadlessDriver(options: CreateAgyHeadlessDriverOptions): ProviderDriver {
  const evidence = strictClone(options.evidence, "accepted Antigravity evidence");
  const descriptor = createAgyHeadlessDescriptor(evidence);
  const modelCatalogText = naturalText(options.modelCatalogText, "accepted Antigravity model catalog", 256 * 1024);
  if (computeAgyModelCatalogHash(modelCatalogText) !== evidence.modelCatalogHash) {
    return fail("capability_drift", "accepted Antigravity model catalog changed");
  }
  if (computeAgyModelCatalogProbeHash(modelCatalogText) !== evidence.modelCatalogProbeHash) {
    return fail("capability_drift", "accepted Antigravity model probe evidence changed");
  }
  const models = freeze(parseAgyModelCatalog(modelCatalogText));
  const inputResolver = options.inputResolver;
  const sessionResolver = options.sessionBindingResolver;
  const modelResolver = options.modelSelectionResolver;
  const workspaceResolver = options.workspaceBindingResolver;
  const executor = options.executor;
  if (typeof inputResolver !== "function" || typeof sessionResolver !== "function" ||
      typeof modelResolver !== "function" || typeof workspaceResolver !== "function" ||
      typeof executor?.run !== "function") {
    return fail("protocol_incompatible", "Antigravity driver dependencies are invalid");
  }
  const executable = options.executable ?? "agy";
  const timeoutMs = positive(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs", 60 * 60 * 1_000);
  const maxOutputBytes = positive(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes", 64 * 1024 * 1024);
  const secrets = Object.freeze([...(options.knownSecrets ?? [])]);
  const now = options.now ?? (() => new Date());
  const states = new WeakMap<object, PreparedState>();
  const results = new WeakMap<object, ProviderPublicResult>();

  const driver: ProviderDriver = {
    descriptor,
    async discover(context) {
      return discovery(context, evidence, descriptor.evidence.descriptorHash);
    },
    async prepare(spec, context) {
      if (sensitive(context.policy)) {
        return fail("capability_gated", "a verified public or internal Antigravity policy is required");
      }
      const policy = strictClone(context.policy!, "normalized Antigravity policy");
      // The strict baseline has not accepted a native full-access permission
      // contract. Never resolve input or silently omit the requested marker.
      if (policy.nativePermissions === "full_access") {
        return fail(
          "capability_unavailable",
          "the strict Antigravity driver has no accepted full-access permission contract"
        );
      }
      enforceHostPrivilegedAuthorization(policy);
      const evaluation = evaluateDriverPolicy(descriptor.access, policy);
      if (!evaluation.eligible) return fail(evaluation.code ?? "policy_denied", "Antigravity policy is ineligible");
      enforceSpec(spec, context, evidence);
      if (spec.operationId === "agy.resume_session" && !policy.continuationIntent) {
        return fail("policy_denied", "Antigravity resume requires explicit continuation intent");
      }

      let trustedSession: AgySessionInput;
      try {
        trustedSession = session(
          strictClone(await sessionResolver(spec, context), "trusted Antigravity session binding"),
          spec.operationId,
          descriptor.evidence.descriptorHash
        );
      } catch (error) {
        if (error instanceof AgyDriverError) throw error;
        return fail("provider_failure", "trusted Antigravity session resolution failed");
      }

      let trustedModel: Readonly<AgyRouteModelSelection>;
      try {
        trustedModel = modelSelection(
          strictClone(await modelResolver(spec, context), "trusted Antigravity model selection"),
          spec.operationId,
          models
        );
      } catch (error) {
        if (error instanceof AgyDriverError) throw error;
        return fail("provider_failure", "trusted Antigravity model selection failed");
      }

      let trustedWorkspace: Readonly<AgyWorkspaceBinding>;
      try {
        trustedWorkspace = workspaceBinding(
          strictClone(await workspaceResolver(spec, context), "trusted Antigravity workspace binding"),
          spec.operationId,
          policy,
          spec
        );
      } catch (error) {
        if (error instanceof AgyDriverError) throw error;
        return fail("provider_failure", "trusted Antigravity workspace resolution failed");
      }

      let resolved: AgyHeadlessInput;
      try {
        resolved = exactInput(strictClone(await inputResolver(spec, context), "resolved Antigravity input"));
      }
      catch (error) {
        if (error instanceof AgyDriverError) throw error;
        return fail("provider_failure", "bound Antigravity input resolution failed");
      }
      if (resolved.operationId !== spec.operationId) {
        return fail("capability_drift", "resolved Antigravity input disagrees with the bound operation");
      }
      const resolvedSession = session(resolved.session, spec.operationId, descriptor.evidence.descriptorHash);
      if (!equal(resolvedSession, trustedSession)) {
        return fail("capability_drift", "resolved Antigravity session differs from the trusted route/session binding");
      }
      const command = commandFor(
        resolved,
        trustedSession,
        trustedModel,
        trustedWorkspace,
        policy,
        executable,
        timeoutMs,
        maxOutputBytes
      );
      const invocation: PreparedInvocation = freeze({ kind: "process", command });
      states.set(invocation, freeze({
        command,
        operationId: spec.operationId,
        warnings: [...fixedWarnings(), ...evaluation.warnings]
      }));
      return invocation;
    },
    async execute(invocation, sink: DriverEventSink, signal: AbortSignal, processHost?: InvocationProcessHost): Promise<DriverRawResult> {
      const state = states.get(invocation as object);
      if (!state || invocation.command !== state.command) {
        return fail("capability_drift", "Antigravity invocation is not owned by this driver");
      }
      states.delete(invocation as object);
      if (signal.aborted) return fail("cancelled", "Antigravity execution was cancelled before start");
      let completed: AgyProcessResult;
      try { completed = await executor.run(state.command, signal, processHost); }
      catch {
        if (signal.aborted) return fail("cancelled", "Antigravity execution was cancelled");
        return fail("provider_failure", "Antigravity process execution failed");
      }
      if (completed.terminationConfirmed !== true) {
        return fail("provider_failure", "Antigravity process termination was not confirmed");
      }
      try {
        if (completed.cancelled || signal.aborted) return fail("cancelled", "Antigravity execution was cancelled");
        if (completed.timedOut) return fail("timeout", "Antigravity execution timed out");
        if (completed.outputOverflow) return fail("output_overflow", "Antigravity output exceeded the configured cap");
        if (completed.exitCode !== 0) return fail("provider_failure", "Antigravity exited unsuccessfully");

        const normalized = normalizeAgyOutput(completed.stdout, {
          maxBytes: maxOutputBytes,
          observedAt: now().toISOString(),
          knownSecrets: secrets
        });
        try {
          for (const event of normalized.events) await sink.emit(event);
        } catch {
          return fail("provider_failure", "Antigravity public event delivery failed");
        }
        const publicResult = freeze({
          provider: "agy" as const,
          driverId: "agy.headless",
          operationId: state.operationId,
          text: normalized.text,
          warnings: state.warnings
        });
        const raw: DriverRawResult = freeze({
          value: Object.freeze({ operationId: state.operationId, text: normalized.text, warnings: state.warnings }),
          events: normalized.events
        });
        results.set(raw, publicResult);
        return raw;
      } catch (error) {
        throw error;
      }
    },
    async normalize(raw, operationId) {
      const result = results.get(raw as object);
      if (!result || result.operationId !== operationId) {
        return fail("capability_drift", "Antigravity normalized result is not owned by this driver");
      }
      return result;
    }
  };
  return Object.freeze(driver);
}
