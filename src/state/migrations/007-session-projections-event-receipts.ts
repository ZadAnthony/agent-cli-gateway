export const migration007 = {
  version: 7,
  activeWorkerCompatible: false,
  reversible: false,
  sql: `
ALTER TABLE sessions ADD COLUMN provider TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN workspace_identity TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN state TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN last_used_at TEXT NOT NULL DEFAULT '';

UPDATE sessions SET
  provider = json_extract(payload_json, '$.provider'),
  workspace_identity = json_extract(payload_json, '$.workspaceIdentity'),
  state = json_extract(payload_json, '$.state'),
  last_used_at = json_extract(payload_json, '$.lastUsedAt');

CREATE INDEX sessions_latest_identity
  ON sessions(provider, workspace_identity, state, last_used_at DESC, gateway_session_id DESC);

CREATE TABLE job_event_receipts(
  job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  native_event_id TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY(job_id, native_event_id)
);

INSERT INTO job_event_receipts(job_id, native_event_id, event_json)
SELECT job_id, native_event_id, event_json FROM job_events WHERE native_event_id IS NOT NULL;
`
} as const;
