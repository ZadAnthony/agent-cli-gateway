import { describe, expect, it } from "vitest";

import { driverEligibilityForAccess, driverEnforcementMatrix, type MatrixDriverId } from "../src/policy/enforcementMatrix.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import type { NetworkDomain } from "../src/policy/types.js";

const drivers = Object.keys(driverEnforcementMatrix) as MatrixDriverId[];
const domains: NetworkDomain[] = ["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"];
const networkExpectations = {
  "claude.headless": [["adapter_selection"], ["unenforceable"], ["adapter_selection", "unenforceable"], ["provider_policy"]],
  "claude.mcp": [["adapter_selection"], ["unenforceable"], ["adapter_selection", "unenforceable"], ["gated"]],
  "codex.exec_review": [["adapter_selection"], ["unenforceable"], ["adapter_selection", "gated"], ["gated"]],
  "codex.app_server": [["adapter_selection"], ["unenforceable"], ["adapter_selection", "gated"], ["gated"]],
  "grok.headless": [["adapter_selection"], ["unenforceable"], ["adapter_selection", "unenforceable"], ["gated"]],
  "grok.acp": [["adapter_selection"], ["unenforceable"], ["adapter_selection", "unenforceable"], ["gated"]],
  "agy.headless": [["adapter_selection"], ["unenforceable"], ["adapter_selection", "unenforceable"], ["unenforceable"]]
} as const;

describe("baseline network enforcement matrix", () => {
  it.each(drivers.flatMap(driverId => domains.map((domain, index) => [driverId, domain, index] as const)))(
    "matches the approved network cell for %s / %s",
    (driverId, domain, index) => {
      const cell = driverEnforcementMatrix[driverId].network[domain];
      expect(cell.layers).toEqual(networkExpectations[driverId][index]);
      expect(cell.enforcement).toBe(networkExpectations[driverId][index].includes("provider_policy") ? "provider_policy" : networkExpectations[driverId][index].length === 1 && networkExpectations[driverId][index][0] === "adapter_selection" ? "gateway_enforced" : "unenforced");
    }
  );

  it("marks gateway discovery as Gateway-enforced and provider control as unenforceable for every spawned driver", () => {
    for (const driverId of drivers) {
      expect(driverEnforcementMatrix[driverId].network.gatewayDiscoveryEgress).toMatchObject({ enforcement: "gateway_enforced" });
      expect(driverEnforcementMatrix[driverId].network.providerControlEgress).toMatchObject({ enforcement: "unenforced" });
    }
  });

  it("rejects strict provider-control denial for every hosted driver", () => {
    for (const driverId of drivers) {
      const policy = normalizeExecutionPolicy({ network: { providerControlEgress: "deny" } }, { provider: driverEnforcementMatrix[driverId].provider });
      expect(driverEligibilityForAccess(driverId, policy)).toMatchObject({ eligible: false, code: "policy_denied" });
    }
  });

  it("requires OS enforcement rather than provider policy when strict network isolation is requested", () => {
    for (const driverId of drivers) {
      const policy = normalizeExecutionPolicy({
        requiredSandboxStrength: "os_enforced",
        network: { agentToolEgress: "deny" }
      }, { provider: driverEnforcementMatrix[driverId].provider });
      const result = driverEligibilityForAccess(driverId, policy);

      expect(result).toMatchObject({ eligible: false, code: "policy_denied" });
    }
  });

  it("allows provider-policy tool denial only when OS enforcement was not requested", () => {
    const policy = normalizeExecutionPolicy({ network: { agentToolEgress: "deny" } }, { provider: "claude" });

    expect(driverEligibilityForAccess("claude.headless", policy)).toMatchObject({
      eligible: true,
      enforcement: { network: { agentToolEgress: "provider_policy" } }
    });
  });
});
