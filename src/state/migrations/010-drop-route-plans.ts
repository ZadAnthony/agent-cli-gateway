export const migration010 = {
  version: 10,
  activeWorkerCompatible: false,
  reversible: false,
  // Two-phase routing is gone: a dispatch names its provider and the Gateway
  // binds it in one transaction, so a plan has nothing left to reserve.
  sql: `
-- A decision the two-phase router minted without a job has nothing left to
-- bind. Carry the surviving identity down from the job before the plan columns
-- that used to hold it are dropped.
DELETE FROM route_decisions
WHERE route_decision_id NOT IN (SELECT route_decision_id FROM jobs WHERE route_decision_id IS NOT NULL);
UPDATE route_decisions SET request_hash = (
  SELECT j.request_hash FROM jobs j WHERE j.route_decision_id = route_decisions.route_decision_id
) WHERE request_hash IS NULL;
UPDATE idempotency_keys SET route_decision_id = (
  SELECT j.route_decision_id FROM jobs j WHERE j.job_id = idempotency_keys.job_id
) WHERE route_decision_id IS NULL;

DROP INDEX IF EXISTS route_decisions_one_per_plan;
DROP TABLE IF EXISTS route_plan_consumptions;
DROP TABLE IF EXISTS route_plans;

ALTER TABLE route_decisions DROP COLUMN route_plan_id;
ALTER TABLE route_decisions DROP COLUMN candidate_id;
ALTER TABLE route_decisions DROP COLUMN binding_hash;

ALTER TABLE jobs DROP COLUMN candidate_id;
ALTER TABLE jobs DROP COLUMN binding_hash;

ALTER TABLE idempotency_keys DROP COLUMN candidate_id;
ALTER TABLE idempotency_keys DROP COLUMN binding_hash;

CREATE TABLE policy_denial_daily_v10(
  day TEXT NOT NULL,
  public_operation TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  phase TEXT NOT NULL,
  code TEXT NOT NULL,
  reason TEXT NOT NULL,
  response_mode TEXT NOT NULL,
  count INTEGER NOT NULL CHECK(count >= 1),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY(day, public_operation, operation_id, provider, phase, code, reason, response_mode)
);
INSERT INTO policy_denial_daily_v10(
  day, public_operation, operation_id, provider, phase, code, reason, response_mode,
  count, first_seen_at, last_seen_at
)
SELECT day, public_operation, operation_id, provider, phase, code, reason, response_mode,
       SUM(count), MIN(first_seen_at), MAX(last_seen_at)
FROM policy_denial_daily
GROUP BY day, public_operation, operation_id, provider, phase, code, reason, response_mode;
DROP INDEX IF EXISTS policy_denial_recent;
DROP TABLE policy_denial_daily;
ALTER TABLE policy_denial_daily_v10 RENAME TO policy_denial_daily;
CREATE INDEX policy_denial_recent ON policy_denial_daily(last_seen_at DESC);
`
} as const;
