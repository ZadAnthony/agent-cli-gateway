import type { DatabaseSync } from "node:sqlite";

import { normalizeJobEvent, parsePublicJobEvent, type NormalizeEventOptions } from "./normalize.js";
import { EventError, type AppendJobEventInput, type PublicJobEvent } from "./types.js";

const TERMINAL_STATES = new Set([
  "succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"
]);

export interface PersistJobEventOptions extends NormalizeEventOptions {
  maxEventsPerJob: number;
}

interface JobCursorRow {
  state: string;
  event_cursor: number;
  event_queue_cap: number | null;
}

function receipt(database: DatabaseSync, jobId: string, nativeEventId: string): PublicJobEvent | undefined {
  const row = database.prepare(`
    SELECT event_json FROM job_event_receipts WHERE job_id = ? AND native_event_id = ?
  `).get(jobId, nativeEventId) as { event_json: string } | undefined;
  if (!row) return undefined;
  try {
    return parsePublicJobEvent(JSON.parse(row.event_json), jobId);
  } catch (error) {
    throw new EventError("invalid_event", "invalid persisted native event receipt", undefined, { cause: error });
  }
}

function pruneOutputQueue(database: DatabaseSync, jobId: string, maxEventsPerJob: number): void {
  const count = Number((database.prepare(
    "SELECT COUNT(*) AS count FROM job_events WHERE job_id = ?"
  ).get(jobId) as { count: number }).count);
  const excess = count - maxEventsPerJob;
  if (excess <= 0) return;
  database.prepare(`
    DELETE FROM job_events WHERE job_id = ? AND sequence IN (
      SELECT sequence FROM job_events
      WHERE job_id = ? AND event_kind <> 'completed'
      ORDER BY sequence LIMIT ?
    )
  `).run(jobId, jobId, excess);
}

export function appendPublicJobEventInDatabase(
  database: DatabaseSync,
  input: AppendJobEventInput,
  nowIso: string,
  options: PersistJobEventOptions
): PublicJobEvent {
  if (!Number.isSafeInteger(options.maxEventsPerJob) || options.maxEventsPerJob < 1 ||
      options.maxEventsPerJob > 100_000) {
    throw new EventError("invalid_event", "invalid event queue cap");
  }
  if (input.nativeEventId) {
    const replay = receipt(database, input.jobId, input.nativeEventId);
    if (replay) return replay;
  }

  const cursor = database.prepare(
    "SELECT state, event_cursor, event_queue_cap FROM jobs WHERE job_id = ?"
  ).get(input.jobId) as
    | JobCursorRow
    | undefined;
  if (!cursor || !Number.isSafeInteger(cursor.event_cursor) || cursor.event_cursor < 0) {
    throw new EventError("invalid_event", "invalid job event cursor");
  }
  if (cursor.event_queue_cap !== null && (!Number.isSafeInteger(cursor.event_queue_cap) ||
      cursor.event_queue_cap < 1 || cursor.event_queue_cap > 100_000)) {
    throw new EventError("invalid_event", "invalid persisted event queue cap");
  }
  const effectiveCap = cursor.event_queue_cap === null
    ? options.maxEventsPerJob
    : Math.min(cursor.event_queue_cap, options.maxEventsPerJob);
  if (cursor.event_queue_cap !== effectiveCap) {
    database.prepare("UPDATE jobs SET event_queue_cap = ? WHERE job_id = ?")
      .run(effectiveCap, input.jobId);
  }
  const terminalExists = Boolean(database.prepare(
    "SELECT 1 FROM job_events WHERE job_id = ? AND event_kind = 'completed' LIMIT 1"
  ).get(input.jobId));
  if (terminalExists || (TERMINAL_STATES.has(cursor.state) && input.kind !== "completed")) {
    throw new EventError("job_terminal");
  }

  const sequence = cursor.event_cursor + 1;
  const event = normalizeJobEvent(input, sequence, nowIso, options);
  const encoded = JSON.stringify(event);
  const changed = database.prepare(
    "UPDATE jobs SET event_cursor = ? WHERE job_id = ? AND event_cursor = ?"
  ).run(sequence, input.jobId, cursor.event_cursor).changes;
  if (Number(changed) !== 1) throw new EventError("invalid_event", "event cursor changed");
  database.prepare(`
    INSERT INTO job_events(job_id, sequence, event_json, event_kind, native_event_id, observed_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(input.jobId, sequence, encoded, event.kind, input.nativeEventId ?? null, event.observedAt);
  if (input.nativeEventId) {
    database.prepare(`
      INSERT INTO job_event_receipts(job_id, native_event_id, event_json) VALUES (?, ?, ?)
    `).run(input.jobId, input.nativeEventId, encoded);
  }
  pruneOutputQueue(database, input.jobId, effectiveCap);
  return event;
}
