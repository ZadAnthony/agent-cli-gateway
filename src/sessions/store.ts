import { createHash, randomUUID } from "node:crypto";

import type { ProviderId } from "../types.js";
import {
  SessionError,
  SessionService,
  type CreatePersistentSessionInput,
  type PersistentSession,
  type SessionContinuationLease
} from "./service.js";

export interface GatewaySession {
  gatewaySessionId: string;
  provider: ProviderId;
  nativeSessionId?: string;
  nativeConversationId?: string;
  cwd: string;
  workspaceIdentity?: string;
  createdAt: string;
  lastUsedAt: string;
  state: "active" | "closed" | "unknown";
}

export interface CreateSessionInput {
  gatewaySessionId?: string;
  provider: ProviderId;
  cwd: string;
  nativeSessionId?: string;
  nativeConversationId?: string;
  driverId?: string;
  modelPolicy?: string;
  requestedModel?: string | null;
  actualModel?: string | null;
  effort?: string | null;
  executionAccessProfile?: Record<string, unknown>;
  policyRevision?: string;
  providerFingerprint?: string;
  contextManifestId?: string;
  sensitivity?: "public" | "internal" | "sensitive" | "restricted";
  origin?: "gateway_created" | "known_native" | "handoff";
}

export interface NativeSessionIds {
  nativeSessionId?: string;
  nativeConversationId?: string;
}

export type SessionRecordMetadata = Pick<CreateSessionInput,
  | "driverId"
  | "modelPolicy"
  | "requestedModel"
  | "actualModel"
  | "effort"
  | "executionAccessProfile"
  | "policyRevision"
  | "providerFingerprint"
  | "sensitivity"
>;

export interface ContinueLease {
  token: string;
  provider: ProviderId;
  startedAt: string;
  gatewaySessionId?: string;
  nativeSessionId?: string;
  nativeConversationId?: string;
  renewAfterMs?: number;
}

const DEFAULT_DRIVERS: Record<ProviderId, string> = {
  claude: "claude.headless",
  codex: "codex.exec_review",
  grok: "grok.headless",
  agy: "agy.headless"
};

function workspaceIdentity(cwd: string): string {
  return `sha256:${createHash("sha256").update(cwd, "utf8").digest("hex")}`;
}

export class SessionStore {
  private readonly sessions = new Map<string, GatewaySession>();
  private readonly continueLeases = new Map<ProviderId, ContinueLease>();
  private readonly durableLeases = new Map<string, SessionContinuationLease>();
  private readonly compatibilityPaths = new Map<string, string>();
  private service?: SessionService;

  constructor(service?: SessionService) {
    this.service = service;
  }

  useService(service: SessionService): void {
    if (this.service && this.service !== service) throw new Error("SessionStore already uses a different SessionService");
    this.service = service;
  }

  persistentService(): SessionService | undefined {
    return this.service;
  }

  createSession(input: CreateSessionInput): GatewaySession {
    if (this.service) {
      const session = this.service.create(this.persistentInput(input));
      this.compatibilityPaths.set(session.gatewaySessionId, input.cwd);
      return this.compatibilitySession(session, input.cwd);
    }
    const now = new Date().toISOString();
    const session: GatewaySession = {
      gatewaySessionId: input.gatewaySessionId ?? randomUUID(),
      provider: input.provider,
      cwd: input.cwd,
      workspaceIdentity: workspaceIdentity(input.cwd),
      nativeSessionId: input.nativeSessionId,
      nativeConversationId: input.nativeConversationId,
      createdAt: now,
      lastUsedAt: now,
      state: "active"
    };
    this.sessions.set(session.gatewaySessionId, session);
    return { ...session };
  }

  getSession(gatewaySessionId: string): GatewaySession | undefined {
    if (this.service) {
      const session = this.service.get(gatewaySessionId);
      return session ? this.compatibilitySession(session, this.compatibilityPaths.get(gatewaySessionId)) : undefined;
    }
    const session = this.sessions.get(gatewaySessionId);
    return session ? { ...session } : undefined;
  }

