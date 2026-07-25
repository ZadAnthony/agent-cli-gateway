export const migration008 = {
  version: 8,
  activeWorkerCompatible: false,
  reversible: false,
  sql: `
ALTER TABLE jobs ADD COLUMN event_queue_cap INTEGER;
`
} as const;
