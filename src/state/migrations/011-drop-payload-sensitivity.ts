export const migration011 = {
  version: 11,
  activeWorkerCompatible: false,
  reversible: false,
  // The sensitive/restricted tier is gone: no caller could ever request it, so
  // every stored payload carried the same placeholder classification.
  sql: `
ALTER TABLE job_payloads DROP COLUMN sensitivity;
`
};
