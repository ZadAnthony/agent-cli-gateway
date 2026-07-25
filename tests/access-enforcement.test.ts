import { describe, expect, it } from "vitest";

import { driverEligibilityForAccess, driverEnforcementMatrix, type MatrixDriverId } from "../src/policy/enforcementMatrix.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";

const drivers = Object.keys(driverEnforcementMatrix) as MatrixDriverId[];

const accessExpectations = {
  "claude.headless": [["adapter_selection", "provider_policy"], ["gated"], ["provider_policy"], ["provider_policy"], ["provider_policy"], ["provider_policy"]],
  "claude.mcp": [["gated"], ["gated"], ["gated"], ["gated"], ["gated"], ["gated"]],
  "codex.exec_review": [["adapter_selection", "gated"], ["provider_policy"], ["provider_policy"], ["provider_policy"], ["gated"], ["gated"]],
  "codex.app_server": [["adapter_selection", "gated"], ["provider_policy"], ["provider_policy"], ["provider_policy"], ["gated"], ["gated"]],
  "grok.headless": [["gated"], ["gated"], ["provider_policy"], ["provider_policy"], ["gated"], ["gated"]],
  "grok.acp": [["gated"], ["gated"], ["provider_policy"], ["unenforceable"], ["gated"], ["gated"]],
  "agy.headless": [["adapter_selection", "unenforceable"], ["unenforceable"], ["gated"], ["unenforceable"], ["unenforceable"], ["unenforceable"]]
} as const;
const accessKeys = ["workspaceScope", "ambientConfig", "memory", "toolPolicy", "sandbox", "writableRoots"] as const;

describe("baseline access enforcement matrix", () => {
  it.each(drivers)("matches every approved access matrix cell for %s", driverId => {
    const profile = driverEnforcementMatrix[driverId].access;
    for (const [index, key] of accessKeys.entries()) {
      expect(profile[key].layers).toEqual(accessExpectations[driverId][index]);
      expect(profile[key].enforcement).toBe(accessExpectations[driverId][index].includes("provider_policy") ? "provider_policy" : "unenforced");
    }
  });

  it("uses agent-tool egress allow for public/internal zero-config access and rejects Gated defaults", () => {
    for (const driverId of drivers) {
      const policy = normalizeExecutionPolicy({}, { provider: driverEnforcementMatrix[driverId].provider });
      expect(policy.network.agentToolEgress).toBe("allow");
      if (driverId === "claude.mcp" || driverId === "agy.headless") {
        expect(driverEligibilityForAccess(driverId, policy)).toMatchObject({ eligible: false });
      } else {
        expect(driverEligibilityForAccess(driverId, policy)).toMatchObject({ eligible: true });
      }
    }
  });

  it("requires the per-invocation acknowledgement for Antigravity native memory", () => {
    const policy = normalizeExecutionPolicy({}, { provider: "agy" });

    expect(driverEligibilityForAccess("agy.headless", policy)).toMatchObject({
      eligible: false,
      code: "host_privilege_acknowledgement_required"
    });
    expect(driverEligibilityForAccess("agy.headless", { ...policy, riskAcknowledgement: "host_privileged_native_memory" }))
      .toMatchObject({ eligible: true });
  });

  it("makes sensitive automatic access fail closed for drivers without minimal config, disabled memory, and denied tool egress", () => {
    for (const driverId of drivers) {
      const policy = normalizeExecutionPolicy({ sensitivity: "sensitive" }, { provider: driverEnforcementMatrix[driverId].provider });
      const result = driverEligibilityForAccess(driverId, policy);

      expect(policy).toMatchObject({ ambientConfig: "minimal", memory: "disabled", network: { agentToolEgress: "deny" } });
      expect(result).toMatchObject({ eligible: false, code: "capability_gated" });
    }
  });

  it("rejects Gated and unenforceable access cells for OS-enforced boundaries", () => {
    const policy = normalizeExecutionPolicy({ requiredSandboxStrength: "os_enforced" });

    for (const driverId of drivers) {
      const result = driverEligibilityForAccess(driverId, policy);
      expect(result).toMatchObject({ eligible: false, code: "policy_denied" });
    }
  });

  it("limits both Grok drivers to the canonical workspace scope", () => {
    for (const driverId of ["grok.headless", "grok.acp"] as const) {
      expect(driverEnforcementMatrix[driverId].descriptor.supports.workspaceScope).toEqual(["workspace"]);
      const policy = normalizeExecutionPolicy({ workspaceScope: "workspace_plus" }, { provider: "grok" });
      expect(driverEligibilityForAccess(driverId, policy)).toMatchObject({
        eligible: false,
        code: "policy_denied"
      });
    }
  });

  it("keeps Antigravity writable-root boundaries unenforceable", () => {
    const policy = normalizeExecutionPolicy({
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      writableRoots: ["/workspace"],
      riskAcknowledgement: "host_privileged_native_memory"
    }, { provider: "agy" });

    expect(driverEligibilityForAccess("agy.headless", policy)).toMatchObject({ eligible: false, code: "policy_denied" });
  });

  it("rejects non-empty allow and deny restrictions for gated and unenforceable tool-policy cells", () => {
    for (const driverId of ["claude.mcp", "grok.acp", "agy.headless"] as const) {
      const acknowledged = driverId === "agy.headless" ? { riskAcknowledgement: "host_privileged_native_memory" as const } : {};
      const policy = normalizeExecutionPolicy({ toolAllowlist: ["request"], ...acknowledged }, { provider: driverEnforcementMatrix[driverId].provider });
      expect(driverEligibilityForAccess(driverId, policy)).toMatchObject({ eligible: false, code: "policy_denied" });
    }
  });
});
