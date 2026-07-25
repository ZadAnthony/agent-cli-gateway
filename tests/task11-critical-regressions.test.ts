import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import { EventRepository } from "../src/events/repository.js";
import { JobRepository } from "../src/jobs/repository.js";
import type { CommandRunner } from "../src/providers/base.js";
import { SessionRepository } from "../src/sessions/repository.js";
import { SessionService, type CreatePersistentSessionInput } from "../src/sessions/service.js";
import { SessionStore } from "../src/sessions/store.js";
import { StateStore } from "../src/state/store.js";
import { createFixtureDirectory, openFixtureStateStore } from "../src/state/testing.js";
import { callRequestTool } from "../src/tools/requestTools.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

const FINGERPRINT = `sha256:${"f".repeat(64)}`;

function completed(command: PreparedCommand, stdout = "ok"): CompletedProcess {
  return {
    command,
    exitCode: 0,
    signal: null,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    timedOut: false
  };
}

function persistentSession(overrides: Partial<CreatePersistentSessionInput> = {}): CreatePersistentSessionInput {
  return {
    provider: "claude",
    driverId: "claude.headless",
    nativeSessionId: "native-1",
    nativeIdentityVerified: true,
    workspaceIdentity: `sha256:${"a".repeat(64)}`,
    modelPolicy: "provider_default",
    requestedModel: null,
    actualModel: null,
    effort: null,
    executionAccessProfile: {},
    policyRevision: "policy-v1",
    providerFingerprint: FINGERPRINT,
    origin: "known_native",
    sensitivity: "internal",
    ...overrides
  };
}

function publicJob(repository: JobRepository, suffix: string) {
  return repository.create({
    jobId: `job-${suffix}`,
    operationSpec: { version: 2, payloadId: `payload-${suffix}` },
    requestHash: `request-${suffix}`,
    sensitivity: "internal",
    payload: { fixture: suffix }
  });
}

