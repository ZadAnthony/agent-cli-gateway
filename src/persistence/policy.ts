import { createHash } from "node:crypto";

import { isSensitiveExecutionGated } from "../policy/evaluate.js";
import type { NormalizedExecutionPolicy } from "../policy/types.js";
import type { ProviderId, ProviderWarning } from "../types.js";

export type PersistencePolicyErrorCode =
  | "capability_gated"
  | "invalid_evidence"
  | "no_retention_unavailable"
  | "persistence_required"
  | "retention_acknowledgement_required"
  | "storage_acknowledgement_required"
  | "suppression_unavailable";

export class PersistencePolicyError extends Error {
  constructor(readonly code: PersistencePolicyErrorCode, message: string = code) {
    super(message);
    this.name = "PersistencePolicyError";
  }
}

export function assertSensitiveExecutionAllowed(policy: NormalizedExecutionPolicy): void {
  if (isSensitiveExecutionGated(policy)) {
    throw new PersistencePolicyError("capability_gated");
  }
}

export interface PersistenceEvidence {
  provider: ProviderId;
  driverId: string;
  operationId: string;
  commandSurface: string;
  driverRevision: string;
  fingerprint: string;
  observedAt: string;
  localSuppression?: { kind: "argv"; flag: string };
  serviceRetention?: {
    contractualNoRetention: boolean;
    accountMode: string;
    accountIdentity: string;
  };
}

export interface AuthenticatedAccountIdentity {
  mode: string;
  identity: string;
}

export interface PersistenceResolutionInput {
  provider: ProviderId;
  driverId: string;
  operationId: string;
  commandSurface: string;
  driverRevision: string;
  fingerprint: string;
  policy: NormalizedExecutionPolicy;
  authenticatedAccount: AuthenticatedAccountIdentity | null;
  evidence?: PersistenceEvidence;
}

export interface ResolvedPersistencePolicy {
  gatewayPersistence: "ephemeral" | "durable";
  providerLocalPersistence: "suppressed" | "native" | "unknown";
  providerServiceRetention: "contractual_no_retention" | "provider_managed" | "unknown";
  additionalArgv: readonly string[];
  evidence: {
    local?: {
      fingerprint: string;
      driverRevision: string;
      operationId: string;
      commandSurface: string;
      observedAt: string;
      flag: string;
    };
    service?: {
      fingerprint: string;
      driverRevision: string;
      operationId: string;
      commandSurface: string;
      observedAt: string;
      accountMode: string;
      accountIdentityHash: string;
    };
  };
  warnings: readonly ProviderWarning[];
}

const APPROVED_SUPPRESSION_FLAGS = new Map<string, string>([
  ["claude:claude.headless:claude.request:claude.print", "--no-session-persistence"],
  ["claude:claude.headless:claude.structured_request:claude.print", "--no-session-persistence"],
  ["codex:codex.exec_review:codex.request:codex.exec", "--ephemeral"]
]);
const EVIDENCE_FIELDS = new Set([
  "provider", "driverId", "operationId", "commandSurface", "driverRevision", "fingerprint", "observedAt",
  "localSuppression", "serviceRetention"
]);
const LOCAL_FIELDS = new Set(["kind", "flag"]);
const SERVICE_FIELDS = new Set(["contractualNoRetention", "accountMode", "accountIdentity"]);
const EVIDENCE_TOKEN = /^[A-Za-z0-9._:-]{1,512}$/u;

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactFields(value: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
  return Object.getOwnPropertySymbols(value).length === 0 && Object.keys(value).every(key => fields.has(key));
}

function exactEvidence(input: PersistenceResolutionInput): PersistenceEvidence | undefined {
  const evidence = input.evidence;
  return evidence && evidence.provider === input.provider && evidence.driverId === input.driverId &&
    evidence.operationId === input.operationId && evidence.commandSurface === input.commandSurface &&
    evidence.driverRevision === input.driverRevision && evidence.fingerprint === input.fingerprint
    ? evidence
    : undefined;
}

