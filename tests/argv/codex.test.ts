import { describe, expect, it } from "vitest";

import { getProvider } from "../../src/providers/registry.js";

describe("codex argv contract", () => {
  it("emits codex exec args and never emits stale --full-auto", () => {
    const command = getProvider("codex").prepareRequest({
      prompt: "inspect repo",
      json: true,
      sandboxMode: "workspace-write",
      outputSchema: "/tmp/schema.json",
      addDir: ["/tmp/extra"],
      images: ["/tmp/image.png"],
      fullAuto: true
    });

    expect(command.executable).toBe("codex");
    expect(command.argv).toEqual([
      "exec",
      "--json",
      "--sandbox",
      "workspace-write",
      "--output-schema",
      "/tmp/schema.json",
      "--add-dir",
      "/tmp/extra",
      "-i",
      "/tmp/image.png",
      "inspect repo"
    ]);
    expect(command.argv).not.toContain("--full-auto");
    expect(command.expectedOutputFormat).toBe("jsonl");
  });

  it("defaults codex exec to read-only sandbox and aligns cwd with workingDir", () => {
    const command = getProvider("codex").prepareRequest({
      prompt: "inspect repo",
      workingDir: "/tmp"
    });

    expect(command.argv).toEqual([
      "exec",
      "--sandbox",
      "read-only",
      "-C",
      "/tmp",
      "inspect repo"
    ]);
    expect(command.cwd).toBe("/tmp");
  });
});
