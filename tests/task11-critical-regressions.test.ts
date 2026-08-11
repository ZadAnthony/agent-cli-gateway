import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EventRepository } from "../src/events/repository.js";
import { JobRepository } from "../src/jobs/repository.js";
import { SessionRepository } from "../src/sessions/repository.js";
import { SessionService, type CreatePersistentSessionInput } from "../src/sessions/service.js";
import { StateStore } from "../src/state/store.js";
import { createFixtureDirectory, openFixtureStateStore } from "../src/state/testing.js";

const FINGERPRINT = `sha256:${"f".repeat(64)}`;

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

});
