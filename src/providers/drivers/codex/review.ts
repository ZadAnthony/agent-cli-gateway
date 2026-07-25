import type { PreparedCommand } from "../../../types.js";
import { CodexDriverError } from "./normalize.js";

export type CodexReviewTarget =
  | { kind: "uncommitted" }
  | { kind: "base"; ref: string }
  | { kind: "commit"; sha: string };

export interface CodexReviewInput {
  operationId: "codex.review";
  target: CodexReviewTarget;
  prompt?: string;
  title?: string;
}

export interface CodexReviewCommandOptions {
  executable: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

function fail(message: string): never {
  throw new CodexDriverError("protocol_incompatible", message);
}

function token(value: string, field: string, maximum = 4_096): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") || Buffer.byteLength(value, "utf8") > maximum) {
    return fail(`${field} is invalid`);
  }
  return value;
}

function positive(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) return fail(`${field} is invalid`);
  return value;
}

export function buildCodexReviewCommand(
  input: CodexReviewInput,
  options: CodexReviewCommandOptions
): PreparedCommand {
  if (input.operationId !== "codex.review") throw new CodexDriverError("capability_unavailable", "Codex review operation is unavailable");
  const argv = ["exec", "--json", "review"];
  if (input.target.kind === "uncommitted") argv.push("--uncommitted");
  else if (input.target.kind === "base") argv.push("--base", token(input.target.ref, "base ref", 512));
  else if (input.target.kind === "commit") argv.push("--commit", token(input.target.sha, "commit", 512));
  else throw new CodexDriverError("protocol_incompatible", "Codex review target is invalid");
  if (input.title !== undefined) {
    if (input.target.kind !== "commit") return fail("review title requires a commit target");
    argv.push("--title", token(input.title, "review title", 1_024));
  }
  if (input.prompt !== undefined) return fail("review prompt conflicts with an explicit review target");
  return Object.freeze({
    executable: token(options.executable, "executable"),
    argv: Object.freeze(argv) as unknown as string[],
    cwd: token(options.cwd, "cwd", 16_384),
    timeoutMs: positive(options.timeoutMs, "timeout"),
    maxOutputBytes: positive(options.maxOutputBytes, "output cap"),
    stdin: "ignore",
    expectedOutputFormat: "jsonl"
  });
}
