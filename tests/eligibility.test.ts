import { describe, expect, it } from "vitest";

import { checkEligibility, type EligibilityInput, type ExecutionCandidate } from "../src/execution/eligibility.js";

function candidate(overrides: Partial<ExecutionCandidate> = {}): ExecutionCandidate {
  return {
    provider: "codex",
    operationId: "codex.request",
    driverId: "codex.exec_review",
    availability: "available",
    authentication: "ready",
    requestedModelEligibility: "eligible",
    access: { fullAccess: false },
    nativeFallbackControl: "verified_absent",
    actualModelVerification: true,
    ...overrides
  };
}

function input(overrides: Partial<EligibilityInput> = {}): EligibilityInput {
  return {
    access: "workspace_write",
    modelPolicy: "provider_default",
    enabledProviders: ["codex"],
    ...overrides
  };
}

describe("execution eligibility", () => {
  it("admits a verified, exposed, authenticated driver under the caller access", () => {
    expect(checkEligibility(candidate(), input())).toBeUndefined();
  });

  it.each([
    ["availability_unavailable", "capability_unavailable", { availability: "unavailable" as const }],
    ["authentication_required", "authentication_required", { authentication: "missing" as const }]
  ])("refuses a candidate with %s", (reason, code, overrides) => {
    expect(checkEligibility(candidate(overrides), input())).toMatchObject({ reason, code });
  });

  it("refuses a provider the configuration disabled", () => {
    expect(checkEligibility(candidate(), input({ enabledProviders: ["claude"] })))
      .toMatchObject({ reason: "provider_denied", code: "policy_denied" });
  });

  it("refuses an exact model binding the driver cannot verify", () => {
    expect(checkEligibility(
      candidate({ nativeFallbackControl: "unknown" }),
      input({ modelPolicy: "exact", requestedModel: "gpt-6" })
    )).toMatchObject({ reason: "exact_model_binding_unverifiable", code: "model_binding_unverifiable" });
    expect(checkEligibility(
      candidate({ requestedModelEligibility: "invalid" }),
      input({ modelPolicy: "exact", requestedModel: "gpt-6" })
    )).toMatchObject({ reason: "model_unavailable", code: "model_unavailable" });
  });

  it("refuses full_access on a driver that has no native full-access mode", () => {
    // Only Antigravity's driver descriptor carries access.fullAccess === true;
    // every other candidate must be refused when the caller asks for full_access.
    expect(checkEligibility(candidate({ access: { fullAccess: false } }), input({ access: "full_access" })))
      .toMatchObject({ reason: "access_unsupported", code: "policy_denied" });
    expect(checkEligibility(candidate({ access: { fullAccess: true } }), input({ access: "full_access" })))
      .toBeUndefined();
  });

  it("never substitutes a different provider for the one the caller named", () => {
    // Eligibility answers one question about one candidate, so a refusal is a
    // refusal — it can never return another provider's candidate instead.
    const rejection = checkEligibility(candidate({ availability: "unavailable" }), input());
    expect(rejection).toMatchObject({ provider: "codex", operationId: "codex.request" });
  });
});
