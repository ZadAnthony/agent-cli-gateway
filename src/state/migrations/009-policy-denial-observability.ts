export const migration009 = {
  version: 9,
  activeWorkerCompatible: false,
  reversible: false,
  sql: `
CREATE TABLE policy_denial_daily(
  day TEXT NOT NULL,
  public_operation TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  phase TEXT NOT NULL,
  code TEXT NOT NULL,
  reason TEXT NOT NULL,
  route_mode TEXT NOT NULL,
  response_mode TEXT NOT NULL,
  count INTEGER NOT NULL CHECK(count >= 1),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY(
    day, public_operation, operation_id, provider, phase, code, reason, route_mode, response_mode
  )
);
CREATE INDEX policy_denial_recent ON policy_denial_daily(last_seen_at DESC);
`
} as const;