describe("Task 11 critical review regressions", () => {
  it("selects, revalidates, and leases latest atomically across stores, with renewal beyond the original TTL", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    let nowMs = Date.parse("2026-07-12T00:00:00.000Z");
    const clock = () => new Date(nowMs);
    const firstStore = StateStore.open({ path, clock });
    const secondStore = StateStore.open({ path, clock });
    try {
      const first = new SessionService(new SessionRepository(firstStore), 1_000);
      const second = new SessionService(new SessionRepository(secondStore), 1_000);
      first.create(persistentSession({ gatewaySessionId: "renewed-session" }));

      let handle = first.beginContinueLatest("claude", `sha256:${"a".repeat(64)}`);
      nowMs += 700;
      handle = first.renewContinuation(handle);
      nowMs += 700;

      expect(() => second.beginContinueLatest("claude", `sha256:${"a".repeat(64)}`))
        .toThrowError(expect.objectContaining({ code: "session_busy" }));
      expect(first.endContinuation(handle)).toBe(true);

      const closed = first.create(persistentSession({ gatewaySessionId: "closed-session" }));
      first.repository.close(closed.gatewaySessionId);
      expect(() => first.beginContinuation(closed.gatewaySessionId))
        .toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
    } finally {
      secondStore.close();
      firstStore.close();
    }
  });

  it("never mutates an already published event sequence during text-delta compaction", () => {
    const fixture = openFixtureStateStore();
    try {
      const jobs = new JobRepository(fixture.store);
      const job = publicJob(jobs, "immutable-cursor");
      const events = new EventRepository(fixture.store, { maxTextDeltaBytes: 64 });
      const first = events.append({ jobId: job.jobId, kind: "message_delta", payload: { text: "first" } });
      expect(events.list({ jobId: job.jobId, afterSequence: 0 })).toMatchObject({
        events: [{ sequence: first.sequence, payload: { text: "first" } }],
        nextCursor: null
      });

      const second = events.append({ jobId: job.jobId, kind: "message_delta", payload: { text: "second" } });
      expect(second.sequence).toBeGreaterThan(first.sequence);
      expect(events.list({ jobId: job.jobId, afterSequence: first.sequence })).toMatchObject({
        events: [{ sequence: second.sequence, payload: { text: "second" } }],
        nextCursor: null
      });
    } finally {
      fixture.close();
    }
  });

  it("binds persisted verified Antigravity latest to exact --conversation argv", async () => {
    const fixture = openFixtureStateStore();
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "task11-agy-exact-"));
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      service.create(persistentSession({
        gatewaySessionId: "agy-exact",
        provider: "agy",
        driverId: "agy.headless",
        nativeSessionId: undefined,
        nativeConversationId: "agy-native-exact",
        workspaceIdentity: `sha256:${createHash("sha256").update(process.cwd(), "utf8").digest("hex")}`,
        origin: "known_native"
      }));
      const sessionStore = new SessionStore(service);
      const seen: PreparedCommand[] = [];
      const runner: CommandRunner = async command => {
        seen.push(command);
        return completed(command);
      };

      const result = await callRequestTool("agy_resume_conversation", {
        prompt: "continue exactly",
        continue: true
      }, {
        artifactBaseDir,
        runner,
        sessionStore,
        config: normalizeGatewayConfig({
          tools: { enabled: ["agy_resume_conversation", "agy.continue_session"], disabled: [] }
        })
      });

      expect(result.isError).toBeUndefined();
      expect(seen).toHaveLength(1);
      expect(seen[0]!.argv).toContain("--conversation");
      expect(seen[0]!.argv).toContain("agy-native-exact");
      expect(seen[0]!.argv).not.toContain("--continue");
    } finally {
      await rm(artifactBaseDir, { recursive: true, force: true });
      fixture.close();
    }
  });

  it("isolates a stale continuation before recording its result", async () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "task11-agy-stale-"));
    let nowMs = Date.parse("2026-07-12T00:00:00.000Z");
    const clock = () => new Date(nowMs);
    const firstStore = StateStore.open({ path, clock });
    const secondStore = StateStore.open({ path, clock });
    const firstService = new SessionService(new SessionRepository(firstStore), 1_000);
    const secondService = new SessionService(new SessionRepository(secondStore), 1_000);
    const firstSessions = new SessionStore(firstService);
    const secondSessions = new SessionStore(secondService);
    let replacement: ReturnType<SessionStore["beginContinueLatest"]> | undefined;
    try {
      const workspace = `sha256:${createHash("sha256").update(process.cwd(), "utf8").digest("hex")}`;
      firstService.create(persistentSession({
        gatewaySessionId: "agy-stale",
        provider: "agy",
        driverId: "agy.headless",
        nativeSessionId: undefined,
        nativeConversationId: "agy-native-stale",
        workspaceIdentity: workspace,
        origin: "known_native"
      }));

      const result = await callRequestTool("agy_resume_conversation", {
        prompt: "stale result",
        continue: true
      }, {
        artifactBaseDir,
        sessionStore: firstSessions,
        runner: async command => {
          nowMs += 1_001;
          replacement = secondSessions.beginContinueLatest("agy", command.cwd);
          nowMs += 1;
          return completed(command);
        },
        config: normalizeGatewayConfig({
          tools: { enabled: ["agy_resume_conversation", "agy.continue_session"], disabled: [] }
        })
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("provider_busy");
      expect(firstService.get("agy-stale")?.lastUsedAt).toBe(new Date(nowMs - 1).toISOString());
    } finally {
      if (replacement) secondSessions.endContinueLatest("agy", replacement.token);
      await rm(artifactBaseDir, { recursive: true, force: true });
      secondStore.close();
      firstStore.close();
    }
  });

  it("fences the session result commit when ownership changes inside onProcessSettled", async () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "task11-agy-callback-stale-"));
    let nowMs = Date.parse("2026-07-12T00:00:00.000Z");
    const clock = () => new Date(nowMs);
    const firstStore = StateStore.open({ path, clock });
    const secondStore = StateStore.open({ path, clock });
    const firstService = new SessionService(new SessionRepository(firstStore), 1_000);
    const secondService = new SessionService(new SessionRepository(secondStore), 1_000);
    const firstSessions = new SessionStore(firstService);
    const secondSessions = new SessionStore(secondService);
    let replacement: ReturnType<SessionStore["beginContinueLatest"]> | undefined;
    try {
      const workspace = `sha256:${createHash("sha256").update(process.cwd(), "utf8").digest("hex")}`;
      firstService.create(persistentSession({
        gatewaySessionId: "agy-callback-stale",
        provider: "agy",
        driverId: "agy.headless",
        nativeSessionId: undefined,
        nativeConversationId: "agy-native-callback-stale",
        workspaceIdentity: workspace,
        origin: "known_native"
      }));

      const result = await callRequestTool("agy_resume_conversation", {
        prompt: "callback stale result",
        continue: true
      }, {
        artifactBaseDir,
        sessionStore: firstSessions,
        runner: async command => completed(command),
        onProcessSettled: () => {
          nowMs += 1_001;
          replacement = secondSessions.beginContinueLatest("agy", process.cwd());
          nowMs += 1;
        },
        config: normalizeGatewayConfig({
          tools: { enabled: ["agy_resume_conversation", "agy.continue_session"], disabled: [] }
        })
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("provider_busy");
      expect(firstService.get("agy-callback-stale")?.lastUsedAt).toBe(new Date(nowMs - 1).toISOString());
    } finally {
      if (replacement) secondSessions.endContinueLatest("agy", replacement.token);
      await rm(artifactBaseDir, { recursive: true, force: true });
      secondStore.close();
      firstStore.close();
    }
  });
});
