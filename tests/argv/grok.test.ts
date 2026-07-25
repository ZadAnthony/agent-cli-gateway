import { describe, expect, it } from "vitest";

import { getProvider } from "../../src/providers/registry.js";

describe("grok argv contract", () => {
  it("emits grok -p prompt and output format flags", () => {
    const command = getProvider("grok").prepareRequest({
      prompt: "search X",
      outputFormat: "json",
      jsonSchema: "{\"type\":\"object\"}",
      disableWebSearch: true
    });

    expect(command.executable).toBe("grok");
    expect(command.argv).toEqual([
      "-p",
      "search X",
      "--output-format",
      "json",
      "--json-schema",
      "{\"type\":\"object\"}",
      "--disable-web-search"
    ]);
    expect(command.expectedOutputFormat).toBe("json");
  });
});