  updateNativeIds(gatewaySessionId: string, ids: NativeSessionIds): GatewaySession | undefined {
    if (this.service) {
      const existing = this.service.get(gatewaySessionId);
      if (!existing) return undefined;
      if ((ids.nativeSessionId && existing.nativeSessionId && ids.nativeSessionId !== existing.nativeSessionId) ||
          (ids.nativeConversationId && existing.nativeConversationId &&
           ids.nativeConversationId !== existing.nativeConversationId)) {
        throw new SessionError("session_state_invalid", "provider native identity changed");
      }
      const session = this.service.repository.updateNativeIdentity(gatewaySessionId, {
        ...ids,
        verified: Boolean(ids.nativeSessionId || ids.nativeConversationId || existing.nativeIdentityVerified)
      });
      return this.compatibilitySession(session, this.compatibilityPaths.get(gatewaySessionId));
    }
    const session = this.sessions.get(gatewaySessionId);
    if (!session) return undefined;
    session.nativeSessionId = ids.nativeSessionId ?? session.nativeSessionId;
    session.nativeConversationId = ids.nativeConversationId ?? session.nativeConversationId;
    session.lastUsedAt = new Date().toISOString();
    return { ...session };
  }

  closeSession(gatewaySessionId: string): GatewaySession | undefined {
    if (this.service) {
      if (!this.service.get(gatewaySessionId)) return undefined;
      return this.compatibilitySession(
        this.service.repository.close(gatewaySessionId),
        this.compatibilityPaths.get(gatewaySessionId)
      );
    }
    const session = this.sessions.get(gatewaySessionId);
    if (!session) return undefined;
    session.state = "closed";
    session.lastUsedAt = new Date().toISOString();
    return { ...session };
  }

  recordParsedNativeIds(input: {
    provider: ProviderId;
    cwd: string;
    gatewaySessionId?: string;
    parsed: Record<string, unknown>;
    metadata?: SessionRecordMetadata;
    callerNativeSessionId?: string;
    callerNativeConversationId?: string;
    continuationToken?: string;
  }): GatewaySession | undefined {
    const parsedNativeSessionId = input.provider === "claude" || input.provider === "grok"
      ? stringField(input.parsed, ["sessionId", "session_id"])
      : undefined;
    const parsedNativeConversationId = input.provider === "codex"
      ? stringField(input.parsed, ["conversationId", "conversation_id"])
      : undefined;
    if (input.callerNativeSessionId && parsedNativeSessionId &&
        input.callerNativeSessionId !== parsedNativeSessionId) {
      throw new SessionError("session_state_invalid", "provider session id does not match caller identity");
    }
    if (input.callerNativeConversationId && parsedNativeConversationId &&
        input.callerNativeConversationId !== parsedNativeConversationId) {
      throw new SessionError("session_state_invalid", "provider conversation id does not match caller identity");
    }
    const nativeSessionId = parsedNativeSessionId ?? input.callerNativeSessionId;
    const nativeConversationId = parsedNativeConversationId ?? input.callerNativeConversationId;
    if (!nativeSessionId && !nativeConversationId) {
      return input.gatewaySessionId ? this.getSession(input.gatewaySessionId) : undefined;
    }
    if (input.gatewaySessionId) {
      return input.continuationToken
        ? this.commitContinuationNativeIds(
          input.continuationToken,
          input.gatewaySessionId,
          { nativeSessionId, nativeConversationId }
        )
        : this.updateNativeIds(input.gatewaySessionId, { nativeSessionId, nativeConversationId });
    }
    return this.createSession({
      provider: input.provider,
      cwd: input.cwd,
      nativeSessionId,
      nativeConversationId,
      ...input.metadata,
      origin: input.callerNativeSessionId || input.callerNativeConversationId ? "known_native" : "gateway_created"
    });
  }

  recordAgyConversation(input: {
    cwd: string;
    gatewaySessionId?: string;
    conversation?: string;
    metadata?: SessionRecordMetadata;
    continuationToken?: string;
  }): GatewaySession | undefined {
    if (input.gatewaySessionId) {
      return input.continuationToken
        ? this.commitContinuationNativeIds(
          input.continuationToken,
          input.gatewaySessionId,
          input.conversation ? { nativeConversationId: input.conversation } : {}
        )
        : input.conversation
        ? this.updateNativeIds(input.gatewaySessionId, { nativeConversationId: input.conversation })
        : this.getSession(input.gatewaySessionId);
    }
    return this.createSession({
      provider: "agy",
      cwd: input.cwd,
      ...(input.conversation ? { nativeConversationId: input.conversation } : {}),
      ...input.metadata,
      origin: input.conversation ? "known_native" : "gateway_created"
    });
  }

