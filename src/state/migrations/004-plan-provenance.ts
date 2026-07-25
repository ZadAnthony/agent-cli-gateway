export const migration004 = {
  version: 4,
  activeWorkerCompatible: false,
  reversible: false,
  sql: `
ALTER TABLE route_plans ADD COLUMN provenance TEXT;
`
} as const;
