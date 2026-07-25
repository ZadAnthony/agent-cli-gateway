export const migration002 = {
  version: 2,
  activeWorkerCompatible: false,
  reversible: false,
  sql: `
ALTER TABLE route_plan_consumptions ADD COLUMN claim_type TEXT;
ALTER TABLE route_plan_consumptions ADD COLUMN request_hash TEXT;
ALTER TABLE route_plan_consumptions ADD COLUMN consumed_at_ms INTEGER;
ALTER TABLE route_plan_consumptions ADD COLUMN expires_at_ms INTEGER;
ALTER TABLE route_plan_consumptions ADD COLUMN retain_until_ms INTEGER;

ALTER TABLE route_decisions ADD COLUMN candidate_id TEXT;
ALTER TABLE route_decisions ADD COLUMN binding_hash TEXT;
ALTER TABLE route_decisions ADD COLUMN request_hash TEXT;

ALTER TABLE jobs ADD COLUMN candidate_id TEXT;
ALTER TABLE jobs ADD COLUMN binding_hash TEXT;

ALTER TABLE idempotency_keys ADD COLUMN route_decision_id TEXT;
ALTER TABLE idempotency_keys ADD COLUMN candidate_id TEXT;
ALTER TABLE idempotency_keys ADD COLUMN binding_hash TEXT;

ALTER TABLE leases ADD COLUMN expires_at_ms INTEGER;
ALTER TABLE leases ADD COLUMN updated_at_ms INTEGER;

UPDATE route_plan_consumptions
SET claim_type = 'legacy',
    request_hash = 'legacy-unknown',
    consumed_at_ms = CAST(strftime('%s', consumed_at) AS INTEGER) * 1000,
    expires_at_ms = COALESCE(
      (SELECT CAST(strftime('%s', route_plans.expires_at) AS INTEGER) * 1000
       FROM route_plans WHERE route_plans.route_plan_id = route_plan_consumptions.route_plan_id),
      CAST(strftime('%s', consumed_at) AS INTEGER) * 1000
    ),
    retain_until_ms = CAST(strftime('%s', consumed_at) AS INTEGER) * 1000 + 604800000
WHERE claim_type IS NULL;

UPDATE leases
SET expires_at_ms = CAST(strftime('%s', expires_at) AS INTEGER) * 1000,
    updated_at_ms = CAST(strftime('%s', updated_at) AS INTEGER) * 1000
WHERE expires_at_ms IS NULL;

CREATE UNIQUE INDEX route_decisions_one_per_plan
  ON route_decisions(route_plan_id) WHERE route_plan_id IS NOT NULL;
CREATE UNIQUE INDEX jobs_one_per_route_decision
  ON jobs(route_decision_id) WHERE route_decision_id IS NOT NULL;
CREATE UNIQUE INDEX idempotency_one_per_job
  ON idempotency_keys(job_id);
`
} as const;
