import { describe, expect, it } from "vitest";

import {
  CONTRACT_VERSION,
  OperationDescriptorSchema,
  RoutePlanSchema,
  toMcpToolResult
} from "../src/contracts/index.js";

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

  it("does not put a bound decision in a route plan", () => {
    const parsed = RoutePlanSchema.parse({
      contractVersion: "1.0",
      routePlanId: "plan-1",
      gatewayPersistenceMode: "auto",
      planStorage: "process_local",
      createdAt: "2026-07-10T00:00:00.000Z",
      expiresAt: "2026-07-10T00:05:00.000Z",
      revisions: { catalog: "c1", router: "r1", policy: "p1" },
      candidates: [],
      rejected: []
    });

    expect(parsed).not.toHaveProperty("routeDecisionId");
  });

  it("rejects a bound decision supplied to a route plan", () => {
    expect(() =>
      RoutePlanSchema.parse({
        contractVersion: "1.0",
        routePlanId: "plan-1",
        gatewayPersistenceMode: "auto",
        planStorage: "process_local",
        createdAt: "2026-07-10T00:00:00.000Z",
        expiresAt: "2026-07-10T00:05:00.000Z",
        revisions: { catalog: "c1", router: "r1", policy: "p1" },
        candidates: [],
        rejected: [],
        routeDecisionId: "decision-1"
      })
    ).toThrow();
  });

  it("rejects the legacy ambiguous storage field on a route plan", () => {
    expect(() =>
      RoutePlanSchema.parse({
        contractVersion: "1.0",
        routePlanId: "plan-1",
        gatewayPersistenceMode: "auto",
        planStorage: "process_local",
        storage: "process_local",
        createdAt: "2026-07-10T00:00:00.000Z",
        expiresAt: "2026-07-10T00:05:00.000Z",
        revisions: { catalog: "c1", router: "r1", policy: "p1" },
        candidates: [],
        rejected: []
      })
    ).toThrow();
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
