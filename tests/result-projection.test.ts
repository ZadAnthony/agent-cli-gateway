import { describe, expect, it } from "vitest";

import { sanitizeStructuredOutput } from "../src/execution/resultProjection.js";
import { compileGrokStructuredSchema } from "../src/providers/drivers/grok/normalize.js";
import { knownSecrets } from "../src/security/redact.js";

describe("Grok structured result public boundary", () => {
  it.each([
    { schema: { type: "array", items: { type: "string" } }, output: ["first", "second"] },
    { schema: { type: "string" }, output: "answer" },
    { schema: { type: "number" }, output: 0 },
    { schema: { type: "boolean" }, output: false },
    { schema: { type: "null" }, output: null }
  ])("preserves the driver's validated $schema.type root", ({ schema, output }) => {
    const compiled = compileGrokStructuredSchema(schema);
    const normalized = compiled.validate(output);
    expect(sanitizeStructuredOutput(
      "grok.request", normalized, knownSecrets([]), { jsonSchema: compiled.serialized }
    )).toEqual(output);
  });

  it("keeps exact validation and secret redaction for array roots", () => {
    const compiled = compileGrokStructuredSchema({ type: "array", items: { type: "string" } });
    const args = { jsonSchema: compiled.serialized };
    expect(() => sanitizeStructuredOutput("grok.request", [42], knownSecrets([]), args))
      .toThrow("provider output does not match the bound public schema");
    const output = sanitizeStructuredOutput(
      "grok.request", compiled.validate(["test-secret-value"]), knownSecrets(["test-secret-value"]), args
    );
    expect(JSON.stringify(output)).not.toContain("test-secret-value");
    expect(Array.isArray(output)).toBe(true);
  });

  it("retains the separate Claude object-root contract", () => {
    expect(() => sanitizeStructuredOutput(
      "claude.request", ["answer"], knownSecrets([]),
      { jsonSchema: JSON.stringify({ type: "array", items: { type: "string" } }) }
    )).toThrow("public structured output schema must describe an object");
  });
});
