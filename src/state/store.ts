import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, unlinkSync, writeSync
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync as DatabaseSyncType, StatementSync } from "node:sqlite";

import {
  CONTRACT_VERSION,
  RouteDecisionSchema,
  RoutePlanSchema,
  type ProviderId,
  type RouteCandidate,
  type RouteDecision
} from "../contracts/index.js";
import {
  routeBindingHash,
  hasAuthoritativeRoutePlan,
  frozenRouterFacade,
  reserveCanonicalRoutePlanForBinding,
  reserveTrustedRoutePlanForBinding,
  InMemoryRoutePlanStore,
  type DurableRoutePlanConsumeInput,
  type DurableRoutePlanConsumeResult,
  type DurableRoutePlanRepository,
  type RouteBindingClaim,
  type RouteBindingTransaction,
  type StoredRoutePlan
} from "../routing/planStore.js";
import type { RoutePlanConsumptionInput } from "../routing/types.js";
import type { CostClass, RouteDecisionSecurityFacts, RoutePlanDraft } from "../routing/types.js";
import { Router } from "../routing/router.js";
import {
  createSanitizedBackupFromDatabase,
  pruneBackups,
  validateStateDatabase,
  type BackupOptions
} from "./backup.js";
import { LeaseRepository, type Lease, type LeaseTransaction } from "./leases.js";
import { migrate, MigrationError, schemaVersion } from "./migrate.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const IDEMPOTENCY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ROUTE_PLAN_LIFETIME_MS = 5 * 60 * 1000;
const TRUSTED_DURABLE_ROUTE_PLAN_STORES = new WeakSet<object>();
const ALLOWED_PRAGMAS = new Set(["journal_mode", "foreign_keys", "busy_timeout", "secure_delete"]);
const TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;
const HMAC_HEX = /^[a-f0-9]{64}$/u;
const PURGE_KEY_BYTES = 32;
const PURGE_SALT_BYTES = 16;
const MAX_PURGE_PROOFS = 256;
const MAX_PURGE_PROOF_BYTES = 1024 * 1024;
const MAX_PURGE_PROOF_LENGTHS = 64;
const JOB_STATES = new Set([
  "queued", "dispatching", "running", "waiting_for_approval", "cancelling",
  "succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"
]);
const RouteDecisionSecurityFactsSchema = RouteDecisionSchema.pick({
  gatewayPersistence: true,
  sideEffect: true,
  nativeFallbackControl: true,
  maturity: true
}).strict();

export type StateStoreErrorCode =
  | "nested_transaction"
  | "async_transaction"
  | "database_busy"
  | "idempotency_conflict"
  | "route_binding_incomplete"
  | "route_binding_mismatch"
  | "invalid_json"
  | "state_corrupt"
  | "invalid_lease_ttl"
  | "stale_lease"
  | "post_commit_failure"
  | "purge_invalid"
  | "transaction_closed"
  | "store_closed";

export class StateStoreError extends Error {
  constructor(readonly code: StateStoreErrorCode, message: string = code, options?: ErrorOptions) {
    super(message, options);
    this.name = "StateStoreError";
  }
}

export interface StateStoreOpenOptions {
  path: string;
  busyTimeoutMs?: number;
  backupDirectory?: string;
  backupCanaries?: readonly string[];
  gatewayOwnedRoots?: readonly GatewayOwnedRoot[];
  purgeInspectionKeyPath?: string;
  clock?: () => Date;
}

export interface GatewayOwnedRoot {
  kind: "backup" | "debug" | "residual";
  path: string;
}

export interface StateRoutePlanAuthorityOptions {
  routerRevision: string;
  providerOrder: readonly ProviderId[];
  costClasses: Record<ProviderId, CostClass>;
  clock?: () => Date;
  idFactory?: () => string;
}

export interface StateRoutePlanAuthority {
  router: Router;
  routePlanStore: InMemoryRoutePlanStore;
}

export interface BindingIdentity {
  candidateId: string;
  bindingHash: string;
  requestHash: string;
}

export interface CreateJobInput {
  jobId?: string;
  state?: string;
  operationSpec: unknown;
  requestHash: string;
  idempotencyKey?: string;
  payload?: unknown;
  sensitivity?: string;
  createdAt?: string;
}

export interface JobRecord {
  jobId: string;
  state: string;
  requestHash: string;
  candidateId?: string;
  bindingHash?: string;
  routeDecisionId?: string;
  createdAt: string;
  updatedAt: string;
}

export type SensitivePurgeState = "pending" | "complete" | "residual";

export interface SensitivePurgeRecord {
  jobId: string;
  purgeState: SensitivePurgeState;
  phase: "purging" | "checkpoint" | "complete" | "residual";
  manifestIds: string[];
  inspectionProof?: SensitiveInspectionProofSet;
}

export interface SensitiveInspectionProof {
  byteLength: number;
  digest: string;
}

export interface SensitiveInspectionProofSet {
  proofVersion: 1;
  keyId: string;
  salt: string;
  proofs: readonly SensitiveInspectionProof[];
}

export interface WalCheckpointResult {
  busy: number;
  logFrames: number;
  checkpointedFrames: number;
}

export interface CreateJobResult extends JobRecord {
  created: boolean;
}

interface CreateRouteDecisionInput extends BindingIdentity {
  routeDecisionId: string;
  routePlanId: string;
  payload: unknown;
}

export interface RouteDecisionRecord extends BindingIdentity {
  routeDecisionId: string;
  routePlanId: string;
  payload: unknown;
  createdAt: string;
}

interface RoutePlanBindingStore {
  reserveForBinding(input: RoutePlanConsumptionInput, transaction: RouteBindingTransaction): RouteCandidate;
}

export interface BindRouteAndCreateJobInput {
  routePlanStore: RoutePlanBindingStore;
  command: RoutePlanConsumptionInput;
  decision: {
    routeDecisionId: string;
    modelPolicy: RouteDecision["modelPolicy"];
    requestedModel: string | null;
    actualModel: string | null;
    effort: string | null;
    contextTransferMode: RouteDecision["contextTransferMode"];
    executionAccessProfile: Record<string, unknown>;
    gatewayPersistence: RouteDecision["gatewayPersistence"];
    sideEffect: RouteDecision["sideEffect"];
    nativeFallbackControl: RouteDecision["nativeFallbackControl"];
    maturity: RouteDecision["maturity"];
  };
  job: Omit<CreateJobInput, "requestHash" | "createdAt"> & {
    idempotencyKey: string;
  };
}

export interface BindRouteAndCreateJobResult {
  candidate?: RouteCandidate;
  decision: RouteDecisionRecord;
  job: CreateJobResult;
  replayed: boolean;
}

export interface StateTransaction extends LeaseTransaction {
  bindRouteAndCreateJob(input: BindRouteAndCreateJobInput): BindRouteAndCreateJobResult;
  createIdempotentJob(input: CreateJobInput): CreateJobResult;
  markSensitivePurgePending(jobId: string): void;
  assertLease(lease: Lease): void;
  onCommit(hook: () => void): void;
  onRollback(hook: () => void): void;
}

/** Internal capability used only by the durable jobs subsystem. */
export const JOB_STATE_ACCESS = Symbol("agent-cli-gateway.job-state-access");
/** Internal capability used only by the persistent sessions/events subsystem. */
export const SESSION_EVENT_STATE_ACCESS = Symbol("agent-cli-gateway.session-event-state-access");
/** Internal capability used only by bounded policy-denial observability. */
export const POLICY_DENIAL_STATE_ACCESS = Symbol("agent-cli-gateway.policy-denial-state-access");
/** Read-only WAL access that never reserves the SQLite writer lock. */
export const STATE_READ_ACCESS = Symbol("agent-cli-gateway.state-read-access");

export interface JobStateAccess {
  database: DatabaseSyncType;
  transaction: StateTransaction;
  nowIso: string;
  nowMs: number;
}

export interface StateReadAccess {
  database: DatabaseSyncType;
  nowIso: string;
  nowMs: number;
}

interface BoundCreateJobInput extends CreateJobInput, BindingIdentity {
  routeDecisionId: string;
  routePlanId: string;
  idempotencyKey: string;
}

type InternalCreateJobInput = CreateJobInput & Partial<BindingIdentity> & {
  routeDecisionId?: string;
  idempotencyRetainUntilMs?: number;
};

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type SqliteValue = string | number | bigint | null | Uint8Array;

function changes(statement: StatementSync, ...args: SqliteValue[]): number {
  return Number(statement.run(...args).changes);
}

function sqliteBusy(error: unknown): boolean {
  return error instanceof Error && /SQLITE_BUSY|database is locked/i.test(error.message);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return Boolean(value && typeof (value as { then?: unknown }).then === "function");
}

function requireToken(value: unknown, field: string): string {
  if (typeof value !== "string" || !TOKEN.test(value)) {
    throw new StateStoreError("state_corrupt", `invalid persisted ${field}`);
  }
  return value;
}

function requireInputToken(value: unknown, field: string): string {
  if (typeof value !== "string" || !TOKEN.test(value)) {
    throw new StateStoreError("invalid_json", `invalid ${field}`);
  }
  return value;
}

function toJsonValue(value: unknown, seen = new Set<object>(), path = "$"): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new StateStoreError("invalid_json", `non-finite number at ${path}`);
    return value;
  }
  if (typeof value !== "object") throw new StateStoreError("invalid_json", `non-JSON value at ${path}`);
  if (seen.has(value)) throw new StateStoreError("invalid_json", `cyclic value at ${path}`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0 ||
          Object.keys(value).some(key => !/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= value.length)) {
        throw new StateStoreError("invalid_json", `non-JSON array property at ${path}`);
      }
      const result: JsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) throw new StateStoreError("invalid_json", `sparse array at ${path}`);
        result.push(toJsonValue(value[index], seen, `${path}[${index}]`));
      }
      return result;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new StateStoreError("invalid_json", `non-plain object at ${path}`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new StateStoreError("invalid_json", `symbol key at ${path}`);
    }
    const result = Object.create(null) as Record<string, JsonValue>;
    for (const [key, item] of Object.entries(value)) result[key] = toJsonValue(item, seen, `${path}.${key}`);
    return result;
  } finally {
    seen.delete(value);
  }
}

