import { describe, expect, it } from "vitest";

import { evaluateDriverPolicy } from "../src/policy/evaluate.js";
import {
  defaultExecutionPolicy,
  normalizeExecutionPolicy,
  parseNormalizedExecutionPolicy,
  type DriverPolicyDescriptor
} from "../src/policy/normalize.js";

const networkDomains = ["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"] as const;

const agyDescriptor = (): DriverPolicyDescriptor => ({
  provider: "agy",
  driverId: "agy.headless",
  hostPrivileged: true,
  supports: {
    ambientConfig: ["native"],
    memory: ["native"],
    sandboxStrength: ["none"],
    providerLocalPersistence: "unavailable",
    providerServiceNoRetention: false,
    networkDenial: [],
    networkEnforcement: {},
    toolPolicy: "unenforced",
    knownTools: [],
    writableRoots: "unenforced"
  }
} as unknown as DriverPolicyDescriptor);

function verifiedDescriptor(overrides: Partial<DriverPolicyDescriptor["supports"]> = {}): DriverPolicyDescriptor {
  return {
    provider: "codex",
    driverId: "codex.exec",
    supports: {
      workspaceScope: ["none", "explicit_paths", "workspace", "workspace_plus"],
      ambientConfig: ["isolated", "minimal", "native"],
      memory: ["disabled", "session_only", "native"],
      sandboxStrength: ["none", "provider_policy", "os_enforced"],
      providerLocalPersistence: "supported",
      providerServiceNoRetention: true,
      networkDenial: [...networkDomains],
      networkEnforcement: Object.fromEntries(networkDomains.map(domain => [domain, "provider_policy"])),
      toolPolicy: "provider_policy",
      knownTools: ["request", "review"],
      writableRoots: "provider_policy",
      ...overrides
    }
  } as unknown as DriverPolicyDescriptor;
}

