export const migration003 = {
  version: 3,
  activeWorkerCompatible: false,
  reversible: false,
  sql: `
ALTER TABLE idempotency_keys ADD COLUMN created_at_ms INTEGER;
ALTER TABLE idempotency_keys ADD COLUMN retain_until_ms INTEGER;
`
} as const;
