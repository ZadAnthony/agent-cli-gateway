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
export const SideEffectSchema = z.enum(["read_only", "workspace_write", "external_write"]);

export type ProviderId = z.infer<typeof ProviderIdSchema>;
export type Maturity = z.infer<typeof MaturitySchema>;
export type Disposition = z.infer<typeof DispositionSchema>;
export type Availability = z.infer<typeof AvailabilitySchema>;
export type SideEffect = z.infer<typeof SideEffectSchema>;
