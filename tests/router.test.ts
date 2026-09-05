import { describe, expect, it } from "vitest";

import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import type { DriverPolicyDescriptor, ExecutionPolicyInput } from "../src/policy/types.js";
import {
  InMemoryRoutePlanRepository,
  InMemoryRoutePlanStore,
  type RoutePlanRepository,
  type StoredRoutePlan
} from "../src/routing/planStore.js";
import { Router } from "../src/routing/router.js";
import { candidateFactsHash } from "../src/routing/scoring.js";
import type { RouterCandidateInput, RouterPlanInput } from "../src/routing/types.js";
import type { ProviderId } from "../src/types.js";

const NOW = "2026-07-11T00:00:00.000Z";
const ROUTER_REVISION = "router-v1";
const PROVIDERS = ["claude", "codex", "grok", "agy"] as const;

function policyDescriptor(provider: ProviderId, overrides: Partial<DriverPolicyDescriptor["supports"]> = {}): DriverPolicyDescriptor {
  return {
    provider,
    driverId: `${provider}.fixture`,
    supports: {
      workspaceScope: ["none", "explicit_paths", "workspace", "workspace_plus"],
      ambientConfig: ["isolated", "minimal", "native"],
      memory: ["disabled", "session_only", "native"],
      sandboxStrength: ["none", "provider_policy", "os_enforced"],
      providerLocalPersistence: "supported",
      providerServiceNoRetention: true,
      networkDenial: ["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"],
      networkEnforcement: {
        gatewayDiscoveryEgress: "os_sandbox",
        providerControlEgress: "os_sandbox",
        modelEgress: "os_sandbox",
        agentToolEgress: "os_sandbox"
      },
      toolPolicy: "os_sandbox",
      knownTools: ["request", "read_file"],
      writableRoots: "os_sandbox",
      ...overrides
    }
  };
}

function candidate(provider: ProviderId, overrides: Partial<RouterCandidateInput> = {}): RouterCandidateInput {
  return {
    provider,
    operationId: `${provider}.request`,
    driverId: `${provider}.fixture`,
    availability: "available",
    maturity: "stable",
    driverMaturity: "stable",
    disposition: "exposed",
    registered: true,
    authentication: "ready",
    requestedModelEligibility: "eligible",
    inputModalities: ["text"],
    operationRequirements: {
      sideEffect: "read_only",
      workspaceScope: "workspace",
      networkDomains: [],
      tools: ["request"]
    },
    policyDescriptor: policyDescriptor(provider),
    nativeFallbackControl: "suppressed",
    actualModelVerification: true,
    uniqueCapabilityFit: 1,
    taskAffinity: 1,
    quality: 1,
    speed: 1,
    ...overrides
  };
}

function planInput(overrides: Partial<RouterPlanInput> = {}, policyInput: ExecutionPolicyInput = {}): RouterPlanInput {
  const candidates = overrides.candidates ?? PROVIDERS.map(provider => candidate(provider));
  return {
    requestHash: "request-hash-1",
    catalogRevision: "catalog-v1",
    policyRevision: "policy-v1",
    requestedPlanStorage: "process_local",
    candidates,
    policy: normalizeExecutionPolicy(policyInput, { provider: "codex" }),
    requiredInputModalities: ["text"],
    modelPolicy: "provider_default",
    preference: "balanced",
    originProvider: "codex",
    offloadPolicy: "allow_primary",
    allowedProviders: [...PROVIDERS],
    deniedProviders: [],
    experimentalOperationOptIns: [],
    ...overrides
  };
}

function fixtureRouter(options: { providerOrder?: ProviderId[]; repository?: RoutePlanRepository } = {}): Router {
  return new Router({
    routerRevision: ROUTER_REVISION,
    providerOrder: options.providerOrder ?? [...PROVIDERS],
    costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" },
    store: new InMemoryRoutePlanStore({
      clock: () => new Date(NOW),
      repository: options.repository,
      idFactory: () => "plan-1"
    })
  });
}

class RecordingDurableRepository implements RoutePlanRepository {
  readonly storageKind = "durable" as const;
  readonly records: StoredRoutePlan[] = [];

  create(record: StoredRoutePlan): void {
    this.records.push(structuredClone(record));
  }

  deleteExpired(_now: string, _limit: number): number {
    return 0;
  }

  releaseExpiredReservations(_now: string, _limit: number): number {
    return 0;
  }

