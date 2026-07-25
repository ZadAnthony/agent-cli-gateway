import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { ProviderId } from "../types.js";
import { immutableRequestHash } from "./idempotency.js";
import { validateLockRequests } from "./locks.js";
import type { JobLockRequest } from "./types.js";

export function canonicalOperationLocks(
  provider: ProviderId,
  args: Record<string, unknown>,
  cwdIdentity: string
): readonly JobLockRequest[] {
  const conversation = typeof args.sessionId === "string"
    ? args.sessionId
    : typeof args.conversation === "string"
      ? args.conversation
      : undefined;
  return validateLockRequests([
    { type: "provider", key: provider },
    { type: "cwd", key: cwdIdentity },
    ...(conversation === undefined
      ? []
      : [{ type: "conversation" as const, key: immutableRequestHash(conversation) }])
  ]);
}

export function canonicalExecutionCwd(
  provider: ProviderId,
  args: Record<string, unknown>,
  ambientCwd: string = process.cwd()
): string {
  const requested = provider === "codex" && typeof args.workingDir === "string"
    ? args.workingDir
    : ambientCwd;
  const canonical = realpathSync.native(resolve(requested));
  if (!statSync(canonical).isDirectory()) throw new Error("Execution cwd is not a directory");
  return canonical;
}

export function cwdIdentityFor(executionCwd: string): string {
  return immutableRequestHash(executionCwd);
}

export function materializeOperationArguments(
  provider: ProviderId,
  args: Record<string, unknown>,
  executionCwd: string
): Record<string, unknown> {
  return provider === "codex" ? { ...args, workingDir: executionCwd } : { ...args };
}

export function boundOperationDigest(
  provider: ProviderId,
  args: Record<string, unknown>,
  executionCwd: string,
  cwdIdentity: string
): string {
  return immutableRequestHash({
    provider,
    arguments: args,
    executionCwd,
    cwdIdentity,
    locks: canonicalOperationLocks(provider, args, cwdIdentity)
  });
}

export function hasCanonicalOperationLocks(
  value: unknown,
  provider: ProviderId,
  args: Record<string, unknown>,
  cwdIdentity: string
): value is readonly JobLockRequest[] {
  if (!Array.isArray(value)) return false;
  try {
    const actual = validateLockRequests(value as JobLockRequest[]);
    return JSON.stringify(actual) === JSON.stringify(canonicalOperationLocks(provider, args, cwdIdentity));
  } catch {
    return false;
  }
}
