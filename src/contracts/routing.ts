import { z } from "zod";

import {
  ContractVersionSchema,
  GatewayPersistenceSchema,
  MaturitySchema,
  ProviderIdSchema,
  SideEffectSchema
} from "./common.js";

export const RouteRevisionsSchema = z.object({
  catalog: z.string().min(1),
  router: z.string().min(1),
  policy: z.string().min(1)
});

export const ModelPolicySchema = z.enum(["exact", "provider_default"]);
export const ContextTransferModeSchema = z.enum(["task_only", "scoped", "handoff"]);
export const GatewayFallbackSchema = z.literal("disabled");
export const NativeFallbackControlSchema = z.enum(["suppressed", "verified_absent", "unknown"]);

export const RouteDecisionSchema = z.object({
  contractVersion: ContractVersionSchema,
  routeDecisionId: z.string().min(1),
  provider: ProviderIdSchema,
  operationId: z.string().min(1),
  driverId: z.string().min(1),
  modelPolicy: ModelPolicySchema,
  requestedModel: z.string().min(1).nullable(),
  actualModel: z.string().min(1).nullable(),
  effort: z.string().min(1).nullable(),
  contextTransferMode: ContextTransferModeSchema,
  executionAccessProfile: z.record(z.unknown()),
  gatewayPersistence: GatewayPersistenceSchema,
  sideEffect: SideEffectSchema,
  revisions: RouteRevisionsSchema,
  gatewayFallback: GatewayFallbackSchema,
  nativeFallbackControl: NativeFallbackControlSchema,
  maturity: MaturitySchema
});

export type RouteRevisions = z.infer<typeof RouteRevisionsSchema>;
export type ModelPolicy = z.infer<typeof ModelPolicySchema>;
export type ContextTransferMode = z.infer<typeof ContextTransferModeSchema>;
export type RouteDecision = z.infer<typeof RouteDecisionSchema>;
