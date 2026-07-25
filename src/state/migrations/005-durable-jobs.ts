export const migration005 = {
  version: 5,
  activeWorkerCompatible: false,
  reversible: false,
  sql: `
ALTER TABLE jobs ADD COLUMN dispatch_intent_at TEXT;
ALTER TABLE jobs ADD COLUMN lease_kind TEXT;
ALTER TABLE jobs ADD COLUMN lease_expires_at_ms INTEGER;
ALTER TABLE jobs ADD COLUMN process_identity_json TEXT;
ALTER TABLE jobs ADD COLUMN terminal_result_json TEXT;
ALTER TABLE jobs ADD COLUMN cancellation_requested_at TEXT;
ALTER TABLE jobs ADD COLUMN termination_confirmed INTEGER NOT NULL DEFAULT 0;

CREATE INDEX jobs_dispatch_scan
  ON jobs(state, lease_expires_at_ms, created_at);
CREATE INDEX jobs_lease_scan
  ON jobs(lease_kind, lease_expires_at_ms);
`
} as const;
