import { readFile, realpath } from "node:fs/promises";
import { relative, sep } from "node:path";

import type { FileContextItemInput, FileRange } from "./types.js";

export class ContextPathError extends Error {
  constructor(
    readonly code: "context_path_not_found" | "context_path_outside_root" | "context_invalid_range" | "context_root_required",
    message: string
  ) {
    super(message);
    this.name = "ContextPathError";
  }
}

export interface ResolvedContextFile {
  path: string;
  range?: FileRange;
  content: string;
}

function isWithinRoot(root: string, path: string): boolean {
  const pathRelativeToRoot = relative(root, path);
  return pathRelativeToRoot === "" || (!pathRelativeToRoot.startsWith(`..${sep}`) && pathRelativeToRoot !== "..");
}

function validateRange(content: string, range: FileRange | undefined): string {
  if (!range) return content;
  if (!Number.isSafeInteger(range.startLine) || !Number.isSafeInteger(range.endLine) || range.startLine < 1 || range.endLine < range.startLine) {
    throw new ContextPathError("context_invalid_range", "Context file range is invalid.");
  }
  const lines = content.split(/\r?\n/u);
  if (range.endLine > lines.length) {
    throw new ContextPathError("context_invalid_range", "Context file range exceeds the file length.");
  }
  return lines.slice(range.startLine - 1, range.endLine).join("\n");
}

export async function canonicalizeRoots(roots: string[]): Promise<string[]> {
  try {
    return await Promise.all(roots.map(root => realpath(root)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ContextPathError("context_path_not_found", "A caller-supplied context root does not exist.");
    }
    throw error;
  }
}

export async function resolveContextFile(file: FileContextItemInput, canonicalRoots: string[]): Promise<ResolvedContextFile> {
  if (canonicalRoots.length === 0) {
    throw new ContextPathError("context_root_required", "Selected files require at least one caller-supplied root.");
  }
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(file.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ContextPathError("context_path_not_found", "A caller-supplied context file does not exist.");
    }
    throw error;
  }
  if (!canonicalRoots.some(root => isWithinRoot(root, canonicalPath))) {
    throw new ContextPathError("context_path_outside_root", "Selected context file resolves outside every caller-supplied root.");
  }
  const content = await readFile(canonicalPath, "utf8");
  return { path: canonicalPath, range: file.range, content: validateRange(content, file.range) };
}
