import { describe, expect, it } from "vitest";

import { EventRepository } from "../src/events/repository.js";
import { JobRepository } from "../src/jobs/repository.js";
import { openFixtureStateStore, inspectStateRows } from "../src/state/testing.js";
import { callJobTool, jobTools } from "../src/tools/jobTools.js";

function publicJob(repository: JobRepository, suffix: string) {
  return repository.create({
    jobId: `job-${suffix}`,
    operationSpec: { version: 2, payloadId: `payload-${suffix}` },
    requestHash: `request-${suffix}`,
    sensitivity: "internal",
    payload: { fixture: suffix }
  });
}

function textPayload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (!text) throw new Error("missing text payload");
  return JSON.parse(text) as Record<string, unknown>;
}

describe("EventRepository", () => {
  it("persists monotonic events, deduplicates native ids, and reopens cursor pages", () => {
    const fixture = openFixtureStateStore();
    try {
      const jobs = new JobRepository(fixture.store);
      const job = publicJob(jobs, "events");
      const events = new EventRepository(fixture.store);
      const first = events.append({
        jobId: job.jobId,
        nativeEventId: "native-1",
        kind: "status",
        payload: { status: "running", ignored: "drop-me" }
      });
      const duplicate = events.append({
        jobId: job.jobId,
        nativeEventId: "native-1",
        kind: "status",
        payload: { status: "changed-but-deduplicated" }
      });
      const second = events.append({
        jobId: job.jobId,
        nativeEventId: "native-2",
        kind: "warning",
        payload: { code: "provider_disconnected", message: "stream closed" }
      });

      expect(first.sequence).toBe(1);
      expect(duplicate).toEqual(first);
      expect(second.sequence).toBe(2);
      expect(events.list({ jobId: job.jobId, afterSequence: 0, limit: 1 })).toEqual({
        events: [first],
        nextCursor: 1
      });
      expect(events.list({ jobId: job.jobId, afterSequence: 1, limit: 10 })).toEqual({
        events: [second],
        nextCursor: null
      });
    } finally {
      fixture.close();
    }
  });

  it("structurally sanitizes before append and keeps bounded text deltas cursor-visible", () => {
    const fixture = openFixtureStateStore();
    try {
      const jobs = new JobRepository(fixture.store);
      const job = publicJob(jobs, "sanitize");
      const events = new EventRepository(fixture.store, {
        knownSecrets: ["SECRET_TOKEN"],
        maxTextDeltaBytes: 12
      });
      events.append({
        jobId: job.jobId,
        kind: "message_delta",
        payload: {
          text: "hello ", reasoning: "private", thought: "private",
          auth: "SECRET_TOKEN", unknown: { raw: "envelope" }
        }
      });
      const compacted = events.append({
        jobId: job.jobId,
        kind: "message_delta",
        payload: { text: "SECRET_TOKEN world" }
      });

      expect(compacted).toMatchObject({
        sequence: 2,
        kind: "message_delta",
        payload: { text: expect.not.stringContaining("SECRET_TOKEN") }
      });
      expect(Object.keys(compacted.payload)).toEqual(["text"]);
      const raw = JSON.stringify(inspectStateRows(fixture.databasePath, "job_events"));
      expect(raw).not.toContain("reasoning");
      expect(raw).not.toContain("thought");
      expect(raw).not.toContain("SECRET_TOKEN");
      expect(Buffer.byteLength(String(compacted.payload.text), "utf8")).toBeLessThanOrEqual(12);
      expect(events.list({ jobId: job.jobId, afterSequence: 1 })).toMatchObject({
        events: [{ sequence: 2 }]
      });
    } finally {
      fixture.close();
    }
  });

  it("caps stored queues and returned pages without losing terminal events", () => {
    const fixture = openFixtureStateStore();
    try {
      const jobs = new JobRepository(fixture.store);
      const job = publicJob(jobs, "caps");
      const events = new EventRepository(fixture.store, { maxEventsPerJob: 3, maxPageSize: 2 });
      for (let index = 1; index <= 4; index += 1) {
        events.append({
          jobId: job.jobId,
          nativeEventId: `status-${index}`,
          kind: "status",
          payload: { status: `step-${index}` }
        });
      }
      const terminal = events.append({
        jobId: job.jobId,
        kind: "completed",
        payload: { state: "succeeded" }
      });

      const stored = inspectStateRows(fixture.databasePath, "job_events");
      expect(stored).toHaveLength(3);
      expect(stored.at(-1)).toMatchObject({ sequence: terminal.sequence });
      const page = events.list({ jobId: job.jobId, afterSequence: 0, limit: 99 });
      expect(page.events).toHaveLength(2);
      expect(page.nextCursor).toBe(page.events.at(-1)?.sequence);
    } finally {
      fixture.close();
    }
  });

  it("gates sensitive event append/list before creating or returning rows", () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.store.transaction(transaction => transaction.createIdempotentJob({
        jobId: "job-sensitive-event",
        operationSpec: { version: 1 },
        requestHash: "sensitive-event-hash",
        payload: { secret: "never-surface" },
        sensitivity: "sensitive"
      }));
      const events = new EventRepository(fixture.store);
      expect(() => events.append({
        jobId: "job-sensitive-event",
        kind: "status",
        payload: { status: "running" }
      })).toThrowError(expect.objectContaining({ code: "capability_gated" }));
      expect(() => events.list({ jobId: "job-sensitive-event", afterSequence: 0, limit: 10 }))
        .toThrowError(expect.objectContaining({ code: "capability_gated" }));
      expect(inspectStateRows(fixture.databasePath, "job_events")).toEqual([]);
    } finally {
      fixture.close();
    }
  });
});

describe("job_events tool", () => {
  it("is public and returns bounded cursor pages including normalized terminal state", async () => {
    const fixture = openFixtureStateStore();
    try {
      const jobs = new JobRepository(fixture.store);
      const events = new EventRepository(fixture.store);
      const job = publicJob(jobs, "tool");
      jobs.requestCancellationById(job.jobId);

      expect(jobTools.map(tool => tool.name)).toContain("job_events");
      const result = await callJobTool("job_events", {
        jobId: job.jobId,
        afterSequence: 0,
        limit: 10
      }, { jobRepository: jobs, eventRepository: events });
      expect(result.isError).toBeUndefined();
      expect(textPayload(result)).toMatchObject({
        events: [{ version: 1, jobId: job.jobId, kind: "completed", payload: { state: "cancelled" } }],
        nextCursor: null
      });
    } finally {
      fixture.close();
    }
  });
});
