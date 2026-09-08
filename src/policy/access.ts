import { z } from "zod";

/**
 * The one access dimension a caller can choose per turn. It maps directly to
 * the provider CLI's native permission mode; the Gateway adds no second
 * policy vocabulary on top of it.
 */
export const AccessSchema = z.enum(["read_only", "workspace_write", "full_access"]);
export type Access = z.infer<typeof AccessSchema>;
export const DEFAULT_ACCESS: Access = "workspace_write";

/** What a driver can honestly run. Only Antigravity exposes a native skip-all-prompts mode. */
export interface DriverAccessDescriptor {
  readonly fullAccess: boolean;
}

export function isAccess(value: unknown): value is Access {
  return AccessSchema.safeParse(value).success;
}

/** Returns a caller-facing reason when the driver cannot run the requested access, else undefined. */
export function accessDenial(descriptor: DriverAccessDescriptor, access: Access): string | undefined {
  if (access === "full_access" && !descriptor.fullAccess) {
    return "full_access is available only for Antigravity runs and continuations.";
  }
  return undefined;
}
