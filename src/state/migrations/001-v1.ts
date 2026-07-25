import { V1_SCHEMA_SQL } from "../schema.js";

export const migration001 = {
  version: 1,
  activeWorkerCompatible: false,
  reversible: false,
  sql: V1_SCHEMA_SQL
} as const;