  beginContinueLatest(provider: ProviderId, cwd = process.cwd()): ContinueLease {
    if (this.service) {
      const durable = this.service.beginContinueLatest(provider, workspaceIdentity(cwd));
      const lease: ContinueLease = {
        provider,
        token: randomUUID(),
        startedAt: new Date().toISOString(),
        gatewaySessionId: durable.session.gatewaySessionId,
        ...(durable.session.nativeSessionId ? { nativeSessionId: durable.session.nativeSessionId } : {}),
        ...(durable.session.nativeConversationId
          ? { nativeConversationId: durable.session.nativeConversationId }
          : {}),
        renewAfterMs: this.service.continuationRenewIntervalMs()
      };
      this.durableLeases.set(lease.token, durable);
      return lease;
    }
    const active = this.continueLeases.get(provider);
    if (active) throw new Error(`continue latest is already running for provider ${provider}`);
    const lease = { provider, token: randomUUID(), startedAt: new Date().toISOString() };
    this.continueLeases.set(provider, lease);
    return { ...lease };
  }

  renewContinueLatest(token: string): void {
    const durable = this.durableLeases.get(token);
    if (durable && this.service) {
      this.durableLeases.set(token, this.service.renewContinuation(durable));
      return;
    }
    if ([...this.continueLeases.values()].some(lease => lease.token === token)) return;
    throw new Error("continue latest lease is unavailable");
  }

  endContinueLatest(provider: ProviderId, token: string): boolean {
    const durable = this.durableLeases.get(token);
    if (durable) {
      try {
        return this.service?.endContinuation(durable) ?? false;
      } finally {
        this.durableLeases.delete(token);
      }
    }
    const active = this.continueLeases.get(provider);
    if (active?.token === token) {
      this.continueLeases.delete(provider);
      return true;
    }
    return false;
  }

  private commitContinuationNativeIds(
    token: string,
    gatewaySessionId: string,
    ids: NativeSessionIds
  ): GatewaySession | undefined {
    const durable = this.durableLeases.get(token);
    if (durable && this.service) {
      if (durable.session.gatewaySessionId !== gatewaySessionId) {
        throw new SessionError("session_state_invalid", "continuation session identity changed");
      }
      const session = this.service.commitContinuationNativeIdentity(durable, {
        ...ids,
        verified: Boolean(ids.nativeSessionId || ids.nativeConversationId || durable.session.nativeIdentityVerified)
      });
      return this.compatibilitySession(session, this.compatibilityPaths.get(gatewaySessionId));
    }
    if (![...this.continueLeases.values()].some(lease => lease.token === token)) {
      throw new SessionError("session_busy", "continuation lease is stale");
    }
    return this.updateNativeIds(gatewaySessionId, ids);
  }

  private persistentInput(input: CreateSessionInput): CreatePersistentSessionInput {
    const hasNativeIdentity = Boolean(input.nativeSessionId || input.nativeConversationId);
    return {
      ...(input.gatewaySessionId ? { gatewaySessionId: input.gatewaySessionId } : {}),
      provider: input.provider,
      driverId: input.driverId ?? DEFAULT_DRIVERS[input.provider],
      ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
      ...(input.nativeConversationId ? { nativeConversationId: input.nativeConversationId } : {}),
      nativeIdentityVerified: hasNativeIdentity,
      workspaceIdentity: workspaceIdentity(input.cwd),
      modelPolicy: input.modelPolicy ?? "provider_default",
      requestedModel: input.requestedModel ?? null,
      actualModel: input.actualModel ?? null,
      effort: input.effort ?? null,
      executionAccessProfile: input.executionAccessProfile ?? {},
      policyRevision: input.policyRevision ?? "policy-compat-v1",
      providerFingerprint: input.providerFingerprint ?? "fingerprint-compat-v1",
      origin: input.origin ?? (hasNativeIdentity ? "known_native" : "gateway_created"),
      ...(input.contextManifestId ? { contextManifestId: input.contextManifestId } : {}),
      sensitivity: input.sensitivity ?? "internal"
    };
  }

  private compatibilitySession(session: PersistentSession, cwd?: string): GatewaySession {
    return {
      gatewaySessionId: session.gatewaySessionId,
      provider: session.provider,
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      ...(session.nativeConversationId ? { nativeConversationId: session.nativeConversationId } : {}),
      cwd: cwd ?? "",
      workspaceIdentity: session.workspaceIdentity,
      createdAt: session.createdAt,
      lastUsedAt: session.lastUsedAt,
      state: session.state
    };
  }
}

function stringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}
