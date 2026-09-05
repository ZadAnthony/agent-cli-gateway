import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { ProviderIdSchema, SensitivitySchema } from "../contracts/common.js";
import { SESSION_EVENT_STATE_ACCESS, STATE_READ_ACCESS, StateStore, StateStoreError } from "../state/store.js";
import type { Lease } from "../state/leases.js";
import type { ProviderId } from "../types.js";

const IdentitySchema = z.string().min(1).max(512).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));
const TokenSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/u);
const ExecutionAccessProfileSchema = z.object({
  workspaceScope: z.enum(["none", "explicit_paths", "workspace", "workspace_plus"]).optional(),
  memory: z.enum(["disabled", "session_only", "native"]).optional(),
  sandboxStrength: z.enum(["none", "provider_policy", "os_enforced"]).optional(),
  sideEffect: z.enum(["read_only", "workspace_write", "external_write"]).optional(),
  nativePermissions: z.literal("full_access").optional(),
  writableRoots: z.array(z.string().min(1)).optional()
}).strict();

const StoredSessionSchema = z.object({
  version: z.literal(1),
  gatewaySessionId: TokenSchema,
  provider: ProviderIdSchema,
  driverId: TokenSchema,
  nativeSessionId: IdentitySchema.optional(),
  nativeConversationId: IdentitySchema.optional(),
  nativeIdentityVerified: z.boolean(),
  workspaceIdentity: TokenSchema,
  modelPolicy: TokenSchema,
  requestedModel: IdentitySchema.nullable(),
  actualModel: IdentitySchema.nullable(),
  effort: IdentitySchema.nullable(),
  executionAccessProfile: ExecutionAccessProfileSchema,
  policyRevision: TokenSchema,
  providerFingerprint: TokenSchema,
  origin: z.enum(["gateway_created", "known_native", "handoff"]),
  contextManifestId: TokenSchema.optional(),
  state: z.enum(["active", "closed", "unknown"]),
  createdAt: z.string().datetime(),
  lastUsedAt: z.string().datetime(),
  closedAt: z.string().datetime().optional()
}).strict();

const CreateSessionSchema = StoredSessionSchema.omit({
  version: true,
  state: true,
  createdAt: true,
  lastUsedAt: true,
  closedAt: true
}).extend({
  gatewaySessionId: TokenSchema.optional(),
  sensitivity: SensitivitySchema
}).strict();

export type PersistentSession = z.infer<typeof StoredSessionSchema>;
export type CreatePersistentSessionInput = z.infer<typeof CreateSessionSchema>;
export interface SessionListInput {
  readonly provider?: ProviderId;
  readonly limit?: number;
}

export interface AcquiredSessionContinuation {
  session: PersistentSession;
  lease: Lease;
}

export type SessionErrorCode =
  | "capability_gated"
  | "session_not_found"
  | "session_state_invalid"
  | "session_continuation_unavailable"
  | "session_busy"
  | "session_handoff_invalid";

export class SessionError extends Error {
  constructor(
    readonly code: SessionErrorCode,
    message: string = code,
    readonly details?: Record<string, unknown>,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "SessionError";
  }
}

interface SessionRow {
  gateway_session_id: string;
  payload_json: string;
  updated_at: string;
}

function parseRow(row: SessionRow): PersistentSession {
  try {
    const parsed = StoredSessionSchema.parse(JSON.parse(row.payload_json));
    if (parsed.gatewaySessionId !== row.gateway_session_id || parsed.lastUsedAt !== row.updated_at) {
      throw new Error("session row identity mismatch");
    }
    return Object.freeze(structuredClone(parsed));
  } catch (error) {
    throw new SessionError("session_state_invalid", "invalid persisted session", undefined, { cause: error });
  }
}

function row(database: DatabaseSync, gatewaySessionId: string): SessionRow | undefined {
  return database.prepare(`
    SELECT gateway_session_id, payload_json, updated_at FROM sessions WHERE gateway_session_id = ?
  `).get(gatewaySessionId) as SessionRow | undefined;
}

function assertAllowed(sensitivity: CreatePersistentSessionInput["sensitivity"]): void {
  if (sensitivity === "sensitive" || sensitivity === "restricted") {
    throw new SessionError("capability_gated", "capability_gated", { reason: "sensitive_execution_gated" });
  }
}

