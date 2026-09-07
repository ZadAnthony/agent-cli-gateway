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
    expect(GatewayErrorCodeSchema.parse("binary_not_found")).toBe("binary_not_found");
    expect(GatewayErrorCodeSchema.parse("capability_unavailable")).toBe("capability_unavailable");
    expect(GatewayErrorCodeSchema.parse("session_continuation_unavailable")).toBe(
      "session_continuation_unavailable"
    );
  });

  it("rejects undocumented gateway error codes", () => {
    expect(() => GatewayErrorCodeSchema.parse("random_failure")).toThrow();
  });

  it("publishes only codes the Gateway can actually return", () => {
    // A published code nothing emits is a contract a client cannot use.
    for (const retired of [
      "route_stale", "route_plan_expired", "route_plan_consumed", "provider_not_ready",
      "provider_not_installed", "artifact_contract_unverified", "artifact_incomplete",
      "auth_missing", "invalid_path", "input_changed", "purge_incomplete",
      "workspace_invalid", "workspace_untrusted"
    ]) {
      expect({ retired, accepted: GatewayErrorCodeSchema.safeParse(retired).success })
        .toEqual({ retired, accepted: false });
    }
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
