import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import type { DurableJobRecord } from "../jobs/types.js";
import type { PersistentSession } from "./service.js";

const NATIVE_RESUME_PROVIDERS = ["claude", "codex", "grok", "agy"] as const;

export interface NativeResume {
  readonly id: string;
  readonly cwd: string;
  readonly executable: typeof NATIVE_RESUME_PROVIDERS[number];
  readonly argv: readonly string[];
}

export type NativeResumeSession = Pick<PersistentSession,
  "gatewaySessionId" | "provider" | "nativeSessionId" | "nativeConversationId" |
  "nativeIdentityVerified" | "state" | "workspaceIdentity"
>;

/** Narrow read seam for deriving a session's trusted execution directory. */
export interface NativeResumeJobHistory {
  listForSession(gatewaySessionId: string, limit?: number): DurableJobRecord[];
}

/** Public schema fragment for an optional native resume instruction. */
export const nativeResumeSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    cwd: { type: "string" },
    executable: { type: "string", enum: NATIVE_RESUME_PROVIDERS },
    argv: { type: "array", items: { type: "string" } }
  },
  required: ["id", "cwd", "executable", "argv"],
  additionalProperties: false
} as const;

export function workspaceIdentity(cwd: string): string {
  return `sha256:${createHash("sha256").update(cwd, "utf8").digest("hex")}`;
}

function canonicalDirectory(cwd: string): string | undefined {
  if (!isAbsolute(cwd)) return undefined;
  try {
    const canonical = realpathSync.native(resolve(cwd));
    return statSync(canonical).isDirectory() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

function verifiedNativeId(session: NativeResumeSession): string | undefined {
  if (session.state !== "active" || !session.nativeIdentityVerified) return undefined;
  const id = session.provider === "codex" || session.provider === "agy"
    ? session.nativeConversationId
    : session.nativeSessionId;
  return typeof id === "string" && id.length > 0 && id.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(id)
    ? id
    : undefined;
}

/**
 * Turn one verified active Gateway session and one known execution directory
 * into the fixed native CLI resume instruction. Invalid or untrusted inputs
 * intentionally yield no projection.
 */
export function projectNativeResume(session: NativeResumeSession, cwd: string): NativeResume | undefined {
  if (session.provider !== "claude" && session.provider !== "codex" &&
      session.provider !== "grok" && session.provider !== "agy") return undefined;
  const id = verifiedNativeId(session);
  const canonical = canonicalDirectory(cwd);
  if (!id || !canonical || workspaceIdentity(canonical) !== session.workspaceIdentity) return undefined;

  const command = session.provider === "claude" || session.provider === "grok"
    ? { executable: session.provider, argv: ["--resume", id] }
    : session.provider === "codex"
      ? { executable: "codex" as const, argv: ["resume", id] }
      : { executable: "agy" as const, argv: ["--conversation", id] };
  return Object.freeze({
    id,
    cwd: canonical,
    executable: command.executable,
    argv: Object.freeze(command.argv)
  });
}

function executionCwd(job: DurableJobRecord, provider: NativeResumeSession["provider"]): string | undefined {
  if (!job.operationSpec || Array.isArray(job.operationSpec) || typeof job.operationSpec !== "object") return undefined;
  const spec = job.operationSpec as Record<string, unknown>;
  return spec.provider === provider && typeof spec.executionCwd === "string" ? spec.executionCwd : undefined;
}

/**
 * Derive a native resume instruction from the latest durable job associated
 * with the session. The repository deliberately returns chronological rows,
 * making the final row the current execution context.
 */
export function nativeResumeForSession(
  session: NativeResumeSession,
  jobs: NativeResumeJobHistory
): NativeResume | undefined {
  try {
    const latest = jobs.listForSession(session.gatewaySessionId, 100).at(-1);
    const cwd = latest ? executionCwd(latest, session.provider) : undefined;
    return cwd ? projectNativeResume(session, cwd) : undefined;
  } catch {
    return undefined;
  }
}