function encodeJson(value: unknown): string {
  try {
    return JSON.stringify(toJsonValue(value));
  } catch (error) {
    if (error instanceof StateStoreError) throw error;
    throw new StateStoreError("invalid_json", "value could not be serialized", { cause: error });
  }
}

function encodeJsonObject(value: unknown, field: string): string {
  const normalized = toJsonValue(value);
  if (!normalized || Array.isArray(normalized) || typeof normalized !== "object") {
    throw new StateStoreError("invalid_json", `${field} must be an object`);
  }
  return JSON.stringify(normalized);
}

function decodeJson(text: unknown, field: string): JsonValue {
  if (typeof text !== "string") throw new StateStoreError("state_corrupt", `invalid ${field}`);
  try {
    return toJsonValue(JSON.parse(text));
  } catch (error) {
    if (error instanceof StateStoreError && error.code === "invalid_json") {
      throw new StateStoreError("state_corrupt", `invalid ${field}`, { cause: error });
    }
    if (error instanceof StateStoreError) throw error;
    throw new StateStoreError("state_corrupt", `invalid ${field}`, { cause: error });
  }
}

function decodeJsonObject(text: unknown, field: string): Record<string, JsonValue> {
  const value = decodeJson(text, field);
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new StateStoreError("state_corrupt", `${field} must be an object`);
  }
  return value;
}

function collectJsonStrings(value: JsonValue, output: Set<string>): void {
  if (typeof value === "string") {
    if (value.length > 0) output.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStrings(item, output);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectJsonStrings(item, output);
  }
}

function collectEventPayloadStrings(value: JsonValue, output: Set<string>): void {
  if (!value || Array.isArray(value) || typeof value !== "object") {
    collectJsonStrings(value, output);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === "type" || key === "status" || key === "id" || key === "sequence") continue;
    collectJsonStrings(item, output);
  }
}

function secureCanonicalRoot(root: GatewayOwnedRoot, create: boolean): GatewayOwnedRoot {
  if (!root || !["backup", "debug", "residual"].includes(root.kind) ||
      typeof root.path !== "string" || !isAbsolute(root.path)) {
    throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots");
  }
  const path = resolve(root.path);
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots");
  }
  chmodSync(path, 0o700);
  return Object.freeze({ kind: root.kind, path: realpathSync(path) });
}

function canonicalRootSet(roots: readonly GatewayOwnedRoot[], create: boolean): readonly GatewayOwnedRoot[] {
  if (!Array.isArray(roots)) throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots");
  const normalized = roots.map(root => secureCanonicalRoot(root, create));
  if (new Set(normalized.map(root => root.path)).size !== normalized.length ||
      new Set(normalized.map(root => `${root.kind}:${root.path}`)).size !== normalized.length) {
    throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots");
  }
  return Object.freeze(normalized.sort((left, right) =>
    left.kind.localeCompare(right.kind) || left.path.localeCompare(right.path)
  ));
}

function pinPurgeRoots(roots: readonly GatewayOwnedRoot[]): ReadonlyMap<string, number> {
  const descriptors = new Map<string, number>();
  try {
    for (const root of roots) {
      const descriptor = openSync(
        root.path,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
      );
      try {
        const pinned = fstatSync(descriptor);
        const current = lstatSync(root.path);
        if (!pinned.isDirectory() || current.isSymbolicLink() || !current.isDirectory() ||
            pinned.dev !== current.dev || pinned.ino !== current.ino) {
          throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots");
        }
        descriptors.set(root.path, descriptor);
      } catch (error) {
        closeSync(descriptor);
        throw error;
      }
    }
    return descriptors;
  } catch (error) {
    for (const descriptor of descriptors.values()) {
      try { closeSync(descriptor); } catch { /* retain the original validation error */ }
    }
    throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots", { cause: error });
  }
}

function loadOrCreatePurgeKey(path: string): Buffer {
  if (!isAbsolute(path)) throw new StateStoreError("purge_invalid", "invalid purge inspection key path");
  const canonical = resolve(path);
  mkdirSync(dirname(canonical), { recursive: true, mode: 0o700 });
  let descriptor: number | undefined;
  try {
    descriptor = openSync(canonical, "wx", 0o600);
    const key = randomBytes(PURGE_KEY_BYTES);
    writeSync(descriptor, key);
    fsyncSync(descriptor);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  const metadata = lstatSync(canonical);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new StateStoreError("purge_invalid", "invalid purge inspection key path");
  }
  chmodSync(canonical, 0o600);
  const key = readFileSync(canonical);
  if (key.byteLength !== PURGE_KEY_BYTES) throw new StateStoreError("purge_invalid", "invalid purge inspection key");
  return key;
}

function proofDigest(key: Buffer, salt: Buffer, bytes: Uint8Array): string {
  return createHmac("sha256", key).update(salt).update(Uint8Array.of(0)).update(bytes).digest("hex");
}

function createInspectionProof(values: ReadonlySet<string>, key: Buffer, keyId: string): SensitiveInspectionProofSet {
  const buffers = [...values].map(value => Buffer.from(value, "utf8"));
  if (buffers.length === 0 || buffers.length > MAX_PURGE_PROOFS ||
      buffers.some(value => value.byteLength === 0 || value.byteLength > MAX_PURGE_PROOF_BYTES) ||
      new Set(buffers.map(value => value.byteLength)).size > MAX_PURGE_PROOF_LENGTHS) {
    throw new StateStoreError("purge_invalid", "sensitive purge inspection material exceeds proof bounds");
  }
  const salt = randomBytes(PURGE_SALT_BYTES);
  const proofs = buffers.map(bytes => ({
    byteLength: bytes.byteLength,
    digest: proofDigest(key, salt, bytes)
  }));
  const deduplicated = [...new Map(proofs.map(proof => [`${proof.byteLength}:${proof.digest}`, proof])).values()];
  return Object.freeze({
    proofVersion: 1 as const,
    keyId,
    salt: salt.toString("hex"),
    proofs: Object.freeze(deduplicated)
  });
}

function parseInspectionProof(details: Record<string, JsonValue>, expectedKeyId: string): SensitiveInspectionProofSet | undefined {
  if (details.proofVersion === undefined && details.proofs === undefined && details.salt === undefined && details.keyId === undefined) {
    return undefined;
  }
  if (details.proofVersion !== 1 || details.keyId !== expectedKeyId || typeof details.salt !== "string" ||
      !/^[a-f0-9]{32}$/u.test(details.salt) || !Array.isArray(details.proofs) ||
      details.proofs.length === 0 || details.proofs.length > MAX_PURGE_PROOFS) {
    throw new StateStoreError("purge_invalid", "invalid durable purge inspection proof");
  }
  const proofs = details.proofs.map(value => {
    if (!value || Array.isArray(value) || typeof value !== "object" ||
        Object.keys(value).some(key => key !== "byteLength" && key !== "digest") ||
        !Number.isInteger(value.byteLength) || Number(value.byteLength) <= 0 ||
        Number(value.byteLength) > MAX_PURGE_PROOF_BYTES || typeof value.digest !== "string" ||
        !HMAC_HEX.test(value.digest)) {
      throw new StateStoreError("purge_invalid", "invalid durable purge inspection proof");
    }
    return { byteLength: Number(value.byteLength), digest: value.digest };
  });
  if (new Set(proofs.map(proof => proof.byteLength)).size > MAX_PURGE_PROOF_LENGTHS ||
      new Set(proofs.map(proof => `${proof.byteLength}:${proof.digest}`)).size !== proofs.length) {
    throw new StateStoreError("purge_invalid", "invalid durable purge inspection proof");
  }
  return Object.freeze({
    proofVersion: 1 as const,
    keyId: expectedKeyId,
    salt: details.salt,
    proofs: Object.freeze(proofs)
  });
}

function purgeDetails(phase: SensitivePurgeRecord["phase"], proof?: SensitiveInspectionProofSet): Record<string, unknown> {
  return {
    phase,
    ...(proof ? {
      proofVersion: proof.proofVersion,
      keyId: proof.keyId,
      salt: proof.salt,
      proofs: proof.proofs
    } : {})
  };
}

function freezeCopy<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (target: unknown): void => {
    if (!target || typeof target !== "object" || Object.isFrozen(target)) return;
    for (const nested of Object.values(target)) freeze(nested);
    Object.freeze(target);
  };
  freeze(copy);
  return copy;
}

function canonicalEpoch(value: string, field: string): number {
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) {
    throw new StateStoreError("state_corrupt", `invalid persisted ${field}`);
  }
  return epoch;
}

