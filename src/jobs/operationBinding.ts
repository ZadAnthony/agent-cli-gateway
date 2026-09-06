import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { ProviderId } from "../types.js";
import { immutableRequestHash } from "./idempotency.js";
import { validateLockRequests } from "./locks.js";
import type { JobLockRequest } from "./types.js";

/**
 * The durable envelope carries this identity independently from provider
 * arguments.  Keep the shape local so job binding does not import the
 * execution-service implementation (which owns the public request type).
 */
export interface OperationSessionBindingIdentity {
  readonly gatewaySessionId?: string;
  readonly provider?: ProviderId;
  readonly nativeSessionId?: string;
  readonly nativeConversationId?: string;
}

function nativeIdentityFor(
  provider: ProviderId,
  args: Record<string, unknown>,
  binding?: unknown
): string | undefined {
  const identity = asSessionBindingIdentity(binding);
  const bindingNative = provider === "codex" || provider === "agy"
    ? identity?.nativeConversationId
    : identity?.nativeSessionId;
  if (typeof bindingNative === "string" && bindingNative.length > 0) return bindingNative;
  const argumentNative = provider === "agy" ? args.conversation : args.sessionId;
  return typeof argumentNative === "string" && argumentNative.length > 0 ? argumentNative : undefined;
}

/**
 * Prefer the native conversation identity whenever it is available.  This
 * also serializes historical Gateway aliases that point at one native session.
 */
export function sessionIdentityForOperation(
  provider: ProviderId,
  args: Record<string, unknown>,
  binding?: unknown
): string | undefined {
  const nativeIdentity = nativeIdentityFor(provider, args, binding);
  if (nativeIdentity) return `native:${provider}:${nativeIdentity}`;
  const identity = asSessionBindingIdentity(binding);
  if (identity?.gatewaySessionId) {
    return `gateway:${identity.gatewaySessionId}`;
  }
  return undefined;
}

function asSessionBindingIdentity(value: unknown): OperationSessionBindingIdentity | undefined {
  if (!value || Array.isArray(value) || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  return {
    ...(typeof candidate.gatewaySessionId === "string" ? { gatewaySessionId: candidate.gatewaySessionId } : {}),
    ...(candidate.provider === "claude" || candidate.provider === "codex" ||
        candidate.provider === "grok" || candidate.provider === "agy"
      ? { provider: candidate.provider }
      : {}),
    ...(typeof candidate.nativeSessionId === "string" ? { nativeSessionId: candidate.nativeSessionId } : {}),
    ...(typeof candidate.nativeConversationId === "string"
      ? { nativeConversationId: candidate.nativeConversationId }
      : {})
  };
}

export function canonicalOperationLocks(
  provider: ProviderId,
  args: Record<string, unknown>,
  _cwdIdentity: string,
  binding?: unknown
): readonly JobLockRequest[] {
  const sessionIdentity = sessionIdentityForOperation(provider, args, binding);
  return validateLockRequests(sessionIdentity === undefined
    ? []
    : [{ type: "conversation", key: immutableRequestHash(sessionIdentity) }]);
}

/**
 * The Gateway runs as a standalone process, so its own working directory says
 * nothing about the caller's task.  Falling back to it used to bind jobs to an
 * unrelated directory silently; the caller must name the directory instead.
 */
export function canonicalExecutionCwd(
  provider: ProviderId,
  args: Record<string, unknown>,
  ambientCwd: string = process.cwd()
): string {
  const requested = typeof args.cwd === "string"
    ? args.cwd
    : provider === "codex" && typeof args.workingDir === "string"
      ? args.workingDir
      : undefined;
  if (requested === undefined) {
    throw new Error("This request names no working directory. Supply the task's cwd.");
  }
  const canonical = realpathSync.native(resolve(ambientCwd, requested));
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
  return {
    ...args,
    cwd: executionCwd,
    ...(provider === "codex" ? { workingDir: executionCwd } : {})
  };
}

export function boundOperationDigest(
  provider: ProviderId,
  args: Record<string, unknown>,
  executionCwd: string,
  cwdIdentity: string,
  binding?: unknown
): string {
  return immutableRequestHash({
    provider,
    arguments: args,
    executionCwd,
    cwdIdentity,
    locks: canonicalOperationLocks(provider, args, cwdIdentity, binding)
  });
}

export function hasCanonicalOperationLocks(
  value: unknown,
  provider: ProviderId,
  args: Record<string, unknown>,
  cwdIdentity: string,
  binding?: unknown
): value is readonly JobLockRequest[] {
  if (!Array.isArray(value)) return false;
  try {
    const actual = validateLockRequests(value as JobLockRequest[]);
    return JSON.stringify(actual) === JSON.stringify(canonicalOperationLocks(provider, args, cwdIdentity, binding));
  } catch {
    return false;
  }
}
