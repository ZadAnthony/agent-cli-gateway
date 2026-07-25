import { z } from "zod";

import {
  AvailabilitySchema,
  ContractVersionSchema,
  DispositionSchema,
  MaturitySchema,
  ProviderIdSchema,
  SideEffectSchema
} from "./common.js";

export const EvidenceReferenceSchema = z.object({
  evidenceId: z.string().min(1),
  observedAt: z.string().datetime().optional(),
  summary: z.string().min(1).optional()
});

export const OperationDescriptorSchema = z.object({
  contractVersion: ContractVersionSchema,
  provider: ProviderIdSchema,
  operationId: z.string().min(1),
  maturity: MaturitySchema,
  driverMaturity: MaturitySchema.optional(),
  disposition: DispositionSchema,
  availability: AvailabilitySchema,
  inputSchemaVersion: z.string().min(1).optional(),
  outputSchemaVersion: z.string().min(1).optional(),
  sideEffect: SideEffectSchema,
  driverIds: z.array(z.string().min(1)),
  evidence: z.array(EvidenceReferenceSchema),
  gateReason: z.string().min(1).optional(),
  unavailabilityReason: z.string().min(1).optional()
});

export type EvidenceReference = z.infer<typeof EvidenceReferenceSchema>;
export type OperationDescriptor = z.infer<typeof OperationDescriptorSchema>;