function nativeId(
  session: Pick<PersistentSession, "provider" | "nativeSessionId" | "nativeConversationId">
): string | undefined {
  return session.provider === "codex" || session.provider === "agy"
    ? session.nativeConversationId
    : session.nativeSessionId;
}

function assertContinuable(session: PersistentSession): void {
  if (session.state !== "active" || !session.nativeIdentityVerified || !nativeId(session)) {
    throw new SessionError("session_continuation_unavailable");
  }
}

function sameSourceIdentity(current: PersistentSession, leased: PersistentSession): boolean {
  return current.gatewaySessionId === leased.gatewaySessionId &&
    current.provider === leased.provider &&
    current.workspaceIdentity === leased.workspaceIdentity &&
    current.providerFingerprint === leased.providerFingerprint &&
    current.nativeSessionId === leased.nativeSessionId &&
    current.nativeConversationId === leased.nativeConversationId;
}

function continuationLeaseName(
  source: Pick<PersistentSession, "provider" | "nativeSessionId" | "nativeConversationId">
): string {
  // Native identity is the provider's actual mutable conversation.  A
  // Gateway alias must therefore contend with the original session, while
  // distinct conversations in the same workspace may progress independently.
  const identity = nativeId(source);
  if (!identity) throw new SessionError("session_continuation_unavailable");
  return `session-continue:${source.provider}:${createHash("sha256").update(identity).digest("hex")}`;
}

function continuationLeaseOwnerPrefix(source: Pick<PersistentSession, "gatewaySessionId">): string {
  return `session:${createHash("sha256").update(source.gatewaySessionId).digest("hex")}:`;
}

function continuationLeaseOwner(source: Pick<PersistentSession, "gatewaySessionId">, nonce: string): string {
  return `${continuationLeaseOwnerPrefix(source)}${nonce}`;
}

function isSourceBoundContinuationLease(lease: Lease, source: PersistentSession): boolean {
  const prefix = continuationLeaseOwnerPrefix(source);
  return lease.name === continuationLeaseName(source) &&
    lease.owner.startsWith(prefix) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(lease.owner.slice(prefix.length));
}

function forkChildCommitment(session: PersistentSession): string {
  return JSON.stringify({
    version: session.version,
    gatewaySessionId: session.gatewaySessionId,
    provider: session.provider,
    driverId: session.driverId,
    nativeSessionId: session.nativeSessionId ?? null,
    nativeConversationId: session.nativeConversationId ?? null,
    nativeIdentityVerified: session.nativeIdentityVerified,
    workspaceIdentity: session.workspaceIdentity,
    modelPolicy: session.modelPolicy,
    requestedModel: session.requestedModel,
    actualModel: session.actualModel,
    effort: session.effort,
    executionAccessProfile: session.executionAccessProfile,
    policyRevision: session.policyRevision,
    providerFingerprint: session.providerFingerprint,
    origin: session.origin,
    contextManifestId: session.contextManifestId ?? null,
    state: session.state,
    closedAt: session.closedAt ?? null
  });
}

export class SessionRepository {
  constructor(readonly store: StateStore) {}

