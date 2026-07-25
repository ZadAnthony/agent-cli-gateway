import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import { normalizeJobEvent } from "../src/events/normalize.js";
import { EventRepository } from "../src/events/repository.js";
import { JobRepository } from "../src/jobs/repository.js";
import type { CommandRunner } from "../src/providers/base.js";
import { SessionRepository } from "../src/sessions/repository.js";
import { SessionService, type CreatePersistentSessionInput } from "../src/sessions/service.js";
import { SessionStore } from "../src/sessions/store.js";
import { StateStore } from "../src/state/store.js";
import { createFixtureDirectory, inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";
import { callRequestTool } from "../src/tools/requestTools.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const WORKSPACE = `sha256:${"a".repeat(64)}`;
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

function session(overrides: Partial<CreatePersistentSessionInput> = {}): CreatePersistentSessionInput {
  return {
    provider: "claude",
    driverId: "claude.headless",
    nativeSessionId: "native-1",
    nativeIdentityVerified: true,
    workspaceIdentity: WORKSPACE,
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

describe("Task 11 important event regressions", () => {
  it("retains stable native-id receipts after output eviction", () => {
    const fixture = openFixtureStateStore();
    try {
      const jobs = new JobRepository(fixture.store);
      const job = publicJob(jobs, "receipt");
      const events = new EventRepository(fixture.store, { maxEventsPerJob: 2 });
      const first = events.append({
        jobId: job.jobId, nativeEventId: "native-1", kind: "status", payload: { status: "one" }
      });
      events.append({ jobId: job.jobId, nativeEventId: "native-2", kind: "status", payload: { status: "two" } });
      events.append({ jobId: job.jobId, nativeEventId: "native-3", kind: "status", payload: { status: "three" } });
      expect(inspectStateRows(fixture.databasePath, "job_events").map(row => row.sequence)).toEqual([2, 3]);

      const replay = events.append({
        jobId: job.jobId, nativeEventId: "native-1", kind: "status", payload: { status: "changed" }
      });
      expect(replay).toEqual(first);
      expect(inspectStateRows(fixture.databasePath, "job_events").map(row => row.sequence)).toEqual([2, 3]);
    } finally {
      fixture.close();
    }
  });

  it("uses one queue cap for repository terminal events, protects terminal, and rejects late events", () => {
    const fixture = openFixtureStateStore();
    try {
      const jobs = new JobRepository(fixture.store, { maxEventsPerJob: 2 });
      const job = publicJob(jobs, "terminal-cap");
      const events = new EventRepository(fixture.store, { maxEventsPerJob: 2 });
      for (const value of ["one", "two", "three"]) {
        events.append({ jobId: job.jobId, kind: "status", payload: { status: value } });
      }
      jobs.requestCancellationById(job.jobId);

      const page = events.list({ jobId: job.jobId });
      expect(page.events).toHaveLength(2);
      expect(page.events.at(-1)).toMatchObject({ kind: "completed", payload: { state: "cancelled" } });
      expect(() => events.append({ jobId: job.jobId, kind: "status", payload: { status: "late" } }))
        .toThrowError(expect.objectContaining({ code: "job_terminal" }));
    } finally {
      fixture.close();
    }
  });

  it("persists the effective queue cap across repository options, instances, and restart", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const firstStore = StateStore.open({ path });
    let jobId = "";
    try {
      const jobs = new JobRepository(firstStore);
      const job = publicJob(jobs, "persisted-cap");
      jobId = job.jobId;
      const events = new EventRepository(firstStore, { maxEventsPerJob: 2 });
      for (const value of ["one", "two", "three"]) {
        events.append({ jobId, kind: "status", payload: { status: value } });
      }
    } finally {
      firstStore.close();
    }

    const secondStore = StateStore.open({ path });
    try {
      new JobRepository(secondStore).requestCancellationById(jobId);
      const page = new EventRepository(secondStore).list({ jobId });
      expect(page.events).toHaveLength(2);
      expect(page.events.at(-1)?.kind).toBe("completed");
    } finally {
      secondStore.close();
    }
  });

  it("compacts adjacent batch deltas before sequence allocation without rewriting published rows", () => {
    const fixture = openFixtureStateStore();
    try {
      const jobs = new JobRepository(fixture.store);
      const job = publicJob(jobs, "batch-compaction");
      const events = new EventRepository(fixture.store, { maxTextDeltaBytes: 8 });
      const published = events.append({
        jobId: job.jobId, kind: "message_delta", payload: { text: "published" }
      });
      const compacted = events.appendBatch([
        { jobId: job.jobId, kind: "message_delta", payload: { text: "abcd" } },
        { jobId: job.jobId, kind: "message_delta", payload: { text: "efgh" } },
        { jobId: job.jobId, kind: "message_delta", payload: { text: "ijkl" } }
      ]);

      expect(compacted).toHaveLength(2);
      expect(compacted.map(event => event.payload.text)).toEqual(["abcdefgh", "ijkl"]);
      expect(compacted.map(event => event.sequence)).toEqual([published.sequence + 1, published.sequence + 2]);
      expect(events.list({ jobId: job.jobId }).events[0]).toEqual(published);

      const redacted = new EventRepository(fixture.store, {
        maxTextDeltaBytes: 8,
        knownSecrets: ["secret-value"]
      }).appendBatch([
        { jobId: job.jobId, kind: "message_delta", payload: { text: "secret-" } },
        { jobId: job.jobId, kind: "message_delta", payload: { text: "value" } }
      ]);
      expect(redacted.map(event => event.payload.text).join("")).toBe("[REDACTED]");
    } finally {
      fixture.close();
    }
  });
});

describe("Task 11 important session regressions", () => {
  it("persists a successful fresh Antigravity run as unverified Gateway-created state", async () => {
    const fixture = openFixtureStateStore();
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "task11-agy-fresh-"));
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const sessionStore = new SessionStore(service);
      const result = await callRequestTool("agy_request", { prompt: "fresh" }, {
        artifactBaseDir,
        runner: async command => completed(command),
        sessionStore
      });
      expect(result.isError).toBeUndefined();
      const latest = service.repository.findLatest(
        "agy",
        `sha256:${createHash("sha256").update(process.cwd(), "utf8").digest("hex")}`
      );
      expect(latest).toMatchObject({
        provider: "agy",
        origin: "gateway_created",
        nativeIdentityVerified: false
      });
      expect(() => service.requireContinuable(latest!.gatewaySessionId))
        .toThrowError(expect.objectContaining({ code: "session_continuation_unavailable" }));
    } finally {
      await rm(artifactBaseDir, { recursive: true, force: true });
      fixture.close();
    }
  });

  it("persists caller-supplied Claude ids as known native and rejects output identity mismatch", async () => {
    const fixture = openFixtureStateStore();
    const artifactBaseDir = await mkdtemp(join(tmpdir(), "task11-claude-known-"));
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      const sessionStore = new SessionStore(service);
      const runner: CommandRunner = async command => completed(command, "plain result");
      const known = await callRequestTool("claude_request", {
        prompt: "resume", sessionId: "caller-native"
      }, { artifactBaseDir, runner, sessionStore });
      expect(known.isError).toBeUndefined();
      const persisted = service.repository.findLatest(
        "claude",
        `sha256:${createHash("sha256").update(process.cwd(), "utf8").digest("hex")}`
      );
      expect(persisted).toMatchObject({
        nativeSessionId: "caller-native",
        nativeIdentityVerified: true,
        origin: "known_native"
      });

      const mismatch = await callRequestTool("claude_request", {
        prompt: "resume", sessionId: "caller-native", outputFormat: "json"
      }, {
        artifactBaseDir,
        runner: async command => completed(command, JSON.stringify({ session_id: "different-native", result: "x" })),
        sessionStore
      });
      expect(mismatch.isError).toBe(true);
      expect(inspectStateRows(fixture.databasePath, "sessions")).toHaveLength(1);
    } finally {
      await rm(artifactBaseDir, { recursive: true, force: true });
      fixture.close();
    }
  });

  it("accepts only the normalized execution access-profile allowlist", () => {
    const fixture = openFixtureStateStore();
    try {
      const service = new SessionService(new SessionRepository(fixture.store));
      expect(() => service.create(session({
        gatewaySessionId: "unsafe-profile",
        executionAccessProfile: { prompt: "do not persist", nested: { credential: "secret" } }
      }))).toThrow();
      expect(inspectStateRows(fixture.databasePath, "sessions")).toEqual([]);

      expect(service.create(session({
        gatewaySessionId: "safe-profile",
        executionAccessProfile: {
          workspaceScope: "workspace",
          memory: "session_only",
          sandboxStrength: "provider_policy",
          sideEffect: "read_only"
        }
      })).executionAccessProfile).toEqual({
        workspaceScope: "workspace",
        memory: "session_only",
        sandboxStrength: "provider_policy",
        sideEffect: "read_only"
      });
    } finally {
      fixture.close();
    }
  });
});

