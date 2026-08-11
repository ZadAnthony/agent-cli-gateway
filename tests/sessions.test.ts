import { describe, expect, it } from "vitest";

import { SessionStore } from "../src/sessions/store.js";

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