  create(input: CreatePersistentSessionInput): PersistentSession {
    if (input?.sensitivity === "sensitive" || input?.sensitivity === "restricted") {
      assertAllowed(input.sensitivity);
    }
    const parsed = CreateSessionSchema.parse(input);
    assertAllowed(parsed.sensitivity);
    return this.store[SESSION_EVENT_STATE_ACCESS](({ database, nowIso }) => {
      const gatewaySessionId = parsed.gatewaySessionId ?? randomUUID();
      const { sensitivity: _sensitivity, ...identity } = parsed;
      const session = StoredSessionSchema.parse({
        version: 1,
        ...identity,
        gatewaySessionId,
        state: "active",
        createdAt: nowIso,
        lastUsedAt: nowIso
      });
      try {
        database.prepare(`
          INSERT INTO sessions(
            gateway_session_id, payload_json, updated_at, provider, workspace_identity, state, last_used_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          gatewaySessionId, JSON.stringify(session), nowIso, session.provider,
          session.workspaceIdentity, session.state, session.lastUsedAt
        );
      } catch (error) {
        if (/constraint/i.test(error instanceof Error ? error.message : String(error))) {
          throw new SessionError("session_state_invalid", "session id already exists", undefined, { cause: error });
        }
        throw error;
      }
      return Object.freeze(structuredClone(session));
    });
  }

  get(gatewaySessionId: string): PersistentSession | undefined {
    if (!TokenSchema.safeParse(gatewaySessionId).success) throw new SessionError("session_not_found");
    return this.store[STATE_READ_ACCESS](({ database }) => {
      const found = row(database, gatewaySessionId);
      return found ? parseRow(found) : undefined;
    });
  }

  require(gatewaySessionId: string): PersistentSession {
    const found = this.get(gatewaySessionId);
    if (!found) throw new SessionError("session_not_found");
    return found;
  }

  findLatest(provider: ProviderId, workspaceIdentity: string): PersistentSession | undefined {
    ProviderIdSchema.parse(provider);
    TokenSchema.parse(workspaceIdentity);
    return this.store[STATE_READ_ACCESS](({ database }) => {
      const found = database.prepare(`
        SELECT gateway_session_id, payload_json, updated_at FROM sessions
        WHERE provider = ? AND workspace_identity = ? AND state = 'active'
        ORDER BY last_used_at DESC, gateway_session_id DESC LIMIT 1
      `).get(provider, workspaceIdentity) as unknown as SessionRow | undefined;
      return found ? parseRow(found) : undefined;
    });
  }

  /** Bounded session discovery for the public Gateway session surface. */
  list(input: SessionListInput = {}): PersistentSession[] {
    const provider = input.provider === undefined ? undefined : ProviderIdSchema.parse(input.provider);
    const limit = input.limit === undefined
      ? 100
      : (() => {
          if (!Number.isInteger(input.limit) || input.limit < 1) throw new RangeError("invalid session read limit");
          return Math.min(input.limit, 100);
        })();
    return this.store[STATE_READ_ACCESS](({ database }) => {
      const rows = provider === undefined
        ? database.prepare(`
            SELECT gateway_session_id, payload_json, updated_at FROM sessions
            ORDER BY last_used_at DESC, gateway_session_id DESC LIMIT ?
          `).all(limit) as unknown as SessionRow[]
        : database.prepare(`
            SELECT gateway_session_id, payload_json, updated_at FROM sessions
            WHERE provider = ?
            ORDER BY last_used_at DESC, gateway_session_id DESC LIMIT ?
          `).all(provider, limit) as unknown as SessionRow[];
      return rows.map(parseRow);
    });
  }

  acquireContinuation(
    selector: { gatewaySessionId: string } | { provider: ProviderId; workspaceIdentity: string },
    owner: string,
    ttlMs: number
  ): AcquiredSessionContinuation {
    return this.store[SESSION_EVENT_STATE_ACCESS](({ database, transaction, nowIso }) => {
      let session: PersistentSession | undefined;
      if ("gatewaySessionId" in selector) {
        if (!TokenSchema.safeParse(selector.gatewaySessionId).success) {
          throw new SessionError("session_continuation_unavailable");
        }
        const found = row(database, selector.gatewaySessionId);
        session = found ? parseRow(found) : undefined;
      } else {
        ProviderIdSchema.parse(selector.provider);
        TokenSchema.parse(selector.workspaceIdentity);
        const found = database.prepare(`
          SELECT gateway_session_id, payload_json, updated_at FROM sessions
          WHERE provider = ? AND workspace_identity = ? AND state = 'active'
          ORDER BY last_used_at DESC, gateway_session_id DESC LIMIT 1
        `).get(selector.provider, selector.workspaceIdentity) as unknown as SessionRow | undefined;
        session = found ? parseRow(found) : undefined;
      }
      if (!session) throw new SessionError("session_continuation_unavailable");
      assertContinuable(session);
      const lease = transaction.acquireLease(
        continuationLeaseName(session),
        continuationLeaseOwner(session, owner),
        ttlMs
      );
      if (!lease) throw new SessionError("session_busy");

      const touched = StoredSessionSchema.parse({ ...session, lastUsedAt: nowIso });
      const changed = database.prepare(`
        UPDATE sessions SET payload_json = ?, updated_at = ?, state = ?, last_used_at = ?
        WHERE gateway_session_id = ? AND updated_at = ?
      `).run(
        JSON.stringify(touched), nowIso, touched.state, touched.lastUsedAt,
        session.gatewaySessionId, session.lastUsedAt
      ).changes;
      if (Number(changed) !== 1) throw new SessionError("session_state_invalid", "session changed concurrently");
      return { session: Object.freeze(structuredClone(touched)), lease };
    });
  }

  renewContinuation(lease: Lease, ttlMs: number): Lease {
    return this.store.transaction(transaction => {
      const renewed = transaction.renewLease(lease, ttlMs);
      if (!renewed) throw new SessionError("session_busy", "continuation lease is stale");
      return renewed;
    });
  }

  releaseContinuation(lease: Lease): boolean {
    return this.store.transaction(transaction => transaction.releaseLease(lease));
  }

  updateNativeIdentity(
    gatewaySessionId: string,
    identity: { nativeSessionId?: string; nativeConversationId?: string; verified: boolean }
  ): PersistentSession {
    return this.update(gatewaySessionId, (session, nowIso) => ({
      ...session,
      ...(identity.nativeSessionId ? { nativeSessionId: IdentitySchema.parse(identity.nativeSessionId) } : {}),
      ...(identity.nativeConversationId
        ? { nativeConversationId: IdentitySchema.parse(identity.nativeConversationId) }
        : {}),
      nativeIdentityVerified: identity.verified,
      lastUsedAt: nowIso
    }));
  }

  commitContinuationNativeIdentity(
    continuation: AcquiredSessionContinuation,
    identity: { nativeSessionId?: string; nativeConversationId?: string; verified: boolean }
  ): PersistentSession {
    try {
      return this.store[SESSION_EVENT_STATE_ACCESS](({ database, transaction, nowIso }) => {
        const leasedSource = StoredSessionSchema.parse(continuation.session);
        transaction.assertLease(continuation.lease);
        if (!isSourceBoundContinuationLease(continuation.lease, leasedSource)) {
          throw new SessionError("session_continuation_unavailable", "continuation lease does not belong to the source session");
        }
        return this.updateInDatabase(database, leasedSource.gatewaySessionId, nowIso, session => {
          assertContinuable(session);
          if (!sameSourceIdentity(session, leasedSource)) {
            throw new SessionError("session_continuation_unavailable", "continuation source session changed before commit");
          }
          if ((identity.nativeSessionId && session.nativeSessionId &&
               identity.nativeSessionId !== session.nativeSessionId) ||
              (identity.nativeConversationId && session.nativeConversationId &&
               identity.nativeConversationId !== session.nativeConversationId)) {
            throw new SessionError("session_state_invalid", "provider native identity changed");
          }
          return {
            ...session,
            ...(identity.nativeSessionId
              ? { nativeSessionId: IdentitySchema.parse(identity.nativeSessionId) }
              : {}),
            ...(identity.nativeConversationId
              ? { nativeConversationId: IdentitySchema.parse(identity.nativeConversationId) }
              : {}),
            nativeIdentityVerified: identity.verified,
            lastUsedAt: nowIso
          };
        });
      });
    } catch (error) {
      if (error instanceof StateStoreError && error.code === "stale_lease") {
        throw new SessionError("session_busy", "continuation lease is stale", undefined, { cause: error });
      }
      throw error;
    }
  }

  commitFork(
    continuation: AcquiredSessionContinuation,
    target: CreatePersistentSessionInput
  ): PersistentSession {
    try {
      return this.store[SESSION_EVENT_STATE_ACCESS](({ database, transaction, nowIso }) => {
        const leasedSource = StoredSessionSchema.parse(continuation.session);
        const parsedTarget = CreateSessionSchema.parse(target);
        assertAllowed(parsedTarget.sensitivity);
        const gatewaySessionId = parsedTarget.gatewaySessionId;
        if (!gatewaySessionId) {
          throw new SessionError("session_state_invalid", "fork child requires a deterministic Gateway session id");
        }
        transaction.assertLease(continuation.lease);
        if (!isSourceBoundContinuationLease(continuation.lease, leasedSource)) {
          throw new SessionError("session_continuation_unavailable", "fork lease does not belong to the source session");
        }
        const sourceRow = row(database, leasedSource.gatewaySessionId);
        if (!sourceRow) throw new SessionError("session_continuation_unavailable");
        const currentSource = parseRow(sourceRow);
        assertContinuable(currentSource);
        if (!sameSourceIdentity(currentSource, leasedSource)) {
          throw new SessionError("session_continuation_unavailable", "fork source session changed before commit");
        }
        if (parsedTarget.provider !== currentSource.provider ||
            !parsedTarget.nativeIdentityVerified ||
            !nativeId(parsedTarget) ||
            nativeId(parsedTarget) === nativeId(currentSource)) {
          throw new SessionError("session_continuation_unavailable", "fork child identity is unavailable or invalid");
        }
        const { sensitivity: _sensitivity, ...targetIdentity } = parsedTarget;
        const child = StoredSessionSchema.parse({
          version: 1,
          ...targetIdentity,
          gatewaySessionId,
          state: "active",
          createdAt: nowIso,
          lastUsedAt: nowIso
        });
        const existing = row(database, gatewaySessionId);
        if (existing) {
          const persisted = parseRow(existing);
          if (forkChildCommitment(persisted) !== forkChildCommitment(child)) {
            throw new SessionError("session_state_invalid", "fork child session id conflicts with a different identity");
          }
          return persisted;
        }
        try {
          database.prepare(`
            INSERT INTO sessions(
              gateway_session_id, payload_json, updated_at, provider, workspace_identity, state, last_used_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(
            gatewaySessionId, JSON.stringify(child), nowIso, child.provider,
            child.workspaceIdentity, child.state, child.lastUsedAt
          );
        } catch (error) {
          if (!/constraint/i.test(error instanceof Error ? error.message : String(error))) throw error;
          const persistedRow = row(database, gatewaySessionId);
          const persisted = persistedRow ? parseRow(persistedRow) : undefined;
          if (persisted && forkChildCommitment(persisted) === forkChildCommitment(child)) return persisted;
          throw new SessionError("session_state_invalid", "fork child session id conflicts with a different identity", undefined, { cause: error });
        }
        return Object.freeze(structuredClone(child));
      });
    } catch (error) {
      if (error instanceof StateStoreError && error.code === "stale_lease") {
        throw new SessionError("session_busy", "continuation lease is stale", undefined, { cause: error });
      }
      throw error;
    }
  }

  touch(gatewaySessionId: string): PersistentSession {
    return this.update(gatewaySessionId, (session, nowIso) => ({ ...session, lastUsedAt: nowIso }));
  }

  close(gatewaySessionId: string): PersistentSession {
    return this.update(gatewaySessionId, (session, nowIso) => ({
      ...session,
      state: "closed",
      closedAt: session.closedAt ?? nowIso,
      lastUsedAt: nowIso
    }));
  }

  private update(
    gatewaySessionId: string,
    mutation: (session: PersistentSession, nowIso: string) => PersistentSession
  ): PersistentSession {
    if (!TokenSchema.safeParse(gatewaySessionId).success) throw new SessionError("session_not_found");
    return this.store[SESSION_EVENT_STATE_ACCESS](({ database, nowIso }) => {
      return this.updateInDatabase(database, gatewaySessionId, nowIso, session => mutation(session, nowIso));
    });
  }

  private updateInDatabase(
    database: DatabaseSync,
    gatewaySessionId: string,
    nowIso: string,
    mutation: (session: PersistentSession) => PersistentSession
  ): PersistentSession {
    const current = row(database, gatewaySessionId);
    if (!current) throw new SessionError("session_not_found");
    const session = StoredSessionSchema.parse(mutation(parseRow(current)));
    const changed = database.prepare(`
      UPDATE sessions SET payload_json = ?, updated_at = ?, provider = ?, workspace_identity = ?,
        state = ?, last_used_at = ?
      WHERE gateway_session_id = ? AND updated_at = ?
    `).run(
      JSON.stringify(session), session.lastUsedAt, session.provider, session.workspaceIdentity,
      session.state, session.lastUsedAt, gatewaySessionId, current.updated_at
    ).changes;
    if (Number(changed) !== 1) throw new SessionError("session_state_invalid", "session changed concurrently");
    return Object.freeze(structuredClone(session));
  }
}