describe("Task 11 important state and normalization regressions", () => {
  it("allows WAL readers during a writer and uses projected indexed session latest fields", () => {
    const directory = createFixtureDirectory();
    const path = join(directory, "state.sqlite");
    const firstStore = StateStore.open({ path });
    const secondStore = StateStore.open({ path, busyTimeoutMs: 20 });
    try {
      const jobs = new JobRepository(firstStore);
      const job = publicJob(jobs, "wal-read");
      const firstSessions = new SessionRepository(firstStore);
      firstSessions.create(session({ gatewaySessionId: "projected-latest" }));
      const secondEvents = new EventRepository(secondStore);
      const secondSessions = new SessionRepository(secondStore);

      firstStore.transaction(() => {
        expect(secondEvents.list({ jobId: job.jobId })).toEqual({ events: [], nextCursor: null });
        expect(secondSessions.findLatest("claude", WORKSPACE)).toMatchObject({
          gatewaySessionId: "projected-latest"
        });
      });

      const database = new DatabaseSync(path);
      try {
        const columns = database.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
        expect(columns.map(column => column.name)).toEqual(expect.arrayContaining([
          "provider", "workspace_identity", "state", "last_used_at"
        ]));
        const indexes = database.prepare("PRAGMA index_list(sessions)").all() as Array<{ name: string }>;
        expect(indexes.map(index => index.name)).toContain("sessions_latest_identity");
      } finally {
        database.close();
      }
    } finally {
      secondStore.close();
      firstStore.close();
    }
  });

  it("truncates UTF-8 safely in linear work and rejects oversized input before normalization", () => {
    const event = normalizeJobEvent({
      jobId: "job-utf8",
      kind: "message_delta",
      payload: { text: "🙂x🙂tail" }
    }, 1, "2026-07-12T00:00:00.000Z", { maxTextDeltaBytes: 5 });
    expect(event.payload.text).toBe("🙂x");
    expect(String(event.payload.text)).not.toContain("�");
    expect(Buffer.byteLength(String(event.payload.text), "utf8")).toBeLessThanOrEqual(5);

    expect(() => normalizeJobEvent({
      jobId: "job-utf8",
      kind: "message_delta",
      payload: { text: "x".repeat(300_000) }
    }, 2, "2026-07-12T00:00:00.000Z", { maxTextDeltaBytes: 16 * 1024 }))
      .toThrowError(expect.objectContaining({ code: "event_payload_too_large" }));
  });

  it("rejects oversized raw text before inspecting redaction secrets", () => {
    const secrets = new Proxy([] as string[], {
      get(target, property, receiver) {
        if (property === "some" || property === Symbol.iterator) {
          throw new Error("redaction inspected before raw-size gate");
        }
        return Reflect.get(target, property, receiver);
      }
    });
    expect(() => normalizeJobEvent({
      jobId: "job-raw-gate",
      kind: "message_delta",
      payload: { text: "🙂".repeat(70_000), ignored: "structurally dropped" }
    }, 1, "2026-07-12T00:00:00.000Z", { knownSecrets: secrets }))
      .toThrowError(expect.objectContaining({ code: "event_payload_too_large" }));
  });
});
