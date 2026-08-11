import { homedir } from "node:os";
import { join } from "node:path";

export function expandHomePath(pathValue: string, homeDir: string = homedir()): string {
  if (pathValue === "~") {
    return homeDir;
  }

  if (pathValue.startsWith("~/")) {
    return join(homeDir, pathValue.slice(2));
  }

  return pathValue;
}

export function defaultConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (env.AGENT_CLI_GATEWAY_CONFIG) {
    return expandHomePath(env.AGENT_CLI_GATEWAY_CONFIG);
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME ? expandHomePath(env.XDG_CONFIG_HOME) : join(homedir(), ".config");
  if (platform === "darwin" || platform === "linux") {
    return join(xdgConfigHome, "agent-cli-gateway", "config.json");
  }

  return join(xdgConfigHome, "agent-cli-gateway", "config.json");
}

/**
 * Preserve the v0.1 XDG data location so an in-place upgrade continues to
 * open the existing state database and its job/session history.
 */
export function defaultStateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const dataHome = env.XDG_DATA_HOME ? expandHomePath(env.XDG_DATA_HOME) : join(homedir(), ".local", "share");
  return join(dataHome, "agent-cli-gateway", "state");
}

export function defaultStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultStateDirectory(env), "state.sqlite");
}

export function defaultStateBackupDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(defaultStateDirectory(env), "backups");
}