function parseStoredRoutePlan(payload: unknown, routePlanId: string, expiresAt: string): StoredRoutePlan {
  const decoded = decodeJson(payload, "route plan payload");
  if (!decoded || Array.isArray(decoded) || typeof decoded !== "object") throw new StateStoreError("state_corrupt");
  const object = decoded as Record<string, JsonValue>;
  const allowed = new Set([
    "plan", "requestHash", "taskHash", "contextHash", "candidateFactsHashes",
    "candidateSecurityFacts", "consumedCandidateId", "reservation"
  ]);
  if (Object.keys(object).some(key => !allowed.has(key))) throw new StateStoreError("state_corrupt", "unknown route plan field");
  const parsedPlan = RoutePlanSchema.safeParse(object.plan);
  if (!parsedPlan.success || parsedPlan.data.routePlanId !== routePlanId || parsedPlan.data.planStorage !== "durable") {
    throw new StateStoreError("state_corrupt", "invalid route plan contract");
  }
  if (parsedPlan.data.expiresAt !== expiresAt) throw new StateStoreError("state_corrupt", "route plan expiry mismatch");
  canonicalEpoch(expiresAt, "route plan expiry");
  const requestHash = requireToken(object.requestHash, "requestHash");
  const facts = object.candidateFactsHashes;
  if (!facts || Array.isArray(facts) || typeof facts !== "object") throw new StateStoreError("state_corrupt");
  const candidateFactsHashes: Record<string, string> = {};
  for (const candidate of parsedPlan.data.candidates) {
    candidateFactsHashes[candidate.candidateId] = requireToken(
      (facts as Record<string, JsonValue>)[candidate.candidateId], "candidate facts hash"
    );
  }
  if (Object.keys(facts).length !== parsedPlan.data.candidates.length) throw new StateStoreError("state_corrupt");
  let candidateSecurityFacts: Record<string, RouteDecisionSecurityFacts> | undefined;
  if (object.candidateSecurityFacts !== undefined) {
    if (!object.candidateSecurityFacts || Array.isArray(object.candidateSecurityFacts) ||
        typeof object.candidateSecurityFacts !== "object") throw new StateStoreError("state_corrupt");
    candidateSecurityFacts = {};
    for (const candidate of parsedPlan.data.candidates) {
      const parsed = RouteDecisionSecurityFactsSchema.safeParse(
        (object.candidateSecurityFacts as Record<string, JsonValue>)[candidate.candidateId]
      );
      if (!parsed.success) throw new StateStoreError("state_corrupt", "invalid candidate security facts");
      candidateSecurityFacts[candidate.candidateId] = parsed.data;
    }
    if (Object.keys(object.candidateSecurityFacts).length !== parsedPlan.data.candidates.length) {
      throw new StateStoreError("state_corrupt", "candidate security facts cardinality mismatch");
    }
  }
  const record: StoredRoutePlan = {
    plan: parsedPlan.data,
    requestHash,
    candidateFactsHashes,
    ...(candidateSecurityFacts ? { candidateSecurityFacts } : {}),
    ...(typeof object.taskHash === "string" ? { taskHash: requireToken(object.taskHash, "taskHash") } : {}),
    ...(typeof object.contextHash === "string" ? { contextHash: requireToken(object.contextHash, "contextHash") } : {}),
    ...(typeof object.consumedCandidateId === "string"
      ? { consumedCandidateId: requireToken(object.consumedCandidateId, "consumedCandidateId") }
      : {})
  };
  if (("taskHash" in object && typeof object.taskHash !== "string") ||
      ("contextHash" in object && typeof object.contextHash !== "string") ||
      ("consumedCandidateId" in object && typeof object.consumedCandidateId !== "string") ||
      "reservation" in object) {
    throw new StateStoreError("state_corrupt", "invalid route plan metadata");
  }
  return freezeCopy(record);
}

function bindingMatches(left: BindingIdentity, right: BindingIdentity): boolean {
  return left.candidateId === right.candidateId &&
    left.bindingHash === right.bindingHash && left.requestHash === right.requestHash;
}

const DECISION_INPUT_FIELDS = new Set([
  "routeDecisionId", "modelPolicy", "requestedModel", "actualModel", "effort",
  "contextTransferMode", "executionAccessProfile", "gatewayPersistence", "sideEffect",
  "nativeFallbackControl", "maturity"
]);

function validateDecisionInput(input: BindRouteAndCreateJobInput["decision"]): void {
  if (!input || typeof input !== "object" || Object.keys(input).some(key => !DECISION_INPUT_FIELDS.has(key))) {
    throw new StateStoreError("route_binding_mismatch", "caller supplied a derived route decision field");
  }
}

function canonicalRouteDecision(
  input: BindRouteAndCreateJobInput["decision"],
  candidate: RouteCandidate,
  securityFacts: RouteDecisionSecurityFacts,
  command: RoutePlanConsumptionInput
): RouteDecision {
  validateDecisionInput(input);
  if (input.gatewayPersistence !== securityFacts.gatewayPersistence ||
      input.sideEffect !== securityFacts.sideEffect ||
      input.nativeFallbackControl !== securityFacts.nativeFallbackControl ||
      input.maturity !== securityFacts.maturity) {
    throw new StateStoreError("route_binding_mismatch", "caller contradicted trusted route security facts");
  }
  const parsed = RouteDecisionSchema.safeParse({
    contractVersion: CONTRACT_VERSION,
    routeDecisionId: input.routeDecisionId,
    provider: candidate.provider,
    operationId: candidate.operationId,
    driverId: candidate.driverId,
    modelPolicy: input.modelPolicy,
    requestedModel: input.requestedModel,
    actualModel: input.actualModel,
    effort: input.effort,
    contextTransferMode: input.contextTransferMode,
    executionAccessProfile: input.executionAccessProfile,
    gatewayPersistence: securityFacts.gatewayPersistence,
    sideEffect: securityFacts.sideEffect,
    revisions: command.expectedRevisions,
    gatewayFallback: "disabled",
    nativeFallbackControl: securityFacts.nativeFallbackControl,
    maturity: securityFacts.maturity
  });
  if (!parsed.success) throw new StateStoreError("invalid_json", "invalid canonical route decision");
  return freezeCopy(parsed.data);
}

class StateTransactionImpl implements StateTransaction {
  readonly routeTransactionId = randomUUID();
  readonly routeTransactionNow: string;
  readonly nowMs: number;
  private readonly processLocalClaims = new Map<string, RouteBindingClaim>();
  private readonly durableClaims = new Map<string, DurableRoutePlanConsumeResult & BindingIdentity>();
  private readonly createdDecisionIds = new Set<string>();
  private readonly commitHooks: Array<() => void> = [];
  private readonly rollbackHooks: Array<() => void> = [];
  private active = true;

  constructor(private readonly database: DatabaseSyncType, nowMs: number) {
    if (!Number.isInteger(nowMs) || !Number.isFinite(nowMs)) throw new StateStoreError("state_corrupt", "invalid store clock");
    this.nowMs = nowMs;
    this.routeTransactionNow = new Date(nowMs).toISOString();
  }