  size(): number {
    return this.records.length;
  }
}

describe("deterministic router hard filters", () => {
  const cases: Array<{
    name: string;
    candidate: () => RouterCandidateInput;
    policy?: ExecutionPolicyInput;
    input?: Partial<RouterPlanInput>;
    code: string;
  }> = [
    { name: "availability", candidate: () => candidate("codex", { availability: "unknown" }), code: "capability_unavailable" },
    { name: "gated maturity", candidate: () => candidate("codex", { maturity: "gated" }), code: "capability_gated" },
    { name: "catalog-only disposition", candidate: () => candidate("codex", { disposition: "catalog_only" }), code: "capability_unavailable" },
    { name: "registration", candidate: () => candidate("codex", { registered: false }), code: "capability_unavailable" },
    { name: "authentication", candidate: () => candidate("codex", { authentication: "missing" }), code: "authentication_required" },
    {
      name: "exact model eligibility",
      candidate: () => candidate("codex", { requestedModelEligibility: "invalid" }),
      input: { modelPolicy: "exact", requestedModel: "gpt-5.2-codex" },
      code: "model_unavailable"
    },
    { name: "input modality", candidate: () => candidate("codex", { inputModalities: ["text"] }), input: { requiredInputModalities: ["image"] }, code: "capability_unavailable" },
    {
      name: "workspace scope",
      candidate: () => candidate("codex", { policyDescriptor: policyDescriptor("codex", { workspaceScope: ["none"] }) }),
      code: "policy_denied"
    },
    {
      name: "operation-required workspace scope",
      candidate: () => candidate("codex", { operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace_plus", networkDomains: [], tools: ["request"] } }),
      policy: { workspaceScope: "workspace" },
      code: "policy_denied"
    },
    {
      name: "read-only policy cannot satisfy workspace-write operation requirements",
      candidate: () => candidate("codex", { operationRequirements: { sideEffect: "workspace_write", workspaceScope: "workspace", networkDomains: [], tools: ["request"] } }),
      policy: { sideEffect: "read_only", sideEffectPolicy: "read_only" },
      code: "policy_denied"
    },
    {
      name: "operation-required tool",
      candidate: () => candidate("codex", { operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace", networkDomains: [], tools: ["read_file"] } }),
      policy: { toolDenylist: ["read_file"] },
      code: "policy_denied"
    },
    {
      name: "host privilege",
      candidate: () => candidate("agy", { policyDescriptor: { ...policyDescriptor("agy"), hostPrivileged: true } }),
      code: "host_privilege_acknowledgement_required"
    },
    {
      name: "sandbox",
      candidate: () => candidate("codex", { policyDescriptor: policyDescriptor("codex", { sandboxStrength: ["none"] }) }),
      policy: { requiredSandboxStrength: "os_enforced" },
      code: "policy_denied"
    },
    {
      name: "sensitivity persistence",
      candidate: () => candidate("codex"),
      policy: { sensitivity: "restricted", gatewayPersistenceMode: "ephemeral", requiresDurablePersistence: true },
      code: "capability_gated"
    },
    { name: "allow provider policy", candidate: () => candidate("codex"), input: { allowedProviders: ["claude"] }, code: "policy_denied" },
    { name: "deny provider policy", candidate: () => candidate("codex"), input: { deniedProviders: ["codex"] }, code: "policy_denied" },
    {
      name: "tool policy",
      candidate: () => candidate("codex", { policyDescriptor: policyDescriptor("codex", { toolPolicy: "unenforced" }) }),
      policy: { toolAllowlist: ["read_file"] },
      code: "policy_denied"
    }
  ];

  it.each(cases)("fails closed on $name", testCase => {
    const candidateInput = testCase.candidate();
    const input = planInput({ candidates: [candidateInput], ...testCase.input }, testCase.policy);
    const plan = fixtureRouter().plan(input);

    expect(plan.candidates).toEqual([]);
    expect(plan.rejected).toContainEqual(expect.objectContaining({
      provider: candidateInput.provider,
      operationId: candidateInput.operationId,
      code: testCase.code
    }));
  });

  it.each(["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"] as const)(
    "fails closed when %s denial cannot be enforced",
    domain => {
      const descriptor = policyDescriptor("codex", { networkDenial: [], networkEnforcement: { [domain]: "unenforced" } });
      const plan = fixtureRouter().plan(planInput(
        { candidates: [candidate("codex", { policyDescriptor: descriptor })] },
        { network: { [domain]: "deny" } }
      ));

      expect(plan.candidates).toEqual([]);
      expect(plan.rejected).toContainEqual(expect.objectContaining({ code: "policy_denied" }));
    }
  );

  it.each(["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"] as const)(
    "rejects required %s when caller policy denies it",
    domain => {
      const operation = candidate("codex", {
        operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace", networkDomains: [domain], tools: ["request"] }
      });
      const plan = fixtureRouter().plan(planInput({ candidates: [operation] }, { network: { [domain]: "deny" } }));

      expect(plan.candidates).toEqual([]);
      expect(plan.rejected).toContainEqual(expect.objectContaining({ code: "policy_denied" }));
    }
  );

  it("requires exact operation-id opt-in for experimental candidates", () => {
    const experimental = candidate("grok", { operationId: "grok.x_search", maturity: "experimental" });
    const wrong = fixtureRouter().plan(planInput({ candidates: [experimental], experimentalOperationOptIns: ["grok_x_search"] }));
    const exact = fixtureRouter().plan(planInput({ candidates: [experimental], experimentalOperationOptIns: ["grok.x_search"] }));

    expect(wrong.candidates).toEqual([]);
    expect(exact.candidates).toHaveLength(1);
  });

  it("requires verifiable native fallback suppression for an exact model", () => {
    const plan = fixtureRouter().plan(planInput({
      candidates: [candidate("codex", { nativeFallbackControl: "unknown", actualModelVerification: false })],
      modelPolicy: "exact",
      requestedModel: "gpt-5.2-codex"
    }));

    expect(plan.candidates).toEqual([]);
    expect(plan.rejected).toContainEqual(expect.objectContaining({ code: "model_binding_unverifiable" }));
  });

  it("allows a workspace-write policy to satisfy a read-only operation requirement", () => {
    const ranked = fixtureRouter().rank(planInput({
      candidates: [candidate("codex", {
        operationRequirements: {
          sideEffect: "read_only",
          workspaceScope: "workspace",
          networkDomains: [],
          tools: ["request"]
        }
      })]
    }, {
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace"
    }));

    expect(ranked.candidates).toHaveLength(1);
    expect(ranked.rejected).toEqual([]);
    expect(ranked.candidateSecurityFacts[ranked.candidates[0]!.candidateId]).toMatchObject({
      sideEffect: "workspace_write"
    });
  });

  it("does not require requested-model eligibility for a provider-default model preference", () => {
    const plan = fixtureRouter().plan(planInput({
      candidates: [candidate("codex", {
        requestedModelEligibility: "unknown",
        nativeFallbackControl: "unknown",
        actualModelVerification: false
      })],
      modelPolicy: "provider_default",
      requestedModel: "gpt-5.6-sol"
    }));

    expect(plan.candidates).toHaveLength(1);
    expect(plan.rejected).toEqual([]);
  });

});

describe("deterministic scoring and candidate identity", () => {
  it("canonicalizes normalized candidate facts before hashing", () => {
    const first = candidate("codex");
    const supports = first.policyDescriptor.supports;
    const reordered = candidate("codex", {
      policyDescriptor: {
        driverId: first.policyDescriptor.driverId,
        provider: first.policyDescriptor.provider,
        supports: {
          writableRoots: supports.writableRoots, knownTools: supports.knownTools, toolPolicy: supports.toolPolicy,
          networkEnforcement: supports.networkEnforcement, networkDenial: supports.networkDenial,
          providerServiceNoRetention: supports.providerServiceNoRetention,
          providerLocalPersistence: supports.providerLocalPersistence, sandboxStrength: supports.sandboxStrength,
          memory: supports.memory, ambientConfig: supports.ambientConfig, workspaceScope: supports.workspaceScope
        }
      }
    });

    expect(candidateFactsHash(first)).toBe(candidateFactsHash(reordered));
  });

  it("includes trusted operation requirements in candidate facts", () => {
    const read = candidate("codex");
    const write = candidate("codex", {
      operationRequirements: { sideEffect: "workspace_write", workspaceScope: "workspace_plus", networkDomains: ["modelEgress"], tools: ["request"] }
    });

    expect(candidateFactsHash(read)).not.toBe(candidateFactsHash(write));
  });

  it("rejects duplicate binding identities with differing descriptors", () => {
    const first = candidate("codex");
    const conflicting = candidate("codex", { taskAffinity: 0.5 });

    expect(() => fixtureRouter().plan(planInput({ candidates: [first, conflicting] }))).toThrow("duplicate_route_candidate");
  });

  it("uses configured provider order as the final tie breaker", () => {
    const plan = fixtureRouter({ providerOrder: ["grok", "codex", "claude", "agy"] }).plan(planInput({ originProvider: undefined }));
    expect(plan.candidates.map(item => item.provider).slice(0, 2)).toEqual(["grok", "codex"]);
  });

  it("sorts providers omitted from a partial configured order last", () => {
    const plan = fixtureRouter({ providerOrder: ["codex"] }).plan(planInput({ originProvider: undefined }));
    expect(plan.candidates[0]!.provider).toBe("codex");
  });

  it("returns every feature value and weight plus the router revision", () => {
    const plan = fixtureRouter().plan(planInput({
      candidates: [candidate("codex", { uniqueCapabilityFit: 0.75, taskAffinity: 0.5, quality: 0.9, speed: 0.6 })]
    }));
    const trace = plan.candidates[0]!.explanation.join("\n");

    for (const feature of ["uniqueCapabilityFit", "taskAffinity", "qualitativeCost", "callerPreference", "originProvider", "offloadPolicy", "providerOrder"]) {
      expect(trace).toContain(`feature=${feature};`);
    }
    expect(trace).toContain(`routerRevision=${ROUTER_REVISION};`);
    expect(trace).toContain("value=");
    expect(trace).toContain("weight=");
    expect(trace).toContain("contribution=");
  });

  it("is deterministic and never returns a bound decision", () => {
    const first = fixtureRouter().plan(planInput());
    const second = fixtureRouter().plan(planInput());
    expect(first).toEqual(second);
    expect(first).not.toHaveProperty("routeDecisionId");
  });

  it("enforces only_other before scoring", () => {
    const plan = fixtureRouter().plan(planInput({ offloadPolicy: "only_other", originProvider: "codex" }));
    expect(plan.candidates.map(item => item.provider)).not.toContain("codex");
    expect(plan.rejected).toContainEqual(expect.objectContaining({ provider: "codex", code: "policy_denied" }));
  });
});

describe("sanitized route plans and repository storage", () => {
  it("stores normalized facts and hashes without task or context bodies", () => {
    const repository = new RecordingDurableRepository();
    const router = fixtureRouter({ repository });
    router.plan({
      ...planInput({ requestedPlanStorage: "durable" }),
      taskHash: "task-sha256",
      contextHash: "context-sha256",
      task: "TOP SECRET TASK",
      context: { body: "TOP SECRET CONTEXT" }
    } as RouterPlanInput & { task: string; context: object });

    const serialized = JSON.stringify(repository.records[0]);
    expect(serialized).toContain("task-sha256");
    expect(serialized).toContain("context-sha256");
    expect(serialized).not.toContain("TOP SECRET");
    expect(serialized).not.toContain('"task"');
    expect(serialized).not.toContain('"context"');
  });

  it("uses normalized policy as the sole gateway persistence source", () => {
    const plan = fixtureRouter().plan(planInput({}, { gatewayPersistenceMode: "ephemeral" }));
    expect(plan.gatewayPersistenceMode).toBe("ephemeral");

    expect(() => fixtureRouter().plan({
      ...planInput(),
      gatewayPersistenceMode: "ephemeral"
    } as RouterPlanInput & { gatewayPersistenceMode: "ephemeral" })).toThrow("unsupported_field");
  });

  it("declares process-local storage from the in-memory repository", () => {
    const repository = new InMemoryRoutePlanRepository();
    const plan = fixtureRouter({ repository }).plan(planInput());
    expect(repository.storageKind).toBe("process_local");
    expect(plan.planStorage).toBe("process_local");
  });

  it("rejects durable plan requests without a durable repository", () => {
    expect(() => fixtureRouter().plan(planInput({ requestedPlanStorage: "durable" }))).toThrow("persistence_required");
  });

  it("reports durable storage only from a durable repository abstraction", () => {
    const repository = new RecordingDurableRepository();
    const plan = fixtureRouter({ repository }).plan(planInput({ requestedPlanStorage: "durable" }));
    expect(plan.planStorage).toBe("durable");
    expect(repository.records[0]!.plan.planStorage).toBe("durable");
  });
});
