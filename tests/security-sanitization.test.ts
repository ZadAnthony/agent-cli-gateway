import { describe, expect, it } from "vitest";

import { knownSecrets, redactKnownSecrets } from "../src/security/redact.js";
import { SanitizationError, sanitizeProviderEnvelope } from "../src/security/sanitize.js";

describe("provider envelope sanitization", () => {
  it("drops private, unknown, nested, and renamed provider fields", () => {
    const output = sanitizeProviderEnvelope("grok.text", {
      text: "public",
      thought: "THOUGHT_CANARY",
      nested: { authToken: "TOKEN_CANARY" },
      futurePrivateField: "UNKNOWN_CANARY",
      output_text: "RENAMED_CANARY"
    }, knownSecrets(["TOKEN_CANARY"]));

    expect(output).toEqual({ text: "public" });
    expect(JSON.stringify(output)).not.toMatch(/THOUGHT_CANARY|TOKEN_CANARY|UNKNOWN_CANARY|RENAMED_CANARY/);
  });

  it("uses operation-specific allowlists", () => {
    expect(sanitizeProviderEnvelope("grok.text", { text: "grok", review: "REVIEW_CANARY" }, knownSecrets([])))
      .toEqual({ text: "grok" });
    expect(sanitizeProviderEnvelope("codex.review", { review: "review", text: "TEXT_CANARY" }, knownSecrets([])))
      .toEqual({ review: "review" });
  });

  it("fails closed for an unknown or renamed operation", () => {
    expect(() => sanitizeProviderEnvelope("grok.future_text", { text: "CANARY" }, knownSecrets([])))
      .toThrowError(expect.objectContaining({ code: "unknown_operation" }));
  });

  it("does not promise semantic removal from public text", () => {
    const output = sanitizeProviderEnvelope(
      "grok.text",
      { text: "reasoning-like public prose" },
      knownSecrets([])
    );
    expect(output).toEqual({ text: "reasoning-like public prose" });
  });

  it("redacts exact secrets and occurrences embedded in allowed public text", () => {
    const secrets = knownSecrets(["TOKEN_CANARY", "TOKEN_CANARY_LONG"]);
    expect(sanitizeProviderEnvelope("grok.text", {
      text: "TOKEN_CANARY prefix-TOKEN_CANARY-suffix TOKEN_CANARY_LONG"
    }, secrets)).toEqual({ text: "[REDACTED] prefix-[REDACTED]-suffix [REDACTED]" });
  });

  it("does not redact partial values that are not known secrets", () => {
    expect(redactKnownSecrets({ text: "TOKEN_CANARY" }, knownSecrets(["TOKEN"])))
      .toEqual({ text: "[REDACTED]_CANARY" });
    expect(redactKnownSecrets({ text: "TOKEN_CANARY" }, knownSecrets(["OTHER_SECRET"])))
      .toEqual({ text: "TOKEN_CANARY" });
  });

  it("redacts object keys and nested string values before serialization", () => {
    const output = redactKnownSecrets({
      "prefix-TOKEN_CANARY": ["Bearer TOKEN_CANARY", { value: "TOKEN_CANARY" }]
    }, knownSecrets(["TOKEN_CANARY"]));
    const serialized = JSON.stringify(output);
    expect(serialized).not.toContain("TOKEN_CANARY");
    expect(output).toEqual({
      "prefix-[REDACTED]": ["Bearer [REDACTED]", { value: "[REDACTED]" }]
    });
  });

  it.each([
    ["cyclic", () => { const value: Record<string, unknown> = {}; value.self = value; return value; }],
    ["non-finite", () => ({ text: Number.POSITIVE_INFINITY })],
    ["accessor", () => Object.defineProperty({}, "text", { enumerable: true, get: () => "CANARY" })]
  ])("rejects %s objects without serializing them", (_name, factory) => {
    expect(() => redactKnownSecrets(factory(), knownSecrets([])))
      .toThrowError(SanitizationError);
  });

  it("rejects non-string values in public text fields", () => {
    expect(() => sanitizeProviderEnvelope("grok.text", { text: { value: "NESTED_CANARY" } }, knownSecrets([])))
      .toThrowError(expect.objectContaining({ code: "invalid_public_field" }));
  });

  it("omits undefined object properties before JSON serialization", () => {
    expect(redactKnownSecrets({ present: "value", omitted: undefined }, knownSecrets([])))
      .toEqual({ present: "value" });
  });
});
