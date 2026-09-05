import { describe, expect, it } from "vitest";

import { getProvider } from "../../src/providers/registry.js";

describe("agy argv contract", () => {
  it("keeps the prompt immediately after --print", () => {
    const command = getProvider("agy").prepareRequest({
      prompt: "plan this",
      model: "Claude Sonnet 4.6 (Thinking)",
      effort: "high",
      mode: "plan",
      continue: true,
      addDir: ["/tmp/extra"]
    });

    expect(command.executable).toBe("agy");
    expect(command.argv).toEqual([
      "--print",
      "plan this",
      "--model",
      "Claude Sonnet 4.6 (Thinking)",
      "--effort",
      "high",
      "--mode",
      "plan",
      "--continue",
      "--add-dir",
      "/tmp/extra"
    ]);
    expect(command.argv.slice(0, 2)).toEqual(["--print", "plan this"]);
  });

  it("never emits or accepts the unverified sandbox flag", () => {
    const command = getProvider("agy").prepareRequest({
      prompt: "plan this"
    });

    expect(command.argv).toEqual(["--print", "plan this"]);
    expect(() => getProvider("agy").prepareRequest({ prompt: "x", sandbox: true })).toThrow();
    expect(() => getProvider("agy").prepareRequest({ prompt: "x", sandbox: false })).toThrow();
  });

  it("keeps Task 16 v1 construction out of the public v0 argv path", () => {
    const provider = getProvider("agy");
    const command = provider.prepareRequest({
      prompt: "resume exactly",
      conversation: "agy-native-1",
      addDir: ["/tmp/extra"]
    });

    expect(provider.v1Drivers).toBeUndefined();
    expect(command.argv).toEqual([
      "--print",
      "resume exactly",
      "--conversation",
      "agy-native-1",
      "--add-dir",
      "/tmp/extra"
    ]);
    expect(command.argv).not.toContain("--sandbox");
  });

  it("rejects mutually exclusive conversation controls", () => {
    expect(() =>
      getProvider("agy").prepareRequest({
        prompt: "x",
        conversation: "abc",
        continue: true
      })
    ).toThrow("conversation and continue are mutually exclusive");
  });
});