function validateEvidence(evidence: PersistenceEvidence): void {
  const epoch = Date.parse(evidence.observedAt);
  const record = evidence as unknown;
  const local = evidence.localSuppression as unknown;
  const service = evidence.serviceRetention as unknown;
  if (!plainRecord(record) || !exactFields(record, EVIDENCE_FIELDS) ||
      !Number.isFinite(epoch) || new Date(epoch).toISOString() !== evidence.observedAt ||
      ![evidence.provider, evidence.driverId, evidence.operationId, evidence.commandSurface,
        evidence.driverRevision, evidence.fingerprint]
        .every(value => typeof value === "string" && EVIDENCE_TOKEN.test(value)) ||
      (local !== undefined && (!plainRecord(local) || !exactFields(local, LOCAL_FIELDS) ||
        local.kind !== "argv" || typeof local.flag !== "string" || !EVIDENCE_TOKEN.test(local.flag))) ||
      (service !== undefined && (!plainRecord(service) || !exactFields(service, SERVICE_FIELDS) ||
        typeof service.contractualNoRetention !== "boolean" || typeof service.accountMode !== "string" ||
        !EVIDENCE_TOKEN.test(service.accountMode) || typeof service.accountIdentity !== "string" ||
        !EVIDENCE_TOKEN.test(service.accountIdentity)))) {
    throw new PersistencePolicyError("invalid_evidence");
  }
}

export function resolvePersistencePolicy(input: PersistenceResolutionInput): ResolvedPersistencePolicy {
  const { policy } = input;
  assertSensitiveExecutionAllowed(policy);
  if (input.evidence) validateEvidence(input.evidence);
  if (policy.requiresDurablePersistence && policy.gatewayPersistence !== "durable") {
    throw new PersistencePolicyError("persistence_required");
  }
  const warnings: ProviderWarning[] = [];
  const additionalArgv: string[] = [];
  const report: ResolvedPersistencePolicy = {
    gatewayPersistence: policy.gatewayPersistence,
    providerLocalPersistence: "native",
    providerServiceRetention: "provider_managed",
    additionalArgv,
    evidence: {},
    warnings
  };
  const exact = exactEvidence(input);

  if (policy.providerLocalPersistencePolicy !== "native") {
    const approved = APPROVED_SUPPRESSION_FLAGS.get(
      `${input.provider}:${input.driverId}:${input.operationId}:${input.commandSurface}`
    );
    const local = exact?.localSuppression;
    if (exact && local) {
      validateEvidence(exact);
      if (!approved || local.kind !== "argv" || local.flag !== approved) {
        throw new PersistencePolicyError("invalid_evidence");
      }
      report.providerLocalPersistence = "suppressed";
      additionalArgv.push(approved);
      report.evidence.local = {
        fingerprint: exact.fingerprint,
        driverRevision: exact.driverRevision,
        operationId: exact.operationId,
        commandSurface: exact.commandSurface,
        observedAt: exact.observedAt,
        flag: approved
      };
    } else if (policy.providerLocalPersistencePolicy === "require_suppressed") {
      throw new PersistencePolicyError("suppression_unavailable");
    } else {
      report.providerLocalPersistence = "unknown";
      warnings.push({
        code: "provider_persistence_suppression_unavailable",
        message: `${input.driverId} has no exact persistence-suppression evidence for the active fingerprint.`
      });
    }
  }

  if (policy.providerServiceRetentionPolicy === "require_no_retention") {
    const account = input.authenticatedAccount;
    const retention = exact?.serviceRetention;
    if (!exact || !retention?.contractualNoRetention || !account || account.mode === "unknown" ||
        account.identity === "unknown" || retention.accountMode !== account.mode ||
        retention.accountIdentity !== account.identity) {
      throw new PersistencePolicyError("no_retention_unavailable");
    }
    validateEvidence(exact);
    report.providerServiceRetention = "contractual_no_retention";
    report.evidence.service = {
      fingerprint: exact.fingerprint,
      driverRevision: exact.driverRevision,
      operationId: exact.operationId,
      commandSurface: exact.commandSurface,
      observedAt: exact.observedAt,
      accountMode: retention.accountMode,
      accountIdentityHash: `sha256:${createHash("sha256").update(account.identity, "utf8").digest("hex")}`
    };
  }

  return Object.freeze({
    ...report,
    additionalArgv: Object.freeze([...additionalArgv]),
    evidence: Object.freeze({ ...report.evidence }),
    warnings: Object.freeze([...warnings])
  });
}
