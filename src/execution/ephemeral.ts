import type { NormalizedExecutionPolicy } from "../policy/types.js";

export class EphemeralContainmentError extends Error {
  readonly code = "ephemeral_containment_unavailable" as const;
  readonly artifact = null;

  constructor() {
    super("External-process ephemeral containment is unavailable for every v1 baseline driver.");
    this.name = "EphemeralContainmentError";
  }
}

/**
 * All researched macOS provider processes are unverified for parent-crash
 * containment. This gate deliberately runs before routing or materialization.
 */
export function assertDurableExternalProcessExecution(
  policy: Pick<NormalizedExecutionPolicy, "gatewayPersistence">
): void {
  if (policy.gatewayPersistence === "ephemeral") throw new EphemeralContainmentError();
}
