import { describe, expect, it } from "vitest";

import {
  PersistencePolicyError,
  resolvePersistencePolicy as resolveRawPersistencePolicy,
  type PersistenceEvidence,
  type PersistenceResolutionInput
} from "../src/persistence/policy.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";

const ACTIVE_ACCOUNT = { mode: "zero-retention", identity: "account-prod" } as const;

function resolvePersistencePolicy(
  input: Omit<PersistenceResolutionInput, "operationId" | "commandSurface"> &
    Partial<Pick<PersistenceResolutionInput, "operationId" | "commandSurface">>
) {
  const operationId = input.operationId ?? `${input.provider}.request`;
  const commandSurface = input.commandSurface ?? (
    input.provider === "codex" ? "codex.exec" : input.provider === "claude" ? "claude.print" : `${input.provider}.print`
  );
  return resolveRawPersistencePolicy({ ...input, operationId, commandSurface } as PersistenceResolutionInput);
}

function evidence(overrides: Partial<PersistenceEvidence> = {}): PersistenceEvidence {
  return {
    provider: "codex",
    driverId: "codex.exec_review",
    operationId: "codex.request",
    commandSurface: "codex.exec",
    driverRevision: "driver-r1",
    fingerprint: "fingerprint-r1",
    observedAt: "2026-07-11T00:00:00.000Z",
    localSuppression: { kind: "argv", flag: "--ephemeral" },
    serviceRetention: {
      contractualNoRetention: false,
      accountMode: "default",
      accountIdentity: "account-prod"
    },
    ...overrides
  };
}