  bindRouteAndCreateJob(input: BindRouteAndCreateJobInput): BindRouteAndCreateJobResult {
    this.assertActive();
    validateDecisionInput(input.decision);
    const identity: BindingIdentity = {
      candidateId: requireInputToken(input.command.candidateId, "candidateId"),
      bindingHash: routeBindingHash(input.command),
      requestHash: requireInputToken(input.command.requestHash, "requestHash")
    };
    const replay = this.findBoundReplay(input.job.idempotencyKey, identity, input.routePlanStore);
    if (replay) return replay;

    const adapter = Object.freeze<RouteBindingTransaction>({
      transactionId: this.routeTransactionId,
      now: this.routeTransactionNow,
      claimProcessLocalRoutePlan: claim => this.#acceptProcessLocalClaim(claim),
      consumeDurableRoutePlan: command => this.#acceptDurableConsume(command),
      onCommit: hook => this.onCommit(hook),
      onRollback: hook => this.onRollback(hook)
    });
    const reservation = TRUSTED_DURABLE_ROUTE_PLAN_STORES.has(input.routePlanStore as object)
      ? reserveCanonicalRoutePlanForBinding(input.routePlanStore as InMemoryRoutePlanStore, input.command, adapter)
      : reserveTrustedRoutePlanForBinding(input.routePlanStore, input.command, adapter);
    const { candidate, securityFacts } = reservation;
    if (candidate.candidateId !== identity.candidateId) throw new StateStoreError("route_binding_mismatch");
    const canonicalDecision = canonicalRouteDecision(input.decision, candidate, securityFacts, input.command);
    const decisionInput: CreateRouteDecisionInput = {
      routeDecisionId: input.decision.routeDecisionId,
      routePlanId: input.command.routePlanId,
      ...identity,
      payload: canonicalDecision
    };
    this.#acceptBoundDecision(decisionInput);
    const job = this.#createBoundJob({
      ...input.job,
      ...identity,
      routeDecisionId: decisionInput.routeDecisionId,
      routePlanId: input.command.routePlanId,
      requestHash: identity.requestHash
    });
    const decision = this.getRouteDecisionRecord(decisionInput.routeDecisionId);
    if (!decision) throw new StateStoreError("state_corrupt", "new decision missing");
    return { candidate: freezeCopy(candidate), decision, job, replayed: false };
  }

  #acceptProcessLocalClaim(claim: RouteBindingClaim): void {
    this.assertActive();
    const existing = this.processLocalClaims.get(claim.routePlanId);
    if (existing) {
      if (existing.candidateId !== claim.candidateId || existing.bindingHash !== claim.bindingHash ||
          existing.requestHash !== claim.requestHash || existing.expiresAt !== claim.expiresAt) {
        throw new Error("route_stale");
      }
      return;
    }
    const expiresAtMs = canonicalEpoch(claim.expiresAt, "claim expiry");
    this.#insertConsumptionMarker("process_local", claim, expiresAtMs);
    this.processLocalClaims.set(claim.routePlanId, { ...claim });
  }

  #acceptDurableConsume(input: DurableRoutePlanConsumeInput): DurableRoutePlanConsumeResult {
    this.assertActive();
    if (input.notExpiredAt !== this.routeTransactionNow || input.bindingHash !== routeBindingHash(input)) throw new Error("route_stale");
    const repeated = this.durableClaims.get(input.routePlanId);
    if (repeated) {
      if (!bindingMatches(repeated, input)) throw new Error("route_stale");
      return freezeCopy({ record: repeated.record, candidate: repeated.candidate });
    }
    const row = this.database.prepare(`
      SELECT payload_json, expires_at, consumed_at, provenance FROM route_plans WHERE route_plan_id = ?
    `).get(input.routePlanId) as {
      payload_json: string; expires_at: string; consumed_at: string | null; provenance: string | null;
    } | undefined;
    if (!row) throw new Error("route_stale");
    if (row.provenance !== "gateway_router_v1" && row.provenance !== "legacy_verified_v1") {
      throw new Error("route_stale");
    }
    const expiresAtMs = canonicalEpoch(row.expires_at, "route plan expiry");
    if (this.nowMs >= expiresAtMs) throw new Error("route_plan_expired");
    if (row.consumed_at) throw new Error("route_plan_consumed");

    const stored = parseStoredRoutePlan(row.payload_json, input.routePlanId, row.expires_at);
    const candidate = stored.plan.candidates.find(item => item.candidateId === input.candidateId);
    if (!candidate || stored.requestHash !== input.requestHash ||
        stored.plan.revisions.catalog !== input.expectedRevisions.catalog ||
        stored.plan.revisions.router !== input.expectedRevisions.router ||
        stored.plan.revisions.policy !== input.expectedRevisions.policy ||
        stored.candidateFactsHashes[input.candidateId] !== input.currentCandidateFactsHash) {
      throw new Error("route_stale");
    }
    const updated = changes(this.database.prepare(`
      UPDATE route_plans SET consumed_at = ?, consumed_candidate_id = ?, consumed_binding_hash = ?
      WHERE route_plan_id = ? AND consumed_at IS NULL AND expires_at = ?
    `), this.routeTransactionNow, input.candidateId, input.bindingHash, input.routePlanId, row.expires_at);
    if (updated !== 1) throw new Error("route_plan_consumed");
    this.#insertConsumptionMarker("durable", {
      routePlanId: input.routePlanId,
      candidateId: input.candidateId,
      bindingHash: input.bindingHash,
      requestHash: input.requestHash,
      expiresAt: row.expires_at
    }, expiresAtMs);
    const record = freezeCopy({ ...stored, consumedCandidateId: input.candidateId });
    const result = freezeCopy({ record, candidate });
    this.durableClaims.set(input.routePlanId, { ...result, ...input });
    return result;
  }

  #acceptBoundDecision(input: CreateRouteDecisionInput): void {
    this.assertActive();
    for (const [field, value] of Object.entries({
      routeDecisionId: input.routeDecisionId, routePlanId: input.routePlanId,
      candidateId: input.candidateId, bindingHash: input.bindingHash, requestHash: input.requestHash
    })) requireInputToken(value, field);
    this.database.prepare(`
      INSERT INTO route_decisions(
        route_decision_id, route_plan_id, payload_json, created_at, candidate_id, binding_hash, request_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.routeDecisionId, input.routePlanId, encodeJsonObject(input.payload, "route decision payload"), this.routeTransactionNow,
      input.candidateId, input.bindingHash, input.requestHash
    );
    this.createdDecisionIds.add(input.routeDecisionId);
  }

  createIdempotentJob(input: CreateJobInput): CreateJobResult {
    this.assertActive();
    if (["routeDecisionId", "routePlanId", "candidateId", "bindingHash", "idempotencyRetainUntilMs"]
      .some(field => Object.hasOwn(input as object, field))) {
      throw new StateStoreError("route_binding_incomplete");
    }
    return this.#insertJob(input);
  }

  markSensitivePurgePending(jobId: string): void {
    this.assertActive();
    requireInputToken(jobId, "jobId");
    const eligible = this.database.prepare(`
      SELECT EXISTS(
        SELECT 1 FROM jobs j JOIN job_payloads p ON p.job_id = j.job_id
        WHERE j.job_id = ? AND j.state IN ('succeeded', 'failed', 'cancelled', 'incompatible')
          AND p.sensitivity IN ('sensitive', 'restricted')
      ) AS eligible
    `).get(jobId) as { eligible: number };
    if (!eligible.eligible) throw new StateStoreError("purge_invalid", "job is not eligible for sensitive purge");
    this.database.prepare(`
      INSERT INTO purge_audit(job_id, state, details_json, updated_at)
      VALUES (?, 'pending', '{"phase":"purging"}', ?)
      ON CONFLICT(job_id) DO UPDATE SET state = 'pending', details_json = excluded.details_json,
        updated_at = excluded.updated_at
    `).run(jobId, this.routeTransactionNow);
    this.database.prepare("UPDATE artifacts SET purge_state = 'pending' WHERE job_id = ?").run(jobId);
  }

  #createBoundJob(input: BoundCreateJobInput): CreateJobResult {
    const marker = this.database.prepare(
      "SELECT retain_until_ms FROM route_plan_consumptions WHERE route_plan_id = ?"
    ).get(input.routePlanId) as { retain_until_ms: number } | undefined;
    if (!marker || !Number.isSafeInteger(marker.retain_until_ms)) {
      throw new StateStoreError("route_binding_incomplete");
    }
    const { routePlanId: _routePlanId, ...job } = input;
    return this.#insertJob({ ...job, idempotencyRetainUntilMs: marker.retain_until_ms });
  }

  #insertJob(input: InternalCreateJobInput): CreateJobResult {
    requireInputToken(input.requestHash, "requestHash");
    const bound = Boolean(input.routeDecisionId || input.candidateId || input.bindingHash);
    if (bound && (!input.routeDecisionId || !input.candidateId || !input.bindingHash || !input.idempotencyKey)) {
      throw new StateStoreError("route_binding_incomplete");
    }
    if (input.idempotencyKey) {
      const existing = this.findIdempotencyRow(input.idempotencyKey);
      if (existing) {
        const expected: BindingIdentity = {
          candidateId: input.candidateId ?? "",
          bindingHash: input.bindingHash ?? "",
          requestHash: input.requestHash
        };
        if (existing.request_hash !== input.requestHash ||
            (bound && (existing.candidate_id !== expected.candidateId || existing.binding_hash !== expected.bindingHash ||
              existing.route_decision_id !== input.routeDecisionId)) ||
            (!bound && existing.route_decision_id !== null)) {
          throw new StateStoreError("idempotency_conflict");
        }
        const job = this.getJobRecord(existing.job_id);
        if (!job) throw new StateStoreError("state_corrupt", "idempotency job missing");
        return { ...job, created: false };
      }
    }

    const jobId = input.jobId ?? randomUUID();
    requireInputToken(jobId, "jobId");
    const state = input.state ?? "queued";
    if (!JOB_STATES.has(state)) throw new StateStoreError("invalid_json", "invalid job state");
    this.database.prepare(`
      INSERT INTO jobs(
        job_id, state, operation_spec_json, request_hash, route_decision_id,
        candidate_id, binding_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      jobId, state, encodeJsonObject(input.operationSpec, "operation spec"), input.requestHash, input.routeDecisionId ?? null,
      input.candidateId ?? null, input.bindingHash ?? null, this.routeTransactionNow, this.routeTransactionNow
    );
    if (input.payload !== undefined) {
      this.database.prepare(`
        INSERT INTO job_payloads(payload_id, job_id, payload_json, sensitivity, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(randomUUID(), jobId, encodeJson(input.payload), input.sensitivity ?? "internal", this.routeTransactionNow);
    }
    if (input.idempotencyKey) {
      requireInputToken(input.idempotencyKey, "idempotencyKey");
      const retainUntilMs = input.idempotencyRetainUntilMs ?? this.nowMs + IDEMPOTENCY_RETENTION_MS;
      if (!Number.isSafeInteger(retainUntilMs) || retainUntilMs < this.nowMs + IDEMPOTENCY_RETENTION_MS) {
        throw new StateStoreError("state_corrupt", "invalid idempotency retention");
      }
      this.database.prepare(`
        INSERT INTO idempotency_keys(
          key, request_hash, job_id, route_decision_id, candidate_id, binding_hash,
          created_at_ms, retain_until_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.idempotencyKey, input.requestHash, jobId, input.routeDecisionId ?? null,
        input.candidateId ?? null, input.bindingHash ?? null,
        this.nowMs, retainUntilMs
      );
    }
    return {
      jobId, state, requestHash: input.requestHash,
      ...(input.candidateId ? { candidateId: input.candidateId } : {}),
      ...(input.bindingHash ? { bindingHash: input.bindingHash } : {}),
      ...(input.routeDecisionId ? { routeDecisionId: input.routeDecisionId } : {}),
      createdAt: this.routeTransactionNow, updatedAt: this.routeTransactionNow, created: true
    };
  }

  acquireLease(name: string, owner: string, ttlMs: number): Lease | undefined {
    this.assertActive();
    requireInputToken(name, "lease name");
    requireInputToken(owner, "lease owner");
    const expiresAtMs = this.leaseExpiry(ttlMs);
    const row = this.database.prepare("SELECT owner, fence, expires_at_ms FROM leases WHERE name = ?").get(name) as
      | { owner: string; fence: number; expires_at_ms: number | null }
      | undefined;
    if (!row) {
      this.database.prepare(`
        INSERT INTO leases(name, owner, fence, expires_at, updated_at, expires_at_ms, updated_at_ms)
        VALUES (?, ?, 1, ?, ?, ?, ?)
      `).run(name, owner, new Date(expiresAtMs).toISOString(), this.routeTransactionNow, expiresAtMs, this.nowMs);
      return { name, owner, fence: 1, expiresAtMs };
    }
    if (!Number.isInteger(row.expires_at_ms)) throw new StateStoreError("state_corrupt", "invalid lease expiry");
    const previousExpiryMs = row.expires_at_ms as number;
    requireToken(row.owner, "lease owner");
    if (!Number.isInteger(row.fence) || row.fence < 1) throw new StateStoreError("state_corrupt", "invalid lease fence");
    if (previousExpiryMs > this.nowMs) return undefined;
    const fence = Number(row.fence) + 1;
    if (!Number.isSafeInteger(fence)) throw new StateStoreError("state_corrupt", "lease fence overflow");
    const updated = changes(this.database.prepare(`
      UPDATE leases
      SET owner = ?, fence = ?, expires_at = ?, updated_at = ?, expires_at_ms = ?, updated_at_ms = ?
      WHERE name = ? AND owner = ? AND fence = ? AND expires_at_ms = ? AND expires_at_ms <= ?
    `), owner, fence, new Date(expiresAtMs).toISOString(), this.routeTransactionNow, expiresAtMs, this.nowMs,
      name, row.owner, row.fence, previousExpiryMs, this.nowMs);
    return updated === 1 ? { name, owner, fence, expiresAtMs } : undefined;
  }

  renewLease(lease: Lease, ttlMs: number): Lease | undefined {
    this.assertActive();
    const expiresAtMs = this.leaseExpiry(ttlMs);
    const updated = changes(this.database.prepare(`
      UPDATE leases SET expires_at = ?, updated_at = ?, expires_at_ms = ?, updated_at_ms = ?
      WHERE name = ? AND owner = ? AND fence = ? AND expires_at_ms = ? AND expires_at_ms > ?
    `), new Date(expiresAtMs).toISOString(), this.routeTransactionNow, expiresAtMs, this.nowMs,
      lease.name, lease.owner, lease.fence, lease.expiresAtMs, this.nowMs);
    return updated === 1 ? { ...lease, expiresAtMs } : undefined;
  }

  releaseLease(lease: Lease): boolean {
    this.assertActive();
    return changes(this.database.prepare(`
      DELETE FROM leases WHERE name = ? AND owner = ? AND fence = ? AND expires_at_ms = ? AND expires_at_ms > ?
    `), lease.name, lease.owner, lease.fence, lease.expiresAtMs, this.nowMs) === 1;
  }

  assertLease(lease: Lease): void {
    this.assertActive();
    const row = this.database.prepare(`
      SELECT 1 FROM leases WHERE name = ? AND owner = ? AND fence = ? AND expires_at_ms = ? AND expires_at_ms > ?
    `).get(lease.name, lease.owner, lease.fence, lease.expiresAtMs, this.nowMs);
    if (!row) throw new StateStoreError("stale_lease");
  }

  onCommit(hook: () => void): void {
    this.assertActive();
    this.commitHooks.push(hook);
  }

  onRollback(hook: () => void): void {
    this.assertActive();
    this.rollbackHooks.push(hook);
  }

  validateCommit(): void {
    this.assertActive();
    const claimIds = new Set([...this.processLocalClaims.keys(), ...this.durableClaims.keys()]);
    for (const routePlanId of claimIds) this.validatePersistedBinding(routePlanId, true);
    for (const decisionId of this.createdDecisionIds) {
      const decision = this.database.prepare(
        "SELECT route_plan_id FROM route_decisions WHERE route_decision_id = ?"
      ).get(decisionId) as { route_plan_id: string } | undefined;
      if (!decision || !claimIds.has(decision.route_plan_id)) throw new StateStoreError("route_binding_incomplete");
      this.validatePersistedBinding(decision.route_plan_id);
    }
  }

  finish(): void { this.active = false; }

  runCommitHooks(): void {
    for (const hook of this.commitHooks) hook();
  }

  runRollbackHooks(): void {
    for (const hook of this.rollbackHooks) hook();
  }

  #insertConsumptionMarker(type: "durable" | "process_local", claim: RouteBindingClaim, expiresAtMs: number): void {
    try {
      this.database.prepare(`
        INSERT INTO route_plan_consumptions(
          route_plan_id, candidate_id, binding_hash, consumed_at, claim_type, request_hash,
          consumed_at_ms, expires_at_ms, retain_until_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        claim.routePlanId, claim.candidateId, claim.bindingHash, this.routeTransactionNow, type, claim.requestHash,
        this.nowMs, expiresAtMs, Math.max(expiresAtMs, this.nowMs + IDEMPOTENCY_RETENTION_MS)
      );
    } catch (error) {
      if (/UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error))) {
        throw new Error("route_plan_consumed");
      }
      throw error;
    }
  }

  private findBoundReplay(
    key: string,
    identity: BindingIdentity,
    routePlanStore: RoutePlanBindingStore
  ): BindRouteAndCreateJobResult | undefined {
    requireInputToken(key, "idempotencyKey");
    const row = this.findIdempotencyRow(key);
    if (!row) return undefined;
    if (row.request_hash !== identity.requestHash || row.candidate_id !== identity.candidateId ||
        row.binding_hash !== identity.bindingHash || !row.route_decision_id) {
      throw new StateStoreError("idempotency_conflict");
    }
    const decision = this.getRouteDecisionRecord(row.route_decision_id);
    const job = this.getJobRecord(row.job_id);
    if (!decision || !job || !job.candidateId || !job.bindingHash || job.routeDecisionId !== decision.routeDecisionId ||
        !bindingMatches(decision, identity) || !bindingMatches({
          candidateId: job.candidateId, bindingHash: job.bindingHash, requestHash: job.requestHash
        }, identity)) {
      throw new StateStoreError("state_corrupt", "idempotency pair mismatch");
    }
    const marker = this.database.prepare(`
      SELECT c.candidate_id, c.binding_hash, c.request_hash, c.claim_type, rp.provenance
      FROM route_plan_consumptions c
      LEFT JOIN route_plans rp ON rp.route_plan_id = c.route_plan_id
      WHERE c.route_plan_id = ?
    `).get(decision.routePlanId) as {
      candidate_id: string; binding_hash: string; request_hash: string;
      claim_type: string; provenance: string | null;
    } | undefined;
    if (!marker || !bindingMatches({
      candidateId: marker.candidate_id,
      bindingHash: marker.binding_hash,
      requestHash: marker.request_hash
    }, identity)) throw new StateStoreError("state_corrupt", "replay marker mismatch");
    if (marker.claim_type === "durable") {
      if (marker.provenance !== "gateway_router_v1" && marker.provenance !== "legacy_verified_v1") {
        throw new StateStoreError("state_corrupt", "replay plan provenance missing");
      }
    } else if (marker.claim_type === "process_local") {
      if (!hasAuthoritativeRoutePlan(routePlanStore, decision.routePlanId)) {
        throw new StateStoreError("state_corrupt", "process-local replay provenance missing");
      }
    } else {
      throw new StateStoreError("state_corrupt", "invalid replay claim type");
    }
    return { decision, job: { ...job, created: false }, replayed: true };
  }

  private findIdempotencyRow(key: string): {
    request_hash: string; job_id: string; route_decision_id: string | null;
    candidate_id: string | null; binding_hash: string | null;
  } | undefined {
    const row = this.database.prepare(`
      SELECT request_hash, job_id, route_decision_id, candidate_id, binding_hash
      FROM idempotency_keys WHERE key = ?
    `).get(key) as {
      request_hash: string; job_id: string; route_decision_id: string | null;
      candidate_id: string | null; binding_hash: string | null;
    } | undefined;
    if (!row) return undefined;
    requireToken(row.request_hash, "idempotency requestHash");
    requireToken(row.job_id, "idempotency jobId");
    if (row.route_decision_id !== null) requireToken(row.route_decision_id, "idempotency routeDecisionId");
    if (row.candidate_id !== null) requireToken(row.candidate_id, "idempotency candidateId");
    if (row.binding_hash !== null) requireToken(row.binding_hash, "idempotency bindingHash");
    const nullCount = [row.route_decision_id, row.candidate_id, row.binding_hash].filter(value => value === null).length;
    if (nullCount !== 0 && nullCount !== 3) throw new StateStoreError("state_corrupt", "partial idempotency binding");
    return row;
  }

  private getRouteDecisionRecord(routeDecisionId: string): RouteDecisionRecord | undefined {
    const row = this.database.prepare(`
      SELECT route_decision_id, route_plan_id, candidate_id, binding_hash, request_hash, payload_json, created_at
      FROM route_decisions WHERE route_decision_id = ?
    `).get(routeDecisionId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const payload = decodeJsonObject(row.payload_json, "route decision payload");
    const decision = RouteDecisionSchema.safeParse(payload);
    if (!decision.success || decision.data.routeDecisionId !== row.route_decision_id) {
      throw new StateStoreError("state_corrupt", "invalid persisted route decision");
    }
    return freezeCopy({
      routeDecisionId: requireToken(row.route_decision_id, "routeDecisionId"),
      routePlanId: requireToken(row.route_plan_id, "routePlanId"),
      candidateId: requireToken(row.candidate_id, "candidateId"),
      bindingHash: requireToken(row.binding_hash, "bindingHash"),
      requestHash: requireToken(row.request_hash, "requestHash"),
      payload: decision.data,
      createdAt: new Date(canonicalEpoch(requireToken(row.created_at, "decision createdAt"), "decision createdAt")).toISOString()
    });
  }

  private getJobRecord(jobId: string): JobRecord | undefined {
    const row = this.database.prepare(`
      SELECT job_id, state, request_hash, route_decision_id, candidate_id, binding_hash, created_at, updated_at,
             operation_spec_json
      FROM jobs WHERE job_id = ?
    `).get(jobId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    decodeJsonObject(row.operation_spec_json, "operation spec");
    const routeDecisionId = row.route_decision_id === null ? undefined : requireToken(row.route_decision_id, "routeDecisionId");
    const candidateId = row.candidate_id === null ? undefined : requireToken(row.candidate_id, "candidateId");
    const bindingHash = row.binding_hash === null ? undefined : requireToken(row.binding_hash, "bindingHash");
    const state = requireToken(row.state, "job state");
    if (!JOB_STATES.has(state)) throw new StateStoreError("state_corrupt", "unknown job state");
    return freezeCopy({
      jobId: requireToken(row.job_id, "jobId"),
      state,
      requestHash: requireToken(row.request_hash, "requestHash"),
      ...(candidateId ? { candidateId } : {}),
      ...(bindingHash ? { bindingHash } : {}),
      ...(routeDecisionId ? { routeDecisionId } : {}),
      createdAt: new Date(canonicalEpoch(requireToken(row.created_at, "job createdAt"), "job createdAt")).toISOString(),
      updatedAt: new Date(canonicalEpoch(requireToken(row.updated_at, "job updatedAt"), "job updatedAt")).toISOString()
    });
  }

  private validatePersistedBinding(routePlanId: string, requireNewDecision = false): void {
    const row = this.database.prepare(`
      SELECT c.candidate_id AS claim_candidate, c.binding_hash AS claim_binding, c.request_hash AS claim_request,
             c.claim_type, c.consumed_at_ms, c.expires_at_ms, c.retain_until_ms,
             d.candidate_id AS decision_candidate, d.binding_hash AS decision_binding, d.request_hash AS decision_request,
             j.candidate_id AS job_candidate, j.binding_hash AS job_binding, j.request_hash AS job_request,
             i.candidate_id AS idem_candidate, i.binding_hash AS idem_binding, i.request_hash AS idem_request,
             d.route_decision_id, j.job_id, i.job_id AS idem_job, i.route_decision_id AS idem_decision
      FROM route_plan_consumptions c
      JOIN route_decisions d ON d.route_plan_id = c.route_plan_id
      JOIN jobs j ON j.route_decision_id = d.route_decision_id
      JOIN idempotency_keys i ON i.job_id = j.job_id
      WHERE c.route_plan_id = ?
    `).get(routePlanId) as Record<string, unknown> | undefined;
    if (!row) throw new StateStoreError("route_binding_incomplete");
    if (requireNewDecision && (typeof row.route_decision_id !== "string" || !this.createdDecisionIds.has(row.route_decision_id))) {
      throw new StateStoreError("route_binding_incomplete");
    }
    const values = [
      row.claim_candidate, row.decision_candidate, row.job_candidate, row.idem_candidate,
      row.claim_binding, row.decision_binding, row.job_binding, row.idem_binding,
      row.claim_request, row.decision_request, row.job_request, row.idem_request
    ];
    if ((row.claim_type !== "durable" && row.claim_type !== "process_local") ||
        typeof row.consumed_at_ms !== "number" || !Number.isInteger(row.consumed_at_ms) ||
        typeof row.expires_at_ms !== "number" || !Number.isInteger(row.expires_at_ms) ||
        typeof row.retain_until_ms !== "number" || !Number.isInteger(row.retain_until_ms) ||
        row.expires_at_ms < row.consumed_at_ms || row.retain_until_ms < row.expires_at_ms ||
        row.retain_until_ms < row.consumed_at_ms + IDEMPOTENCY_RETENTION_MS) {
      throw new StateStoreError("state_corrupt", "malformed consumption marker");
    }
    if (values.some(value => typeof value !== "string")) throw new StateStoreError("state_corrupt", "malformed binding identity");
    if (new Set(values.slice(0, 4)).size !== 1 || new Set(values.slice(4, 8)).size !== 1 ||
        new Set(values.slice(8, 12)).size !== 1 || row.job_id !== row.idem_job ||
        row.route_decision_id !== row.idem_decision) {
      throw new StateStoreError("route_binding_mismatch");
    }
  }

  private leaseExpiry(ttlMs: number): number {
    const expiresAtMs = this.nowMs + ttlMs;
    if (!Number.isInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(expiresAtMs) ||
        expiresAtMs > 8_640_000_000_000_000) {
      throw new StateStoreError("invalid_lease_ttl");
    }
    return expiresAtMs;
  }

  private assertActive(): void {
    if (!this.active) throw new StateStoreError("transaction_closed");
  }
}

function publicTransactionFacade(transaction: StateTransactionImpl): StateTransaction {
  return Object.freeze(Object.assign(Object.create(null) as StateTransaction, {
    bindRouteAndCreateJob: (input: BindRouteAndCreateJobInput) => transaction.bindRouteAndCreateJob(input),
    createIdempotentJob: (input: CreateJobInput) => transaction.createIdempotentJob(input),
    markSensitivePurgePending: (jobId: string) => transaction.markSensitivePurgePending(jobId),
    acquireLease: (name: string, owner: string, ttlMs: number) => transaction.acquireLease(name, owner, ttlMs),
    renewLease: (lease: Lease, ttlMs: number) => transaction.renewLease(lease, ttlMs),
    releaseLease: (lease: Lease) => transaction.releaseLease(lease),
    assertLease: (lease: Lease) => transaction.assertLease(lease),
    onCommit: (hook: () => void) => transaction.onCommit(hook),
    onRollback: (hook: () => void) => transaction.onRollback(hook)
  }));
}

export class StateStore implements DurableRoutePlanRepository {
  readonly storageKind = "durable" as const;
  readonly leases: LeaseRepository;
  private readonly purgeRootDescriptors: ReadonlyMap<string, number>;
  private inTransaction = false;
  private closed = false;

  private constructor(
    private readonly database: DatabaseSyncType,
    private readonly clock: () => Date,
    readonly databasePath: string,
    private readonly purgeKey: Buffer,
    private readonly purgeKeyId: string,
    private readonly purgeRoots: readonly GatewayOwnedRoot[]
  ) {
    this.leases = new LeaseRepository(this);
    this.purgeRootDescriptors = pinPurgeRoots(purgeRoots);
  }

  static open(options: StateStoreOpenOptions): StateStore {
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs <= 0 || busyTimeoutMs > 60_000) {
      throw new RangeError("busyTimeoutMs must be an integer between 1 and 60000");
    }
    const databasePath = resolve(options.path);
    const parent = dirname(databasePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    const database = new DatabaseSync(databasePath);
    let purgeKey: Buffer | undefined;
    try {
      const clock = options.clock ?? (() => new Date());
      const now = clock();
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new StateStoreError("state_corrupt", "invalid store clock");
      const backupDirectory = resolve(options.backupDirectory ?? join(parent, "backups"));
      const purgeRoots = canonicalRootSet([
        { kind: "backup", path: backupDirectory },
        ...(options.gatewayOwnedRoots ?? [])
      ], true);
      purgeKey = loadOrCreatePurgeKey(resolve(options.purgeInspectionKeyPath ?? join(parent, "purge-inspection.key")));
      const purgeKeyId = `sha256:${createHash("sha256").update(purgeKey).digest("hex")}`;
      chmodSync(databasePath, 0o600);
      database.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = ${busyTimeoutMs};
        PRAGMA secure_delete = ON;
        PRAGMA journal_mode = WAL;
      `);
      migrate(database, now.toISOString(), {
        beforeApply: currentVersion => createSanitizedBackupFromDatabase(
          database, currentVersion, backupDirectory, { now, canaries: options.backupCanaries }
        ),
        afterApply: backupPath => unlinkSync(backupPath),
        validateState: version => validateStateDatabase(database, version)
      });
      pruneBackups(backupDirectory, now);
      return new StateStore(database, clock, databasePath, purgeKey, purgeKeyId, purgeRoots);
    } catch (error) {
      purgeKey?.fill(0);
      try { database.close(); } catch { /* retain the original initialization error */ }
      throw error;
    }
  }

  pragma(name: "journal_mode" | "foreign_keys" | "busy_timeout" | "secure_delete"): string | number {
    this.assertOpen();
    if (!ALLOWED_PRAGMAS.has(name)) throw new TypeError("unsupported pragma");
    const row = this.database.prepare(`PRAGMA ${name}`).get() as Record<string, string | number>;
    return Object.values(row)[0]!;
  }

  schemaVersion(): number {
    this.assertOpen();
    return schemaVersion(this.database);
  }

  transaction<T>(callback: (transaction: StateTransaction) => T): T {
    return this.runTransaction(transaction => callback(publicTransactionFacade(transaction)));
  }

  [JOB_STATE_ACCESS]<T>(callback: (access: JobStateAccess) => T): T {
    return this.runTransaction(transaction => callback({
      database: this.database,
      transaction: publicTransactionFacade(transaction),
      nowIso: transaction.routeTransactionNow,
      nowMs: transaction.nowMs
    }));
  }

  [SESSION_EVENT_STATE_ACCESS]<T>(callback: (access: JobStateAccess) => T): T {
    return this.runTransaction(transaction => callback({
      database: this.database,
      transaction: publicTransactionFacade(transaction),
      nowIso: transaction.routeTransactionNow,
      nowMs: transaction.nowMs
    }));
  }

  [POLICY_DENIAL_STATE_ACCESS]<T>(callback: (access: JobStateAccess) => T): T {
    return this.runTransaction(transaction => callback({
      database: this.database,
      transaction: publicTransactionFacade(transaction),
      nowIso: transaction.routeTransactionNow,
      nowMs: transaction.nowMs
    }));
  }

  [STATE_READ_ACCESS]<T>(callback: (access: StateReadAccess) => T): T {
    this.assertOpen();
    const nowMs = this.trustedNowMs();
    return callback({
      database: this.database,
      nowIso: new Date(nowMs).toISOString(),
      nowMs
    });
  }

  createRoutePlanStore(options: { clock?: () => Date; idFactory?: () => string } = {}): InMemoryRoutePlanStore {
    this.assertOpen();
    return this.#newDurableRoutePlanStore(options, false);
  }

  createRoutePlanAuthority(options: StateRoutePlanAuthorityOptions): StateRoutePlanAuthority {
    this.assertOpen();
    const routePlanStore = this.#newDurableRoutePlanStore({
      clock: options.clock,
      idFactory: options.idFactory
    }, true);
    const authorityClock = options.clock ?? this.clock;
    const idFactory = options.idFactory ?? randomUUID;
    const routerStore = Object.freeze({
      create: (input: RoutePlanDraft) => {
        if (input.requestedPlanStorage !== "durable") throw new Error("persistence_required");
        const createdAt = authorityClock();
        if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) {
          throw new StateStoreError("state_corrupt", "invalid route authority clock");
        }
        const plan = RoutePlanSchema.parse({
          contractVersion: CONTRACT_VERSION,
          routePlanId: idFactory(),
          gatewayPersistenceMode: input.gatewayPersistenceMode,
          planStorage: "durable",
          createdAt: createdAt.toISOString(),
          expiresAt: new Date(createdAt.getTime() + ROUTE_PLAN_LIFETIME_MS).toISOString(),
          revisions: input.revisions,
          candidates: input.candidates,
          rejected: input.rejected
        });
        const record: StoredRoutePlan = {
          plan,
          requestHash: input.requestHash,
          ...(input.taskHash === undefined ? {} : { taskHash: input.taskHash }),
          ...(input.contextHash === undefined ? {} : { contextHash: input.contextHash }),
          candidateFactsHashes: { ...input.candidateFactsHashes },
          candidateSecurityFacts: structuredClone(input.candidateSecurityFacts)
        };
        this.#persistRoutePlan(record, "gateway_router_v1");
        return freezeCopy(plan);
      }
    });
    const router = frozenRouterFacade(new Router({
      routerRevision: options.routerRevision,
      providerOrder: options.providerOrder,
      costClasses: options.costClasses,
      store: routerStore
    }));
    return Object.freeze({ router, routePlanStore });
  }

  #newDurableRoutePlanStore(
    options: { clock?: () => Date; idFactory?: () => string },
    authoritative: boolean
  ): InMemoryRoutePlanStore {
    const repository = Object.freeze<DurableRoutePlanRepository>({
      storageKind: "durable",
      create: record => this.create(record),
      deleteExpired: (now, limit) => this.deleteExpired(now, limit),
      releaseExpiredReservations: (now, limit) => this.releaseExpiredReservations(now, limit),
      size: () => this.size()
    });
    const store = new InMemoryRoutePlanStore({ ...options, repository });
    if (authoritative) TRUSTED_DURABLE_ROUTE_PLAN_STORES.add(store);
    return store;
  }

  private runTransaction<T>(callback: (transaction: StateTransactionImpl) => T): T {
    this.assertOpen();
    if (this.inTransaction) throw new StateStoreError("nested_transaction");
    this.inTransaction = true;
    let transaction: StateTransactionImpl | undefined;
    let committed = false;
    let result!: T;
    try {
      this.database.exec("BEGIN IMMEDIATE");
      transaction = new StateTransactionImpl(this.database, this.trustedNowMs());
      result = callback(transaction);
      if (isPromiseLike(result)) throw new StateStoreError("async_transaction");
      transaction.validateCommit();
      this.database.exec("COMMIT");
      committed = true;
      transaction.finish();
    } catch (error) {
      if (!committed) {
        try { this.database.exec("ROLLBACK"); } catch { /* BEGIN may have failed */ }
        transaction?.finish();
        try { transaction?.runRollbackHooks(); } catch { /* preserve the pre-commit failure */ }
      }
      this.inTransaction = false;
      if (sqliteBusy(error)) throw new StateStoreError("database_busy", "database_busy", { cause: error });
      throw error;
    }

    try {
      transaction.runCommitHooks();
    } catch (error) {
      throw new StateStoreError("post_commit_failure", "post_commit_failure", { cause: error });
    } finally {
      this.inTransaction = false;
    }
    return result;
  }

  create(record: StoredRoutePlan): void {
    this.#persistRoutePlan(record, null);
  }

  #persistRoutePlan(record: StoredRoutePlan, provenance: "gateway_router_v1" | null): void {
    const payload = encodeJson(record);
    const parsed = parseStoredRoutePlan(payload, record.plan.routePlanId, record.plan.expiresAt);
    if (parsed.requestHash !== record.requestHash || !parsed.candidateSecurityFacts) {
      throw new StateStoreError("invalid_json", "route plan security facts required");
    }
    this.transaction(() => {
      try {
        this.database.prepare(
          "INSERT INTO route_plans(route_plan_id, payload_json, expires_at, provenance) VALUES (?, ?, ?, ?)"
        ).run(record.plan.routePlanId, payload, record.plan.expiresAt, provenance);
      } catch (error) {
        if (/UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error))) throw new Error("route_stale");
        throw error;
      }
    });
  }

  deleteExpired(now: string, limit: number): number {
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs) || new Date(nowMs).toISOString() !== now || !Number.isInteger(limit) || limit <= 0) return 0;
    return this.transaction(() => changes(this.database.prepare(`
      DELETE FROM route_plans WHERE route_plan_id IN (
        SELECT route_plan_id FROM route_plans WHERE expires_at <= ? LIMIT ?
      )
    `), now, limit));
  }

  releaseExpiredReservations(_now: string, _limit: number): number { return 0; }

  size(): number {
    this.assertOpen();
    return Number((this.database.prepare("SELECT COUNT(*) AS count FROM route_plans").get() as { count: number }).count);
  }

  getJob(jobId: string): JobRecord | undefined {
    this.assertOpen();
    return this.runTransaction(transaction => transaction["getJobRecord"](jobId));
  }

  getRouteDecision(routeDecisionId: string): RouteDecisionRecord | undefined {
    this.assertOpen();
    return this.runTransaction(transaction => transaction["getRouteDecisionRecord"](routeDecisionId));
  }

  configuredPurgeInspectionRoots(): readonly GatewayOwnedRoot[] {
    this.assertOpen();
    return this.purgeRoots.map(root => ({ ...root }));
  }

  assertAuthoritativePurgeInspectionRoots(roots: readonly GatewayOwnedRoot[]): readonly GatewayOwnedRoot[] {
    this.assertOpen();
    let actual: readonly GatewayOwnedRoot[];
    try {
      actual = canonicalRootSet(roots, false);
      const current = canonicalRootSet(this.purgeRoots, false);
      for (const root of current) {
        const descriptor = this.purgeRootDescriptors.get(root.path);
        const pinned = descriptor === undefined ? undefined : fstatSync(descriptor);
        const currentMetadata = lstatSync(root.path);
        if (!pinned || pinned.dev !== currentMetadata.dev || pinned.ino !== currentMetadata.ino) {
          throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots");
        }
      }
    } catch (error) {
      throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots", { cause: error });
    }
    const expectedIdentity = this.purgeRoots.map(root => `${root.kind}:${root.path}`);
    const actualIdentity = actual.map(root => `${root.kind}:${root.path}`);
    if (JSON.stringify(actualIdentity) !== JSON.stringify(expectedIdentity)) {
      throw new StateStoreError("purge_invalid", "invalid authoritative inspection roots");
    }
    return actual;
  }

  matchesSensitiveInspectionProof(bytes: Uint8Array, proof: SensitiveInspectionProofSet): boolean {
    this.assertOpen();
    const parsed = parseInspectionProof(purgeDetails("checkpoint", proof) as Record<string, JsonValue>, this.purgeKeyId);
    if (!parsed) throw new StateStoreError("purge_invalid", "missing durable purge inspection proof");
    const salt = Buffer.from(parsed.salt, "hex");
    for (const item of parsed.proofs) {
      if (item.byteLength > bytes.byteLength) continue;
      for (let offset = 0; offset <= bytes.byteLength - item.byteLength; offset += 1) {
        const candidate = bytes.subarray(offset, offset + item.byteLength);
        if (proofDigest(this.purgeKey, salt, candidate) === item.digest) return true;
      }
    }
    return false;
  }

  beginSensitivePurge(jobId: string, lease: Lease): SensitivePurgeRecord {
    requireInputToken(jobId, "jobId");
    if (lease.name !== `purge:${jobId}`) throw new StateStoreError("purge_invalid", "purge lease mismatch");
    return this.runTransaction(transaction => {
      transaction.assertLease(lease);
      const job = this.database.prepare("SELECT state FROM jobs WHERE job_id = ?").get(jobId) as
        | { state: string }
        | undefined;
      if (!job) throw new StateStoreError("purge_invalid", "purge job missing");
      const existing = this.database.prepare("SELECT state, details_json FROM purge_audit WHERE job_id = ?").get(jobId) as
        | { state: string; details_json: string }
        | undefined;
      if (!existing) {
        const payload = this.database.prepare(`
          SELECT COUNT(*) AS count,
            SUM(CASE WHEN sensitivity IN ('sensitive', 'restricted') THEN 0 ELSE 1 END) AS invalid
          FROM job_payloads WHERE job_id = ?
        `).get(jobId) as { count: number; invalid: number | null };
        if (!["succeeded", "failed", "cancelled", "incompatible"].includes(job.state) ||
            payload.count < 1 || Number(payload.invalid ?? 0) !== 0) {
          throw new StateStoreError("purge_invalid", "job is not eligible for sensitive purge");
        }
      }
      const state: SensitivePurgeState = existing?.state === "complete" ? "complete" : "pending";
      const existingDetails = existing ? decodeJsonObject(existing.details_json, "purge audit details") : undefined;
      const existingPhase = existingDetails?.phase;
      const phase: SensitivePurgeRecord["phase"] = state === "complete"
        ? "complete"
        : existingPhase === "checkpoint"
          ? "checkpoint"
          : "purging";
      let inspectionProof = existingDetails ? parseInspectionProof(existingDetails, this.purgeKeyId) : undefined;
      if (!inspectionProof && phase === "checkpoint") {
        throw new StateStoreError("purge_invalid", "checkpoint purge is missing durable inspection proof");
      }
      if (!inspectionProof && phase === "purging") {
        const inspectionValues = new Set<string>();
        const payloadRows = this.database.prepare(
          "SELECT payload_json AS value FROM job_payloads WHERE job_id = ?"
        ).all(jobId) as Array<{ value: string }>;
        for (const row of payloadRows) {
          collectJsonStrings(decodeJson(row.value, "purge payload inspection material"), inspectionValues);
        }
        const eventRows = this.database.prepare(
          "SELECT event_json AS value FROM job_events WHERE job_id = ?"
        ).all(jobId) as Array<{ value: string }>;
        for (const row of eventRows) {
          collectEventPayloadStrings(decodeJson(row.value, "purge event inspection material"), inspectionValues);
        }
        inspectionProof = createInspectionProof(inspectionValues, this.purgeKey, this.purgeKeyId);
      }
      if (state === "pending") {
        const pendingDetails = encodeJsonObject(purgeDetails(phase, inspectionProof), "purge audit details");
        this.database.prepare(`
          INSERT INTO purge_audit(job_id, state, details_json, updated_at)
          VALUES (?, 'pending', ?, ?)
          ON CONFLICT(job_id) DO UPDATE SET state = 'pending', details_json = excluded.details_json,
            updated_at = excluded.updated_at
        `).run(jobId, pendingDetails, transaction.routeTransactionNow);
        this.database.prepare("UPDATE artifacts SET purge_state = 'pending' WHERE job_id = ?").run(jobId);
      }
      const rows = this.database.prepare(
        "SELECT manifest_id FROM artifacts WHERE job_id = ? ORDER BY manifest_id"
      ).all(jobId) as Array<{ manifest_id: string }>;
      return {
        jobId,
        purgeState: state,
        phase,
        manifestIds: rows.map(row => requireToken(row.manifest_id, "manifestId")),
        inspectionProof
      };
    });
  }

  deleteSensitivePurgeData(jobId: string, lease: Lease): void {
    requireInputToken(jobId, "jobId");
    if (lease.name !== `purge:${jobId}`) throw new StateStoreError("purge_invalid", "purge lease mismatch");
    this.runTransaction(transaction => {
      transaction.assertLease(lease);
      const audit = this.database.prepare("SELECT details_json FROM purge_audit WHERE job_id = ?").get(jobId) as
        | { details_json: string }
        | undefined;
      const details = audit ? decodeJsonObject(audit.details_json, "purge audit details") : undefined;
      const proof = details ? parseInspectionProof(details, this.purgeKeyId) : undefined;
      if (!proof) throw new StateStoreError("purge_invalid", "sensitive purge proof missing before deletion");
      this.database.prepare("DELETE FROM job_payloads WHERE job_id = ?").run(jobId);
      this.database.prepare("DELETE FROM job_events WHERE job_id = ?").run(jobId);
      this.database.prepare("UPDATE artifacts SET manifest_json = '{}', purge_state = 'pending' WHERE job_id = ?")
        .run(jobId);
      this.database.prepare(`
        INSERT INTO purge_audit(job_id, state, details_json, updated_at)
        VALUES (?, 'pending', ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET state = 'pending', details_json = excluded.details_json,
          updated_at = excluded.updated_at
      `).run(jobId, encodeJsonObject(purgeDetails("checkpoint", proof), "purge audit details"), transaction.routeTransactionNow);
    });
  }

  setSensitivePurgeState(jobId: string, state: SensitivePurgeState, lease: Lease): void {
    requireInputToken(jobId, "jobId");
    if ((state !== "pending" && state !== "residual") || lease.name !== `purge:${jobId}`) {
      throw new StateStoreError("purge_invalid");
    }
    this.runTransaction(transaction => {
      transaction.assertLease(lease);
      const current = this.database.prepare("SELECT details_json FROM purge_audit WHERE job_id = ?").get(jobId) as
        | { details_json: string }
        | undefined;
      const details = current ? decodeJsonObject(current.details_json, "purge audit details") : undefined;
      const proof = details ? parseInspectionProof(details, this.purgeKeyId) : undefined;
      if (!proof) throw new StateStoreError("purge_invalid", "sensitive purge proof missing");
      const changed = changes(this.database.prepare(`
        UPDATE purge_audit SET state = ?, details_json = ?, updated_at = ? WHERE job_id = ?
      `), state, encodeJsonObject(purgeDetails(
        details?.phase === "checkpoint" ? "checkpoint" : "purging",
        proof
      ), "purge audit details"), transaction.routeTransactionNow, jobId);
      if (changed !== 1) throw new StateStoreError("purge_invalid", "purge audit missing");
      this.database.prepare("UPDATE artifacts SET purge_state = ? WHERE job_id = ?").run(state, jobId);
    });
  }

  completeSensitivePurge(jobId: string, lease: Lease): void {
    requireInputToken(jobId, "jobId");
    if (lease.name !== `purge:${jobId}`) throw new StateStoreError("purge_invalid", "purge lease mismatch");
    this.runTransaction(transaction => {
      transaction.assertLease(lease);
      const unsafe = this.database.prepare(`
        SELECT
          EXISTS(SELECT 1 FROM job_payloads WHERE job_id = ?) AS has_payload,
          EXISTS(SELECT 1 FROM job_events WHERE job_id = ?) AS has_events,
          EXISTS(
            SELECT 1 FROM artifacts
            WHERE job_id = ? AND (manifest_json <> '{}' OR purge_state <> 'pending')
          ) AS has_artifacts,
          EXISTS(
            SELECT 1 FROM purge_audit WHERE job_id = ? AND state <> 'pending'
          ) AS invalid_audit
      `).get(jobId, jobId, jobId, jobId) as {
        has_payload: number; has_events: number; has_artifacts: number; invalid_audit: number;
      };
      if (unsafe.has_payload || unsafe.has_events || unsafe.has_artifacts || unsafe.invalid_audit) {
        throw new StateStoreError("purge_invalid", "sensitive purge completion preconditions not met");
      }
      const changed = changes(this.database.prepare(`
        UPDATE purge_audit SET state = 'complete', details_json = '{"phase":"complete"}', updated_at = ?
        WHERE job_id = ?
      `), transaction.routeTransactionNow, jobId);
      if (changed !== 1) throw new StateStoreError("purge_invalid", "purge audit missing");
      this.database.prepare("UPDATE artifacts SET purge_state = 'complete' WHERE job_id = ?").run(jobId);
      if (!transaction.releaseLease(lease)) throw new StateStoreError("stale_lease");
    });
  }

  getSensitivePurgeState(jobId: string): SensitivePurgeState | undefined {
    requireInputToken(jobId, "jobId");
    this.assertOpen();
    const row = this.database.prepare("SELECT state FROM purge_audit WHERE job_id = ?").get(jobId) as
      | { state: string }
      | undefined;
    if (!row) return undefined;
    if (row.state !== "pending" && row.state !== "complete" && row.state !== "residual") {
      throw new StateStoreError("state_corrupt", "invalid purge state");
    }
    return row.state;
  }

  checkpointTruncate(): WalCheckpointResult {
    this.assertOpen();
    if (this.inTransaction) throw new StateStoreError("nested_transaction");
    const previousBusyTimeout = this.pragma("busy_timeout");
    let row: { busy: number; log: number; checkpointed: number };
    try {
      this.database.exec("PRAGMA busy_timeout = 1");
      row = this.database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as typeof row;
    } finally {
      this.database.exec(`PRAGMA busy_timeout = ${previousBusyTimeout}`);
    }
    for (const value of [row.busy, row.log, row.checkpointed]) {
      if (!Number.isInteger(value) || value < 0) throw new StateStoreError("state_corrupt", "invalid checkpoint result");
    }
    return { busy: row.busy, logFrames: row.log, checkpointedFrames: row.checkpointed };
  }

  createSanitizedBackup(directory: string, options: BackupOptions = {}): string {
    this.assertOpen();
    return this.transaction(transaction => {
      const path = createSanitizedBackupFromDatabase(this.database, schemaVersion(this.database), directory, options);
      transaction.onRollback(() => {
        try { unlinkSync(path); } catch { /* rejected backup cleanup is best effort */ }
      });
      return path;
    });
  }

  pruneRouteConsumptionMarkers(limit = 100): number {
    if (!Number.isInteger(limit) || limit <= 0 || limit > 10_000) throw new RangeError("invalid marker prune limit");
    return this.runTransaction(transaction => {
      const graphs = this.database.prepare(`
        SELECT c.route_plan_id, d.route_decision_id, j.job_id
        FROM route_plan_consumptions c
        JOIN route_decisions d ON d.route_plan_id = c.route_plan_id
        JOIN jobs j ON j.route_decision_id = d.route_decision_id
        WHERE c.retain_until_ms <= ?
          AND j.state IN ('succeeded', 'failed', 'cancelled', 'incompatible')
          AND j.state <> 'orphan_process_unknown'
          AND j.lease_owner IS NULL
          AND j.lease_expires_at IS NULL
          AND j.spawn_intent_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM resource_locks l WHERE l.job_id = j.job_id)
          AND NOT EXISTS (
            SELECT 1 FROM artifacts a
            WHERE a.job_id = j.job_id
              AND (a.purge_state IS NULL OR a.purge_state NOT IN ('complete', 'not_required'))
          )
          AND NOT EXISTS (
            SELECT 1 FROM artifacts a
            WHERE a.job_id = j.job_id AND a.purge_state = 'complete'
              AND NOT EXISTS (
                SELECT 1 FROM purge_audit p WHERE p.job_id = j.job_id AND p.state = 'complete'
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM purge_audit p
            WHERE p.job_id = j.job_id
              AND (p.state IS NULL OR p.state NOT IN ('complete', 'not_required'))
          )
        ORDER BY c.retain_until_ms, c.route_plan_id
        LIMIT ?
      `).all(transaction.nowMs, limit) as Array<{
        route_plan_id: string; route_decision_id: string; job_id: string;
      }>;
      for (const graph of graphs) {
        this.database.prepare("DELETE FROM job_events WHERE job_id = ?").run(graph.job_id);
        this.database.prepare("DELETE FROM resource_locks WHERE job_id = ?").run(graph.job_id);
        this.database.prepare("DELETE FROM job_payloads WHERE job_id = ?").run(graph.job_id);
        this.database.prepare("DELETE FROM artifacts WHERE job_id = ?").run(graph.job_id);
        this.database.prepare("DELETE FROM purge_audit WHERE job_id = ?").run(graph.job_id);
        this.database.prepare("DELETE FROM idempotency_keys WHERE job_id = ?").run(graph.job_id);
        this.database.prepare("DELETE FROM jobs WHERE job_id = ?").run(graph.job_id);
        this.database.prepare("DELETE FROM route_decisions WHERE route_decision_id = ?").run(graph.route_decision_id);
        this.database.prepare("DELETE FROM route_plan_consumptions WHERE route_plan_id = ?").run(graph.route_plan_id);
        this.database.prepare("DELETE FROM route_plans WHERE route_plan_id = ?").run(graph.route_plan_id);
      }
      changes(this.database.prepare(`
        DELETE FROM idempotency_keys WHERE rowid IN (
          SELECT rowid FROM idempotency_keys
          WHERE route_decision_id IS NULL AND retain_until_ms <= ?
          ORDER BY retain_until_ms, key LIMIT ?
        )
      `), transaction.nowMs, limit);
      return graphs.length;
    });
  }

  close(): void {
    if (this.closed) return;
    if (this.inTransaction) throw new StateStoreError("nested_transaction", "cannot close during transaction");
    let closeError: unknown;
    try {
      this.database.close();
    } catch (error) {
      closeError = error;
    }
    for (const descriptor of this.purgeRootDescriptors.values()) {
      try {
        closeSync(descriptor);
      } catch (error) {
        closeError ??= error;
      }
    }
    this.purgeKey.fill(0);
    this.closed = true;
    if (closeError) throw closeError;
  }

  private trustedNowMs(): number {
    const now = this.clock();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()) || !Number.isInteger(now.getTime())) {
      throw new StateStoreError("state_corrupt", "invalid store clock");
    }
    return now.getTime();
  }

  private assertOpen(): void {
    if (this.closed) throw new StateStoreError("store_closed");
  }
}

export { MigrationError };
