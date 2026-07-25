import { z } from "zod";

import { ProviderIdSchema, type ProviderId } from "../types.js";
import { GatewayErrorCodeSchema, type GatewayErrorCode } from "../contracts/errors.js";

export { GatewayErrorCodeSchema, type GatewayErrorCode } from "../contracts/errors.js";

export interface GatewayError {
  ok: false;
  code: GatewayErrorCode;
  message: string;
  provider?: ProviderId;
  details?: Record<string, unknown>;
}

export const GatewayErrorSchema = z.object({
  ok: z.literal(false),
  code: GatewayErrorCodeSchema,
  message: z.string().min(1),
  provider: ProviderIdSchema.optional(),
  details: z.record(z.unknown()).optional()
});

export function makeGatewayError(input: {
  code: GatewayErrorCode;
  message: string;
  provider?: ProviderId;
  details?: Record<string, unknown>;
}): GatewayError {
  return GatewayErrorSchema.parse({
    ok: false,
    ...input
  });
}