describe("v1 driver policy evaluation", () => {
  it.each([
    ["sensitive", "auto"],
    ["sensitive", "ephemeral"],
    ["sensitive", "durable"],
    ["restricted", "auto"],
    ["restricted", "ephemeral"],
    ["restricted", "durable"]
  ] as const)("gates %s execution with %s persistence even when acknowledged", (sensitivity, gatewayPersistenceMode) => {
    const result = evaluateDriverPolicy(verifiedDescriptor(), normalizeExecutionPolicy({
      sensitivity,
      gatewayPersistenceMode,
      acknowledgeSensitiveStorage: true,
      acknowledgeProviderServiceRetention: true,
      providerLocalPersistencePolicy: "native",
      providerServiceRetentionPolicy: "accept_provider_terms"
    }, { provider: "codex" }));

    expect(result).toMatchObject({ eligible: false, code: "capability_gated" });
  });

  it("uses candidate-specific defaults for fresh and continuation operations", () => {
    expect(normalizeExecutionPolicy({}, { provider: "codex", continuation: false })).toMatchObject({ memory: "disabled" });
    expect(normalizeExecutionPolicy({}, { provider: "grok", continuation: true })).toMatchObject({ memory: "session_only" });
    expect(normalizeExecutionPolicy({}, { provider: "agy", continuation: false })).toMatchObject({ memory: "native" });
  });

  it("keeps the full-access marker opt-in and binds it only to unrestricted Antigravity policy", () => {
    const ordinary = normalizeExecutionPolicy({
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external"
    }, { provider: "agy" });
    expect(ordinary).not.toHaveProperty("nativePermissions");
    // Persisted policies created before this marker existed remain canonical.
    expect(parseNormalizedExecutionPolicy(structuredClone(ordinary))).toEqual(ordinary);

    const full = normalizeExecutionPolicy({
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external",
      nativePermissions: "full_access",
      riskAcknowledgement: "host_privileged_native_memory"
    }, { provider: "agy" });
    expect(full).toMatchObject({
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external",
      nativePermissions: "full_access"
    });
    expect(evaluateDriverPolicy(agyDescriptor(), full)).toMatchObject({ eligible: true });
    expect(evaluateDriverPolicy(verifiedDescriptor(), full)).toMatchObject({
      eligible: false,
      code: "policy_denied"
    });

    const mismatched = normalizeExecutionPolicy({
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      nativePermissions: "full_access",
      riskAcknowledgement: "host_privileged_native_memory"
    }, { provider: "agy" });
    expect(evaluateDriverPolicy(agyDescriptor(), mismatched)).toMatchObject({
      eligible: false,
      code: "policy_denied"
    });
  });

  it("rejects Antigravity when explicit memory isolation is requested", () => {
    const result = evaluateDriverPolicy(agyDescriptor(), { ...defaultExecutionPolicy(), memory: "disabled" });

    expect(result).toMatchObject({ eligible: false, code: "policy_denied" });
  });

  it("requires host privilege acknowledgement per invocation without persisting it in config", () => {
    const policy = normalizeExecutionPolicy({}, { provider: "agy", continuation: false });

    expect(evaluateDriverPolicy(agyDescriptor(), policy)).toMatchObject({
      eligible: false,
      code: "host_privilege_acknowledgement_required"
    });
    expect(evaluateDriverPolicy(agyDescriptor(), { ...policy, riskAcknowledgement: "host_privileged_native_memory" })).toMatchObject({
      eligible: true
    });
  });

  it("does not downgrade caller persistence or network requirements", () => {
    const policy = normalizeExecutionPolicy({
      gatewayPersistenceMode: "durable",
      network: { agentToolEgress: "deny" }
    }, { provider: "codex", continuation: false, sensitivity: "sensitive" });

    expect(policy).toMatchObject({ gatewayPersistenceMode: "durable", network: { agentToolEgress: "deny" } });
  });

  it("does not weaken sensitive automatic isolation defaults", () => {
    const policy = normalizeExecutionPolicy({
      ambientConfig: "native",
      memory: "native",
      network: { agentToolEgress: "allow" }
    }, { provider: "codex", continuation: false, sensitivity: "sensitive" });

    expect(policy).toMatchObject({
      ambientConfig: "minimal",
      memory: "disabled",
      network: { agentToolEgress: "deny" }
    });
  });

  it("rejects provider-policy network denial when OS enforcement is required", () => {
    const policy = normalizeExecutionPolicy({
      requiredSandboxStrength: "os_enforced",
      network: { modelEgress: "deny" }
    });

    expect(evaluateDriverPolicy(verifiedDescriptor(), policy)).toMatchObject({ eligible: false, code: "policy_denied" });
  });

  it("accepts OS-enforced network denial when the exact domain is proven", () => {
    const policy = normalizeExecutionPolicy({
      requiredSandboxStrength: "os_enforced",
      network: { modelEgress: "deny" }
    });
    const descriptor = verifiedDescriptor({
      networkEnforcement: { modelEgress: "os_sandbox" }
    } as never);

    expect(evaluateDriverPolicy(descriptor, policy)).toMatchObject({
      eligible: true,
      enforcement: { network: { modelEgress: "os_sandbox" } }
    });
  });

  it("rejects bounded workspace writes without fingerprinted writable-root enforcement", () => {
    const policy = normalizeExecutionPolicy({
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      writableRoots: ["~/workspace"],
      requiredSandboxStrength: "provider_policy"
    });

    expect(evaluateDriverPolicy(verifiedDescriptor({ writableRoots: "unenforced" } as never), policy)).toMatchObject({
      eligible: false,
      code: "policy_denied"
    });
  });

  it("allows a rootless native workspace-write request without claiming containment", () => {
    const policy = normalizeExecutionPolicy({
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      requiredSandboxStrength: "provider_policy"
    });

    expect(policy.writableRoots).toEqual([]);
    expect(evaluateDriverPolicy(verifiedDescriptor({ writableRoots: "unenforced" } as never), policy))
      .toMatchObject({ eligible: true });
  });

  it("rejects Antigravity bounded workspace writes because its baseline root boundary is unenforceable", () => {
    const policy = normalizeExecutionPolicy({
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      writableRoots: ["~/workspace"],
      riskAcknowledgement: "host_privileged_native_memory"
    }, { provider: "agy" });

    expect(evaluateDriverPolicy(agyDescriptor(), policy)).toMatchObject({ eligible: false, code: "policy_denied" });
  });

  it.each(["sensitive", "restricted"] as const)("rejects %s ephemeral snapshots without storage acknowledgement", sensitivity => {
    const policy = normalizeExecutionPolicy({ sensitivity, inputMaterialization: "snapshot" });

    expect(policy.gatewayPersistence).toBe("ephemeral");
    expect(evaluateDriverPolicy(verifiedDescriptor(), policy)).toMatchObject({ eligible: false, code: "capability_gated" });
  });

  it("does not let acknowledgement unlock restricted provider retention", () => {
    const withoutAcknowledgement = normalizeExecutionPolicy({
      sensitivity: "restricted",
      providerServiceRetentionPolicy: "accept_provider_terms"
    });
    const acknowledged = normalizeExecutionPolicy({
      sensitivity: "restricted",
      providerServiceRetentionPolicy: "accept_provider_terms",
      acknowledgeProviderServiceRetention: true
    });

    expect(evaluateDriverPolicy(verifiedDescriptor(), withoutAcknowledgement)).toMatchObject({ eligible: false, code: "capability_gated" });
    expect(evaluateDriverPolicy(verifiedDescriptor(), acknowledged)).toMatchObject({ eligible: false, code: "capability_gated" });
  });

  it("rejects invalid and unknown runtime network policy input", () => {
    expect(() => normalizeExecutionPolicy({ network: { modelEgress: "local_only" } } as never)).toThrow();
    expect(() => normalizeExecutionPolicy({ network: { agentToolEgress: "invalid" } } as never)).toThrow();
    expect(() => normalizeExecutionPolicy({ network: { unknownDomain: "deny" } } as never)).toThrow();
    expect(() => normalizeExecutionPolicy({ unknownPolicyField: true } as never)).toThrow();
  });

  it("rejects contradictory normalized derived facts", () => {
    const normalized = normalizeExecutionPolicy({ gatewayPersistenceMode: "ephemeral" });
    expect(() => parseNormalizedExecutionPolicy({
      ...normalized,
      gatewayPersistence: "durable"
    })).toThrow();
    expect(() => parseNormalizedExecutionPolicy({
      ...normalizeExecutionPolicy({ sensitivity: "sensitive" }),
      memory: "native"
    })).toThrow();
    expect(parseNormalizedExecutionPolicy(normalized)).toEqual(normalized);
  });

  it("fails closed for unknown required tool ids and unenforceable caller restrictions", () => {
    const unknownRequired = normalizeExecutionPolicy({ toolAllowlist: ["unknown.tool"] });
    const restricted = normalizeExecutionPolicy({ toolDenylist: ["request"] });

    expect(evaluateDriverPolicy(verifiedDescriptor(), unknownRequired)).toMatchObject({ eligible: false, code: "policy_denied" });
    expect(evaluateDriverPolicy(agyDescriptor(), { ...restricted, riskAcknowledgement: "host_privileged_native_memory" }))
      .toMatchObject({ eligible: false, code: "policy_denied" });
  });

  it("lets deny win over allow before validating required tool ids", () => {
    const policy = normalizeExecutionPolicy({
      toolAllowlist: ["request", "unknown.tool"],
      toolDenylist: ["unknown.tool"]
    });

    expect(evaluateDriverPolicy(verifiedDescriptor(), policy)).toMatchObject({
      eligible: true,
      enforcement: { toolPolicy: "provider_policy" }
    });
  });
});
