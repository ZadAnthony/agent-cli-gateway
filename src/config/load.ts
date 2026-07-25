import { readFile } from "node:fs/promises";

import { defaultConfigPath } from "./paths.js";
import { defaultGatewayConfig, normalizeGatewayConfig, type NormalizedGatewayConfig } from "./schema.js";

export interface LoadGatewayConfigOptions {
  path?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface LoadedGatewayConfig {
  path: string;
  loaded: boolean;
  valid: boolean;
  config: NormalizedGatewayConfig;
}

export async function loadGatewayConfig(options: LoadGatewayConfigOptions = {}): Promise<LoadedGatewayConfig> {
  const env = options.env ?? process.env;
  const path = options.path ?? defaultConfigPath(env, options.platform);
  const explicitPath = options.path !== undefined || Boolean(env.AGENT_CLI_GATEWAY_CONFIG);
  let raw: string;

  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      if (explicitPath) {
        throw new Error(`Gateway config not found at ${path}`);
      }

      return {
        path,
        loaded: false,
        valid: true,
        config: defaultGatewayConfig()
      };
    }

    throw error;
  }

  try {
    return {
      path,
      loaded: true,
      valid: true,
      config: normalizeGatewayConfig(JSON.parse(raw))
    };
  } catch (error) {
    throw new Error(`Invalid gateway config at ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
