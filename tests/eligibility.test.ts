import { describe, expect, it } from "vitest";

import { checkEligibility, type EligibilityInput, type ExecutionCandidate } from "../src/execution/eligibility.js";
import { driverEnforcementMatrix } from "../src/policy/enforcementMatrix.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";

function candidate(overrides: Partial<ExecutionCandidate> = {}): ExecutionCandidate {
  return {
    provider: "codex",
    operationId: "codex.request",
    driverId: "codex.exec_review",
    availability: "available",
    maturity: "stable",
    driverMaturity: "stable",
    disposition: "exposed",
    registered: true,
    authentication: "ready",
    requestedModelEligibility: "eligible",
    inputModalities: ["text"],
    operationRequirements: { sideEffect: "read_only", workspaceScope: "none", networkDomains: [], tools: [] },
    policyDescriptor: driverEnforcementMatrix["codex.exec_review"].descriptor,
    nativeFallbackControl: "verified_absent",
    actualModelVerification: true,
    ...overrides
  };
}

function input(overrides: Partial<EligibilityInput> = {}): EligibilityInput {
  return {
    policy: normalizeExecutionPolicy({}, { provider: "codex" }),
    requiredInputModalities: ["text"],
    modelPolicy: "provider_default",
    enabledProviders: ["codex"],
    experimentalOperationOptIns: [],
    ...overrides
  };
}

describe("execution eligibility", () => {
  it("admits a verified, exposed, authenticated driver under the caller policy", () => {
    expect(checkEligibility(candidate(), input())).toBeUndefined();
  });

  it.each([
    ["availability_unavailable", "capability_unavailable", { availability: "unavailable" as const }],
    ["maturity_gated", "capability_gated", { maturity: "gated" as const }],
    ["operation_unexposed", "capability_unavailable", { disposition: "catalog_only" as const }],
    ["operation_unexposed", "capability_unavailable", { registered: false }],
    ["experimental_opt_in_required", "capability_gated", { maturity: "experimental" as const }],
    ["authentication_required", "authentication_required", { authentication: "missing" as const }],
    ["input_modality_unsupported", "capability_unavailable", { inputModalities: [] }],
    ["candidate_policy_mismatch", "capability_unavailable", { driverId: "codex.other" }]
  ])("refuses a candidate with %s", (reason, code, overrides) => {
    expect(checkEligibility(candidate(overrides), input())).toMatchObject({ reason, code });
  });

  it("refuses a provider the configuration disabled", () => {
    expect(checkEligibility(candidate(), input({ enabledProviders: ["claude"] })))
      .toMatchObject({ reason: "provider_denied", code: "policy_denied" });
  });

  it("admits an experimental operation only for its exact operation-id opt-in", () => {
    const experimental = candidate({ maturity: "experimental" });
    expect(checkEligibility(experimental, input({ experimentalOperationOptIns: ["codex.other"] })))
      .toMatchObject({ reason: "experimental_opt_in_required" });
    expect(checkEligibility(experimental, input({ experimentalOperationOptIns: ["codex.request"] })))
      .toBeUndefined();
  });

  it("refuses an exact model binding the driver cannot verify", () => {
    expect(checkEligibility(
      candidate({ nativeFallbackControl: "unknown" }),
      input({ modelPolicy: "exact", requestedModel: "gpt-6" })
    )).toMatchObject({ reason: "exact_model_binding_unverifiable", code: "model_binding_unverifiable" });
    expect(checkEligibility(
      candidate({ requestedModelEligibility: "ineligible" }),
      input({ modelPolicy: "exact", requestedModel: "gpt-6" })
    )).toMatchObject({ reason: "model_unavailable", code: "model_unavailable" });
  });

  it("refuses trusted operation requirements the caller policy does not authorize", () => {
    expect(checkEligibility(
      candidate({
        operationRequirements: {
          sideEffect: "external_write", workspaceScope: "none", networkDomains: [], tools: []
        }
      }),
      input()
    )).toMatchObject({ reason: "operation_requirements_exceed_policy", code: "policy_denied" });
  });

  it("never substitutes a different provider for the one the caller named", () => {
    // Eligibility answers one question about one candidate, so a refusal is a
    // refusal — it can never return another provider's candidate instead.
    const rejection = checkEligibility(candidate({ availability: "unavailable" }), input());
    expect(rejection).toMatchObject({ provider: "codex", operationId: "codex.request" });
  });
});
