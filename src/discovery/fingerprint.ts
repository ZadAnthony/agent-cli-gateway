import { createHash } from "node:crypto";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

import type { BinaryIdentity } from "./types.js";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value !== "object" || value === null) return value;

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalize(child)])
  );
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function fingerprint(value: unknown): string {
  return sha256(JSON.stringify(canonicalize(value)) ?? "undefined");
}

async function executablePath(executable: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const candidates = isAbsolute(executable) || executable.includes("/")
    ? [executable]
    : (env.PATH ?? "").split(delimiter).filter(Boolean).map(path => join(path, executable));

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return await realpath(candidate);
    } catch {
      // Continue searching PATH.
    }
  }
  return undefined;
}

export async function fingerprintBinary(
  executable: string,
  version: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<BinaryIdentity | undefined> {
  const resolved = await executablePath(executable, env);
  if (!resolved) return undefined;

  try {
    const [metadata, contents] = await Promise.all([stat(resolved), readFile(resolved)]);
    return {
      realpath: resolved,
      version,
      size: metadata.size,
      mtimeMs: metadata.mtimeMs,
      sha256: sha256(contents)
    };
  } catch {
    return undefined;
  }
}
