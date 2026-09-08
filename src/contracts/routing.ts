import { z } from "zod";

export const ModelPolicySchema = z.enum(["exact", "provider_default"]);
export const NativeFallbackControlSchema = z.enum(["suppressed", "verified_absent", "unknown"]);

export type ModelPolicy = z.infer<typeof ModelPolicySchema>;
