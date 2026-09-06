import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { main as indexMain } from "../src/index.js";
import {
  canonicalPayloadFromToolResult,
  main,
  oneShotRequestInvocation,
  providerScopedConfig,
  readStandardInput,
  startMcpRuntime,
  type CliDependencies
} from "../src/cli.js";
import { normalizeGatewayConfig } from "../src/config/schema.js";
import { JobRepository } from "../src/jobs/repository.js";
import { JobDispatcher } from "../src/jobs/dispatcher.js";
import { StateStore } from "../src/state/store.js";
import { createGatewayServer, type GatewayServer } from "../src/server.js";
import { inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";
import { executableOnPath, withHermeticTestEnvironment } from "../scripts/run-hermetic-tests.mjs";

function runPathCommand(command: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ["--version"], { env, stdio: "ignore" });
    child.once("error", reject);
    child.once("close", code => resolve(code));
  });
}

function runCommand(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: process.cwd(), env, stdio: "ignore" });
    child.once("error", reject);
    child.once("close", code => resolve(code));
  });
}

function runCommandCaptured(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
}

function waitForChild(child: ReturnType<typeof spawn>): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

describe("cli", () => {
  it.each([
    { signal: "SIGTERM" as const, replay: false },
    { signal: "SIGINT" as const, replay: false },
    { signal: "SIGKILL" as const, replay: false },
    { signal: "SIGTERM" as const, replay: true }
  ])("settles a one-shot owned Grok job before exiting on $signal (startup replay: $replay)", { timeout: 20_000 }, async ({ signal, replay }) => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-cli-signal-"));
    const binary = join(directory, "grok-fixture");
    const ready = join(directory, "ready");
    const finish = join(directory, "finish");
    const configPath = join(directory, "config.json");
    const databasePath = join(directory, "state", "state.sqlite");
    let child: ReturnType<typeof spawn> | undefined;
    let providerPid = 0;
    try {
      await writeFile(binary, [
        "#!/bin/sh",
        "case \"$1\" in",
        "  --version) echo 'grok 1.0.0' ;;",
        "  inspect) echo '{\"authenticated\":true}' ;;",
        "  models) echo 'grok-real (default)' ;;",
        "  --help) echo 'grok fixture help' ;;",
        "  acp) exit 2 ;;",
        `  *) exec node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => { if(fs.existsSync(process.argv[2])) process.exit(0); }, 20)' '${ready}' '${finish}' ;;`,
        "esac"
      ].join("\n"), { mode: 0o755 });
      await writeFile(configPath, JSON.stringify({
        version: 2,
        stateBaseDir: join(directory, "state"),
        providers: { grok: { binary } },
        timeouts: { healthMs: 500, requestMs: 30_000, idleMs: 1_000 }
      }));
      if (replay) {
        const seed = await runCommandCaptured(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
          import { loadGatewayConfig } from './src/config/load.ts';
          import { providerScopedConfig } from './src/cli.ts';
          import { createGatewayServer } from './src/server.ts';
          import { callAgentTool } from './src/tools/agentTools.ts';
          const loaded = await loadGatewayConfig({ path: ${JSON.stringify(configPath)} });
          process.chdir(${JSON.stringify(directory)});
          const runtime = createGatewayServer({
            config: providerScopedConfig(loaded.config, 'grok'),
            workerSpawner: async () => undefined
          });
          await runtime.startup();
          await runtime.jobDispatcher.stop();
          const result = await callAgentTool('agent_run', {
            prompt: 'queued fixture', responseMode: 'async', provider: 'grok', cwd: process.cwd(), idempotencyKey: 'queued-fixture'
          }, { resolveExecutionService: () => runtime.executionService });
          const job = runtime.jobRepository.get(result.structuredContent.job.jobId);
          runtime.jobRepository.exchangeForWorkerLease(job.jobId, job.fence, 'seed-worker');
          runtime.jobRepository.requeueUnspawned(job.jobId, job.fence, 'seed-worker');
          console.log(JSON.stringify(result));
          await runtime.close();
        `], process.env);
        expect(seed.code, seed.stdout + seed.stderr).toBe(0);
        expect(inspectStateRows(databasePath, "jobs")).toEqual([expect.objectContaining({ state: "queued" })]);
      }
      child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "run", "--provider", "grok",
        "--cwd", directory, "--config", configPath], {
        cwd: process.cwd(), env: process.env, stdio: ["pipe", "pipe", "pipe"]
      });
      const exited = waitForChild(child);
      let output = "";
      let stdout = "";
      child.stdout!.on("data", chunk => { output += chunk.toString(); });
      child.stdout!.on("data", chunk => { stdout += chunk.toString(); });
      child.stderr!.on("data", chunk => { output += chunk.toString(); });
      child.stdin!.end("fixture request");
      const deadline = Date.now() + 10_000;
      while (!providerPid && Date.now() < deadline) {
        try { providerPid = Number(await readFile(ready, "utf8")); } catch { /* wait for actual provider spawn */ }
        if (!providerPid) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(providerPid, output).toBeGreaterThan(1);
      child.kill(signal);
      const exit = await exited;
      expect(exit.code).not.toBe(0);
      if (signal === "SIGKILL") {
        const store = StateStore.open({ path: databasePath, clock: () => new Date(Date.now() + 60_000) });
        try {
          const repository = new JobRepository(store);
          const spawnWorker = vi.fn();
          const scanner = new JobDispatcher(repository, spawnWorker, { ownerId: "restart-fixture" });
          await scanner.scanOnce();
          const orphan = repository.list()[0]!;
          expect(orphan).toMatchObject({ state: "orphan_process_unknown", terminationConfirmed: false, quarantined: true });
          // Fresh jobs no longer take global provider/workspace locks. The
          // orphan remains quarantined because its observed process boundary
          // is unresolved, even with no session conversation lock to retain.
          expect(repository.locksFor(orphan.jobId)).toEqual([]);
          const events = inspectStateRows(databasePath, "job_events");
          await writeFile(finish, "exit");
          const exitDeadline = Date.now() + 2_000;
          while (Date.now() < exitDeadline) {
            try { process.kill(-providerPid, 0); } catch { break; }
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          await scanner.scanOnce();
          expect(repository.get(orphan.jobId)).toMatchObject({
            state: "orphan_process_unknown", terminationConfirmed: true,
            fence: orphan.fence, processIdentity: orphan.processIdentity
          });
          expect(repository.get(orphan.jobId)?.quarantined).toBeUndefined();
          expect(repository.locksFor(orphan.jobId)).toEqual([]);
          expect(inspectStateRows(databasePath, "job_events")).toEqual(events);
          await scanner.scanOnce();
          expect(spawnWorker).not.toHaveBeenCalled();
        } finally { store.close(); }
        return;
      }
      expect(JSON.parse(stdout)).toMatchObject({ ok: false, code: "cancelled" });
      const jobs = inspectStateRows(databasePath, "jobs");
      expect(jobs).toHaveLength(replay ? 2 : 1);
      expect(jobs).toEqual(expect.arrayContaining(
        Array.from({ length: replay ? 2 : 1 }, () => expect.objectContaining({
          state: "cancelled", termination_confirmed: 1, lease_owner: null
        }))
      ));
      expect(inspectStateRows(databasePath, "resource_locks")).toEqual([]);
      expect(() => process.kill(-providerPid, 0)).toThrow();
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (providerPid > 1) {
        try { process.kill(-providerPid, "SIGKILL"); } catch { /* already closed */ }
      }
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { requestMs: 2_000, expectedExitCode: 1, expectedOk: false, expectedState: "failed" },
    { requestMs: 6_000, expectedExitCode: 0, expectedOk: true, expectedState: "succeeded" }
  ])("uses requestMs rather than idleMs for a silent Grok provider process ($expectedState)", { timeout: 30_000 }, async ({
    requestMs, expectedExitCode, expectedOk, expectedState
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-cli-grok-timeout-"));
    const binary = join(directory, "grok-fixture");
    const providerPidPath = join(directory, "provider.pid");
    const configPath = join(directory, "config.json");
    const databasePath = join(directory, "state", "state.sqlite");
    const providerDelayMs = 3_500;
    const idleMs = 1_000;
    const delayedGrokProgram = [
      "const fs = require('node:fs');",
      "fs.writeFileSync(process.argv[1], String(process.pid));",
      "setTimeout(() => process.stdout.write(JSON.stringify({ type: 'text', data: 'delayed Grok result' }) + '\\n'), Number(process.argv[2]));"
    ].join(" ");
    let child: ReturnType<typeof spawn> | undefined;
    let providerPid = 0;
    try {
      await writeFile(binary, [
        "#!/bin/sh",
        "case \"$1\" in",
        "  --version) printf '%s\\n' 'grok 1.0.0' ;;",
        "  inspect) printf '%s\\n' '{\"authenticated\":true}' ;;",
        "  models) printf '%s\\n' 'grok-real (default)' ;;",
        "  --help) printf '%s\\n' 'grok fixture help' ;;",
        "  acp) exit 2 ;;",
        `  *) exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(delayedGrokProgram)} ${JSON.stringify(providerPidPath)} ${providerDelayMs} ;;`,
        "esac"
      ].join("\n"), { mode: 0o755 });
      await writeFile(configPath, JSON.stringify({
        version: 2,
        stateBaseDir: join(directory, "state"),
        providers: { grok: { binary } },
        timeouts: { healthMs: 500, requestMs, idleMs }
      }));

      child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "run", "--provider", "grok",
        "--cwd", directory, "--config", configPath], {
        cwd: process.cwd(), env: process.env, stdio: ["pipe", "pipe", "pipe"]
      });
      const exited = waitForChild(child);
      let stdout = "";
      child.stdout!.on("data", chunk => { stdout += chunk.toString(); });
      child.stderr!.resume();
      child.stdin!.end("same silent delayed request");

      const exit = await exited;
      expect(exit).toEqual({ code: expectedExitCode, signal: null });
      const payload = JSON.parse(stdout) as Record<string, unknown>;
      expect(payload).toMatchObject({ ok: expectedOk, provider: "grok" });
      if (expectedOk) {
        expect(payload).toMatchObject({ value: { text: "delayed Grok result" } });
      } else {
        expect(payload).toMatchObject({
          code: "timeout", details: { state: "failed", reason: "provider_process" }
        });
      }

      const jobs = inspectStateRows(databasePath, "jobs");
      expect(jobs).toEqual([expect.objectContaining({
        state: expectedState, lease_owner: null, lease_kind: null
      })]);
      expect(inspectStateRows(databasePath, "resource_locks")).toEqual([]);
      const terminal = JSON.parse(String(jobs[0]!.terminal_result_json)) as Record<string, unknown>;
      if (expectedOk) {
        expect(terminal).toMatchObject({
          structuredContent: { ok: true, text: "delayed Grok result" }
        });
      } else {
        expect(terminal).toMatchObject({
          ok: false, code: "timeout", details: { stage: "provider_process" }
        });
      }

      providerPid = Number(await readFile(providerPidPath, "utf8"));
      expect(providerPid).toBeGreaterThan(1);
      expect(() => process.kill(providerPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(() => process.kill(-providerPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (!providerPid) {
        try { providerPid = Number(await readFile(providerPidPath, "utf8")); } catch { /* not spawned */ }
      }
      if (providerPid > 1) {
        try { process.kill(-providerPid, "SIGKILL"); } catch { /* already closed */ }
      }
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { label: "fails on oversized streaming stdout", maxBytes: 1_024, progressBytes: 2_048, stderrBytes: 0, expectedOk: false },
    { label: "accepts the same stdout below a larger finite cap", maxBytes: 4_096, progressBytes: 2_048, stderrBytes: 0, expectedOk: true },
    { label: "fails on oversized provider stderr", maxBytes: 1_024, progressBytes: 64, stderrBytes: 2_048, expectedOk: false },
    { label: "accepts the same stderr below a larger finite cap", maxBytes: 4_096, progressBytes: 64, stderrBytes: 2_048, expectedOk: true },
    {
      label: "does not aggregate separately bounded stdout and stderr",
      maxBytes: 1_024,
      progressBytes: 640,
      stderrBytes: 640,
      expectedOk: true,
      separatelyBounded: true
    }
  ])("enforces configured Grok output caps: $label", { timeout: 30_000 }, async ({
    maxBytes, progressBytes, stderrBytes, expectedOk, separatelyBounded
  }) => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-cli-grok-output-cap-"));
    const binary = join(directory, "grok-fixture");
    const providerPidPath = join(directory, "provider.pid");
    const configPath = join(directory, "config.json");
    const databasePath = join(directory, "state", "state.sqlite");
    const progressFrame = JSON.stringify({ type: "progress", text: "p".repeat(progressBytes) }) + "\n";
    const terminalFrame = JSON.stringify({ type: "result", text: "tiny final" }) + "\n";
    const rawStdoutBytes = Buffer.byteLength(progressFrame + terminalFrame, "utf8");
    const streamingGrokProgram = [
      "const fs = require('node:fs');",
      "const progressBytes = Number(process.argv[2]);",
      "const stderrBytes = Number(process.argv[3]);",
      "fs.writeFileSync(process.argv[1], String(process.pid));",
      "process.stdout.write(JSON.stringify({ type: 'progress', text: 'p'.repeat(progressBytes) }) + '\\n');",
      "process.stderr.write('e'.repeat(stderrBytes));",
      "process.stdout.write(JSON.stringify({ type: 'result', text: 'tiny final' }) + '\\n');"
    ].join(" ");
    let child: ReturnType<typeof spawn> | undefined;
    let providerPid = 0;
    try {
      await writeFile(binary, [
        "#!/bin/sh",
        "case \"$1\" in",
        "  --version) printf '%s\\n' 'grok 1.0.0' ;;",
        "  inspect) printf '%s\\n' '{\"authenticated\":true}' ;;",
        "  models) printf '%s\\n' 'grok-real (default)' ;;",
        "  --help) printf '%s\\n' 'grok fixture help' ;;",
        "  acp) exit 2 ;;",
        `  *) exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(streamingGrokProgram)} ${JSON.stringify(providerPidPath)} ${progressBytes} ${stderrBytes} ;;`,
        "esac"
      ].join("\n"), { mode: 0o755 });
      await writeFile(configPath, JSON.stringify({
        version: 2,
        stateBaseDir: join(directory, "state"),
        providers: { grok: { binary } },
        timeouts: { healthMs: 500, requestMs: 10_000, idleMs: 1_000 },
        output: { maxBytes }
      }));

      if (separatelyBounded) {
        expect(rawStdoutBytes).toBeLessThan(maxBytes);
        expect(stderrBytes).toBeLessThan(maxBytes);
        expect(rawStdoutBytes + stderrBytes).toBeGreaterThan(maxBytes);
      } else if (expectedOk) {
        expect(rawStdoutBytes).toBeLessThan(maxBytes);
        expect(stderrBytes).toBeLessThan(maxBytes);
      } else {
        expect(Math.max(rawStdoutBytes, stderrBytes)).toBeGreaterThan(maxBytes);
      }

      child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "run", "--provider", "grok",
        "--cwd", directory, "--config", configPath], {
        cwd: process.cwd(), env: process.env, stdio: ["pipe", "pipe", "pipe"]
      });
      const exited = waitForChild(child);
      let stdout = "";
      child.stdout!.on("data", chunk => { stdout += chunk.toString(); });
      child.stderr!.resume();
      child.stdin!.end("output cap fixture request");

      const exit = await exited;
      expect(exit).toEqual({ code: expectedOk ? 0 : 1, signal: null });
      const payload = JSON.parse(stdout) as Record<string, unknown>;
      expect(payload).toMatchObject({ ok: expectedOk, provider: "grok" });
      if (expectedOk) {
        expect(payload).toMatchObject({ value: { text: "tiny final" } });
      } else {
        expect(payload).toMatchObject({
          code: "output_overflow", details: { state: "failed", reason: "provider_process" }
        });
      }

      const jobs = inspectStateRows(databasePath, "jobs");
      expect(jobs).toEqual([expect.objectContaining({
        state: expectedOk ? "succeeded" : "failed",
        lease_owner: null,
        lease_kind: null,
        lease_expires_at: null,
        lease_expires_at_ms: null
      })]);
      expect(inspectStateRows(databasePath, "resource_locks")).toEqual([]);
      const terminal = JSON.parse(String(jobs[0]!.terminal_result_json)) as Record<string, unknown>;
      if (expectedOk) {
        expect(terminal).toMatchObject({ structuredContent: { ok: true, text: "tiny final" } });
      } else {
        expect(terminal).toMatchObject({
          ok: false, code: "output_overflow", details: { stage: "provider_process" }
        });
      }

      providerPid = Number(await readFile(providerPidPath, "utf8"));
      expect(providerPid).toBeGreaterThan(1);
      expect(() => process.kill(providerPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(() => process.kill(-providerPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (!providerPid) {
        try { providerPid = Number(await readFile(providerPidPath, "utf8")); } catch { /* not spawned */ }
      }
      if (providerPid > 1) {
        try { process.kill(-providerPid, "SIGKILL"); } catch { /* already closed */ }
      }
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("provisions and removes an isolated HOME, XDG state, and temporary directory", async () => {
    const restrictedEnvironmentKeys = [
      "AGENT_CLI_GATEWAY_CONFIG",
      "AGENT_CLI_GATEWAY_MCP_SMOKE",
      "AGENT_CLI_GATEWAY_LIVE_GROK",
      "AGENT_CLI_GATEWAY_CLIENT_SMOKE_SERVER",
      "AGENT_CLI_GATEWAY_SMOKE_STATE_DIR",
      "AGENT_CLI_GATEWAY_INTERNAL_STATE_PATH"
    ] as const;
    const originalEnvironment = new Map(restrictedEnvironmentKeys.map(key => [key, process.env[key]]));
    let root = "";
    try {
      process.env.AGENT_CLI_GATEWAY_CONFIG = "/non-hermetic/config.json";
      process.env.AGENT_CLI_GATEWAY_MCP_SMOKE = "1";
      process.env.AGENT_CLI_GATEWAY_LIVE_GROK = "1";
      process.env.AGENT_CLI_GATEWAY_CLIENT_SMOKE_SERVER = "1";
      process.env.AGENT_CLI_GATEWAY_SMOKE_STATE_DIR = "/non-hermetic/smoke-state";
      process.env.AGENT_CLI_GATEWAY_INTERNAL_STATE_PATH = "/non-hermetic/internal-state.sqlite";
      await withHermeticTestEnvironment(async environment => {
        root = environment.root;
        const isolatedPaths = [
          environment.env.HOME,
          environment.env.XDG_CONFIG_HOME,
          environment.env.XDG_CACHE_HOME,
          environment.env.XDG_DATA_HOME,
          environment.env.TMPDIR,
          environment.env.npm_config_cache
        ];
        for (const path of isolatedPaths) {
          expect(path).toBeDefined();
          expect(relative(root, path!)).not.toMatch(/^\.\.(?:\/|$)/u);
          await expect(access(path!)).resolves.toBeUndefined();
        }
        expect(environment.env.PATH?.split(delimiter)[0]).toBe(environment.bin);
        expect(environment.env.AGENT_CLI_GATEWAY_CONFIG).toBeUndefined();
        expect(environment.env.AGENT_CLI_GATEWAY_MCP_SMOKE).toBeUndefined();
        expect(Object.keys(environment.env).filter(key => key.startsWith("AGENT_CLI_GATEWAY_")))
          .toEqual(["AGENT_CLI_GATEWAY_HERMETIC_TEST_ROOT"]);
        for (const provider of ["claude", "codex", "grok", "agy"]) {
          await expect(executableOnPath(provider, environment.env.PATH!)).resolves.toBeUndefined();
        }
        for (const command of ["node", "npm", "npx", "git"]) {
          await expect(executableOnPath(command, environment.env.PATH!)).resolves.toBeDefined();
        }
        for (const command of ["node", "npm", "git"]) {
          await expect(runPathCommand(command, environment.env)).resolves.toBe(0);
        }
      });
    } finally {
      for (const [key, value] of originalEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the ordinary npm parent lifecycle out of HOME for the actual default test command", { timeout: 30_000 }, async () => {
    const boundary = await mkdtemp(join(tmpdir(), "agent-cli-gateway-npm-parent-"));
    const home = join(boundary, "home");
    const temporary = join(boundary, "tmp");
    await Promise.all([mkdir(home), mkdir(temporary)]);
    const env = { ...process.env };
    for (const key of [
      "npm_config_cache",
      "npm_config_userconfig",
      "npm_config_update_notifier",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME"
    ]) delete env[key];
    Object.assign(env, {
      HOME: home,
      TMPDIR: temporary,
      TMP: temporary,
      TEMP: temporary
    });
    try {
      await expect(runCommand("npm", ["test", "--", "tests/hermetic-parent-smoke.test.ts"], env))
        .resolves.toBe(0);
      expect(await readdir(home)).toEqual([]);
      expect((await readdir(temporary)).some(entry => entry.startsWith("agent-cli-gateway-test-")))
        .toBe(false);
    } finally {
      await rm(boundary, { recursive: true, force: true });
    }
  });

  it("forwards interruption, awaits the child, and removes the hermetic root", { timeout: 30_000 }, async () => {
    const boundary = await mkdtemp(join(tmpdir(), "agent-cli-gateway-interrupt-"));
    const temporary = join(boundary, "tmp");
    await mkdir(temporary);
    const child = spawn(process.execPath, [
      join(process.cwd(), "scripts", "run-hermetic-tests.mjs"),
      "tests/hermetic-interrupt-smoke.test.ts"
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
        AGENT_CLI_GATEWAY_HERMETIC_INTERRUPT_PROBE: "1"
      },
      stdio: "ignore"
    });
    const completion = waitForChild(child);
    try {
      let roots: string[] = [];
      for (let attempt = 0; attempt < 200; attempt += 1) {
        roots = (await readdir(temporary)).filter(entry => entry.startsWith("agent-cli-gateway-test-"));
        if (roots.length > 0) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(roots).toHaveLength(1);
      expect(child.kill("SIGINT")).toBe(true);
      await expect(completion).resolves.toMatchObject({ code: 130, signal: null });
      expect((await readdir(temporary)).filter(entry => entry.startsWith("agent-cli-gateway-test-")))
        .toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await rm(boundary, { recursive: true, force: true });
    }
  });

  it("scrubs ambient smoke-server flags before test modules can create external state", { timeout: 30_000 }, async () => {
    const boundary = await mkdtemp(join(tmpdir(), "agent-cli-gateway-smoke-env-"));
    const externalState = join(boundary, "ambient-state");
    const env = {
      ...process.env,
      AGENT_CLI_GATEWAY_CLIENT_SMOKE_SERVER: "1",
      AGENT_CLI_GATEWAY_SMOKE_STATE_DIR: externalState,
      AGENT_CLI_GATEWAY_SMOKE_LEDGER: join(boundary, "ambient-ledger.jsonl"),
      AGENT_CLI_GATEWAY_SMOKE_CWD: process.cwd()
    };
    try {
      const nested = await runCommandCaptured(process.execPath, [
        join(process.cwd(), "scripts", "run-hermetic-tests.mjs"),
        "tests/hermetic-smoke-env.test.ts"
      ], env);
      expect(nested.code, `${nested.stdout}\n${nested.stderr}`).toBe(0);
      await expect(access(externalState)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(join(boundary, "ambient-ledger.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(boundary, { recursive: true, force: true });
    }
  });

  it("preserves UTF-8 characters split across delayed stdin chunks", async () => {
    const input = new PassThrough();
    const encoded = Buffer.from("处理输入\n", "utf8");
    setTimeout(() => {
      input.write(encoded.subarray(0, 1));
      input.end(encoded.subarray(1));
    }, 5);

    await expect(readStandardInput(input)).resolves.toBe("处理输入\n");
  });

  it("awaits discovery startup once before the CLI stdio transport connects", async () => {
    const events: string[] = [];
    const runtime = {
      startup: async () => {
        events.push("startup");
        return {};
      },
      server: {
        connect: async () => {
          events.push("connect");
        }
      }
    };

    await startMcpRuntime(normalizeGatewayConfig({}), {
      createRuntime: () => runtime as never,
      createTransport: () => ({}) as never
    });

    expect(events).toEqual(["startup", "connect"]);
  });

  it("awaits discovery startup once before the index stdio transport connects", async () => {
    const events: string[] = [];
    const runtime = {
      startup: async () => {
        events.push("startup");
        return {};
      },
      server: {
        connect: async () => {
          events.push("connect");
        }
      }
    };

    await indexMain({
      loadConfig: async () => ({
        path: "/tmp/config.json",
        loaded: false,
        valid: true,
        config: normalizeGatewayConfig({})
      }),
      createRuntime: () => runtime as never,
      createTransport: () => ({}) as never
    });

    expect(events).toEqual(["startup", "connect"]);
  });

  it("closes both CLI and index runtimes on connect failure without masking the connect error", async () => {
    const connectError = new Error("synthetic connect failure");
    for (const surface of ["cli", "index"] as const) {
      const events: string[] = [];
      const runtime = {
        startup: async () => { events.push("startup"); return {}; },
        server: {
          connect: async () => { events.push("connect"); throw connectError; }
        },
        close: async () => { events.push("close"); throw new Error("synthetic close failure"); }
      };

      const operation = surface === "cli"
        ? startMcpRuntime(normalizeGatewayConfig({}), {
          createRuntime: () => runtime as never,
          createTransport: () => ({}) as never
        })
        : indexMain({
          loadConfig: async () => ({
            path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
          }),
          createRuntime: () => runtime as never,
          createTransport: () => ({}) as never
        });

      await expect(operation).rejects.toBe(connectError);
      expect(events).toEqual(["startup", "connect", "close"]);
    }
  });

  it("releases the owned dispatcher and StateStore when CLI transport connection fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-connect-cleanup-"));
    const connectError = new Error("synthetic real-runtime connect failure");
    let runtime: GatewayServer | undefined;
    try {
      const config = normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state")
      });
      await expect(startMcpRuntime(config, {
        createRuntime: options => {
          runtime = createGatewayServer({
            ...options,
            discoveryRunner: async command => ({
              command,
              exitCode: 0,
              signal: null,
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
              durationMs: 1,
              timedOut: false
            })
          });
          vi.spyOn(runtime.server, "connect").mockRejectedValue(connectError);
          return runtime;
        },
        createTransport: () => ({}) as never
      })).rejects.toBe(connectError);

      expect(runtime?.stateStore).toBeUndefined();
      expect(runtime?.jobRepository).toBeUndefined();
      expect(runtime?.jobDispatcher).toBeUndefined();
      await expect(runtime?.startup()).rejects.toThrow("closed");
    } finally {
      await runtime?.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prints doctor json without extra prose", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await main(["doctor", "--json"], {
      stdout: text => stdout.push(text),
      stderr: text => stderr.push(text),
      env: { AGENT_CLI_GATEWAY_CONFIG: "/tmp/missing-agent-cli-gateway.json" } as NodeJS.ProcessEnv
    });

    expect([0, 1, 2]).toContain(code);
    expect(stderr).toEqual([]);
    expect(() => JSON.parse(stdout.join(""))).not.toThrow();
  });

  it("accepts configured models while doctor reports the provider default", { timeout: 30_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-doctor-model-"));
    const binary = join(directory, "grok-fixture");
    const configPath = join(directory, "config.json");
    const previousCacheHome = process.env.XDG_CACHE_HOME;
    try {
      process.env.XDG_CACHE_HOME = join(directory, "cache");
      await writeFile(binary, [
        "#!/bin/sh",
        "case \"$1\" in",
        "  --version) printf '%s\\n' 'grok 1.0.0' ;;",
        "  inspect) printf '%s\\n' '{\"authenticated\":true}' ;;",
        "  models) printf '%s\\n' 'grok-real (default)' ;;",
        "  --help) printf '%s\\n' 'grok fixture help' ;;",
        "  *) exit 2 ;;",
        "esac",
        ""
      ].join("\n"), { mode: 0o755 });

      const writeConfig = async (model?: string): Promise<void> => writeFile(configPath, JSON.stringify({
        version: 2,
        stateBaseDir: join(directory, "state"),
        providers: {
          claude: { enabled: false },
          codex: { enabled: false },
          grok: { enabled: true, binary, ...(model ? { model } : {}) },
          agy: { enabled: false }
        },
        timeouts: { healthMs: 1_000 }
      }), "utf8");

      await writeConfig("grok-missing");
      const configuredOutput: string[] = [];
      const configuredCode = await main(["doctor", "--json", "--config", configPath], {
        stdout: text => configuredOutput.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      });
      const configured = JSON.parse(configuredOutput.join(""));
      expect(configuredCode).toBe(0);
      expect(configured).toMatchObject({
        ok: true,
        config: { valid: true },
        catalogs: { source: "live", ready: true },
        providers: expect.arrayContaining([expect.objectContaining({
          provider: "grok",
          requestedModel: "unknown",
          requestEligibility: "eligible",
          summary: "ready"
        })])
      });

      await writeConfig();
      const defaultOutput: string[] = [];
      const defaultCode = await main(["doctor", "--json", "--config", configPath], {
        stdout: text => defaultOutput.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      });
      const providerDefault = JSON.parse(defaultOutput.join(""));
      expect(defaultCode).toBe(0);
      expect(providerDefault.catalogs).toMatchObject({ source: "live", ready: true });
      expect(providerDefault.providers).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: "grok",
          requestedModel: "unknown",
          requestEligibility: "eligible",
          summary: "ready"
        })
      ]));
    } finally {
      if (previousCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previousCacheHome;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("runs one prompt from stdin through the canonical one-shot dependency", async () => {
    const stdout: string[] = [];
    const requests: unknown[] = [];
    const code = await main([
      "run", "--provider", "codex", "--model", "gpt-test", "--effort", "high",
      "--timeout-ms", "900000", "--cwd", process.cwd()
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "digest this input\n"
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot: async request => {
        requests.push(request);
        return {
          contractVersion: "1.0", requestId: "request-1", operation: "agent_run",
          provider: "codex", ok: true, warnings: [], job: { jobId: "job-1", state: "succeeded" },
          value: { text: "processed" }
        };
      }
    });

    expect(code).toBe(0);
    expect(requests).toEqual([expect.objectContaining({
      prompt: "digest this input", provider: "codex", model: "gpt-test", effort: "high",
      timeoutMs: 900_000, cwd: process.cwd()
    })]);
    expect(JSON.parse(stdout.join(""))).toMatchObject({ ok: true, value: { text: "processed" } });
  });

  it.each(["0", "2147483648"]) ("rejects an invalid per-job timeout (%s) before invocation", async value => {
    const stdout: string[] = [];
    const runOneShot = vi.fn();
    const code = await main(["run", "--provider", "codex", "--timeout-ms", value], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "fixture"
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot
    });

    expect(code).toBe(2);
    expect(runOneShot).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      ok: false,
      code: "unsupported_field",
      message: expect.stringContaining("--timeout-ms must be a positive safe integer")
    });
  });

  it("passes an exact Grok X-search operation and bounded limit to one-shot execution", async () => {
    const stdout: string[] = [];
    const requests: unknown[] = [];
    const code = await main([
      "run",
      "--provider", "grok",
      "--operation", "grok.x_search",
      "--limit", "5",
      "--timeout-ms", "900000",
      "--cwd", process.cwd()
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "from:xai Grok"
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot: async request => {
        requests.push(request);
        return {
          contractVersion: "1.0", requestId: "request-x-1", operation: "grok_x_search",
          provider: "grok", ok: true, warnings: [], job: { jobId: "job-x-1", state: "succeeded" },
          value: {
            structured: {
              query: "from:xai Grok",
              canSearchX: true,
              results: [{ text: "Grok update", url: "https://x.com/xai/status/1" }]
            }
          }
        };
      }
    });

    expect(code).toBe(0);
    expect(requests).toEqual([expect.objectContaining({
      prompt: "from:xai Grok",
      provider: "grok",
      operation: "grok.x_search",
      limit: 5,
      timeoutMs: 900_000,
      cwd: process.cwd()
    })]);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      ok: true,
      operation: "grok_x_search",
      value: { structured: { canSearchX: true } }
    });
  });

  it("maps Codex and Grok media operations to explicit one-shot requests", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-media-"));
    const sourceImage = join(directory, "source.png");
    await writeFile(sourceImage, "fixture image");
    try {
      const canonicalDirectory = await realpath(directory);
      const canonicalSourceImage = await realpath(sourceImage);
      const cases = [
        {
          argv: [
            "run", "--provider", "codex", "--operation", "codex.generate_image",
            "--aspect-ratio", "1:1", "--cwd", directory
          ],
          expected: {
            provider: "codex",
            operation: "codex.generate_image",
            aspectRatio: "1:1",
            cwd: canonicalDirectory
          },
          publicOperation: "codex_generate_image"
        },
        {
          argv: [
            "run", "--provider", "grok", "--operation", "grok.generate_image",
            "--aspect-ratio", "16:9", "--cwd", directory
          ],
          expected: {
            provider: "grok",
            operation: "grok.generate_image",
            aspectRatio: "16:9",
            cwd: canonicalDirectory
          },
          publicOperation: "grok_generate_image"
        },
        {
          argv: [
            "run", "--provider", "grok", "--operation", "grok.edit_image",
            "--image", sourceImage, "--cwd", directory
          ],
          expected: {
            provider: "grok",
            operation: "grok.edit_image",
            image: canonicalSourceImage,
            cwd: canonicalDirectory
          },
          publicOperation: "grok_edit_image"
        },
        {
          argv: [
            "run", "--provider", "grok", "--operation", "grok.generate_video",
            "--image", sourceImage, "--duration", "6", "--cwd", directory
          ],
          expected: {
            provider: "grok",
            operation: "grok.generate_video",
            image: canonicalSourceImage,
            duration: 6,
            cwd: canonicalDirectory
          },
          publicOperation: "grok_generate_video"
        }
      ] as const;

      for (const testCase of cases) {
        const stdout: string[] = [];
        const requests: unknown[] = [];
        const code = await main([...testCase.argv], {
          stdout: text => stdout.push(text),
          stderr: () => undefined,
          env: {} as NodeJS.ProcessEnv,
          stdin: async () => "minimal media canary"
        }, {
          loadConfig: async () => ({
            path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
          }),
          startMcp: async () => undefined,
          runOneShot: async request => {
            requests.push(request);
            return {
              contractVersion: "1.0",
              requestId: `request-${testCase.publicOperation}`,
              operation: testCase.publicOperation,
              provider: testCase.expected.provider,
              ok: true,
              warnings: [],
              value: { structured: { path: join(directory, "result"), kind: "media" } }
            };
          }
        });

        expect(code).toBe(0);
        expect(requests).toEqual([expect.objectContaining({
          prompt: "minimal media canary",
          ...testCase.expected
        })]);
        expect(JSON.parse(stdout.join(""))).toMatchObject({
          ok: true,
          operation: testCase.publicOperation
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prints a typed canonical ZDR video prerequisite without provider or prompt leakage", async () => {
    const stdout: string[] = [];
    const code = await main([
      "run",
      "--provider", "grok",
      "--operation", "grok.generate_video",
      "--duration", "6",
      "--cwd", process.cwd()
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "PRIVATE_USER_PROMPT"
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot: async () => ({
        contractVersion: "1.0",
        requestId: "request-video-zdr",
        operation: "grok_generate_video",
        provider: "grok",
        ok: false,
        code: "provider_failure",
        phase: "execution",
        message: "Grok video generation requires output.upload_url for the current Zero Data Retention team.",
        retryable: false,
        warnings: [],
        details: {
          jobId: "job-video-zdr",
          state: "failed",
          reason: "zdr_upload_url_required",
          alternatives: []
        },
        artifact: null
      })
    });

    expect(code).toBe(1);
    const payload = JSON.parse(stdout.join(""));
    expect(payload).toMatchObject({
      ok: false,
      code: "provider_failure",
      message: expect.stringContaining("output.upload_url"),
      details: {
        state: "failed",
        reason: "zdr_upload_url_required"
      }
    });
    expect(JSON.stringify(payload)).not.toContain("PRIVATE_USER_PROMPT");
    expect(JSON.stringify(payload)).not.toContain("PRIVATE_PROVIDER_STDOUT");
  });

  it("maps every public one-shot operation to its request tool and typed arguments", () => {
    const config = normalizeGatewayConfig({});
    const base = {
      config,
      prompt: "fixture prompt",
      provider: "grok" as const,
      cwd: "/canonical/workspace"
    };
    const idempotencyKey = "cli:test:fixed";

    expect(oneShotRequestInvocation({
      ...base,
      operation: "grok.x_search",
      limit: 5
    }, idempotencyKey)).toEqual({
      toolName: "grok_x_search",
      arguments: { query: "fixture prompt", limit: 5, idempotencyKey }
    });
    expect(oneShotRequestInvocation({
      ...base,
      provider: "codex",
      operation: "codex.generate_image",
      aspectRatio: "1:1"
    }, idempotencyKey)).toEqual({
      toolName: "codex_generate_image",
      arguments: {
        prompt: "fixture prompt",
        aspectRatio: "1:1",
        workingDir: "/canonical/workspace",
        idempotencyKey
      }
    });
    expect(oneShotRequestInvocation({
      ...base,
      operation: "grok.generate_image",
      aspectRatio: "16:9"
    }, idempotencyKey)).toEqual({
      toolName: "grok_generate_image",
      arguments: { prompt: "fixture prompt", aspectRatio: "16:9", idempotencyKey }
    });
    expect(oneShotRequestInvocation({
      ...base,
      operation: "grok.edit_image",
      image: "/canonical/workspace/source.png"
    }, idempotencyKey)).toEqual({
      toolName: "grok_edit_image",
      arguments: {
        prompt: "fixture prompt",
        image: "/canonical/workspace/source.png",
        idempotencyKey
      }
    });
    expect(oneShotRequestInvocation({
      ...base,
      operation: "grok.generate_video",
      image: "/canonical/workspace/source.png",
      duration: 10
    }, idempotencyKey)).toEqual({
      toolName: "grok_generate_video",
      arguments: {
        prompt: "fixture prompt",
        image: "/canonical/workspace/source.png",
        duration: 10,
        idempotencyKey
      }
    });
  });

  it("rejects media-only option mismatches with the media operation in canonical output", async () => {
    const stdout: string[] = [];
    const code = await main([
      "run",
      "--provider", "codex",
      "--operation", "codex.generate_image",
      "--model", "gpt-test"
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "image"
    });

    expect(code).toBe(2);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      operation: "codex_generate_image",
      provider: "codex",
      ok: false,
      code: "unsupported_field",
      message: expect.stringContaining("do not accept --model")
    });
  });

  it("returns canonical json and a nonzero exit for invalid run input", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await main(["run", "--provider", "codex"], {
      stdout: text => stdout.push(text),
      stderr: text => stderr.push(text),
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "  "
    });

    expect(code).toBe(2);
    expect(stderr).toEqual([]);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      contractVersion: "1.0", operation: "agent_run", provider: "codex", ok: false,
      code: "unsupported_field"
    });
  });

  it("reports a residual stdin transport failure as retryable", async () => {
    const stdout: string[] = [];
    const runOneShot = vi.fn();
    const code = await main(["run", "--provider", "codex"], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => {
        throw Object.assign(new Error("resource temporarily unavailable"), { code: "EAGAIN" });
      }
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot
    });

    expect(code).toBe(2);
    expect(runOneShot).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      operation: "agent_run",
      provider: "codex",
      ok: false,
      code: "provider_failure",
      retryable: true,
      message: expect.stringContaining("stdin transport failed")
    });
  });

  it("scopes one-shot discovery to the explicitly selected provider", () => {
    const config = normalizeGatewayConfig({
      version: 2,
      providers: {
        codex: { enabled: true },
        claude: { enabled: true },
        grok: { enabled: true },
        agy: { enabled: true }
      }
    });

    const scoped = providerScopedConfig(config, "codex", "gpt-5.6-sol", "high", undefined, 900_000);

    expect(scoped.providers.codex).toMatchObject({
      enabled: true, model: "gpt-5.6-sol", effort: "high"
    });
    expect(scoped.providers.claude.enabled).toBe(false);
    expect(scoped.providers.grok.enabled).toBe(false);
    expect(scoped.providers.agy.enabled).toBe(false);
    expect(scoped.timeouts.requestMs).toBe(900_000);
    expect(config.providers.claude.enabled).toBe(true);
    expect(config.timeouts.requestMs).toBe(600_000);
  });

  it("adds the exact Grok X opt-in only to the scoped one-shot config", () => {
    const config = normalizeGatewayConfig({
      version: 2,
      tools: { experimental: [], disabled: [] }
    });

    const scoped = providerScopedConfig(config, "grok", "cli-model", "low", "grok.x_search");

    expect(scoped.tools.experimental).toContain("grok.x_search");
    expect(scoped.providers.grok.model).toBeUndefined();
    expect(scoped.providers.grok.effort).toBeUndefined();
    expect(config.tools.experimental).not.toContain("grok.x_search");
  });

  it("rejects explicit model controls on provider-default Grok X search", async () => {
    const stdout: string[] = [];
    const code = await main([
      "run", "--provider", "grok", "--operation", "grok.x_search", "--model", "grok-test"
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "from:OpenAI"
    });

    expect(code).toBe(2);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      operation: "grok_x_search",
      provider: "grok",
      ok: false,
      code: "unsupported_field",
      message: expect.stringContaining("provider default")
    });
  });

  it("does not turn stable media operations into config opt-ins", () => {
    const config = normalizeGatewayConfig({ tools: { experimental: [], disabled: [] } });

    const scoped = providerScopedConfig(config, "grok", undefined, undefined, "grok.generate_video");

    expect(scoped.tools.experimental).toEqual([]);
  });

  it("unwraps canonical compact tool text when structuredContent is absent", () => {
    expect(canonicalPayloadFromToolResult({
      content: [{
        type: "text",
        text: JSON.stringify({
          contractVersion: "1.0",
          operation: "grok_x_search",
          provider: "grok",
          ok: false,
          code: "capability_unavailable"
        })
      }]
    })).toMatchObject({
      operation: "grok_x_search",
      provider: "grok",
      ok: false,
      code: "capability_unavailable"
    });
  });

  it("returns canonical json when a run option is missing its value", async () => {
    const stdout: string[] = [];
    const code = await main(["run", "--provider"], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "prompt"
    });

    expect(code).toBe(2);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      contractVersion: "1.0", operation: "agent_run", ok: false
    });
  });

  it("loads durable orphan recovery through the default doctor CLI path", { timeout: 30_000 }, async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-doctor-jobs-"));
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = repository.create({
        operationSpec: {
          version: 1, operationId: "codex.request", provider: "codex", driverId: "codex.exec_review",
          routeDecisionId: "decision-doctor-cli", contextManifestId: "context-doctor-cli",
          policyRevision: "policy-doctor-cli", payloadId: "payload-doctor-cli", argumentDigest: "sha256:doctor-cli"
        },
        requestHash: "sha256:doctor-cli",
        sensitivity: "internal",
        payload: { prompt: "x" },
        locks: [{ type: "provider", key: "codex" }]
      });
      const claim = repository.claimQueued(job.jobId, "dispatcher-doctor");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-doctor");
      repository.acquireLocks(job.jobId, claim.fence, "worker-doctor", [{ type: "provider", key: "codex" }]);
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-doctor");
      fixture.setNow("2026-07-11T00:00:00.101Z");
      repository.reconcile(job.jobId);

      const configPath = join(directory, "config.json");
      await writeFile(configPath, JSON.stringify({
        version: 1,
        stateBaseDir: fixture.directory
      }), "utf8");
      const jsonOutput: string[] = [];
      await main(["doctor", "--json", "--config", configPath], {
        stdout: text => jsonOutput.push(text), stderr: () => undefined, env: {} as NodeJS.ProcessEnv
      });
      expect(JSON.parse(jsonOutput.join(""))).toMatchObject({
        jobRecovery: {
          operatorActionRequired: true,
          orphaned: [expect.objectContaining({
            jobId: job.jobId,
            quarantinedLocks: [expect.objectContaining({ type: "provider", key: "codex", quarantined: true })],
            guidance: expect.stringContaining("Inspect")
          })]
        }
      });

      const humanOutput: string[] = [];
      await main(["doctor", "--config", configPath], {
        stdout: text => humanOutput.push(text), stderr: () => undefined, env: {} as NodeJS.ProcessEnv
      });
      expect(humanOutput.join("\n")).toContain(job.jobId);
      expect(humanOutput.join("\n")).toContain("Inspect");
    } finally {
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("creates config through init without overwriting by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const path = join(dir, "config.json");
      const stdout: string[] = [];
      const first = await main(["init", "--config", path], {
        stdout: text => stdout.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      });
      const second = await main(["init", "--config", path], {
        stdout: text => stdout.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      });

      expect(first).toBe(0);
      expect(second).toBe(0);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 2 });
      expect(stdout.join("")).toContain("already exists");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns structured json for malformed config with no stderr prose", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const path = join(dir, "config.json");
      await writeFile(path, "{", "utf8");
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await main(["doctor", "--json", "--config", path], {
        stdout: text => stdout.push(text),
        stderr: text => stderr.push(text),
        env: {} as NodeJS.ProcessEnv
      });

      expect(code).toBe(2);
      expect(stderr).toEqual([]);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        status: "runtime_error",
        config: {
          path,
          valid: false
        }
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns structured json for missing explicit config with no stderr prose", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const path = join(dir, "missing.json");
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await main(["doctor", "--json", "--config", path], {
        stdout: text => stdout.push(text),
        stderr: text => stderr.push(text),
        env: {} as NodeJS.ProcessEnv
      });

      expect(code).toBe(2);
      expect(stderr).toEqual([]);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        status: "runtime_error",
        config: {
          path,
          valid: false
        }
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing option values when the next token is another flag", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const path = join(dir, "config.json");
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await main(["init", "--config", "--force"], {
        stdout: text => stdout.push(text),
        stderr: text => stderr.push(text),
        env: {} as NodeJS.ProcessEnv
      });

      expect(code).toBe(2);
      expect(stdout).toEqual([]);
      expect(stderr.join("")).toContain("Missing value for --config");
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not write to stdout before or during zero-arg MCP startup", async () => {
    const events: string[] = [];
    const stdout: string[] = [];
    const deps: CliDependencies = {
      loadConfig: async () => ({
        path: "/tmp/config.json",
        loaded: false,
        valid: true,
        config: normalizeGatewayConfig({})
      }),
      startMcp: async ({ io }) => {
        events.push(`stdout:${stdout.length}`);
      }
    };
    const code = await main(
      [],
      {
        stdout: text => stdout.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      },
      deps
    );

    expect(code).toBe(0);
    expect(stdout).toEqual([]);
    expect(events).toEqual(["stdout:0"]);
  });

  it("does not treat a bare --config as an MCP startup option", async () => {
    const stderr: string[] = [];
    const loadConfig = vi.fn();
    const code = await main(["--config", "/tmp/gateway.json"], {
      stdout: () => undefined,
      stderr: text => stderr.push(text),
      env: {} as NodeJS.ProcessEnv
    }, {
      loadConfig
    });

    expect(code).toBe(2);
    expect(stderr.join("")).toContain("Unknown command: --config");
    expect(loadConfig).not.toHaveBeenCalled();
  });

  it("treats a symlinked argv path as the CLI entrypoint", async () => {
    const cliModule = (await import("../src/cli.js")) as {
      isCliEntrypoint?: (moduleUrl: string, argvPath?: string) => boolean;
    };

    expect(cliModule.isCliEntrypoint).toEqual(expect.any(Function));

    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const realCliPath = join(dir, "node_modules", "agent-cli-gateway", "dist", "cli.js");
      const binPath = join(dir, "node_modules", ".bin", "agent-cli-gateway");
      await mkdir(join(dir, "node_modules", "agent-cli-gateway", "dist"), { recursive: true });
      await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
      await writeFile(realCliPath, "#!/usr/bin/env node\n", "utf8");
      await symlink("../agent-cli-gateway/dist/cli.js", binPath);

      expect(cliModule.isCliEntrypoint?.(pathToFileURL(realCliPath).href, binPath)).toBe(true);
      expect(cliModule.isCliEntrypoint?.(pathToFileURL(realCliPath).href, undefined)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
