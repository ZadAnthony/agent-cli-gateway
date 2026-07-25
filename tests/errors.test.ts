import { describe, expect, it } from "vitest";

import { GatewayErrorCodeSchema, makeGatewayError } from "../src/process/errors.js";
import { ProviderIdSchema } from "../src/types.js";

describe("gateway schemas", () => {
  it("accepts the four supported provider ids", () => {
    expect(ProviderIdSchema.parse("claude")).toBe("claude");
    expect(ProviderIdSchema.parse("codex")).toBe("codex");
    expect(ProviderIdSchema.parse("grok")).toBe("grok");
    expect(ProviderIdSchema.parse("agy")).toBe("agy");
  });

  it("rejects provider ids outside the round 1 scope", () => {
    expect(() => ProviderIdSchema.parse("gemini")).toThrow();
  });

  it("accepts documented gateway error codes", () => {
    expect(GatewayErrorCodeSchema.parse("provider_not_ready")).toBe("provider_not_ready");
    expect(GatewayErrorCodeSchema.parse("binary_not_found")).toBe("binary_not_found");
    expect(GatewayErrorCodeSchema.parse("artifact_contract_unverified")).toBe(
      "artifact_contract_unverified"
    );
  });

  it("rejects undocumented gateway error codes", () => {
    expect(() => GatewayErrorCodeSchema.parse("random_failure")).toThrow();
  });

  it("creates structured gateway errors", () => {
    expect(
      makeGatewayError({
        code: "unsupported_field",
        message: "Codex does not support this field",
        provider: "codex",
        details: { field: "mcpServers" }
      })
    ).toEqual({
      ok: false,
      code: "unsupported_field",
      message: "Codex does not support this field",
      provider: "codex",
      details: { field: "mcpServers" }
    });
  });
});
