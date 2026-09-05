import { describe, expect, it } from "vitest";

import { SessionRepository } from "../src/sessions/repository.js";
import { SessionService, type CreatePersistentSessionInput } from "../src/sessions/service.js";
import { StateStore } from "../src/state/store.js";
import { inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";

const WORKSPACE = `sha256:${"1".repeat(64)}`;
const FINGERPRINT = `sha256:${"2".repeat(64)}`;

function claudeSession(overrides: Partial<CreatePersistentSessionInput> = {}): CreatePersistentSessionInput {
  return {
    gatewaySessionId: "gateway-session-1",
    provider: "claude",
    driverId: "claude.headless",
    nativeSessionId: "native-1",
    nativeIdentityVerified: true,
    workspaceIdentity: WORKSPACE,
    modelPolicy: "provider_default",
    requestedModel: null,
    actualModel: "claude-fixture",
    effort: null,
    executionAccessProfile: {
      workspaceScope: "workspace",
      writableRoots: ["/tmp/claude-session-root"]
    },
    policyRevision: "policy-v1",
    providerFingerprint: FINGERPRINT,
    origin: "gateway_created",
    sensitivity: "internal",
    ...overrides
  };
}

function codexSession(overrides: Partial<CreatePersistentSessionInput> = {}): CreatePersistentSessionInput {
  return {
    gatewaySessionId: "gateway-codex-source",
    provider: "codex",
    driverId: "codex.exec_review",
    nativeConversationId: "codex-source-thread",
    nativeIdentityVerified: true,
    workspaceIdentity: WORKSPACE,
    modelPolicy: "provider_default",
    requestedModel: null,
    actualModel: null,
    effort: null,
    executionAccessProfile: {
      workspaceScope: "workspace",
      memory: "session_only",
      sandboxStrength: "provider_policy",
      sideEffect: "workspace_write"
    },
    policyRevision: "policy-v1",
    providerFingerprint: FINGERPRINT,
    contextManifestId: "context-v1",
    origin: "gateway_created",
    sensitivity: "internal",
    ...overrides
  };
}

describe("SessionRepository", () => {
  it("persists the complete session identity and reopens it", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const created = service.create(claudeSession());
      fixture.store.close();

      const reopenedStore = StateStore.open({ path: fixture.databasePath });
      try {
        const reopened = new SessionService(new SessionRepository(reopenedStore));
        expect(reopened.requireContinuable(created.gatewaySessionId)).toEqual(created);
        expect(created).toMatchObject({
          version: 1,
          provider: "claude",
          driverId: "claude.headless",
          nativeSessionId: "native-1",
          workspaceIdentity: WORKSPACE,
          modelPolicy: "provider_default",
          actualModel: "claude-fixture",
          executionAccessProfile: {
            workspaceScope: "workspace",
            writableRoots: ["/tmp/claude-session-root"]
          },
          policyRevision: "policy-v1",
          providerFingerprint: FINGERPRINT,
          state: "active"
        });
      } finally {
        reopenedStore.close();
      }
    } finally {
      fixture.close();
    }
  });

  it("updates verified native identity and close state durably", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new SessionRepository(fixture.store);
      const service = new SessionService(repository);
      const created = service.create(claudeSession({ nativeSessionId: undefined, nativeIdentityVerified: false }));

      expect(() => service.requireContinuable(created.gatewaySessionId))
        .toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
      expect(repository.updateNativeIdentity(created.gatewaySessionId, {
        nativeSessionId: "captured-native",
        verified: true
      })).toMatchObject({ nativeSessionId: "captured-native", nativeIdentityVerified: true });
      expect(repository.close(created.gatewaySessionId)).toMatchObject({ state: "closed", closedAt: expect.any(String) });

      const row = inspectStateRows(fixture.databasePath, "sessions")[0];
      expect(row).toMatchObject({ gateway_session_id: created.gatewaySessionId });
      expect(String(row?.payload_json)).toContain("captured-native");
      expect(String(row?.payload_json)).not.toContain("/tmp/project");
    } finally {
      fixture.close();
    }
  });

  it("lists bounded persistent sessions by recent identity and optional provider", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new SessionRepository(fixture.store);
      const service = new SessionService(repository);
      service.create(claudeSession({ gatewaySessionId: "list-claude-a", nativeSessionId: "native-list-a" }));
      service.create(claudeSession({ gatewaySessionId: "list-claude-z", nativeSessionId: "native-list-z" }));
      service.create(codexSession({ gatewaySessionId: "list-codex", nativeConversationId: "native-list-codex" }));

      expect(repository.list().map(session => session.gatewaySessionId)).toEqual([
        "list-codex", "list-claude-z", "list-claude-a"
      ]);
      expect(repository.list({ provider: "claude", limit: 1 }).map(session => session.gatewaySessionId))
        .toEqual(["list-claude-z"]);
      expect(() => repository.list({ limit: 0 })).toThrow(RangeError);
    } finally {
      fixture.close();
    }
  });

  it("rejects sensitive/restricted sessions before writing a row", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      for (const sensitivity of ["sensitive", "restricted"] as const) {
        expect(() => service.create(claudeSession({
          gatewaySessionId: `gated-${sensitivity}`,
          sensitivity,
          acknowledgeSensitiveStorage: true
        } as Partial<CreatePersistentSessionInput>))).toThrowError(expect.objectContaining({
          code: "capability_gated",
          details: { reason: "sensitive_execution_gated" }
        }));
      }
      expect(inspectStateRows(fixture.databasePath, "sessions")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("atomically commits a distinct fork child while preserving the leased source session", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const source = service.create(codexSession());
      const handle = service.beginContinuation(source.gatewaySessionId);
      const target = codexSession({
        gatewaySessionId: "fork-job-1",
        nativeConversationId: "codex-fork-thread",
        workspaceIdentity: `sha256:${"3".repeat(64)}`,
        contextManifestId: "fork-context-v1"
      });

      const child = service.commitFork(handle, target);
      expect(child).toMatchObject({
        gatewaySessionId: "fork-job-1",
        provider: "codex",
        nativeConversationId: "codex-fork-thread",
        workspaceIdentity: target.workspaceIdentity,
        origin: "gateway_created",
        nativeIdentityVerified: true
      });
      expect(service.requireContinuable(source.gatewaySessionId)).toEqual(handle.session);
      expect(service.requireContinuable(child.gatewaySessionId)).toEqual(child);
      expect(service.commitFork(handle, target)).toEqual(child);
      expect(inspectStateRows(fixture.databasePath, "sessions")).toHaveLength(2);
      expect(service.endContinuation(handle)).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it("binds continuation handles to their captured native source", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new SessionRepository(fixture.store);
      const service = new SessionService(repository);
      const source = service.create(codexSession({
        gatewaySessionId: "fork-source-a",
        nativeConversationId: "source-a-thread"
      }));
      const other = service.create(codexSession({
        gatewaySessionId: "fork-source-b",
        nativeConversationId: "source-b-thread"
      }));
      const otherLease = service.beginContinuation(other.gatewaySessionId);
      // Separate native conversations may continue concurrently even when
      // they share one provider/workspace.
      const sourceLease = service.beginContinuation(source.gatewaySessionId);
      const mixedTarget = codexSession({
        gatewaySessionId: "fork-job-mixed-lease",
        nativeConversationId: "mixed-forked-thread"
      });

      expect(sourceLease.session.gatewaySessionId).toBe(source.gatewaySessionId);
      expect(() => repository.commitFork({ session: source, lease: otherLease.lease }, mixedTarget))
        .toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
      expect(() => repository.commitContinuationNativeIdentity({ session: source, lease: otherLease.lease }, {
        verified: true
      })).toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
      expect(service.get(mixedTarget.gatewaySessionId!)).toBeUndefined();
      expect(inspectStateRows(fixture.databasePath, "sessions")).toHaveLength(2);
      expect(service.requireContinuable(source.gatewaySessionId)).toMatchObject({
        nativeConversationId: "source-a-thread"
      });

      const otherTarget = codexSession({
        gatewaySessionId: "fork-job-b",
        nativeConversationId: "forked-b-thread"
      });
      expect(service.commitFork(otherLease, otherTarget)).toMatchObject({
        gatewaySessionId: otherTarget.gatewaySessionId,
        nativeConversationId: "forked-b-thread"
      });
      expect(service.requireContinuable(other.gatewaySessionId)).toMatchObject({
        nativeConversationId: "source-b-thread"
      });
      expect(service.endContinuation(otherLease)).toBe(true);

      const latest = service.beginContinueLatest("codex", WORKSPACE);
      expect(latest.session.gatewaySessionId).toBe(other.gatewaySessionId);
      const latestMixedTarget = codexSession({
        gatewaySessionId: "fork-job-latest-mixed",
        nativeConversationId: "latest-mixed-forked-thread"
      });
      expect(() => repository.commitFork({ session: source, lease: latest.lease }, latestMixedTarget))
        .toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
      expect(service.get(latestMixedTarget.gatewaySessionId!)).toBeUndefined();
      expect(service.endContinuation(latest)).toBe(true);

      const sourceTarget = codexSession({
        gatewaySessionId: "fork-job-a",
        nativeConversationId: "forked-a-thread"
      });
      expect(service.commitFork(sourceLease, sourceTarget)).toMatchObject({
        gatewaySessionId: sourceTarget.gatewaySessionId,
        nativeConversationId: "forked-a-thread"
      });
      expect(service.requireContinuable(source.gatewaySessionId)).toMatchObject({
        nativeConversationId: "source-a-thread"
      });
      expect(service.endContinuation(sourceLease)).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it("does not revive a released source lease when it is reacquired in the same clock instant", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const source = service.create(codexSession({
        gatewaySessionId: "fork-aba-source",
        nativeConversationId: "fork-aba-native"
      }));
      const stale = service.beginContinuation(source.gatewaySessionId);
      expect(service.endContinuation(stale)).toBe(true);
      const current = service.beginContinuation(source.gatewaySessionId);
      expect(current.lease).toMatchObject({
        name: stale.lease.name,
        fence: stale.lease.fence,
        expiresAtMs: stale.lease.expiresAtMs
      });
      expect(current.lease.owner).not.toBe(stale.lease.owner);

      const target = codexSession({
        gatewaySessionId: "fork-aba-child",
        nativeConversationId: "fork-aba-child-native"
      });
      expect(() => service.commitFork(stale, target))
        .toThrowError(expect.objectContaining({ code: "session_busy" }));
      expect(service.get(target.gatewaySessionId!)).toBeUndefined();
      expect(service.commitFork(current, target)).toMatchObject({
        gatewaySessionId: target.gatewaySessionId,
        nativeConversationId: "fork-aba-child-native"
      });
      expect(service.endContinuation(current)).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it("rejects stale, colliding, and non-distinct fork targets without overwriting a child", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const source = service.create(codexSession());
      const stale = service.beginContinuation(source.gatewaySessionId);
      const target = codexSession({
        gatewaySessionId: "fork-job-2",
        nativeConversationId: "codex-fork-thread"
      });
      expect(service.endContinuation(stale)).toBe(true);
      expect(() => service.commitFork(stale, target)).toThrowError(expect.objectContaining({ code: "session_busy" }));
      expect(service.get(target.gatewaySessionId!)).toBeUndefined();

      const handle = service.beginContinuation(source.gatewaySessionId);
      const sameNative = codexSession({
        gatewaySessionId: "fork-job-3",
        nativeConversationId: source.nativeConversationId
      });
      expect(() => service.commitFork(handle, sameNative))
        .toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
      expect(service.get(sameNative.gatewaySessionId!)).toBeUndefined();

      const collision = service.create(codexSession({
        gatewaySessionId: "fork-job-4",
        nativeConversationId: "other-native-thread",
        contextManifestId: "other-context-v1"
      }));
      const before = service.get(collision.gatewaySessionId);
      expect(() => service.commitFork(handle, codexSession({
        gatewaySessionId: collision.gatewaySessionId,
        nativeConversationId: "codex-fork-thread",
        contextManifestId: "fork-context-v1"
      }))).toThrowError(expect.objectContaining({ code: "session_state_invalid" }));
      expect(service.get(collision.gatewaySessionId)).toEqual(before);
      expect(inspectStateRows(fixture.databasePath, "sessions")).toHaveLength(2);
      expect(service.endContinuation(handle)).toBe(true);
    } finally {
      fixture.close();
    }
  });
});
