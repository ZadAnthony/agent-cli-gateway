import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import type { CommandRunner } from "../src/providers/base.js";
import { getProvider, listProviders, providerIds } from "../src/providers/registry.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

function completed(command: PreparedCommand, stdout: string, exitCode = 0): CompletedProcess {
  return {
    command,
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    timedOut: false
  };
}

describe("provider registry", () => {
  it("registers only the four round 1 providers", () => {
    expect(providerIds).toEqual(["claude", "codex", "grok", "agy"]);
    expect(listProviders().map(provider => provider.id)).toEqual(providerIds);
  });

  it("returns the requested provider adapter", () => {
    expect(getProvider("codex").id).toBe("codex");
  });
});

describe("provider probes", () => {
  it("does not report request availability from a version probe alone", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "grok 0.2.93\n");
    };

    const health = await getProvider("grok", { runner }).probe();

    expect(health).toMatchObject({
      provider: "grok",
      status: "degraded",
      binaryPath: "grok",
      version: "grok 0.2.93",
      auth: "unknown",
      warnings: [expect.objectContaining({ code: "readiness_not_probed" })]
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      executable: "grok",
      argv: ["--version"],
      stdin: "ignore"
    });
  });

  it("returns typed unavailable health when the binary is missing", async () => {
    const runner: CommandRunner = async () => {
      const error = new Error("spawn missing ENOENT") as Error & { code: string };
      error.code = "ENOENT";
      throw error;
    };

    const health = await getProvider("claude", { runner }).probe();

    expect(health.status).toBe("unavailable");
    expect(health.warnings[0]).toMatchObject({
      code: "binary_not_found"
    });
  });

  it("exposes static capability facts with unsupported fields", () => {
    const grok = getProvider("grok").capabilities();
    const imageField = grok.fields.find(field => field.name === "imageGeneration");

    expect(grok.supports.request).toBe(true);
    // Media and X search retired with the legacy provider facades, so the
    // static facts must stop advertising them.
    expect(grok.supports.imageGeneration).toBe(false);
    expect(imageField).toMatchObject({
      supported: false,
      reason: expect.stringContaining("retired")
    });
  });

  it("rejects model listing for providers without verified model listing", async () => {
    const claude = getProvider("claude", {
      runner: async command => completed(command, "should not be used")
    });

    await expect(claude.listModels()).rejects.toThrow("does not expose a verified model listing command");
  });
});

describe("provider model probes", () => {
  it("uses codex debug models and parses JSON model output", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, JSON.stringify([{ id: "gpt-5.5", displayName: "GPT-5.5" }]));
    };

    const models = await getProvider("codex", { runner }).listModels();

    expect(seen[0]?.argv).toEqual(["debug", "models"]);
    expect(models).toEqual([
      {
        provider: "codex",
        id: "gpt-5.5",
        displayName: "GPT-5.5"
      }
    ]);
  });

  it("uses grok models and parses line-oriented model output", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "Available models:\n- grok-4.5 (default)\n- grok-composer-2.5-fast\n");
    };

    const models = await getProvider("grok", { runner }).listModels();

    expect(seen[0]?.argv).toEqual(["models"]);
    expect(models.map(model => model.id)).toEqual(["grok-4.5", "grok-composer-2.5-fast"]);
    expect(models[0]?.isDefault).toBe(true);
  });

  it("preserves complete Antigravity selectors and deduplicates by the full line", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, [
        "Available models:",
        "- Gemini 3.5 Flash (Medium)",
        "- Gemini 3.5 Flash (High)",
        "* Claude Sonnet 4.6 (Thinking)",
        "1. GPT-OSS 120B (Medium)",
        "- Gemini 3.5 Flash (Medium)"
      ].join("\n"));
    };

    const models = await getProvider("agy", { runner }).listModels();

    expect(seen[0]?.argv).toEqual(["models"]);
    expect(models.map(model => ({ id: model.id, displayName: model.displayName }))).toEqual([
      {
        id: "Gemini 3.5 Flash (Medium)",
        displayName: "Gemini 3.5 Flash (Medium)"
      },
      {
        id: "Gemini 3.5 Flash (High)",
        displayName: "Gemini 3.5 Flash (High)"
      },
      {
        id: "Claude Sonnet 4.6 (Thinking)",
        displayName: "Claude Sonnet 4.6 (Thinking)"
      },
      {
        id: "GPT-OSS 120B (Medium)",
        displayName: "GPT-OSS 120B (Medium)"
      }
    ]);
    expect(models.map(model => model.id)).not.toEqual([
      "Gemini",
      "Gemini",
      "Claude",
      "GPT-OSS"
    ]);
  });

  it("accepts a single verified Antigravity selector", async () => {
    const runner: CommandRunner = async command =>
      completed(command, "Claude Opus 4.6 (Thinking)\n");

    const models = await getProvider("agy", { runner }).listModels();

    expect(models).toEqual([{
      provider: "agy",
      id: "Claude Opus 4.6 (Thinking)",
      displayName: "Claude Opus 4.6 (Thinking)"
    }]);
  });

  it("preserves and deduplicates every canonical ID in the read-only live Agy sample", async () => {
    // Test fixture copied from the read-only `agy models` output observed on
    // 2026-07-25. It is parser coverage, not historical acceptance evidence.
    const catalog = await readFile(
      new URL("./fixtures/agy/models-live-canonical.txt", import.meta.url),
      "utf8"
    );
    const expectedModels = catalog.trim().split(/\r?\n/);
    const runner: CommandRunner = async command =>
      completed(command, `${catalog}${expectedModels[0]}\n`);

    const models = await getProvider("agy", { runner }).listModels();
    const parsedModels = models.map(model => model.id);

    expect(parsedModels).toEqual(expectedModels);
    expect(parsedModels).toHaveLength(11);
    expect(new Set(parsedModels)).toHaveProperty("size", 11);
    expect(models.map(model => model.displayName)).toEqual(expectedModels);
  });

  it("does not parse Antigravity auth prompts, errors, or natural-language status as models", async () => {
    for (const output of [
      "Authentication required",
      "Please log in to continue",
      "Unable to retrieve models",
      "No available models found",
      "{malformed",
      "Warning: model catalog unavailable",
      ""
    ]) {
      const runner: CommandRunner = async command => completed(command, output);
      await expect(getProvider("agy", { runner }).listModels(), JSON.stringify(output)).resolves.toEqual([]);
    }
  });

  it("rejects non-zero model listing exits instead of returning an ambiguous empty list", async () => {
    const runner: CommandRunner = async command => completed(command, "", 1);

    await expect(getProvider("grok", { runner }).listModels()).rejects.toThrow("model listing failed");
  });
});
