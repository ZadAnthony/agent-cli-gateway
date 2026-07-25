import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import type { CommandRunner } from "../src/providers/base.js";
import { createToolPolicy } from "../src/tools/policy.js";
import {
  callRequestTool,
  isExactOperationInput,
  requestTools,
  type RequestToolOptions
} from "../src/tools/requestTools.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

function completed(command: PreparedCommand, stdout: string, stderr = "", exitCode = 0): CompletedProcess {
  return {
    command,
    exitCode,
    signal: null,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 2,
    timedOut: false
  };
}

function textPayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (!text) throw new Error("missing text payload");
  return JSON.parse(text) as Record<string, unknown>;
}

async function withArtifactBaseDir<T>(fn: (artifactBaseDir: string) => Promise<T>): Promise<T> {
  const artifactBaseDir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-request-tools-"));
  try {
    return await fn(artifactBaseDir);
  } finally {
    await rm(artifactBaseDir, { recursive: true, force: true });
  }
}

describe("request tools", () => {
  it("does not advertise fields ignored or rejected by unified product assembly", () => {
    const properties = (name: string) => requestTools.find(tool => tool.name === name)!.inputSchema.properties!;
    for (const field of ["outputFormat", "sessionId", "continueLatest", "addDir"]) {
      expect(properties("claude_request")).not.toHaveProperty(field);
    }
    for (const field of ["sessionId", "continueLatest", "addDir"]) {
      expect(properties("claude_structured_request")).not.toHaveProperty(field);
    }
    for (const field of ["json", "images", "fullAuto", "addDir", "outputSchema", "sandboxMode"]) {
      expect(properties("codex_exec")).not.toHaveProperty(field);
    }
    for (const field of ["outputFormat", "sessionId", "continueLatest"]) {
      expect(properties("grok_request")).not.toHaveProperty(field);
    }
    expect(properties("agy_request")).not.toHaveProperty("conversation");
    expect(properties("agy_request")).not.toHaveProperty("continue");
    expect(properties("agy_resume_conversation")).not.toHaveProperty("continue");
    expect(properties("codex_fork_session")).not.toHaveProperty("forkLast");
  });

  it("does not disguise continuation selectors as fresh unified request operations", () => {
    expect(isExactOperationInput("claude.request", { prompt: "x", sessionId: "native" })).toBe(false);
    expect(isExactOperationInput("grok.request", { prompt: "x", continueLatest: true })).toBe(false);
    expect(isExactOperationInput("agy.request", { prompt: "x", conversation: "native" })).toBe(false);
    expect(isExactOperationInput("agy.resume_session", { prompt: "x" })).toBe(false);
    expect(isExactOperationInput("codex.fork_session", { prompt: "x" })).toBe(false);
  });

  it("reports CompletedProcess settlement before converting a parse failure", async () => {
    const settled = vi.fn();
    const run = await withArtifactBaseDir(async artifactBaseDir => {
      const result = await callRequestTool("grok_request", {
        prompt: "settlement evidence", outputFormat: "json"
      }, {
        artifactBaseDir,
        runner: async command => ({
          ...completed(command, "not-json", "", 2),
          termination: {
            nativeInterruptAttempted: false,
            termSent: false,
            killSent: false,
            closeConfirmed: true
          }
        }),
        onProcessSettled: settled
      });
      expect(result.isError).toBe(true);
      return result;
    });

    expect(run.isError).toBe(true);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({
      exitCode: 2,
      termination: expect.objectContaining({ closeConfirmed: true })
    }));
  });

  it("returns only operation-public output and exact execution metadata in both MCP channels", async () => {
    const runner: CommandRunner = async command => completed(
      command,
      JSON.stringify({
        structuredOutput: {
          text: "public answer",
          thought: "THOUGHT_CANARY",
          futurePrivateField: "UNKNOWN_CANARY"
        },
        sessionId: "session-public",
        rawProviderField: "RAW_ENVELOPE_CANARY"
      }),
      "STDERR_CANARY"
    );

    const result = await withArtifactBaseDir(artifactBaseDir => callRequestTool(
      "grok_request",
      { prompt: "PROMPT_CANARY", outputFormat: "json" },
      { runner, artifactBaseDir }
    ));
    const payload = textPayload(result);
    const serialized = JSON.stringify(result);

    expect(result.structuredContent).toEqual(payload);
    expect(payload).toMatchObject({
      provider: "grok",
      ok: true,
      structured: { text: "public answer" },
      metadata: {
        execution: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          durationMs: 2,
          expectedOutputFormat: "json",
          stdoutTruncated: false,
          stderrTruncated: false
        },
        artifacts: { manifestId: expect.any(String), manifestPath: expect.any(String) }
      }
    });
    expect(Object.keys((payload.metadata as { execution: object }).execution).sort()).toEqual([
      "durationMs", "exitCode", "expectedOutputFormat", "signal", "stderrTruncated", "stdoutTruncated", "timedOut"
    ]);
    expect(serialized).not.toMatch(
      /THOUGHT_CANARY|UNKNOWN_CANARY|RAW_ENVELOPE_CANARY|STDERR_CANARY|PROMPT_CANARY|rawStructuredEnvelope|"argv"|"executable"|"cwd"/
    );
  });

  it("does not return raw stdout or stderr when operation parsing fails", async () => {
    const runner: CommandRunner = async command => completed(
      command,
      "PARSER_STDOUT_CANARY",
      "PARSER_STDERR_CANARY"
    );

    const result = await withArtifactBaseDir(artifactBaseDir => callRequestTool(
      "grok_request",
      { prompt: "PARSER_PROMPT_CANARY", outputFormat: "json" },
      { runner, artifactBaseDir }
    ));
    const payload = textPayload(result);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(payload);
    expect(payload).toMatchObject({ ok: false, code: "parse_failed", provider: "grok" });
    expect(JSON.stringify(result)).not.toMatch(
      /PARSER_STDOUT_CANARY|PARSER_STDERR_CANARY|PARSER_PROMPT_CANARY|"argv"|"executable"|"cwd"/
    );
  });

  it("applies resolved persistence argv before production execution", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "ok");
    };
    const persistence: NonNullable<RequestToolOptions["persistenceResolution"]> = {
      driverId: "codex.exec_review",
      driverRevision: "driver-r1",
      fingerprint: "fingerprint-r1",
      authenticatedAccount: { mode: "default", identity: "account-prod" },
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "codex" }),
      evidence: {
        provider: "codex",
        driverId: "codex.exec_review",
        operationId: "codex.request",
        commandSurface: "codex.exec",
        driverRevision: "driver-r1",
        fingerprint: "fingerprint-r1",
        observedAt: "2026-07-11T00:00:00.000Z",
        localSuppression: { kind: "argv", flag: "--ephemeral" }
      }
    };

    const result = await withArtifactBaseDir(artifactBaseDir => callRequestTool(
      "codex_exec",
      { prompt: "x" },
      { runner, artifactBaseDir, persistenceResolution: persistence }
    ));

    expect(result.isError).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.argv).toEqual(["exec", "--sandbox", "read-only", "x", "--ephemeral"]);
  });

  it("fails strict persistence policy with a typed result before runner invocation", async () => {
    let calls = 0;
    const runner: CommandRunner = async command => {
      calls += 1;
      return completed(command, "should not run");
    };
    const persistence: NonNullable<RequestToolOptions["persistenceResolution"]> = {
      driverId: "grok.headless",
      driverRevision: "driver-r1",
      fingerprint: "fingerprint-r1",
      authenticatedAccount: { mode: "default", identity: "account-prod" },
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "grok" })
    };

    const result = await withArtifactBaseDir(artifactBaseDir => callRequestTool(
      "grok_request",
      { prompt: "x" },
      { runner, artifactBaseDir, persistenceResolution: persistence }
    ));

    expect(calls).toBe(0);
    expect(result.isError).toBe(true);
    expect(textPayload(result)).toMatchObject({
      ok: false,
      code: "provider_persistence_unavailable",
      provider: "grok",
      details: { reason: "suppression_unavailable" }
    });
  });

  it.each([
    ["sensitive", "auto"],
    ["restricted", "durable"]
  ] as const)("returns capability_gated before direct %s %s execution creates an artifact or invokes the runner", async (sensitivity, gatewayPersistenceMode) => {
    let calls = 0;
    const runner: CommandRunner = async command => {
      calls += 1;
      return completed(command, "should not run");
    };
    const persistence: NonNullable<RequestToolOptions["persistenceResolution"]> = {
      driverId: "grok.headless",
      driverRevision: "driver-r1",
      fingerprint: "fingerprint-r1",
      authenticatedAccount: null,
      policy: normalizeExecutionPolicy({
        sensitivity,
        gatewayPersistenceMode,
        acknowledgeSensitiveStorage: true,
        acknowledgeProviderServiceRetention: true,
        providerLocalPersistencePolicy: "native",
        providerServiceRetentionPolicy: "accept_provider_terms"
      }, { provider: "grok" })
    };

    await withArtifactBaseDir(async artifactBaseDir => {
      const result = await callRequestTool(
        "grok_request",
        { prompt: "x" },
        { runner, artifactBaseDir, persistenceResolution: persistence }
      );

      expect(result.isError).toBe(true);
      expect(textPayload(result)).toMatchObject({
        ok: false,
        code: "capability_gated",
        provider: "grok",
        details: { reason: "sensitive_execution_gated" }
      });
      expect(calls).toBe(0);
      expect(await readdir(artifactBaseDir)).toEqual([]);
    });
  });

  it("keeps artifact_contract_unverified ahead of unsupported internal Grok suppression", async () => {
    let calls = 0;
    const runner: CommandRunner = async command => {
      calls += 1;
      return completed(command, "should not run");
    };
    // Direct media prepare still requires an exact adapter path; without it the
    // request fails closed before spawn (no provider invocation).
    const result = await callRequestTool(
      "grok_generate_image",
      { prompt: "x" },
      {
        runner,
        toolPolicy: createToolPolicy(
          normalizeGatewayConfig({ tools: { enabled: ["grok.generate_image"], disabled: [] } }),
          new Set(["grok.generate_image"])
        ),
        persistenceResolution: {
          driverId: "grok.headless",
          driverRevision: "driver-r1",
          fingerprint: "fingerprint-r1",
          authenticatedAccount: null,
          policy: normalizeExecutionPolicy({
            sensitivity: "internal",
            providerLocalPersistencePolicy: "require_suppressed"
          }, { provider: "grok" })
        }
      }
    );

    expect(result.isError).toBe(true);
    expect(textPayload(result)).toMatchObject({ ok: false, provider: "grok" });
    expect(["artifact_contract_unverified", "unsupported_field", "capability_unavailable"])
      .toContain(textPayload(result).code);
    expect(calls).toBe(0);
  });

  it.each(["public", "internal"] as const)("allows %s execution through full persistence resolution", async sensitivity => {
    let calls = 0;
    const runner: CommandRunner = async command => {
      calls += 1;
      return completed(command, "ok");
    };

    const result = await withArtifactBaseDir(artifactBaseDir => callRequestTool(
      "grok_request",
      { prompt: "x" },
      {
        runner,
        artifactBaseDir,
        persistenceResolution: {
          driverId: "grok.headless",
          driverRevision: "driver-r1",
          fingerprint: "fingerprint-r1",
          authenticatedAccount: null,
          policy: normalizeExecutionPolicy({ sensitivity, providerLocalPersistencePolicy: "native" }, { provider: "grok" })
        }
      }
    ));

    expect(result.isError).toBeUndefined();
    expect(calls).toBe(1);
  });

  it.each([
    ["codex_review", { prompt: "review" }],
    ["codex_fork_session", { prompt: "fork", sessionId: "session-1" }]
  ] as const)("does not reuse codex exec suppression evidence for %s", async (tool, args) => {
    let calls = 0;
    const runner: CommandRunner = async command => {
      calls += 1;
      return completed(command, "should not run");
    };
    const persistence: NonNullable<RequestToolOptions["persistenceResolution"]> = {
      driverId: "codex.exec_review",
      driverRevision: "driver-r1",
      fingerprint: "fingerprint-r1",
      authenticatedAccount: { mode: "default", identity: "account-prod" },
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "codex" }),
      evidence: {
        provider: "codex",
        driverId: "codex.exec_review",
        operationId: "codex.request",
        commandSurface: "codex.exec",
        driverRevision: "driver-r1",
        fingerprint: "fingerprint-r1",
        observedAt: "2026-07-11T00:00:00.000Z",
        localSuppression: { kind: "argv", flag: "--ephemeral" }
      }
    };

    const result = await withArtifactBaseDir(artifactBaseDir => callRequestTool(
      tool,
      args,
      { runner, artifactBaseDir, persistenceResolution: persistence }
    ));

    expect(calls).toBe(0);
    expect(result.isError).toBe(true);
    expect(textPayload(result)).toMatchObject({
      code: "provider_persistence_unavailable",
      details: { reason: "suppression_unavailable" }
    });
  });

  it("lists the baseline request tools", () => {
    expect(requestTools.map(tool => tool.name)).toEqual([
      "claude_request",
      "claude_structured_request",
      "codex_exec",
      "codex_review",
      "codex_fork_session",
      "codex_generate_image",
      "grok_request",
      "grok_x_search",
      "grok_generate_image",
      "grok_edit_image",
      "grok_generate_video",
      "agy_request",
      "agy_resume_conversation"
    ]);
    for (const name of [
      "codex_generate_image",
      "grok_generate_image",
      "grok_edit_image",
      "grok_generate_video"
    ]) {
      const tool = requestTools.find(candidate => candidate.name === name)!;
      expect(tool.inputSchema.required).toContain("idempotencyKey");
    }
    const codexImage = requestTools.find(candidate => candidate.name === "codex_generate_image")!;
    expect(codexImage.inputSchema.properties).not.toHaveProperty("model");
    expect(codexImage.inputSchema.properties).not.toHaveProperty("effort");
  });

  it("requires exact opt-in and the unified verifier for direct Grok X calls", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, JSON.stringify({
        structuredOutput: { query: "x", canSearchX: true, results: [] }
      }));
    };

    await withArtifactBaseDir(async artifactBaseDir => {
      const defaultResult = await callRequestTool(
        "grok_x_search",
        { query: "x" },
        { runner, artifactBaseDir }
      );
      expect(defaultResult.isError).toBe(true);
      expect(textPayload(defaultResult)).toMatchObject({ ok: false, code: "unsupported_field" });

      const facadeOnly = await callRequestTool(
        "grok_x_search",
        { query: "x" },
        {
          runner,
          artifactBaseDir,
          config: normalizeGatewayConfig({ tools: { enabled: ["grok_x_search"], disabled: [] } })
        }
      );
      expect(facadeOnly.isError).toBe(true);
      expect(textPayload(facadeOnly)).toMatchObject({ ok: false, code: "unsupported_field" });

      const exact = await callRequestTool(
        "grok_x_search",
        { query: "x" },
        {
          runner,
          artifactBaseDir,
          config: normalizeGatewayConfig({ tools: { enabled: ["grok.x_search"], disabled: [] } })
        }
      );
      expect(exact.isError).toBe(true);
      expect(textPayload(exact)).toMatchObject({ ok: false, code: "capability_unavailable" });
    });

    expect(seen).toHaveLength(0);
  });

  it("rejects direct Gated media before its compatibility handler", async () => {
    for (const name of ["grok_generate_image", "grok_generate_video"] as const) {
      const result = await callRequestTool(name, { prompt: "x" });
      expect(result.isError).toBe(true);
      expect(textPayload(result)).toMatchObject({ ok: false, code: "unsupported_field" });
    }
  });

  it("enforces Antigravity model, continue, and sandbox operations in direct dispatch", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "ok");
    };

    await withArtifactBaseDir(async artifactBaseDir => {
      const defaultModel = await callRequestTool(
        "agy_request",
        { prompt: "x", model: "Gemini 3.5 Flash (Medium)" },
        { runner, artifactBaseDir }
      );
      const defaultContinue = await callRequestTool(
        "agy_resume_conversation",
        { prompt: "x", continue: true },
        { runner, artifactBaseDir }
      );
      const sandbox = await callRequestTool(
        "agy_request",
        { prompt: "x", sandbox: true },
        { runner, artifactBaseDir }
      );
      for (const result of [defaultModel, defaultContinue, sandbox]) {
        expect(result.isError).toBe(true);
        expect(textPayload(result)).toMatchObject({ ok: false, code: "unsupported_field" });
      }

      const exactModel = await callRequestTool(
        "agy_request",
        { prompt: "x", model: "Gemini 3.5 Flash (Medium)" },
        {
          runner,
          artifactBaseDir,
          config: normalizeGatewayConfig({
            tools: { enabled: ["agy_request", "agy.exact_model"], disabled: [] }
          })
        }
      );
      const exactContinue = await callRequestTool(
        "agy_resume_conversation",
        { prompt: "x", continue: true },
        {
          runner,
          artifactBaseDir,
          config: normalizeGatewayConfig({
            tools: { enabled: ["agy_resume_conversation", "agy.continue_session"], disabled: [] }
          })
        }
      );
      expect(exactModel.isError).toBeUndefined();
      expect(exactContinue.isError).toBe(true);
      expect(textPayload(exactContinue)).toMatchObject({ code: "session_continuation_unavailable" });
    });

    expect(seen.map(command => command.argv)).toEqual([
      ["--print", "x", "--model", "Gemini 3.5 Flash (Medium)"]
    ]);
  });

  it("executes claude_request through the shared runner", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "hello from claude");
    };

    const result = await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool("claude_request", { prompt: "hello" }, { runner, artifactBaseDir })
    );
    const payload = textPayload(result);

    expect(result.isError).toBeUndefined();
    expect(seen[0]?.executable).toBe("claude");
    expect(seen[0]?.argv).toEqual(["-p", "hello"]);
    expect(payload).toMatchObject({
      provider: "claude",
      ok: true,
      text: "hello from claude"
    });
  });

  it("parses codex JSONL output and returns compatibility warnings", async () => {
    const runner: CommandRunner = async command =>
      completed(command, "{\"type\":\"message\",\"text\":\"ok\"}\n{\"type\":\"done\"}\n");

    const result = await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool(
        "codex_exec",
        { prompt: "x", json: true, fullAuto: true },
        { runner, artifactBaseDir }
      )
    );
    const payload = textPayload(result);

    expect(payload.provider).toBe("codex");
    expect(payload.structured).toEqual([
      { type: "message", text: "ok" },
      { type: "done" }
    ]);
    expect(payload.warnings).toEqual([
      {
        code: "compat_field_ignored",
        message: "fullAuto is accepted for compatibility but current Codex no longer emits --full-auto."
      }
    ]);
  });

  it("parses grok JSON output even when logs surround it", async () => {
    const runner: CommandRunner = async command => completed(command, "WARN noisy\n{\"answer\":\"ok\"}\n");

    const result = await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool(
        "grok_request",
        { prompt: "x", outputFormat: "json" },
        { runner, artifactBaseDir }
      )
    );
    const payload = textPayload(result);

    expect(payload.provider).toBe("grok");
    expect(payload.structured).toEqual({ answer: "ok" });
  });

  it("returns bounded output previews and persists only the bounded public result", async () => {
    const longText = "x".repeat(20 * 1024);
    const runner: CommandRunner = async command => completed(command, longText);

    const { payload, artifact } = await withArtifactBaseDir(async artifactBaseDir => {
      const result = await callRequestTool("grok_request", { prompt: "x" }, { runner, artifactBaseDir });
      const payload = textPayload(result) as {
        text: string;
        metadata: {
          artifacts: { manifestPath: string };
          execution: { stdoutTruncated: boolean };
        };
      };
      return {
        payload,
        artifact: JSON.parse(await readFile(payload.metadata.artifacts.manifestPath, "utf8")) as Record<string, unknown>
      };
    });

    expect(payload.text.length).toBeLessThan(longText.length);
    expect(payload.metadata.execution).toMatchObject({ stdoutTruncated: false });
    expect(artifact).toMatchObject({ result: { ok: true, text: payload.text } });
    expect(JSON.stringify(artifact).length).toBeLessThan(longText.length);
  });

  it("returns parse_failed and still writes artifacts for malformed structured output", async () => {
    const runner: CommandRunner = async command => completed(command, "not json");

    const { result, payload, artifact } = await withArtifactBaseDir(async artifactBaseDir => {
      const result = await callRequestTool(
        "grok_request",
        { prompt: "x", outputFormat: "json" },
        { runner, artifactBaseDir }
      );
      const payload = textPayload(result) as {
        ok: boolean;
        code: string;
        details: { artifacts: { manifestPath: string } };
      };
      return {
        result,
        payload,
        artifact: JSON.parse(await readFile(payload.details.artifacts.manifestPath, "utf8")) as Record<string, unknown>
      };
    });

    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      ok: false,
      code: "parse_failed"
    });
    expect(JSON.stringify(artifact)).not.toContain("not json");
    expect(artifact).toMatchObject({ result: { ok: false } });
  });

  it("keeps agy text output as text", async () => {
    const runner: CommandRunner = async command => completed(command, "agy response");

    const result = await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool("agy_request", { prompt: "x" }, { runner, artifactBaseDir })
    );
    const payload = textPayload(result);

    expect(payload.provider).toBe("agy");
    expect(payload.text).toBe("agy response");
    expect(payload.structured).toBeUndefined();
  });

  it("returns an MCP tool error when provider input validation fails", async () => {
    const result = await callRequestTool("agy_request", {
      prompt: "x",
      conversation: "abc",
      continue: true
    });
    const payload = textPayload(result);

    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      ok: false,
      code: "unsupported_field",
      provider: "agy"
    });
  });

  it("returns an MCP tool error for provider non-zero exits", async () => {
    const runner: CommandRunner = async command => completed(command, "", "bad", 2);

    const result = await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool("claude_request", { prompt: "x" }, { runner, artifactBaseDir })
    );
    const payload = textPayload(result);

    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      provider: "claude",
      ok: false,
      metadata: { execution: { exitCode: 2 } }
    });
    expect((payload as { text?: string }).text).not.toContain("bad");
    expect(payload).not.toHaveProperty("stderr");
  });

  it("persists a normalized invocation manifest and returns its identity", async () => {
    const runner: CommandRunner = async command => completed(command, "artifact ok");
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-request-tools-"));
    try {
      const result = await callRequestTool("claude_request", { prompt: "persist" }, { runner, artifactBaseDir });
      const payload = textPayload(result) as {
        metadata: {
          artifacts: { manifestId: string; manifestPath: string };
        };
      };

      const artifacts = payload.metadata.artifacts;
      const manifest = JSON.parse(await readFile(artifacts.manifestPath, "utf8")) as Record<string, unknown>;
      expect(manifest).toMatchObject({
        manifestId: artifacts.manifestId,
        invocation: {
          provider: "claude",
          operation: "claude.request",
          argumentHashes: { arg0: expect.stringMatching(/^sha256:/), arg1: expect.stringMatching(/^sha256:/) }
        },
        result: { ok: true, text: "artifact ok" }
      });
      expect(JSON.stringify(manifest)).not.toContain("persist");
    } finally {
      await rm(artifactBaseDir, { recursive: true, force: true });
    }
  });

  it("uses provider-specific request overrides and config timeout", async () => {
    const seen: PreparedCommand[] = [];
    const runner: CommandRunner = async command => {
      seen.push(command);
      return completed(command, "ok");
    };

    await withArtifactBaseDir(artifactBaseDir =>
      callRequestTool(
        "codex_exec",
        { prompt: "override me" },
        {
          artifactBaseDir,
          providerOptionsById: {
            codex: {
              executable: "/custom/codex",
              requestTimeoutMs: 99_999,
              runner
            }
          },
          config: {
            ...normalizeGatewayConfig({}),
            timeouts: { healthMs: 30_000, requestMs: 4_321 }
          }
        }
      )
    );

    expect(seen[0]).toMatchObject({
      executable: "/custom/codex",
      timeoutMs: 4_321
    });
  });

  it("delegates the v0 synchronous facade to the unified execution service", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "claude" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-unified-request", state: "succeeded" }
    }));
    const result = await callRequestTool("claude_request", {
      prompt: "unified",
      idempotencyKey: "unified-request"
    }, { executionService: { execute } as never });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      responseMode: "sync",
      idempotencyKey: "unified-request",
      arguments: { prompt: "unified" }
    }));
    expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
  });

  it("delegates Grok X search as read-only without requiring an idempotency key", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "grok" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-unified-x-search", state: "succeeded" }
    }));
    await callRequestTool("grok_x_search", {
      query: "bitcoin",
      limit: 5
    }, {
      config: normalizeGatewayConfig({ tools: { enabled: ["grok.x_search"], disabled: [] } }),
      executionService: { execute } as never
    });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      publicOperation: "grok_x_search",
      responseMode: "sync",
      arguments: { query: "bitcoin", limit: 5 },
      policy: expect.objectContaining({
        sideEffect: "read_only",
        sideEffectPolicy: "allow_workspace"
      })
    }));
    expect(execute.mock.calls[0]![0]).not.toHaveProperty("idempotencyKey");
  });

  it("fails closed when a configured unified execution resolver is temporarily unavailable", async () => {
    await withArtifactBaseDir(async artifactBaseDir => {
      const runner = vi.fn(async command => completed(command, "must-not-run"));
      const result = await callRequestTool("claude_request", { prompt: "unavailable" }, {
        artifactBaseDir,
        runner,
        resolveExecutionService: () => undefined
      });

      expect(result.structuredContent).toMatchObject({
        ok: false,
        code: "capability_unavailable",
        artifact: null
      });
      expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
      expect(runner).not.toHaveBeenCalled();
      expect(await readdir(artifactBaseDir)).toEqual([]);
    });
  });

  it("rejects unknown v0 facade fields before unified durable execution", async () => {
    const execute = vi.fn();
    const result = await callRequestTool("claude_request", {
      prompt: "fixture",
      argv: ["--raw"]
    }, { executionService: { execute } as never });

    expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field", artifact: null });
    expect(execute).not.toHaveBeenCalled();
    expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
  });
});
