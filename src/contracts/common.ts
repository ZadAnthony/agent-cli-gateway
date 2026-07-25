import { z } from "zod";

export const CONTRACT_VERSION = "1.0" as const;
export const ContractVersionSchema = z.literal(CONTRACT_VERSION);
export const ProviderIdSchema = z.enum(["claude", "codex", "grok", "agy"]);
export const MaturitySchema = z.enum(["stable", "experimental", "gated"]);
export const DispositionSchema = z.enum([
  "exposed",
  "catalog_only",
  "out_of_scope",
  "unavailable"
]);
export const AvailabilitySchema = z.enum(["available", "unavailable", "unknown"]);
export const SensitivitySchema = z.enum(["public", "internal", "sensitive", "restricted"]);
export const GatewayPersistenceModeSchema = z.enum(["auto", "ephemeral", "durable"]);
export const GatewayPersistenceSchema = z.enum(["ephemeral", "durable"]);
export const SideEffectSchema = z.enum(["read_only", "workspace_write", "external_write"]);

export type ProviderId = z.infer<typeof ProviderIdSchema>;
export type Maturity = z.infer<typeof MaturitySchema>;
export type Disposition = z.infer<typeof DispositionSchema>;
export type Availability = z.infer<typeof AvailabilitySchema>;
export type Sensitivity = z.infer<typeof SensitivitySchema>;
export type GatewayPersistenceMode = z.infer<typeof GatewayPersistenceModeSchema>;
export type GatewayPersistence = z.infer<typeof GatewayPersistenceSchema>;
export type SideEffect = z.infer<typeof SideEffectSchema>;
