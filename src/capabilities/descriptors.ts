import {
  CONTRACT_VERSION,
  OperationDescriptorSchema,
  type OperationDescriptor,
  type ProviderId,
  type SideEffect
} from "../contracts/index.js";

/**
 * The catalog declares exactly the operations a registered driver implements.
 * A row here is a promise the Gateway can keep for the caller, not a roadmap
 * entry: an operation nobody can execute has no business being advertised.
 */
export function defineProviderOperations(
  provider: ProviderId,
  driverId: string,
  sideEffects: Readonly<Record<string, SideEffect>>
): OperationDescriptor[] {
  return Object.entries(sideEffects).map(([operation, sideEffect]) =>
    OperationDescriptorSchema.parse({
      contractVersion: CONTRACT_VERSION,
      provider,
      operationId: `${provider}.${operation}`,
      maturity: "stable",
      disposition: "exposed",
      availability: "unknown",
      inputSchemaVersion: "1.0",
      outputSchemaVersion: "1.0",
      sideEffect,
      driverIds: [driverId],
      evidence: []
    })
  );
}
