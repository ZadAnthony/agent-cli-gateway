import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { defaultConfigPath } from "./paths.js";

export interface InitConfigOptions {
  path?: string;
  force?: boolean;
}

export interface InitConfigResult {
  path: string;
  created: boolean;
}

function publicConfigTemplate(): Record<string, unknown> {
  return { version: 2 };
}

export async function writeDefaultConfig(options: InitConfigOptions = {}): Promise<InitConfigResult> {
  const path = options.path ?? defaultConfigPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  try {
    await writeFile(path, JSON.stringify(publicConfigTemplate(), null, 2) + "\n", {
      encoding: "utf8",
      flag: options.force ? "w" : "wx",
      mode: 0o600
    });
    return { path, created: true };
  } catch (error) {
    if (
      !options.force &&
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "EEXIST"
    ) {
      return { path, created: false };
    }

    throw error;
  }
}
