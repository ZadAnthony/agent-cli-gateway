import { createHash } from "node:crypto";

import { fitsBudget, utf8ByteLength } from "./budget.js";
import { canonicalizeRoots, ContextPathError, resolveContextFile } from "./paths.js";
import { selectContextMode } from "./selectMode.js";
import type {
  ContextManifest,
  ContextManifestFile,
  ContextManifestTextItem,
  ContextOmission,
  ContextPayload,
  NormalizedContextInput
} from "./types.js";

export class ContextBuildError extends Error {
  constructor(
    readonly code: "context_budget_exceeded" | "context_path_not_found" | "context_path_outside_root" | "context_invalid_range" | "context_root_required",
    message: string
  ) {
    super(message);
    this.name = "ContextBuildError";
  }
}

type ItemKind = ContextOmission["kind"];

interface PreparedItem {
  kind: ItemKind;
  index: number;
  optional: boolean;
  payload: string;
  file?: ContextManifestFile;
  manifestItem?: ContextManifestTextItem;
}

function itemPayload(kind: ItemKind, content: string): string {
  const label: Record<ItemKind, string> = {
    summary: "SUMMARY",
    file: "FILE",
    diff: "DIFF",
    prior_result: "PRIOR_RESULT",
    message: "MESSAGE",
    artifact: "ARTIFACT"
  };
  return `${label[kind]}\n${content}\n`;
}

function requiredPayload(input: NormalizedContextInput): string {
  return `TASK\n${input.task}\nCONSTRAINTS\n${input.constraints.join("\n")}\n`;
}

function digest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function textItems(kind: Exclude<ItemKind, "file">, items: NormalizedContextInput["summaries"]): PreparedItem[] {
  return items.map((item, index) => ({
    kind,
    index,
    optional: item.optional,
    payload: itemPayload(kind, item.content),
    manifestItem: {
      index,
      digest: digest(item.content),
      byteCount: utf8ByteLength(item.content),
      ...(item.reference ? { reference: item.reference } : {})
    }
  }));
}

function modesFrom(selected: ContextManifest["selectedMode"]): ContextManifest["selectedMode"][] {
  if (selected === "handoff") return ["handoff", "scoped", "task_only"];
  if (selected === "scoped") return ["scoped", "task_only"];
  return ["task_only"];
}

function appliesToMode(kind: ItemKind, mode: ContextManifest["selectedMode"]): boolean {
  if (mode === "task_only") return false;
  if (mode === "scoped") return kind !== "message" && kind !== "artifact";
  return true;
}

export async function buildContext(input: NormalizedContextInput): Promise<{ payload: ContextPayload; manifest: ContextManifest }> {
  let canonicalRoots: string[];
  let fileItems: PreparedItem[];
  try {
    canonicalRoots = await canonicalizeRoots(input.roots);
    fileItems = await Promise.all(input.files.map(async (file, index) => {
      const resolved = await resolveContextFile(file, canonicalRoots);
      const manifestFile: ContextManifestFile = {
        path: resolved.path,
        ...(resolved.range ? { range: resolved.range } : {}),
        digest: digest(resolved.content),
        byteCount: utf8ByteLength(resolved.content)
      };
      return {
        kind: "file" as const,
        index,
        optional: file.optional === true,
        payload: itemPayload("file", `${resolved.path}${resolved.range ? `:${resolved.range.startLine}-${resolved.range.endLine}` : ""}\n${resolved.content}`),
        file: manifestFile
      };
    }));
  } catch (error) {
    if (error instanceof ContextPathError) throw new ContextBuildError(error.code, error.message);
    throw error;
  }

  const allItems: PreparedItem[] = [
    ...textItems("summary", input.summaries),
    ...fileItems,
    ...textItems("diff", input.diffs),
    ...textItems("prior_result", input.priorResults),
    ...textItems("message", input.messages),
    ...textItems("artifact", input.artifacts)
  ];
  const required = requiredPayload(input);
  if (!fitsBudget(required, input.budgetBytes)) {
    throw new ContextBuildError("context_budget_exceeded", "Required task and constraints exceed context budget.");
  }

  const selected = selectContextMode(input);
  const candidateModes = input.mode === "auto" ? modesFrom(selected) : [selected];
  const downshifts: ContextManifest["downshifts"] = [];

  for (const [candidateIndex, mode] of candidateModes.entries()) {
    const applicable = allItems.filter(item => appliesToMode(item.kind, mode));
    const requiredItems = applicable.filter(item => !item.optional);
    const requiredCandidate = required + requiredItems.map(item => item.payload).join("");
    if (!fitsBudget(requiredCandidate, input.budgetBytes)) {
      if (input.mode === "auto" && candidateIndex + 1 < candidateModes.length) {
        downshifts.push(candidateModes[candidateIndex + 1]);
        continue;
      }
      throw new ContextBuildError("context_budget_exceeded", "Required selected context exceeds context budget.");
    }
    let payload = requiredCandidate;
    const omitted: ContextOmission[] = [];
    for (const item of applicable.filter(item => item.optional)) {
      if (fitsBudget(payload + item.payload, input.budgetBytes)) {
        payload += item.payload;
      } else {
        omitted.push({ kind: item.kind, index: item.index, reason: "budget" });
      }
    }
    if (input.mode === "auto") {
      for (const item of allItems.filter(item => !appliesToMode(item.kind, mode))) {
        omitted.push({ kind: item.kind, index: item.index, reason: "mode_downshift" });
      }
    }
    return {
      payload,
      manifest: {
        selectedMode: mode,
        canonicalRoots,
        files: applicable.filter(item => item.file).map(item => item.file as ContextManifestFile),
        summaries: applicable.filter(item => item.kind === "summary").map(item => item.manifestItem as ContextManifestTextItem),
        diffs: applicable.filter(item => item.kind === "diff").map(item => item.manifestItem as ContextManifestTextItem),
        priorResults: applicable.filter(item => item.kind === "prior_result").map(item => item.manifestItem as ContextManifestTextItem),
        messages: applicable.filter(item => item.kind === "message").map(item => item.manifestItem as ContextManifestTextItem),
        artifacts: applicable.filter(item => item.kind === "artifact").map(item => item.manifestItem as ContextManifestTextItem),
        inputMaterialization: input.accessProfile.inputMaterialization,
        persistence: {
          gatewayPersistence: input.accessProfile.gatewayPersistence,
          providerLocalPersistencePolicy: input.accessProfile.providerLocalPersistencePolicy,
          providerServiceRetentionPolicy: input.accessProfile.providerServiceRetentionPolicy
        },
        byteCount: utf8ByteLength(payload),
        omitted,
        downshifts: input.mode === "auto" ? downshifts : [],
        sensitivity: input.sensitivity,
        accessProfile: input.accessProfile
      }
    };
  }

  throw new ContextBuildError("context_budget_exceeded", "Required task and constraints exceed context budget after auto downshift.");
}
