import { describe, expect, it } from "vitest";

import {
  CONTRACT_VERSION,
  OperationDescriptorSchema,
  RouteDecisionSchema,
  toMcpToolResult
} from "../src/contracts/index.js";

const BOUND_DECISION = {
  contractVersion: "1.0",
  routeDecisionId: "decision-1",
  provider: "codex",
  operationId: "codex.request",
  driverId: "codex.exec_review",
  modelPolicy: "provider_default",
  requestedModel: null,
  actualModel: null,
  effort: null,
  contextTransferMode: "task_only",
  executionAccessProfile: {},
  gatewayPersistence: "durable",
  sideEffect: "read_only",
  revisions: { catalog: "c1", router: "r1", policy: "p1" },
  gatewayFallback: "disabled",
  nativeFallbackControl: "suppressed",
  maturity: "stable"
} as const;

describe("v1 contracts", () => {
  it("keeps maturity and disposition independent", () => {
    const value = OperationDescriptorSchema.parse({
      contractVersion: "1.0",
      provider: "grok",
      operationId: "grok.generate_video",
      maturity: "gated",
      disposition: "catalog_only",
      availability: "unavailable",
      sideEffect: "external_write",
      driverIds: [],
      evidence: [],
      gateReason: "artifact contract unverified"
    });

    expect(value.maturity).toBe("gated");
    expect(value.disposition).toBe("catalog_only");
  });

  it("binds a decision to exactly one provider, operation, and driver", () => {
    const parsed = RouteDecisionSchema.parse(BOUND_DECISION);

    expect(parsed).toMatchObject({
      provider: "codex",
      operationId: "codex.request",
      driverId: "codex.exec_review",
      gatewayFallback: "disabled"
    });
    // A decision names one binding; there is no candidate set to fall back to.
    expect(parsed).not.toHaveProperty("candidates");
    expect(parsed).not.toHaveProperty("routePlanId");
  });

  it("rejects a decision that leaves the Gateway free to substitute a provider", () => {
    expect(() => RouteDecisionSchema.parse({ ...BOUND_DECISION, gatewayFallback: "enabled" })).toThrow();
    expect(() => RouteDecisionSchema.parse({ ...BOUND_DECISION, provider: "not-a-provider" })).toThrow();
  });

  it("returns identical compact JSON in text and structuredContent", () => {
    const payload = {
      contractVersion: CONTRACT_VERSION,
      requestId: "r1",
      ok: true as const,
      warnings: []
    };
    const result = toMcpToolResult(payload);

    expect(result.structuredContent).toEqual(payload);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(payload) }]);
  });
});
