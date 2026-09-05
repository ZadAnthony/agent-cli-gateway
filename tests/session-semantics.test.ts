import { describe, expect, it } from "vitest";

import { SessionRepository } from "../src/sessions/repository.js";
import { SessionService, type CreatePersistentSessionInput } from "../src/sessions/service.js";
import { StateStore } from "../src/state/store.js";
import { openFixtureStateStore } from "../src/state/testing.js";

const WORKSPACE_A = `sha256:${"a".repeat(64)}`;
const WORKSPACE_B = `sha256:${"b".repeat(64)}`;
const FINGERPRINT = `sha256:${"f".repeat(64)}`;

function session(overrides: Partial<CreatePersistentSessionInput> = {}): CreatePersistentSessionInput {
  return {
    provider: "agy",
    driverId: "agy.headless",
    workspaceIdentity: WORKSPACE_A,
    nativeConversationId: "agy-native-1",
    nativeIdentityVerified: true,
    modelPolicy: "provider_default",
    requestedModel: null,
    actualModel: null,
    effort: null,
    executionAccessProfile: {},
    policyRevision: "policy-v1",
    providerFingerprint: FINGERPRINT,
    origin: "known_native",
    sensitivity: "public",
    ...overrides
  };
}

describe("SessionService continuation semantics", () => {
  it("separates known-native Antigravity resume from unverified Gateway-created continuation", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const known = service.create(session({ gatewaySessionId: "agy-known" }));
      expect(service.requireContinuable(known.gatewaySessionId)).toMatchObject({
        nativeConversationId: "agy-native-1",
        origin: "known_native",
        nativeIdentityVerified: true,
        providerFingerprint: FINGERPRINT
      });

      const gatewayCreated = service.create(session({
        gatewaySessionId: "agy-gateway-created",
        nativeConversationId: undefined,
        nativeIdentityVerified: false,
        origin: "gateway_created"
      }));
      expect(() => service.requireContinuable(gatewayCreated.gatewaySessionId))
        .toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
      expect(service.get(gatewayCreated.gatewaySessionId)).toMatchObject({
        origin: "gateway_created",
        nativeIdentityVerified: false,
        providerFingerprint: FINGERPRINT
      });
    } finally {
      fixture.close();
    }
  });

  it("serializes continuation by provider and workspace across service instances", () => {
    const fixture = openFixtureStateStore();
    let secondStore: StateStore | undefined;
    try {
      const firstService = new SessionService(new SessionRepository(fixture.store));
      secondStore = StateStore.open({
        path: fixture.databasePath,
        clock: () => new Date("2026-07-11T00:00:00.000Z")
      });
      const secondService = new SessionService(new SessionRepository(secondStore));
      const first = firstService.create(session({ gatewaySessionId: "agy-workspace-a" }));
      const otherWorkspace = firstService.create(session({
        gatewaySessionId: "agy-workspace-b",
        workspaceIdentity: WORKSPACE_B,
        nativeConversationId: "agy-native-2"
      }));

      const lease = firstService.beginContinuation(first.gatewaySessionId);
      expect(() => secondService.beginContinuation(first.gatewaySessionId))
        .toThrowError(expect.objectContaining({ code: "session_busy" }));
      const independent = secondService.beginContinuation(otherWorkspace.gatewaySessionId);
      secondService.endContinuation(independent);
      firstService.endContinuation(lease);
      expect(() => secondService.beginContinuation(first.gatewaySessionId)).not.toThrow();
    } finally {
      secondStore?.close();
      fixture.close();
    }
  });

  it("serializes Gateway aliases that share one provider-native conversation", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const original = service.create(session({ gatewaySessionId: "agy-native-original" }));
      const alias = service.create(session({
        gatewaySessionId: "agy-native-alias",
        workspaceIdentity: WORKSPACE_B
      }));

      const lease = service.beginContinuation(original.gatewaySessionId);
      expect(() => service.beginContinuation(alias.gatewaySessionId))
        .toThrowError(expect.objectContaining({ code: "session_busy" }));
      expect(service.endContinuation(lease)).toBe(true);
      const aliasLease = service.beginContinuation(alias.gatewaySessionId);
      expect(aliasLease.session.gatewaySessionId).toBe(alias.gatewaySessionId);
      expect(service.endContinuation(aliasLease)).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it("never changes provider in place and creates cross-provider handoff as a new session", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const source = service.create(session({ gatewaySessionId: "source-agy" }));
      const handoff = service.createHandoff(source.gatewaySessionId, session({
        gatewaySessionId: "handoff-claude",
        provider: "claude",
        driverId: "claude.headless",
        nativeConversationId: undefined,
        nativeSessionId: "claude-native",
        contextManifestId: "context-handoff-1"
      }));

      expect(handoff).toMatchObject({
        gatewaySessionId: "handoff-claude",
        provider: "claude",
        contextManifestId: "context-handoff-1"
      });
      expect(service.get(source.gatewaySessionId)).toMatchObject({ provider: "agy" });
      expect(() => service.createHandoff(source.gatewaySessionId, session({
        gatewaySessionId: "missing-context",
        provider: "grok",
        driverId: "grok.headless",
        nativeConversationId: undefined,
        nativeSessionId: "grok-native",
        contextManifestId: undefined
      }))).toThrowError(expect.objectContaining({ code: "session_handoff_invalid" }));
    } finally {
      fixture.close();
    }
  });

  it("continues latest only within the exact provider/workspace identity", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      service.create(session({ gatewaySessionId: "latest-a" }));
      service.create(session({
        gatewaySessionId: "latest-b",
        workspaceIdentity: WORKSPACE_B,
        nativeConversationId: "agy-native-b"
      }));

      const latest = service.beginContinueLatest("agy", WORKSPACE_A);
      expect(latest.session.gatewaySessionId).toBe("latest-a");
      expect(() => service.beginContinueLatest("agy", WORKSPACE_A))
        .toThrowError(expect.objectContaining({ code: "session_busy" }));
      service.endContinuation(latest);
      expect(service.beginContinueLatest("agy", WORKSPACE_B).session.gatewaySessionId).toBe("latest-b");
    } finally {
      fixture.close();
    }
  });
});
