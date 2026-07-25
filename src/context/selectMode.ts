import type { NormalizedContextInput } from "./types.js";

export function selectContextMode(input: NormalizedContextInput): Exclude<NormalizedContextInput["mode"], "auto"> {
  if (input.mode !== "auto") return input.mode;
  if (input.sensitivity === "restricted" || input.sensitivity === "sensitive") return "task_only";
  if (input.continuationIntent && (input.messages.length > 0 || input.artifacts.length > 0)) return "handoff";
  if (input.summaries.length > 0 || input.files.length > 0 || input.diffs.length > 0 || input.priorResults.length > 0) return "scoped";
  return "task_only";
}
