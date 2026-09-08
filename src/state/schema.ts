import { join } from "node:path";

/**
 * The state file is named by its schema version. A new schema is a new file;
 * the Gateway never migrates an older file in place, so an older installed
 * Gateway keeps working against its own file and a newer one starts clean.
 */
export const CURRENT_SCHEMA_VERSION = 12;
export const STATE_FILE_NAME = `state-v${CURRENT_SCHEMA_VERSION}.sqlite`;

export function stateDatabasePath(stateBaseDir: string): string {
  return join(stateBaseDir, STATE_FILE_NAME);
}

export const SCHEMA_SQL = `
CREATE TABLE jobs(
  job_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  operation_spec_json TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  fence INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_kind TEXT,
  lease_expires_at_ms INTEGER,
  dispatch_intent_at TEXT,
  spawn_intent_at TEXT,
  process_identity_json TEXT,
  terminal_result_json TEXT,
  cancellation_requested_at TEXT,
  termination_confirmed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX jobs_state_created ON jobs(state, created_at);
CREATE INDEX jobs_lease_expiry ON jobs(lease_expires_at_ms) WHERE lease_expires_at_ms IS NOT NULL;
CREATE TABLE job_payloads(
  payload_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(job_id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE idempotency_keys(
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(job_id),
  created_at_ms INTEGER NOT NULL,
  retain_until_ms INTEGER NOT NULL
);
CREATE TABLE resource_locks(
  resource_type TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(job_id),
  fence INTEGER NOT NULL,
  quarantined INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(resource_type, resource_key)
);
CREATE TABLE sessions(
  gateway_session_id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  provider TEXT NOT NULL,
  workspace_identity TEXT NOT NULL,
  state TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);
CREATE INDEX sessions_latest ON sessions(provider, workspace_identity, state, last_used_at DESC);
CREATE TABLE leases(
  name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  fence INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
`;
