export const CURRENT_SCHEMA_VERSION = 11;

export const V1_SCHEMA_SQL = `
CREATE TABLE schema_migrations(
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE route_plans(
  route_plan_id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_candidate_id TEXT,
  consumed_binding_hash TEXT
);
CREATE TABLE route_plan_consumptions(
  route_plan_id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  consumed_at TEXT NOT NULL
);
CREATE TABLE route_decisions(
  route_decision_id TEXT PRIMARY KEY,
  route_plan_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE jobs(
  job_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  operation_spec_json TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  route_decision_id TEXT REFERENCES route_decisions(route_decision_id),
  fence INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  spawn_intent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE job_payloads(
  payload_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(job_id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE idempotency_keys(
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(job_id)
);
CREATE TABLE job_events(
  job_id TEXT NOT NULL REFERENCES jobs(job_id),
  sequence INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY(job_id, sequence)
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
  updated_at TEXT NOT NULL
);
CREATE TABLE artifacts(
  manifest_id TEXT PRIMARY KEY,
  job_id TEXT,
  manifest_json TEXT NOT NULL,
  retention_class TEXT NOT NULL,
  purge_state TEXT NOT NULL
);
CREATE TABLE purge_audit(
  job_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  details_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE leases(
  name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  fence INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
