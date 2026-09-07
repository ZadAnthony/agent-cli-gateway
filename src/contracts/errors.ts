import { z } from "zod";

/** Every code the Gateway can actually return. Nothing here is aspirational. */
export const GatewayErrorCodeSchema = z.enum([
  "authentication_required",
  "catalog_unavailable",
  "model_unavailable",
  "capability_gated",
  "capability_unavailable",
  "policy_denied",
  "host_privilege_acknowledgement_required",
  "persistence_required",
  "ephemeral_containment_unavailable",
  "provider_persistence_unavailable",
  "idempotency_conflict",
  "provider_busy",
  "orphan_process_unknown",
  "timeout",
  "cancelled",
  "protocol_incompatible",
  "protocol_method_gated",
  "capability_drift",
  "model_binding_unverifiable",
  "structured_output_invalid",
  "incompatible_job_version",
  "session_continuation_unavailable",
  "provider_failure",
  "binary_not_found",
  "spawn_failed",
  "output_overflow",
  "parse_failed",
  "unsupported_field",
  "provider_exit"
]);

export type GatewayErrorCode = z.infer<typeof GatewayErrorCodeSchema>;
