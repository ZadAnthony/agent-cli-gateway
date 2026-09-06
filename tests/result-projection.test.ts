import { describe, expect, it } from "vitest";

import { sanitizeStructuredOutput } from "../src/execution/resultProjection.js";
import { knownSecrets } from "../src/security/redact.js";

describe("structured result public boundary", () => {
  it("redacts known secrets from provider structured output", () => {
    const output = sanitizeStructuredOutput(
      "claude.request",
      { answer: "test-secret-value" },
      knownSecrets(["test-secret-value"]),
      {}
    );

    expect(JSON.stringify(output)).not.toContain("test-secret-value");
  });

  it("retains the Claude object-root contract", () => {
    expect(() => sanitizeStructuredOutput(
      "claude.request", ["answer"], knownSecrets([]),
      { jsonSchema: JSON.stringify({ type: "array", items: { type: "string" } }) }
    )).toThrow("public structured output schema must describe an object");
  });
});
