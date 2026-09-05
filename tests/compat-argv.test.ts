import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  argvFor,
  extractCompatSessionId,
  parseCodexCompatExecOutput
} from "../src/providers/drivers/builtins.js";

describe("compatibility argvFor", () => {
  it("passes model for all four CLIs", () => {
    expect(argvFor("claude", "hi", "claude-sonnet-5")).toContain("--model");
    expect(argvFor("claude", "hi", "claude-sonnet-5")).toContain("claude-sonnet-5");
    expect(argvFor("codex", "hi", "o3")).toEqual(expect.arrayContaining(["--model", "o3"]));
    expect(argvFor("grok", "hi", "grok-4")).toEqual(expect.arrayContaining(["--model", "grok-4"]));
    expect(argvFor("agy", "hi", "Gemini 3.5 Flash (High)")).toEqual(
      expect.arrayContaining(["--model", "Gemini 3.5 Flash (High)"])
    );
  });

  it("passes Claude effort when valid", () => {
    const argv = argvFor("claude", "hi", null, { effort: "high" });
    expect(argv).toEqual(expect.arrayContaining(["--effort", "high"]));
  });

  it("uses Claude stream-json so the actual model and terminal status are provable", () => {
    expect(argvFor("claude", "hi", "claude-sonnet-5")).toEqual(expect.arrayContaining([
      "--verbose", "--output-format", "stream-json", "--model", "claude-sonnet-5"
    ]));
  });

  it("passes Codex reasoning effort via config override", () => {
    const argv = argvFor("codex", "hi", null, { effort: "high" });
    expect(argv).toEqual(expect.arrayContaining(["-c", 'model_reasoning_effort="high"']));
    expect(argv).toEqual(expect.arrayContaining(["--sandbox", "read-only"]));
  });

  it("allows workspace writes for Codex skill-backed media operations", () => {
    const argv = argvFor("codex", "$imagegen generate an image", null, {
      durableSession: true,
      sideEffect: "external_write",
      codexImageGeneration: true
    });

    expect(argv).toEqual(expect.arrayContaining(["--sandbox", "workspace-write"]));
  });

  it("does not broaden ordinary Codex requests from a side-effect classification alone", () => {
    const argv = argvFor("codex", "ordinary request", null, {
      durableSession: true,
      sideEffect: "external_write"
    });

    expect(argv).toEqual(expect.arrayContaining(["--sandbox", "read-only"]));
  });

  it("maps non-native Codex ambient config policies to native isolation flags", () => {
    for (const ambientConfig of ["isolated", "minimal"] as const) {
      const fresh = argvFor("codex", "hi", null, { ambientConfig, durableSession: true });
      const resume = argvFor("codex", "hi", null, { ambientConfig, resumeId: "thread-1" });
      expect(fresh).toEqual(expect.arrayContaining(["--ignore-user-config", "--ignore-rules"]));
      expect(resume).toEqual(expect.arrayContaining(["--ignore-user-config", "--ignore-rules"]));
    }
    expect(argvFor("codex", "hi", null, { ambientConfig: "native" }))
      .not.toEqual(expect.arrayContaining(["--ignore-user-config"]));
  });

  it("passes Grok reasoning effort", () => {
    const argv = argvFor("grok", "hi", null, { effort: "high" });
    expect(argv).toEqual(expect.arrayContaining(["--reasoning-effort", "high"]));
  });

  it("binds Grok's public schema and web-search controls to the native command", () => {
    const schema = JSON.stringify({
      type: "object",
      additionalProperties: false,
      properties: { answer: { type: "string" } },
      required: ["answer"]
    });
    const argv = argvFor("grok", "return structured output", null, {
      jsonSchema: schema,
      disableWebSearch: true
    });

    expect(argv).toEqual(expect.arrayContaining([
      "--output-format", "json",
      "--json-schema", schema,
      "--disable-web-search"
    ]));
  });

  it("keeps native search but isolates read-only Grok runs from ambient mutation tools", () => {
    const argv = argvFor("grok", "hi", null, {
      memory: "disabled",
      sideEffect: "read_only"
    });
    expect(argv).toEqual(expect.arrayContaining([
      "--no-memory",
      "--no-subagents",
      "--disallowed-tools",
      "Agent,run_terminal_cmd,run_terminal_command,search_replace,write_file,write",
      "--deny",
      "MCPTool(*)"
    ]));
    expect(argv).not.toContain("--permission-mode");
    expect(argv.join(",")).not.toContain("search_tool");
    expect(argv.join(",")).not.toContain("use_tool");
  });

  it("preserves requested native memory and resume subagent semantics for Grok", () => {
    const argv = argvFor("grok", "hi", null, {
      memory: "native",
      sideEffect: "external_write",
      resumeId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    });
    expect(argv).not.toContain("--no-memory");
    expect(argv).not.toContain("--no-subagents");
    expect(argv).not.toContain("--disallowed-tools");
    expect(argv).not.toContain("--deny");
    expect(argv).not.toContain("--permission-mode");
  });

  it("emits Claude session capture and resume flags", () => {
    const fresh = argvFor("claude", "hi", null, { sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    expect(fresh).toEqual(expect.arrayContaining([
      "--session-id", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    ]));
    const resume = argvFor("claude", "hi", null, { resumeId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    expect(resume).toEqual(expect.arrayContaining([
      "--resume", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    ]));
  });

  it("emits Grok session capture and resume flags", () => {
    const fresh = argvFor("grok", "hi", null, { sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    expect(fresh).toEqual(expect.arrayContaining([
      "--session-id", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    ]));
    const resume = argvFor("grok", "hi", null, { resumeId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    expect(resume).toEqual(expect.arrayContaining([
      "--resume", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    ]));
  });

  it("emits Codex resume and Agy conversation flags", () => {
    expect(argvFor("codex", "hi", null, { resumeId: "thread-1" }).slice(0, 5)).toEqual([
      "exec", "--sandbox", "read-only", "resume", "thread-1"
    ]);
    expect(argvFor("agy", "hi", null, { resumeId: "conv-1" })).toEqual(
      expect.arrayContaining(["--conversation", "conv-1"])
    );
  });

  it("emits Agy --log-file for session capture", () => {
    const argv = argvFor("agy", "hi", null, { logFile: "/tmp/agy-capture.log" });
    expect(argv).toEqual(expect.arrayContaining(["--log-file", "/tmp/agy-capture.log"]));
  });

  it("adds Agy's bypass flag only for the explicit full-access marker", () => {
    const full = argvFor("agy", "hi", "Gemini 3.5 Flash (High)", {
      effort: "high",
      nativePermissions: "full_access",
      resumeId: "agy-conversation-1",
      logFile: "/tmp/agy-full-access.log"
    });
    expect(full).toEqual(expect.arrayContaining([
      "--model", "Gemini 3.5 Flash (High)",
      "--effort", "high",
      "--mode", "accept-edits",
      "--dangerously-skip-permissions",
      "--conversation", "agy-conversation-1",
      "--log-file", "/tmp/agy-full-access.log"
    ]));

    const externalWrite = argvFor("agy", "hi", null, { sideEffect: "external_write" });
    expect(externalWrite).not.toContain("--dangerously-skip-permissions");
    expect(argvFor("codex", "hi", null, { nativePermissions: "full_access" }))
      .not.toContain("--dangerously-skip-permissions");
  });

  it("extracts session ids from provider output", () => {
    expect(extractCompatSessionId("claude", '{"session_id":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}', ""))
      .toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(extractCompatSessionId("grok", '{"type":"end","session_id":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}', ""))
      .toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(extractCompatSessionId("grok", '{"stopReason":"end_turn","sessionId":"bbbbbbbb-cccc-dddd-eeee-ffffffffffff"}', ""))
      .toBe("bbbbbbbb-cccc-dddd-eeee-ffffffffffff");
    expect(extractCompatSessionId("codex", '{"thread_id":"thread-xyz"}', "")).toBe("thread-xyz");
    expect(extractCompatSessionId("agy", '{"conversationId":"conv-9"}', "")).toBe("conv-9");
    expect(
      extractCompatSessionId(
        "agy",
        "",
        'I0716 10:11:43.602979 63297 server.go:861] Created conversation f5fb5699-af3a-4800-9d9d-74d77cbf4fba'
      )
    ).toBe("f5fb5699-af3a-4800-9d9d-74d77cbf4fba");
    expect(
      extractCompatSessionId(
        "agy",
        "",
        "Print mode: conversation=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee, sending message"
      )
    ).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  });

  it("accepts only a completed Codex agent response", () => {
    const output = parseCodexCompatExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item-1", type: "agent_message", text: "line one\nline two" }
      }),
      JSON.stringify({ type: "turn.completed" })
    ].join("\n"));
    expect(output).toEqual({
      threadId: "thread-1",
      text: "line one\nline two",
      nonTerminalErrorCount: 0
    });
  });

  it("uses the terminal Codex turn outcome instead of recoverable error items", () => {
    expect(() => parseCodexCompatExecOutput(
      JSON.stringify({ type: "error", message: "provider failed" })
    )).toThrow("provider_failure");
    expect(() => parseCodexCompatExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.failed", error: { message: "failed" } })
    ].join("\n"))).toThrow("provider_failure");
    expect(() => parseCodexCompatExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "turn.completed" })
    ].join("\n"))).toThrow("did not produce a completed agent response");
    expect(parseCodexCompatExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "item.completed", item: { id: "error-1", type: "error" } }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item-1", type: "agent_message", text: "valid final answer" }
      }),
      JSON.stringify({ type: "turn.completed" })
    ].join("\n"))).toEqual({
      threadId: "thread-1",
      text: "valid final answer",
      nonTerminalErrorCount: 1
    });
    expect(() => parseCodexCompatExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "item.completed", item: { id: "error-1", type: "error" } }),
      JSON.stringify({ type: "turn.completed" })
    ].join("\n"))).toThrow("did not produce a completed agent response");
  });

  it("keeps the 0.144.4 recoverable-error fixture metadata-only", async () => {
    const fixture = JSON.parse(await readFile(new URL(
      "./fixtures/codex/compat-0.144.4-recoverable-error.metadata.json",
      import.meta.url
    ), "utf8")) as Record<string, unknown>;
    const forbiddenKey = /^(?:prompt|response|text|message|stdout|stderr|argv|cwd|thread_id|session_id|credential|secret|raw|payload)$/iu;
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        expect(key).not.toMatch(forbiddenKey);
        if (Array.isArray(nested)) nested.forEach(visit);
        else visit(nested);
      }
    };
    visit(fixture);
    expect(fixture).toMatchObject({
      evidenceLevel: "fixture",
      cliVersion: "0.144.4",
      protocolSource: "openai-codex-rust-v0.144.4",
      metadata: {
        eventSequence: [
          "thread.started",
          "turn.started",
          "item.completed:error",
          "item.completed:error",
          "item.completed:agent_message",
          "turn.completed"
        ],
        recoverableDiagnosticCount: 2,
        terminal: "turn.completed"
      }
    });
  });

  it.each([
    ["malformed frame", "not-json", "malformed_frame"],
    ["non-object frame", "[]", "malformed_frame"],
    ["missing frame type", JSON.stringify({ value: 1 }), "missing_frame_type"],
    ["unknown top-level frame", JSON.stringify({ type: "turn.paused" }), "unsupported_frame"],
    [
      "missing item type",
      JSON.stringify({ type: "item.completed", item: { id: "item-1" } }),
      "missing_item_type"
    ],
    [
      "unknown item type",
      JSON.stringify({ type: "item.completed", item: { id: "item-1", type: "future_item" } }),
      "unsupported_item_type"
    ]
  ])("fails closed for %s", (_label, frame, reason) => {
    try {
      parseCodexCompatExecOutput(frame);
      throw new Error("expected parse failure");
    } catch (error) {
      expect(error).toMatchObject({ code: "protocol_incompatible", details: { reason } });
    }
  });

  it("fails closed on conflicting threads, post-terminal data, and a later failed turn", () => {
    expect(() => parseCodexCompatExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "thread.started", thread_id: "thread-2" })
    ].join("\n"))).toThrow("invalid or conflicting thread identity");
    expect(() => parseCodexCompatExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "item.completed", item: { id: "item-1", type: "agent_message", text: "answer" } }),
      JSON.stringify({ type: "turn.completed" }),
      JSON.stringify({ type: "item.completed", item: { id: "late", type: "reasoning", text: "late" } })
    ].join("\n"))).toThrow("after turn completion");
    expect(() => parseCodexCompatExecOutput([
      JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
      JSON.stringify({ type: "item.completed", item: { id: "item-1", type: "agent_message", text: "answer" } }),
      JSON.stringify({ type: "turn.failed", error: { message: "failed" } })
    ].join("\n"))).toThrow("provider_failure");
  });
});
