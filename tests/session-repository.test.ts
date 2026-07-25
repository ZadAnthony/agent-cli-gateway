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
    executionAccessProfile: { workspaceScope: "workspace" },
    policyRevision: "policy-v1",
    providerFingerprint: FINGERPRINT,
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
});
