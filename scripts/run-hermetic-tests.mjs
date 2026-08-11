import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = resolve(dirname(scriptPath), "..");
const vitestEntrypoint = join(projectRoot, "node_modules", "vitest", "vitest.mjs");
const systemPaths = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export async function executableOnPath(command, pathValue) {
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue through the explicit, bounded path entries.
    }
  }
  return undefined;
}

async function requiredExecutable(command) {
  const executable = await executableOnPath(command, process.env.PATH ?? "");
  if (!executable) throw new Error(`hermetic_test_runner_missing_required_command:${command}`);
  return executable;
}

async function createHermeticPath(root) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const requiredCommands = new Map([
    ["node", process.execPath],
    ["npm", await requiredExecutable("npm")],
    ["npx", await requiredExecutable("npx")],
    ["git", await requiredExecutable("git")]
  ]);
  await Promise.all([...requiredCommands].map(([name, source]) => symlink(source, join(bin, name))));
  return { bin, path: [bin, ...systemPaths].join(delimiter) };
}

function isolatedBaseEnvironment() {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (key.startsWith("AGENT_CLI_GATEWAY_") &&
        key !== "AGENT_CLI_GATEWAY_HERMETIC_INTERRUPT_PROBE") {
      delete environment[key];
    }
  }
  return environment;
}

export async function createHermeticTestEnvironment() {
  const root = await mkdtemp(join(tmpdir(), "agent-cli-gateway-test-"));
  const home = join(root, "home");
  const config = join(root, "config");
  const cache = join(root, "cache");
  const data = join(root, "data");
  const temporary = join(root, "tmp");
  const npmCache = join(root, "npm-cache");
  try {
    await Promise.all([home, config, cache, data, temporary, npmCache].map(path => mkdir(path, { recursive: true })));
    const hermeticPath = await createHermeticPath(root);
    return {
      root,
      bin: hermeticPath.bin,
      env: {
        ...isolatedBaseEnvironment(),
        PATH: hermeticPath.path,
        HOME: home,
        XDG_CONFIG_HOME: config,
        XDG_CACHE_HOME: cache,
        XDG_DATA_HOME: data,
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
        npm_config_cache: npmCache,
        npm_config_userconfig: join(home, ".npmrc"),
        AGENT_CLI_GATEWAY_HERMETIC_TEST_ROOT: root
      }
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export async function withHermeticTestEnvironment(run) {
  const environment = await createHermeticTestEnvironment();
  try {
    return await run(environment);
  } finally {
    await rm(environment.root, { recursive: true, force: true });
  }
}

function runVitest(env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      vitestEntrypoint,
      "run",
      "--maxWorkers=1",
      "--minWorkers=1",
      ...args
    ], {
      cwd: projectRoot,
      env,
      stdio: "inherit"
    });
    activeChild = child;
    child.once("error", error => {
      if (activeChild === child) activeChild = undefined;
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (activeChild === child) activeChild = undefined;
      resolve({ code, signal });
    });
  });
}

let activeChild;
let requestedSignal;

async function main() {
  const forwardSignal = signal => {
    requestedSignal ??= signal;
    if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
      activeChild.kill(signal);
    }
  };
  const onSigint = () => forwardSignal("SIGINT");
  const onSigterm = () => forwardSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    const result = await withHermeticTestEnvironment(environment => runVitest(environment.env, process.argv.slice(2)));
    if (requestedSignal) {
      process.exitCode = requestedSignal === "SIGINT" ? 130 : 143;
    } else if (result.code !== null) {
      process.exitCode = result.code;
    } else {
      process.exitCode = result.signal === "SIGINT" ? 130 : 1;
    }
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