describe("resolvePersistencePolicy", () => {
  it.each([
    ["sensitive", "auto"],
    ["sensitive", "ephemeral"],
    ["sensitive", "durable"],
    ["restricted", "auto"],
    ["restricted", "ephemeral"],
    ["restricted", "durable"]
  ] as const)("gates %s %s persistence before evidence and retention resolution", (sensitivity, gatewayPersistenceMode) => {
    expect(() => resolvePersistencePolicy({
      provider: "codex",
      driverId: "codex.exec_review",
      driverRevision: "driver-r1",
      fingerprint: "fingerprint-r1",
      policy: normalizeExecutionPolicy({
        sensitivity,
        gatewayPersistenceMode,
        acknowledgeSensitiveStorage: true,
        acknowledgeProviderServiceRetention: true,
        providerLocalPersistencePolicy: "require_suppressed",
        providerServiceRetentionPolicy: "require_no_retention"
      }, { provider: "codex" }),
      authenticatedAccount: null,
      evidence: { ...evidence(), observedAt: "not-an-iso-date" }
    })).toThrowError(expect.objectContaining({ code: "capability_gated" }));
  });

  it.each([
    ["claude", "claude.headless", "--no-session-persistence"],
    ["codex", "codex.exec_review", "--ephemeral"]
  ] as const)("uses only the proven suppression flag for %s", (provider, driverId, flag) => {
    const result = resolvePersistencePolicy({
      provider, driverId, driverRevision: "driver-r1", fingerprint: "fingerprint-r1",
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider }),
      authenticatedAccount: ACTIVE_ACCOUNT,
      evidence: evidence({
        provider,
        driverId,
        operationId: `${provider}.request`,
        commandSurface: provider === "codex" ? "codex.exec" : "claude.print",
        localSuppression: { kind: "argv", flag }
      })
    });
    expect(result.additionalArgv).toEqual([flag]);
    expect(result.providerLocalPersistence).toBe("suppressed");
  });

  it("rejects renamed, invented, or provider-mismatched suppression flags", () => {
    for (const item of [
      evidence({ localSuppression: { kind: "argv", flag: "--no-persist" } }),
      evidence({
        provider: "grok", driverId: "grok.headless", operationId: "grok.request", commandSurface: "grok.print",
        localSuppression: { kind: "argv", flag: "--ephemeral" }
      }),
      evidence({
        provider: "claude", driverId: "claude.headless", operationId: "claude.request", commandSurface: "claude.print",
        localSuppression: { kind: "argv", flag: "--ephemeral" }
      })
    ]) {
      expect(() => resolvePersistencePolicy({
        provider: item.provider,
        driverId: item.driverId,
        driverRevision: item.driverRevision,
        fingerprint: item.fingerprint,
        policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: item.provider }),
        authenticatedAccount: ACTIVE_ACCOUNT,
        evidence: item
      })).toThrowError(expect.objectContaining({ code: "invalid_evidence" }));
    }
  });

  it("fails require_suppressed closed for stale, missing, or wrong-driver evidence", () => {
    const policy = normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "codex" });
    for (const input of [
      { evidence: undefined },
      { evidence: evidence({ fingerprint: "stale" }) },
      { evidence: evidence({ driverId: "codex.app_server" }) },
      { evidence: evidence({ driverRevision: "stale-revision" }) }
    ]) {
      expect(() => resolvePersistencePolicy({
        provider: "codex", driverId: "codex.exec_review", driverRevision: "driver-r1",
        fingerprint: "fingerprint-r1", policy, authenticatedAccount: ACTIVE_ACCOUNT, ...input
      })).toThrowError(expect.objectContaining({ code: "suppression_unavailable" }));
    }
  });

  it("rejects unknown, nested, and renamed suppression evidence fields", () => {
    const malformed = [
      { ...evidence(), futureField: "UNKNOWN_CANARY" },
      { ...evidence(), localSuppression: { kind: "argv", flag: "--ephemeral", nested: { token: "CANARY" } } },
      { ...evidence(), localSuppression: undefined, suppressionFlag: "--ephemeral" }
    ];
    for (const item of malformed) {
      expect(() => resolvePersistencePolicy({
        provider: "codex", driverId: "codex.exec_review", driverRevision: "driver-r1",
        fingerprint: "fingerprint-r1",
        policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "codex" }),
        authenticatedAccount: ACTIVE_ACCOUNT,
        evidence: item as PersistenceEvidence
      })).toThrowError(expect.objectContaining({ code: "invalid_evidence" }));
    }
  });

  it("warns without claiming suppression for suppress_if_supported", () => {
    const result = resolvePersistencePolicy({
      provider: "grok", driverId: "grok.headless", driverRevision: "driver-r1", fingerprint: "fingerprint-r1",
      policy: normalizeExecutionPolicy({
        sensitivity: "internal",
        providerLocalPersistencePolicy: "suppress_if_supported"
      }, { provider: "grok" }),
      authenticatedAccount: ACTIVE_ACCOUNT
    });
    expect(result).toMatchObject({ providerLocalPersistence: "unknown", additionalArgv: [] });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "provider_persistence_suppression_unavailable" }));
  });

  it("requires exact contractual evidence for no-retention", () => {
    const policy = normalizeExecutionPolicy({
      sensitivity: "internal",
      providerLocalPersistencePolicy: "native",
      providerServiceRetentionPolicy: "require_no_retention"
    }, { provider: "codex" });
    expect(() => resolvePersistencePolicy({
      provider: "codex", driverId: "codex.exec_review", driverRevision: "driver-r1",
      fingerprint: "fingerprint-r1", policy, authenticatedAccount: ACTIVE_ACCOUNT,
      evidence: evidence({ serviceRetention: {
        contractualNoRetention: false,
        accountMode: "default",
        accountIdentity: "account-prod"
      } })
    })).toThrowError(expect.objectContaining({ code: "no_retention_unavailable" }));

    expect(resolvePersistencePolicy({
      provider: "codex", driverId: "codex.exec_review", operationId: "codex.request", commandSurface: "codex.exec",
      driverRevision: "driver-r1",
      fingerprint: "fingerprint-r1", policy, authenticatedAccount: ACTIVE_ACCOUNT,
      evidence: evidence({ serviceRetention: {
        contractualNoRetention: true,
        accountMode: "zero-retention",
        accountIdentity: "account-prod"
      } })
    }).evidence.service).toMatchObject({
      accountMode: "zero-retention",
      accountIdentityHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
  });

  it("fails no-retention closed when the authenticated account identity is unknown or mismatched", () => {
    const policy = normalizeExecutionPolicy({
      sensitivity: "internal",
      providerLocalPersistencePolicy: "native",
      providerServiceRetentionPolicy: "require_no_retention"
    }, { provider: "codex" });
    const exact = evidence({ serviceRetention: {
      contractualNoRetention: true,
      accountMode: "zero-retention",
      accountIdentity: "account-prod"
    } });

    for (const authenticatedAccount of [
      null,
      { mode: "unknown", identity: "account-prod" },
      { mode: "zero-retention", identity: "account-other" },
      { mode: "enterprise", identity: "account-prod" }
    ]) {
      expect(() => resolvePersistencePolicy({
        provider: "codex",
        driverId: "codex.exec_review",
        driverRevision: "driver-r1",
        fingerprint: "fingerprint-r1",
        policy,
        authenticatedAccount,
        evidence: exact
      })).toThrowError(expect.objectContaining({ code: "no_retention_unavailable" }));
    }
  });

  it("does not let acknowledgement unlock restricted execution", () => {
    const base = {
      sensitivity: "restricted" as const,
      providerLocalPersistencePolicy: "native" as const,
      providerServiceRetentionPolicy: "accept_provider_terms" as const
    };
    expect(() => resolvePersistencePolicy({
      provider: "grok", driverId: "grok.headless", driverRevision: "driver-r1", fingerprint: "fingerprint-r1",
      policy: normalizeExecutionPolicy(base, { provider: "grok" }), authenticatedAccount: ACTIVE_ACCOUNT
    })).toThrowError(expect.objectContaining({ code: "capability_gated" }));
    expect(() => resolvePersistencePolicy({
      provider: "grok", driverId: "grok.headless", driverRevision: "driver-r1", fingerprint: "fingerprint-r1",
      policy: normalizeExecutionPolicy({ ...base, acknowledgeProviderServiceRetention: true }, { provider: "grok" }),
      authenticatedAccount: ACTIVE_ACCOUNT
    })).toThrowError(expect.objectContaining({ code: "capability_gated" }));
  });

  it("fails impossible ephemeral work before resolution", () => {
    expect(() => resolvePersistencePolicy({
      provider: "codex", driverId: "codex.exec_review", driverRevision: "driver-r1", fingerprint: "fingerprint-r1",
      policy: normalizeExecutionPolicy({ gatewayPersistenceMode: "ephemeral", requiresDurablePersistence: true }, { provider: "codex" }),
      authenticatedAccount: ACTIVE_ACCOUNT
    })).toThrowError(expect.objectContaining({ code: "persistence_required" }));
  });

  it("exports typed policy failures", () => {
    expect(PersistencePolicyError).toBeTypeOf("function");
  });
});
