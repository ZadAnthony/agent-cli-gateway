import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  nativeResumeForSession,
  projectNativeResume,
  type NativeResumeSession
} from "../src/sessions/nativeResume.js";
import { openFixtureStateStore } from "../src/state/testing.js";

function workspaceIdentity(cwd: string): string {
  return `sha256:${createHash("sha256").update(cwd, "utf8").digest("hex")}`;
}

function session(
  provider: NativeResumeSession["provider"],
  cwd: string,
  overrides: Partial<NativeResumeSession> = {}
): NativeResumeSession {
  const id = `native-${provider}`;
  return {
    gatewaySessionId: `gateway-${provider}`,
    provider,
    ...(provider === "codex" || provider === "agy"
      ? { nativeConversationId: id }
      : { nativeSessionId: id }),
    nativeIdentityVerified: true,
    state: "active",
    workspaceIdentity: workspaceIdentity(cwd),
    ...overrides
  };
}

describe("native resume projection", () => {
  it.each([
    ["claude", "claude", ["--resume", "native-claude"]],
    ["codex", "codex", ["resume", "native-codex"]],
    ["grok", "grok", ["--resume", "native-grok"]],
    ["agy", "agy", ["--conversation", "native-agy"]]
  ] as const)("projects the fixed %s native resume command", (provider, executable, argv) => {
    const fixture = openFixtureStateStore();
    try {
      const cwd = realpathSync.native(fixture.directory);
      expect(projectNativeResume(session(provider, cwd), cwd)).toEqual({
        id: `native-${provider}`,
        cwd,
        executable,
        argv
      });
    } finally {
      fixture.close();
    }
  });

  it("uses the latest matching durable job cwd", () => {
    const fixture = openFixtureStateStore();
    try {
      const cwd = realpathSync.native(fixture.directory);
      const source = session("codex", cwd);
      const result = nativeResumeForSession(source, {
        listForSession: (gatewaySessionId, limit) => {
          expect(gatewaySessionId).toBe(source.gatewaySessionId);
          expect(limit).toBe(100);
          return [{
            operationSpec: { provider: "codex", executionCwd: cwd }
          }] as never;
        }
      });
      expect(result).toEqual({
        id: "native-codex",
        cwd,
        executable: "codex",
        argv: ["resume", "native-codex"]
      });
    } finally {
      fixture.close();
    }
  });

  it("omits projection for noncanonical, missing, or identity-mismatched cwd values", () => {
    const fixture = openFixtureStateStore();
    try {
      const cwd = realpathSync.native(fixture.directory);
      const source = session("claude", cwd);
      expect(projectNativeResume(source, "relative-workspace")).toBeUndefined();
      expect(projectNativeResume(source, join(cwd, "does-not-exist"))).toBeUndefined();
      expect(projectNativeResume({ ...source, workspaceIdentity: workspaceIdentity(join(cwd, "other")) }, cwd))
        .toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("omits projection for inactive, unverified, or provider-wrong native identity", () => {
    const fixture = openFixtureStateStore();
    try {
      const cwd = realpathSync.native(fixture.directory);
      const source = session("codex", cwd);
      expect(projectNativeResume({ ...source, state: "closed" }, cwd)).toBeUndefined();
      expect(projectNativeResume({ ...source, nativeIdentityVerified: false }, cwd)).toBeUndefined();
      expect(projectNativeResume({
        ...source,
        nativeConversationId: undefined,
        nativeSessionId: "wrong-native-field"
      }, cwd)).toBeUndefined();
    } finally {
      fixture.close();
    }
  });
});
