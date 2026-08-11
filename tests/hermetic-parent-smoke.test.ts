import { describe, expect, it } from "vitest";

describe("hermetic npm parent smoke", () => {
  it("runs through the default test script", () => {
    expect(process.env.AGENT_CLI_GATEWAY_HERMETIC_TEST_ROOT).toBeDefined();
  });
});
