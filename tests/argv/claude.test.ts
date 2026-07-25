import { describe, expect, it } from "vitest";

import { getProvider } from "../../src/providers/registry.js";

describe("claude argv contract", () => {
  it("emits claude -p with safe output flags and prompt last", () => {
    const command = getProvider("claude").prepareRequest({
      prompt: "hello",
      outputFormat: "json",
      sessionId: "session-1",
      addDir: ["/tmp/extra"]
    });

    expect(command.executable).toBe("claude");
    expect(command.argv).toEqual([
      "-p",
      "--output-format",
      "json",
      "--session-id",
      "session-1",
      "--add-dir",
      "/tmp/extra",
      "hello"
    ]);
    expect(command.stdin).toBe("ignore");
    expect(command.expectedOutputFormat).toBe("json");
  });
});
