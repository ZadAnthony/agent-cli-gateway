import { describe, expect, it } from "vitest";

import {
  CONTRACT_VERSION,
  OperationDescriptorSchema,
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
