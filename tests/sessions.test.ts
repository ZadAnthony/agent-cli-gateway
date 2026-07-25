import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { CommandRunner } from "../src/providers/base.js";
import { SessionStore } from "../src/sessions/store.js";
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

describe("session store", () => {
  it("creates gateway sessions with generated ids", () => {
    const store = new SessionStore();
    const session = store.createSession({
      provider: "claude",
      cwd: "/tmp/project"
    });

    expect(session.gatewaySessionId).toBeTruthy();
    expect(session).toMatchObject({
      provider: "claude",
      cwd: "/tmp/project",
      state: "active"
    });
    expect(store.getSession(session.gatewaySessionId)).toEqual(session);
  });

  it("maps parsed Claude/Grok native session ids", () => {
    const store = new SessionStore();

    expect(
      store.recordParsedNativeIds({
        provider: "grok",
        cwd: "/tmp/project",
        parsed: { sessionId: "grok-session" }
      })
    ).toMatchObject({
      provider: "grok",
      nativeSessionId: "grok-session"
    });
  });

  it("maps parsed Codex conversation ids when available", () => {
    const store = new SessionStore();

    expect(
      store.recordParsedNativeIds({
        provider: "codex",
        cwd: "/tmp/project",
        parsed: { conversationId: "codex-conversation" }
      })
    ).toMatchObject({
      provider: "codex",
      nativeConversationId: "codex-conversation"
    });
  });

  it("records fresh Antigravity sessions and binds conversation ids when explicitly provided", () => {
    const store = new SessionStore();

    expect(store.recordAgyConversation({ cwd: "/tmp/project" })).toMatchObject({
      provider: "agy",
      cwd: "/tmp/project"
    });
    expect(
      store.recordAgyConversation({
        cwd: "/tmp/project",
        conversation: "agy-conversation"
      })
    ).toMatchObject({
      provider: "agy",
      nativeConversationId: "agy-conversation"
    });
  });

  it("rejects concurrent continue-latest leases per provider", () => {
    const store = new SessionStore();
    const lease = store.beginContinueLatest("claude");

    expect(() => store.beginContinueLatest("claude")).toThrow(
      "continue latest is already running for provider claude"
    );
    store.endContinueLatest("claude", lease.token);
    expect(() => store.beginContinueLatest("claude")).not.toThrow();
  });
});

describe("request tool session integration", () => {
  it("records native session ids from structured provider output", async () => {
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-sessions-"));
    try {
      const sessionStore = new SessionStore();
      const runner: CommandRunner = async command => completed(command, "{\"sessionId\":\"grok-native\"}\n");

      const result = await callRequestTool(
        "grok_request",
        { prompt: "x", outputFormat: "json" },
        { runner, artifactBaseDir, sessionStore }
      );
      const payload = textPayload(result) as { metadata: { session?: Record<string, unknown> } };

      expect(payload.metadata.session).toMatchObject({
        provider: "grok",
        nativeSessionId: "grok-native"
      });
    } finally {
      await rm(artifactBaseDir, { recursive: true, force: true });
    }
  });

  it("rejects concurrent continue-latest request tools for the same provider", async () => {
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-sessions-"));
    try {
      const sessionStore = new SessionStore();
      let releaseFirst: (() => void) | undefined;
      let markFirstStarted: (() => void) | undefined;
      const firstStarted = new Promise<void>(resolve => {
        markFirstStarted = resolve;
      });
      const runner: CommandRunner = async command =>
        new Promise(resolve => {
          releaseFirst = () => resolve(completed(command, "first"));
          markFirstStarted?.();
        });

      const first = callRequestTool(
        "claude_request",
        { prompt: "first", continueLatest: true },
        { runner, artifactBaseDir, sessionStore }
      );

      await firstStarted;

      const second = await callRequestTool(
        "claude_request",
        { prompt: "second", continueLatest: true },
        { runner, artifactBaseDir, sessionStore }
      );

      expect(second.isError).toBe(true);
      expect(textPayload(second)).toMatchObject({
        ok: false,
        code: "unsupported_field",
        provider: "claude"
      });

      releaseFirst?.();
      expect((await first).isError).toBeUndefined();

      const third = await callRequestTool(
        "claude_request",
        { prompt: "third", continueLatest: true },
        {
          runner: async command => completed(command, "third"),
          artifactBaseDir,
          sessionStore
        }
      );
      expect(third.isError).toBeUndefined();
    } finally {
      await rm(artifactBaseDir, { recursive: true, force: true });
    }
  });
});
