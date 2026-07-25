import type { DatabaseSync } from "node:sqlite";

import { SESSION_EVENT_STATE_ACCESS, STATE_READ_ACCESS, StateStore } from "../state/store.js";
import {
  compactJobEventBatch,
  normalizeJobEvent,
  parsePublicJobEvent,
  type NormalizeEventOptions
} from "./normalize.js";
import { appendPublicJobEventInDatabase } from "./persistence.js";
import {
  EventError,
  type AppendJobEventInput,
  type JobEventPage,
  type PublicJobEvent
} from "./types.js";

const TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;

export interface EventRepositoryOptions extends NormalizeEventOptions {
  maxEventsPerJob?: number;
  maxPageSize?: number;
  maxOutputBytes?: number;
}

interface EventRow {
  sequence: number;
  event_json: string;
  native_event_id: string | null;
}

function boundedInteger(value: number | undefined, fallback: number, max: number, field: string): number {
  const candidate = value ?? fallback;
  if (!Number.isInteger(candidate) || candidate < 1 || candidate > max) throw new RangeError(`invalid ${field}`);
  return candidate;
}

function decode(row: EventRow, jobId: string): PublicJobEvent {
  let value: unknown;
  try { value = JSON.parse(row.event_json); } catch (error) {
    throw new EventError("invalid_event", "invalid persisted event", undefined, { cause: error });
  }
  if (value && !Array.isArray(value) && typeof value === "object" && (value as Record<string, unknown>).version === 1) {
    return parsePublicJobEvent(value, jobId);
  }
  const legacy = value as Record<string, unknown>;
  if (legacy?.type === "terminal" && typeof legacy.state === "string" && typeof legacy.at === "string") {
    return normalizeJobEvent({
      jobId,
      kind: "completed",
      observedAt: legacy.at,
      payload: {
        state: legacy.state,
        ...(typeof legacy.reason === "string" ? { reason: legacy.reason } : {})
      }
    }, row.sequence, legacy.at);
  }
  throw new EventError("invalid_event", "unsupported legacy event");
}

export class EventRepository {
  readonly maxEventsPerJob: number;
  readonly maxPageSize: number;
  readonly maxOutputBytes: number;
  private readonly normalizeOptions: NormalizeEventOptions;

  constructor(readonly store: StateStore, options: EventRepositoryOptions = {}) {
    this.maxEventsPerJob = boundedInteger(options.maxEventsPerJob, 10_000, 100_000, "event queue cap");
    this.maxPageSize = boundedInteger(options.maxPageSize, 100, 1_000, "event page cap");
    this.maxOutputBytes = boundedInteger(options.maxOutputBytes, 256 * 1024, 4 * 1024 * 1024, "event output cap");
    this.normalizeOptions = {
      ...(options.knownSecrets ? { knownSecrets: options.knownSecrets } : {}),
      ...(options.maxTextDeltaBytes ? { maxTextDeltaBytes: options.maxTextDeltaBytes } : {}),
      ...(options.maxPayloadBytes ? { maxPayloadBytes: options.maxPayloadBytes } : {})
    };
  }

  append(input: AppendJobEventInput): PublicJobEvent {
    if (!input || !TOKEN.test(input.jobId)) throw new EventError("invalid_event");
    return this.store[SESSION_EVENT_STATE_ACCESS](({ database, nowIso }) => {
      this.assertAllowedJob(database, input.jobId);
      return appendPublicJobEventInDatabase(database, input, nowIso, {
        ...this.normalizeOptions,
        maxEventsPerJob: this.maxEventsPerJob
      });
    });
  }

  appendBatch(inputs: readonly AppendJobEventInput[]): PublicJobEvent[] {
    const compacted = compactJobEventBatch(inputs, this.normalizeOptions);
    const alreadyRedactedOptions: NormalizeEventOptions = { ...this.normalizeOptions, knownSecrets: [] };
    return this.store[SESSION_EVENT_STATE_ACCESS](({ database, nowIso }) => {
      for (const jobId of new Set(compacted.map(input => input.jobId))) {
        if (!TOKEN.test(jobId)) throw new EventError("invalid_event");
        this.assertAllowedJob(database, jobId);
      }
      return compacted.map(input => appendPublicJobEventInDatabase(database, input, nowIso, {
        ...alreadyRedactedOptions,
        maxEventsPerJob: this.maxEventsPerJob
      }));
    });
  }

  list(input: { jobId: string; afterSequence?: number; limit?: number }): JobEventPage {
    const afterSequence = input.afterSequence ?? 0;
    if (!TOKEN.test(input.jobId) || !Number.isSafeInteger(afterSequence) || afterSequence < 0 ||
        (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1))) {
      throw new EventError("invalid_event");
    }
    const limit = Math.min(input.limit ?? this.maxPageSize, this.maxPageSize);
    return this.store[STATE_READ_ACCESS](({ database }) => {
      this.assertAllowedJob(database, input.jobId);
      const rows = database.prepare(`
        SELECT sequence, event_json, native_event_id FROM job_events
        WHERE job_id = ? AND sequence > ? ORDER BY sequence LIMIT ?
      `).all(input.jobId, afterSequence, limit + 1) as unknown as EventRow[];
      const events: PublicJobEvent[] = [];
      let bytes = 0;
      for (const row of rows.slice(0, limit)) {
        const event = decode(row, input.jobId);
        const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8");
        if (events.length > 0 && bytes + eventBytes > this.maxOutputBytes) break;
        if (eventBytes > this.maxOutputBytes) throw new EventError("event_payload_too_large");
        events.push(event);
        bytes += eventBytes;
      }
      const last = events.at(-1);
      const hasMore = Boolean(last) && (
        rows.length > events.length || Boolean(database.prepare(
          "SELECT 1 FROM job_events WHERE job_id = ? AND sequence > ? LIMIT 1"
        ).get(input.jobId, last!.sequence))
      );
      return { events, nextCursor: hasMore ? last!.sequence : null };
    });
  }

  recordDisconnect(jobId: string, message = "Provider stream disconnected."): PublicJobEvent {
    return this.append({ jobId, kind: "warning", payload: { code: "provider_disconnected", message } });
  }

  private assertAllowedJob(database: DatabaseSync, jobId: string): void {
    const row = database.prepare(`
      SELECT j.job_id, p.sensitivity FROM jobs j
      LEFT JOIN job_payloads p ON p.job_id = j.job_id WHERE j.job_id = ?
    `).get(jobId) as { job_id: string; sensitivity: string | null } | undefined;
    if (!row) throw new EventError("job_not_found");
    if (row.sensitivity === "sensitive" || row.sensitivity === "restricted") {
      throw new EventError("capability_gated", "capability_gated", { reason: "sensitive_execution_gated" });
    }
    if (row.sensitivity !== "public" && row.sensitivity !== "internal") {
      throw new EventError("invalid_event", "job persistence policy is unavailable");
    }
  }
}

export type { AppendJobEventInput, JobEventPage, PublicJobEvent } from "./types.js";
