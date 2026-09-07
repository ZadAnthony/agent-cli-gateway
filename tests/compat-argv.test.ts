import { describe, expect, it } from "vitest";

import {
  argvFor,
  extractCompatSessionId
} from "../src/providers/drivers/builtins.js";

describe("compatibility argvFor", () => {
  it("passes model for Claude, Grok, and Agy", () => {
    expect(argvFor("claude", "hi", "claude-sonnet-5")).toContain("--model");
    expect(argvFor("claude", "hi", "claude-sonnet-5")).toContain("claude-sonnet-5");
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

  it("passes Grok reasoning effort", () => {
    const argv = argvFor("grok", "hi", null, { effort: "high" });
    expect(argv).toEqual(expect.arrayContaining(["--reasoning-effort", "high"]));
  });

  it("emits Grok's streaming result format with no structured-output controls", () => {
    const argv = argvFor("grok", "return a result", null, {});

    expect(argv).toEqual(expect.arrayContaining(["--output-format", "streaming-json"]));
    expect(argv).not.toContain("--json-schema");
    expect(argv).not.toContain("--disable-web-search");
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

  it("emits Agy conversation flags", () => {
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
});
