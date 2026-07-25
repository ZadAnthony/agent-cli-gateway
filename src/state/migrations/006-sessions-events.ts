export const migration006 = {
  version: 6,
  activeWorkerCompatible: false,
  reversible: false,
  sql: `
ALTER TABLE jobs ADD COLUMN event_cursor INTEGER NOT NULL DEFAULT 0;

ALTER TABLE job_events ADD COLUMN event_kind TEXT NOT NULL DEFAULT 'status';
ALTER TABLE job_events ADD COLUMN native_event_id TEXT;
ALTER TABLE job_events ADD COLUMN observed_at TEXT;

UPDATE jobs SET event_cursor = COALESCE((
  SELECT MAX(sequence) FROM job_events WHERE job_events.job_id = jobs.job_id
), 0);
UPDATE job_events SET
  event_kind = CASE WHEN json_extract(event_json, '$.type') = 'terminal' THEN 'completed' ELSE 'status' END,
  observed_at = json_extract(event_json, '$.at');

CREATE UNIQUE INDEX job_events_native_identity
  ON job_events(job_id, native_event_id)
  WHERE native_event_id IS NOT NULL;
CREATE INDEX job_events_cursor_scan
  ON job_events(job_id, sequence);
`
} as const;
