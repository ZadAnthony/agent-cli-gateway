import { z } from "zod";

import { ProviderIdSchema } from "./common.js";

export const OperationSpecSchema = z.object({
  version: z.literal(1),
  operationId: z.string().min(1),
  provider: ProviderIdSchema,
  driverId: z.string().min(1),
  routeDecisionId: z.string().min(1),
  contextManifestId: z.string().min(1),
  policyRevision: z.string().min(1),
  payloadId: z.string().min(1),
  argumentDigest: z.string().min(1)
});

export type OperationSpec = z.infer<typeof OperationSpecSchema>;
