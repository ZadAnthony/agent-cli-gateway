import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { CommandRunner } from "../src/providers/base.js";
import { callRequestTool } from "../src/tools/requestTools.js";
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

function textPayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (!text) throw new Error("missing text payload");
  return JSON.parse(text) as Record<string, unknown>;
}

async function withArtifactBaseDir<T>(fn: (artifactBaseDir: string) => Promise<T>): Promise<T> {
  const artifactBaseDir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-specific-tools-"));
  try {
    return await fn(artifactBaseDir);
  } finally {
    await rm(artifactBaseDir, { recursive: true, force: true });
  }
}

describe("provider-specific tools", () => {
  it("implements claude_structured_request with --json-schema and json output", async () => {
    const schema = JSON.stringify({
      type: "object",
      additionalProperties: false,
      properties: { ok: { type: "boolean" } },
      required: ["ok"]
    });
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "{\"ok\":true}");
    };

    const result = await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool(
        "claude_structured_request",
        { prompt: "structure", jsonSchema: schema },
        { runner, artifactBaseDir }
      )
    );
    const payload = textPayload(result);

    expect(seen[0]?.argv).toEqual([
      "-p",
      "--output-format",
      "json",
      "--json-schema",
      schema,
      "structure"
    ]);
    expect(payload.structured).toEqual({ ok: true });
  });

  it("implements codex_review using native codex review", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "review ok");
    };

    const result = await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool(
        "codex_review",
        {
          prompt: "focus on regressions",
          uncommitted: true,
          base: "main",
          title: "Review title",
          workingDir: "/tmp/project"
        },
        { runner, artifactBaseDir }
      )
    );
    const payload = textPayload(result);

    expect(seen[0]?.executable).toBe("codex");
    expect(seen[0]?.argv).toEqual([
      "review",
      "--uncommitted",
      "--base",
      "main",
      "--title",
      "Review title",
      "focus on regressions"
    ]);
    expect(seen[0]?.cwd).toBe("/tmp/project");
    expect(payload.text).toBe("review ok");
  });

  it("implements codex_fork_session using native codex fork", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "fork ok");
    };

    await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool(
        "codex_fork_session",
        { prompt: "continue from last", forkLast: true },
        { runner, artifactBaseDir }
      )
    );

    expect(seen[0]?.argv).toEqual(["fork", "--last", "continue from last"]);
  });

  it("implements agy_resume_conversation with --conversation", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "agy resume ok");
    };

    await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool(
        "agy_resume_conversation",
        { prompt: "resume", conversation: "agy-conversation", mode: "plan" },
        { runner, artifactBaseDir }
      )
    );

    expect(seen[0]?.argv).toEqual([
      "--print",
      "resume",
      "--mode",
      "plan",
      "--conversation",
      "agy-conversation"
    ]);
  });

  it("requires agy_resume_conversation to include conversation or continue", async () => {
    const result = await callRequestTool("agy_resume_conversation", { prompt: "resume" });
    const payload = textPayload(result);

    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      ok: false,
      code: "unsupported_field",
      provider: "agy"
    });
  });
});
