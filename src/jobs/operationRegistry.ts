import { realpathSync, statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";

import { defaultGatewayConfig } from "../config/schema.js";
import { CONTRACT_VERSION } from "../contracts/index.js";
import { isAccess, type Access } from "../policy/access.js";
import { CURRENT_SCHEMA_VERSION } from "../state/schema.js";
import { computeExecutionConfigRevision } from "./bootstrap.js";
import { immutableRequestHash } from "./idempotency.js";
import { boundOperationDigest, canonicalOperationLocks } from "./operationBinding.js";
import { validateLockRequests } from "./locks.js";
import {
  CURRENT_JOB_RUNTIME_REVISIONS,
  OPERATION_SPEC_VERSION,
  runtimeBindingForDriver,
  type JobRuntimeRevisions
} from "./runtimeRevisions.js";
import type { JobLockRequest, OperationSpec, StoredExecutionEnvelope } from "./types.js";

/**
 * requestToolName is a durable payload label kept for records written before
 * the legacy facades were removed; it is not a public MCP tool name.
 */
const OPERATIONS = {
  "claude.request": { provider: "claude", drivers: ["claude.headless"], requestToolName: "claude_request" },
  "claude.resume_session": { provider: "claude", drivers: ["claude.headless"], requestToolName: "claude_request" },
  "codex.request": { provider: "codex", drivers: ["codex.exec_review"], requestToolName: "codex_exec" },
  "codex.resume_session": { provider: "codex", drivers: ["codex.exec_review"], requestToolName: "codex_exec" },
  "codex.fork_session": { provider: "codex", drivers: ["codex.exec_review"], requestToolName: "codex_fork_session" },
  "grok.request": { provider: "grok", drivers: ["grok.headless"], requestToolName: "grok_request" },
  "grok.resume_session": { provider: "grok", drivers: ["grok.headless"], requestToolName: "grok_request" },
  "agy.request": { provider: "agy", drivers: ["agy.headless"], requestToolName: "agy_request" },
  "agy.resume_session": { provider: "agy", drivers: ["agy.headless"], requestToolName: "agy_resume_conversation" }
} as const;

/** The per-turn choices the Gateway bound when it accepted the request. */
export interface PersistedOperationBinding {
  access: Access;
  modelPolicy: "exact" | "provider_default";
  requestedModel: string | null;
  effort: string | null;
}

export interface ResolvedOperation {
  spec: OperationSpec;
  requestToolName: typeof OPERATIONS[keyof typeof OPERATIONS]["requestToolName"];
  arguments: Record<string, unknown>;
  locks: readonly JobLockRequest[];
  binding: PersistedOperationBinding;
}

export interface OperationRegistryOptions {
  executionConfigRevision?: string;
  runtimeRevisions?: JobRuntimeRevisions;
}

const OPERATION_SPEC_FIELDS = [
  "adapterId", "adapterRevision", "argumentDigest", "contextManifestId",
  "contractVersion", "cwdIdentity", "driverId", "driverRevision", "executionConfigRevision",
  "executionCwd", "gatewayPackageVersion", "operationId", "payloadId", "provider",
  "stateSchemaVersion", "version", "workerPackageVersion"
] as const;

const STRING_FIELDS = OPERATION_SPEC_FIELDS.filter(field => ![
  "stateSchemaVersion", "version"
].includes(field)) as ReadonlyArray<keyof OperationSpec>;

export function isCompatibleOperationSpec(value: unknown): value is OperationSpec {
  if (!value || Array.isArray(value) || typeof value !== "object") return false;
  const spec = value as Record<string, unknown>;
  const operation = typeof spec.operationId === "string"
    ? OPERATIONS[spec.operationId as keyof typeof OPERATIONS]
    : undefined;
  if (!operation) return false;
  return Object.keys(spec).sort().join(",") === [...OPERATION_SPEC_FIELDS].sort().join(",") &&
    spec.contractVersion === CONTRACT_VERSION && spec.stateSchemaVersion === CURRENT_SCHEMA_VERSION &&
    spec.version === OPERATION_SPEC_VERSION && spec.provider === operation.provider &&
    operation.drivers.includes(spec.driverId as never) &&
    STRING_FIELDS.every(field => typeof spec[field] === "string" && String(spec[field]).length > 0) &&
    typeof spec.executionCwd === "string" && isAbsolute(spec.executionCwd) &&
    normalize(spec.executionCwd) === spec.executionCwd &&
    spec.cwdIdentity === immutableRequestHash(spec.executionCwd);
}

export function executionCwdStillCanonical(spec: OperationSpec): boolean {
  try {
    return realpathSync.native(spec.executionCwd) === spec.executionCwd &&
      statSync(spec.executionCwd).isDirectory();
  } catch { return false; }
}

export function persistedOperationBinding(payload: unknown): PersistedOperationBinding | undefined {
  if (!payload || Array.isArray(payload) || typeof payload !== "object") return undefined;
  const stored = payload as Record<string, unknown>;
  const { access, modelPolicy, requestedModel, effort } = stored;
  if (!isAccess(access)) return undefined;
  if (modelPolicy !== "exact" && modelPolicy !== "provider_default") return undefined;
  if (requestedModel !== null && typeof requestedModel !== "string") return undefined;
  if (effort !== null && typeof effort !== "string") return undefined;
  if (modelPolicy === "exact" && typeof requestedModel !== "string") return undefined;
  return { access, modelPolicy, requestedModel, effort };
}

export class OperationRegistry {
  private readonly executionConfigRevision: string;
  private readonly runtimeRevisions: JobRuntimeRevisions;

  constructor(options: OperationRegistryOptions = {}) {
    this.executionConfigRevision = options.executionConfigRevision ??
      computeExecutionConfigRevision(defaultGatewayConfig());
    this.runtimeRevisions = options.runtimeRevisions ?? CURRENT_JOB_RUNTIME_REVISIONS;
  }

  isCompatible(value: unknown): value is OperationSpec {
    return isCompatibleOperationSpec(value);
  }

  resolve(value: unknown, envelope: StoredExecutionEnvelope): ResolvedOperation | undefined {
    if (!this.isCompatible(value)) return undefined;
    const operation = OPERATIONS[value.operationId as keyof typeof OPERATIONS];
    const payload = envelope.payload;
    if (!payload || Array.isArray(payload) || typeof payload !== "object") return undefined;
    const stored = payload as Record<string, unknown>;
    const args = stored.arguments as Record<string, unknown>;
    const sessionBinding = stored.sessionBinding;
    const binding = persistedOperationBinding(stored);
    if (!binding) return undefined;
    let validatedLocks: readonly JobLockRequest[];
    try {
      if (!Array.isArray(envelope.locks)) return undefined;
      validatedLocks = validateLockRequests(envelope.locks as JobLockRequest[]);
    } catch { return undefined; }
    let expectedRuntime;
    try { expectedRuntime = runtimeBindingForDriver(value.driverId, this.runtimeRevisions); } catch { return undefined; }
    if (value.adapterId !== expectedRuntime.adapterId || value.adapterRevision !== expectedRuntime.adapterRevision ||
        value.driverRevision !== expectedRuntime.driverRevision ||
        value.executionConfigRevision !== this.executionConfigRevision) return undefined;
    if (envelope.payloadId !== value.payloadId ||
        stored.toolName !== operation.requestToolName || !stored.arguments || Array.isArray(stored.arguments) ||
        typeof stored.arguments !== "object" ||
        (value.provider === "codex" && args.workingDir !== value.executionCwd) ||
        (args.cwd !== undefined && args.cwd !== value.executionCwd) ||
        JSON.stringify(validatedLocks) !== JSON.stringify(
          canonicalOperationLocks(value.provider, args, value.cwdIdentity, sessionBinding)
        ) ||
        boundOperationDigest(value.provider, args, value.executionCwd, value.cwdIdentity, sessionBinding) !==
          value.argumentDigest) return undefined;
    if (!executionCwdStillCanonical(value)) return undefined;
    return {
      spec: value,
      requestToolName: operation.requestToolName,
      arguments: args,
      locks: validatedLocks,
      binding
    };
  }
}
