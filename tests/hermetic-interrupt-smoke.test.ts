import { describe, expect, it } from "vitest";

describe("hermetic interruption smoke", () => {
  it("stays active only for the interruption probe", async () => {
    if (process.env.AGENT_CLI_GATEWAY_HERMETIC_INTERRUPT_PROBE !== "1") {
      expect(true).toBe(true);
      return;
    }
    await new Promise<void>(() => undefined);
  });
});
