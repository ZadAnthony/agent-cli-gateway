import { randomUUID } from "node:crypto";

import type { Lease } from "../state/leases.js";
import type { ProviderId } from "../types.js";
import {
  SessionError,
  SessionRepository,
  type CreatePersistentSessionInput,
  type PersistentSession,
  type SessionListInput
} from "./repository.js";

const DEFAULT_CONTINUATION_LEASE_MS = 30_000;

export interface SessionContinuationLease {
  session: PersistentSession;
  lease: Lease;
}

export class SessionService {
  constructor(
    readonly repository: SessionRepository,
    private readonly continuationLeaseMs = DEFAULT_CONTINUATION_LEASE_MS
  ) {
    if (!Number.isInteger(continuationLeaseMs) || continuationLeaseMs < 1_000 || continuationLeaseMs > 60_000) {
      throw new RangeError("invalid continuation lease duration");
    }
  }

  continuationRenewIntervalMs(): number {
    return Math.max(250, Math.floor(this.continuationLeaseMs / 3));
  }

  create(input: CreatePersistentSessionInput): PersistentSession {
    return this.repository.create(input);
  }

  get(gatewaySessionId: string): PersistentSession | undefined {
    return this.repository.get(gatewaySessionId);
  }

  /** Bounded public session discovery; repository owns ordering and storage access. */
  list(input: SessionListInput = {}): PersistentSession[] {
    return this.repository.list(input);
  }

  requireContinuable(gatewaySessionId: string): PersistentSession {
    const session = this.repository.require(gatewaySessionId);
    if (session.state !== "active" || !session.nativeIdentityVerified || !this.nativeId(session)) {
      throw new SessionError("session_continuation_unavailable");
    }
    return session;
  }

  beginContinuation(gatewaySessionId: string): SessionContinuationLease {
    return this.repository.acquireContinuation({ gatewaySessionId }, randomUUID(), this.continuationLeaseMs);
  }

  beginContinueLatest(provider: ProviderId, workspaceIdentity: string): SessionContinuationLease {
    return this.repository.acquireContinuation(
      { provider, workspaceIdentity },
      randomUUID(),
      this.continuationLeaseMs
    );
  }

  renewContinuation(handle: SessionContinuationLease): SessionContinuationLease {
    return { session: handle.session, lease: this.repository.renewContinuation(handle.lease, this.continuationLeaseMs) };
  }

  commitContinuationNativeIdentity(
    handle: SessionContinuationLease,
    identity: { nativeSessionId?: string; nativeConversationId?: string; verified: boolean }
  ): PersistentSession {
    return this.repository.commitContinuationNativeIdentity(handle, identity);
  }

  commitFork(
    handle: SessionContinuationLease,
    target: CreatePersistentSessionInput
  ): PersistentSession {
    return this.repository.commitFork(handle, target);
  }

  endContinuation(handle: SessionContinuationLease): boolean {
    return this.repository.releaseContinuation(handle.lease);
  }

  createHandoff(
    sourceGatewaySessionId: string,
    target: CreatePersistentSessionInput
  ): PersistentSession {
    const source = this.repository.require(sourceGatewaySessionId);
    if (source.provider === target.provider || !target.contextManifestId) {
      throw new SessionError("session_handoff_invalid");
    }
    return this.repository.create({ ...target, origin: "handoff" });
  }

  private nativeId(session: PersistentSession): string | undefined {
    if (session.provider === "codex" || session.provider === "agy") return session.nativeConversationId;
    return session.nativeSessionId;
  }

}

export {
  SessionError,
  type CreatePersistentSessionInput,
  type PersistentSession,
  type SessionListInput
} from "./repository.js";
