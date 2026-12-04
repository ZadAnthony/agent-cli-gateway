import { createHash } from "node:crypto";
import { symlinkSync, unlinkSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { buildChildEnv } from "../src/process/env.js";
import * as processRunner from "../src/process/runner.js";
import { runProcess, runSimpleProcess, type RunProcessOptions } from "../src/process/runner.js";
import type { PreparedCommand } from "../src/types.js";

function nodeCommand(argv: string[], cwd: string, overrides: Partial<PreparedCommand> = {}) {
  return {
    executable: process.execPath,
    argv,
    cwd,
    timeoutMs: 2_000,
    expectedOutputFormat: "text" as const,
    ...overrides
  };
}

type SpawnBoundaryOptions = Pick<
  RunProcessOptions,
  "authorizeSpawn" | "expectedExecutableIdentity" | "verifyExecutableIdentity" | "onSpawn"
>;
type SpawnBoundaryRunner = (command: PreparedCommand, options: SpawnBoundaryOptions) => Promise<unknown>;

const spawnBoundaryRunners: ReadonlyArray<readonly [string, SpawnBoundaryRunner]> = [
  ["owned", (command, options) => runProcess(command, options)],
  ["compatibility", (command, options) => runSimpleProcess(command, options)]
];

async function currentNodeIdentity() {
  const canonicalPath = await realpath(process.execPath);
  const metadata = await stat(canonicalPath);
  const contents = await readFile(canonicalPath);
  return {
    realpath: canonicalPath,
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
    sha256: createHash("sha256").update(contents).digest("hex")
  };
}

async function waitForFile(path: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, "utf8");
    } catch {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  throw new Error(`observable ready barrier timed out: ${path}`);
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killProcessGroup(pid: number): void {
  if (pid <= 0) return;
  try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch { /* already closed */ }
}

function processGroupAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch { return false; }
}

function leaderWithDetachedLoopingDescendant(ready: string, childReady: string): string {
  const descendant = [
    "const fs=require('fs');",
    "process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});",
    `fs.writeFileSync(${JSON.stringify(childReady)},'ready');`,
    "setInterval(()=>{},1000);"
  ].join("");
  return [
    "const fs=require('fs'),{spawn}=require('child_process');",
    `const child=spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});`,
    "child.unref();",
    `fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({childPid:child.pid}));`
  ].join("");
}

async function within<T>(promise: Promise<T>, timeoutMs = 500): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("process settlement timeout")), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("buildChildEnv", () => {
  it("uses a small inherited environment plus explicit overrides", () => {
    const env = buildChildEnv({ AGENT_CLI_GATEWAY_TEST: "1" });

    expect(env.AGENT_CLI_GATEWAY_TEST).toBe("1");
    expect(env.PATH).toBeDefined();
    expect(env.SHELL).toBeUndefined();
  });

  it("passes curated provider auth keys when present on the host", () => {
    const previous = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-not-a-real-key";
    try {
      const env = buildChildEnv();
      expect(env.GEMINI_API_KEY).toBe("test-not-a-real-key");
      // Arbitrary host secrets still stay out of the child env.
      expect(env.GEMINI_CLI_IDE_AUTH_TOKEN).toBeUndefined();
      expect(env.FPATH).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = previous;
    }
  });
});

describe("runSimpleProcess", () => {
  it("settles on leader close even when a non-group child remains alive", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-simple-runner-"));
    const ready = join(directory, "ready.json");
    const childReady = join(directory, "child-ready");
    let childPid = 0;
    try {
      const result = await runSimpleProcess(nodeCommand([
        "-e", leaderWithDetachedLoopingDescendant(ready, childReady)
      ], directory));
      childPid = (JSON.parse(await waitForFile(ready)) as { childPid: number }).childPid;
      expect(result.exitCode).toBe(0);
      expect(result.termination.closeConfirmed).toBe(false);
      expect(result.timedOut).toBe(false);
      // The looping grandchild is not owned by the simple runner.
      expect(processAlive(childPid)).toBe(true);
    } finally {
      if (childPid > 0 && processAlive(childPid)) {
        try { process.kill(childPid, "SIGKILL"); } catch { /* already closed */ }
      }
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("captures stdout from a successful leader", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-simple-stdout-"));
    try {
      const result = await runSimpleProcess(nodeCommand([
        "-e", "process.stdout.write('ok\\n');"
      ], directory));
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: "ok\n",
        timedOut: false,
        termination: { closeConfirmed: false }
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("runProcess", () => {
  it.skipIf(process.platform === "win32")(
    "rejects an ordinary leader close while its owned process group remains alive",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-normal-group-open-"));
      const ready = join(directory, "ready.json");
      const childReady = join(directory, "child-ready");
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      let leaderPid = 0;
      let childPid = 0;
      process.on("unhandledRejection", onUnhandled);
      try {
        const observed = runProcess(nodeCommand([
          "-e", leaderWithDetachedLoopingDescendant(ready, childReady)
        ], directory), {
          groupCloseTimeoutMs: 50,
          onSpawn: identity => { leaderPid = identity.pid; }
        }).then(result => ({ result }), error => ({ error }));
        childPid = (JSON.parse(await waitForFile(ready)) as { childPid: number }).childPid;
        await waitForFile(childReady);

        const outcome = await within(observed);
        expect(outcome).toMatchObject({
          error: expect.objectContaining({
            name: "ProcessGroupUnclosedError",
            pid: leaderPid,
            pgid: leaderPid
          })
        });
        expect("result" in outcome).toBe(false);
        await new Promise(resolve => setImmediate(resolve));
        expect(unhandled).toEqual([]);
        expect(processAlive(childPid)).toBe(true);
        expect(processGroupAlive(leaderPid)).toBe(true);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        killProcessGroup(leaderPid);
        if (childPid > 0 && processAlive(childPid)) {
          try { process.kill(childPid, "SIGKILL"); } catch { /* already closed */ }
        }
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "lets cancellation own settlement when abort races normal group-close confirmation",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-normal-close-abort-"));
      const ready = join(directory, "ready.json");
      const childReady = join(directory, "child-ready");
      const controller = new AbortController();
      let leaderPid = 0;
      let childPid = 0;
      try {
        const running = runProcess(nodeCommand([
          "-e", leaderWithDetachedLoopingDescendant(ready, childReady)
        ], directory), {
          signal: controller.signal,
          groupCloseTimeoutMs: 500,
          terminationGraceMs: 25,
          onSpawn: identity => { leaderPid = identity.pid; }
        });
        childPid = (JSON.parse(await waitForFile(ready)) as { childPid: number }).childPid;
        await waitForFile(childReady);
        controller.abort();

        const result = await within(running, 1_000);
        expect(result.termination).toMatchObject({ killSent: true, closeConfirmed: true });
        expect(processAlive(childPid)).toBe(false);
      } finally {
        killProcessGroup(leaderPid);
        if (childPid > 0 && processAlive(childPid)) {
          try { process.kill(childPid, "SIGKILL"); } catch { /* already closed */ }
        }
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it("does not spawn when cancellation was already requested", async () => {
    const controller = new AbortController();
    controller.abort();
    const onSpawn = vi.fn();
    await expect(runProcess({
      executable: process.execPath,
      argv: ["-e", "setInterval(()=>{},1000)"],
      cwd: process.cwd(),
      timeoutMs: 100,
      expectedOutputFormat: "text"
    }, { signal: controller.signal, onSpawn })).rejects.toMatchObject({ name: "AbortError" });
    expect(onSpawn).not.toHaveBeenCalled();
  });

  it("bounds a stuck native interrupt before TERM", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-native-bound-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    try {
      const running = runProcess({
        executable: process.execPath,
        argv: ["-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)`],
        cwd: directory,
        timeoutMs: 10_000,
        expectedOutputFormat: "text"
      }, {
        signal: controller.signal,
        nativeInterrupt: async () => await new Promise(() => undefined),
        nativeInterruptTimeoutMs: 50,
        terminationGraceMs: 100
      });
      await waitForFile(ready);
      controller.abort();
      const result = await running;
      expect(result.durationMs).toBeLessThan(1_000);
      expect(result.termination).toMatchObject({ nativeInterruptAttempted: true, termSent: true, closeConfirmed: true });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects immediately without signalling when native-interrupt authority is denied", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-native-denied-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    const stages: string[] = [];
    const signals: string[] = [];
    let pid = 0;
    try {
      const running = runProcess({
        executable: process.execPath,
        argv: ["-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`],
        cwd: directory,
        timeoutMs: 10_000,
        expectedOutputFormat: "text"
      }, {
        signal: controller.signal,
        authorizeControlStage: async stage => { stages.push(stage); return false; },
        nativeInterrupt: async () => { throw new Error("must not run"); },
        onProcessGroupSignal: signal => signals.push(signal),
        onSpawn: identity => { pid = identity.pid; }
      });
      await waitForFile(ready);
      controller.abort();

      await expect(within(running)).rejects.toMatchObject({
        name: "ProcessAuthorityRevokedError",
        stage: "native_interrupt"
      });
      expect(stages).toEqual(["native_interrupt"]);
      expect(signals).toEqual([]);
      expect(processAlive(pid)).toBe(true);
    } finally {
      killProcessGroup(pid);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects immediately without signalling when baseline SIGINT authority throws", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-sigint-denied-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    const signals: string[] = [];
    let pid = 0;
    try {
      const running = runProcess(nodeCommand([
        "-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`
      ], directory, { timeoutMs: 10_000 }), {
        signal: controller.signal,
        authorizeControlStage: async () => { throw new Error("ownership lookup failed"); },
        onProcessGroupSignal: signal => signals.push(signal),
        onSpawn: identity => { pid = identity.pid; }
      });
      await waitForFile(ready);
      controller.abort();

      await expect(within(running)).rejects.toMatchObject({
        name: "ProcessAuthorityRevokedError",
        stage: "sigint"
      });
      expect(signals).toEqual([]);
      expect(processAlive(pid)).toBe(true);
    } finally {
      killProcessGroup(pid);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects immediately when ownership expires during native interrupt before TERM", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-native-authority-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    const signals: string[] = [];
    let owned = true;
    let pid = 0;
    try {
      const running = runProcess({
        executable: process.execPath,
        argv: ["-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`],
        cwd: directory,
        timeoutMs: 10_000,
        expectedOutputFormat: "text"
      }, {
        signal: controller.signal,
        authorizeControlStage: async () => {
          if (!owned) throw new Error("ownership lookup failed");
          return true;
        },
        nativeInterrupt: async () => { owned = false; },
        onProcessGroupSignal: signal => signals.push(signal),
        onSpawn: identity => { pid = identity.pid; },
        terminationGraceMs: 25
      });
      await waitForFile(ready);
      controller.abort();
      await expect(within(running)).rejects.toMatchObject({
        name: "ProcessAuthorityRevokedError",
        stage: "sigterm"
      });

      expect(signals).toEqual([]);
      expect(processAlive(pid)).toBe(true);
    } finally {
      killProcessGroup(pid);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reauthorizes delayed KILL and rejects after ownership expires during TERM grace", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-kill-authority-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    const signals: string[] = [];
    let owned = true;
    let pid = 0;
    try {
      const running = runProcess({
        executable: process.execPath,
        argv: ["-e", `process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`],
        cwd: directory,
        timeoutMs: 10_000,
        expectedOutputFormat: "text"
      }, {
        signal: controller.signal,
        authorizeControlStage: async () => owned,
        nativeInterrupt: async () => undefined,
        onProcessGroupSignal: signal => {
          signals.push(signal);
          if (signal === "SIGTERM") owned = false;
        },
        onSpawn: identity => { pid = identity.pid; },
        terminationGraceMs: 25
      });
      await waitForFile(ready);
      controller.abort();
      await expect(within(running)).rejects.toMatchObject({
        name: "ProcessAuthorityRevokedError",
        stage: "sigkill"
      });

      expect(signals.filter(signal => signal === "SIGTERM")).toHaveLength(1);
      expect(signals.filter(signal => signal === "SIGKILL")).toHaveLength(0);
      expect(processAlive(pid)).toBe(true);
    } finally {
      killProcessGroup(pid);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("settles without unhandled rejection when the SIGTERM hook throws", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-term-hook-error-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    let pid = 0;
    process.on("unhandledRejection", onUnhandled);
    try {
      const running = runProcess(nodeCommand([
        "-e",
        `process.on('SIGINT',()=>{});require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`
      ], directory, { timeoutMs: 10_000 }), {
        signal: controller.signal,
        authorizeControlStage: async () => true,
        onProcessGroupSignal: signal => {
          if (signal === "SIGTERM") throw new Error("synthetic SIGTERM hook failure");
        },
        onSpawn: identity => { pid = identity.pid; }
      });
      await waitForFile(ready);
      controller.abort();

      await expect(within(running)).rejects.toThrow("synthetic SIGTERM hook failure");
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(processAlive(pid)).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      killProcessGroup(pid);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("settles without unhandled rejection when the delayed SIGKILL hook throws", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-kill-hook-error-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    let pid = 0;
    process.on("unhandledRejection", onUnhandled);
    try {
      const running = runProcess(nodeCommand([
        "-e",
        `process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`
      ], directory, { timeoutMs: 10_000 }), {
        signal: controller.signal,
        authorizeControlStage: async () => true,
        terminationGraceMs: 25,
        onProcessGroupSignal: signal => {
          if (signal === "SIGKILL") throw new Error("synthetic SIGKILL hook failure");
        },
        onSpawn: identity => { pid = identity.pid; }
      });
      await waitForFile(ready);
      controller.abort();

      await expect(within(running)).rejects.toThrow("synthetic SIGKILL hook failure");
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(processAlive(pid)).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      killProcessGroup(pid);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("captures real platform process-start identities or explicit unavailable evidence", () => {
    const captureProcessStartIdentity = (processRunner as unknown as {
      captureProcessStartIdentity: (
        pid: number,
        platform: NodeJS.Platform,
        dependencies: { readFileSync: () => string; execFileSync: () => string }
      ) => string;
    }).captureProcessStartIdentity;
    const linuxFields = ["S", ...Array.from({ length: 18 }, (_, index) => String(index + 1)), "987654"];
    expect(captureProcessStartIdentity(42, "linux", {
      readFileSync: () => `42 (node worker) ${linuxFields.join(" ")}`,
      execFileSync: () => ""
    })).toBe("linux:start_ticks:987654");
    expect(captureProcessStartIdentity(42, "darwin", {
      readFileSync: () => "",
      execFileSync: () => "Sun Jul 12 07:30:00 2026"
    })).toBe("darwin:ps_lstart:Sun Jul 12 07:30:00 2026");
    expect(captureProcessStartIdentity(42, "linux", {
      readFileSync: () => { throw new Error("proc unavailable"); },
      execFileSync: () => ""
    })).toMatch(/^unavailable:linux:/u);
  });
  it("passes arguments as argv without shell interpretation", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-"));
    try {
      const result = await runProcess(
        nodeCommand(
          ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "a; echo bad"],
          cwd
        )
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(["a; echo bad"]);
      expect(result.stderr).toBe("");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("rejects a missing cwd before spawning", async () => {
    await expect(
      runProcess(nodeCommand(["-e", "process.stdout.write('never')"], "/path/that/does/not/exist"))
    ).rejects.toThrow("cwd does not exist");
  });

  it("times out and terminates long-running processes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-"));
    try {
      const result = await runProcess(
        nodeCommand(["-e", "setTimeout(() => {}, 10_000)"], cwd, { timeoutMs: 50 })
      );

      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBeNull();
      expect(result.signal).not.toBeNull();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")("falls back to the owned leader when a group signal returns EPERM", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-eperm-"));
    const ready = join(cwd, "ready");
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0 && signal === "SIGTERM") {
        const error = new Error("synthetic group signal denial") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return realKill(pid, signal);
    });
    try {
      const running = runProcess(
        nodeCommand([
          "-e",
          `require('fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); process.on('SIGINT', () => {}); process.on('SIGTERM', () => process.exit(0)); setTimeout(() => {}, 10_000)`
        ], cwd, { timeoutMs: 250 })
      );

      expect(await waitForFile(ready)).toBe("ready");
      const result = await running;
      expect(result.timedOut).toBe(true);
      expect(result.termination).toMatchObject({ termSent: true, closeConfirmed: true });
    } finally {
      killSpy.mockRestore();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("can be aborted by an AbortSignal", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-"));
    const ready = join(cwd, "ready");
    const abortController = new AbortController();
    try {
      const promise = runProcess(
        nodeCommand([
          "-e",
          `require('fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setTimeout(() => {}, 10_000)`
        ], cwd, { timeoutMs: 5_000 }),
        { signal: abortController.signal }
      );

      expect(await waitForFile(ready)).toBe("ready");
      abortController.abort();
      const result = await promise;

      expect(result.timedOut).toBe(false);
      expect(result.exitCode).toBeNull();
      expect(result.signal).not.toBeNull();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("force kills processes that ignore SIGTERM after timeout", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-"));
    const ready = join(cwd, "ready");
    try {
      const result = await runProcess(
        nodeCommand(
          [
            "-e",
            `process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setTimeout(() => {}, 10_000)`
          ],
          cwd,
          { timeoutMs: 250 }
        )
      );

      expect(await waitForFile(ready)).toBe("ready");
      expect(result.timedOut).toBe(true);
      expect(result.signal).toBe("SIGKILL");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("invokes native interrupt before signalling the owned process group", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-"));
    const ready = join(cwd, "ready");
    const abortController = new AbortController();
    const order: string[] = [];
    try {
      const promise = runProcess(
        nodeCommand([
          "-e",
          `require('fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); process.on('SIGTERM', () => process.exit(0)); setTimeout(() => {}, 10_000)`
        ], cwd),
        {
          signal: abortController.signal,
          nativeInterrupt: async () => { order.push("native"); },
          onProcessGroupSignal: signal => order.push(signal)
        }
      );
      await waitForFile(ready);
      abortController.abort();
      const result = await promise;

      expect(order[0]).toBe("native");
      expect(order).toContain("SIGTERM");
      expect(result.termination).toMatchObject({ termSent: true, closeConfirmed: true });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("authorizes SIGKILL cleanup and leaves the child untouched when onSpawn fails after ownership loss", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-spawn-callback-denied-"));
    let pid = 0;
    const stages: string[] = [];
    const gatewaySignals: string[] = [];
    try {
      const running = runProcess(
        nodeCommand(["-e", "setInterval(()=>{},1000)"], cwd, { timeoutMs: 10_000 }),
        {
          authorizeControlStage: async stage => { stages.push(stage); return false; },
          onProcessGroupSignal: signal => gatewaySignals.push(signal),
          onSpawn: identity => { pid = identity.pid; throw new Error("identity persistence failed"); }
        }
      );

      await expect(Promise.race([
        running,
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("cleanup rejection timeout")), 500))
      ])).rejects.toThrow("identity persistence failed");
      expect(stages).toEqual(["sigkill"]);
      expect(gatewaySignals).toEqual([]);
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      if (pid > 0) {
        try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch { /* already closed */ }
      }
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("bounds authorized SIGKILL cleanup when onSpawn fails", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-spawn-callback-kill-"));
    let pid = 0;
    const stages: string[] = [];
    const gatewaySignals: string[] = [];
    try {
      const running = runProcess(
        nodeCommand(["-e", "setInterval(()=>{},1000)"], cwd, { timeoutMs: 10_000 }),
        {
          authorizeControlStage: async stage => { stages.push(stage); return true; },
          onProcessGroupSignal: signal => gatewaySignals.push(signal),
          onSpawn: identity => { pid = identity.pid; throw new Error("identity persistence failed"); }
        }
      );

      await expect(Promise.race([
        running,
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("cleanup rejection timeout")), 500))
      ])).rejects.toThrow("identity persistence failed");
      expect(stages).toEqual(["sigkill"]);
      expect(gatewaySignals).toEqual(["SIGKILL"]);
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (pid > 0) {
        try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch { /* already closed */ }
      }
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("settles on onSpawn cleanup signal failure without an unhandled rejection", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-spawn-cleanup-error-"));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    let pid = 0;
    process.on("unhandledRejection", onUnhandled);
    try {
      const running = runProcess(
        nodeCommand(["-e", "setInterval(()=>{},1000)"], cwd, { timeoutMs: 10_000 }),
        {
          authorizeControlStage: async () => true,
          onProcessGroupSignal: signal => {
            if (signal === "SIGKILL") throw new Error("synthetic cleanup signal failure");
          },
          onSpawn: identity => {
            pid = identity.pid;
            throw new Error("identity persistence failed");
          }
        }
      );

      const failure = await within(running.then(
        () => { throw new Error("expected runProcess rejection"); },
        error => error
      ));
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toEqual([
        expect.objectContaining({ message: "identity persistence failed" }),
        expect.objectContaining({ message: "synthetic cleanup signal failure" })
      ]);
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(processAlive(pid)).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      killProcessGroup(pid);
      await rm(cwd, { recursive: true, force: true });
    }
  });


  it("caps stdout and stderr independently", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-"));
    try {
      const result = await runProcess(
        nodeCommand(
          [
            "-e",
            "process.stdout.write('abcdef'); process.stderr.write('uvwxyz')"
          ],
          cwd,
          { maxOutputBytes: 4 }
        )
      );

      expect(result.stdout).toBe("abcd");
      expect(result.stderr).toBe("uvwx");
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stderrTruncated).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("uses a 4 MiB default output cap for stdout", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "agent-cli-gateway-default-cap-"));
    const fourMiB = 4 * 1024 * 1024;
    const overOldOneMiBCap = 2 * 1024 * 1024;
    try {
      const underDefault = await runProcess(
        nodeCommand(
          ["-e", `process.stdout.write(Buffer.alloc(${overOldOneMiBCap}, 97))`],
          cwd,
          { timeoutMs: 5_000 }
        )
      );
      expect(underDefault.stdoutTruncated).toBe(false);
      expect(Buffer.byteLength(underDefault.stdout, "utf8")).toBe(overOldOneMiBCap);

      const overDefault = await runProcess(
        nodeCommand(
          ["-e", `process.stdout.write(Buffer.alloc(${fourMiB + 64}, 98))`],
          cwd,
          { timeoutMs: 5_000 }
        )
      );
      expect(overDefault.stdoutTruncated).toBe(true);
      expect(Buffer.byteLength(overDefault.stdout, "utf8")).toBe(fourMiB);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32").each([
    ["owned", runProcess],
    ["compatibility", runSimpleProcess]
  ])("spawns the checked canonical executable after a %s symlink switch", async (_kind, execute) => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-canonical-spawn-"));
    const binaryA = join(directory, "fixture-a");
    const binaryB = join(directory, "fixture-b");
    const executable = join(directory, "fixture-provider");
    let switched = false;
    const spawned: string[] = [];
    try {
      await writeFile(binaryA, "#!/bin/sh\nprintf 'A'\n", { mode: 0o755 });
      await writeFile(binaryB, "#!/bin/sh\nprintf 'B'\n", { mode: 0o755 });
      await chmod(binaryA, 0o755);
      await chmod(binaryB, 0o755);
      await symlink(binaryA, executable);
      const canonicalA = await realpath(binaryA);
      const metadata = await stat(binaryA);
      const contents = await readFile(binaryA);
      const expectedIdentity = {
        get realpath(): string {
          if (!switched) {
            switched = true;
            unlinkSync(executable);
            symlinkSync(binaryB, executable);
          }
          return canonicalA;
        },
        size: metadata.size,
        mtimeMs: metadata.mtimeMs,
        sha256: createHash("sha256").update(contents).digest("hex")
      };
      const result = await execute({
        executable,
        argv: [],
        cwd: directory,
        timeoutMs: 1_000,
        expectedOutputFormat: "text"
      }, {
        expectedExecutableIdentity: expectedIdentity,
        onSpawn: identity => { spawned.push(identity.executableRealpath); }
      });

      expect(switched).toBe(true);
      expect(result.stdout).toBe("A");
      expect(spawned).toEqual([canonicalA]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("spawn authorization after executable identity proof", () => {
  it.each(spawnBoundaryRunners)(
    "does not consume authority when a %s executable identity has drifted",
    async (_kind, execute) => {
      const authorizeSpawn = vi.fn(async () => true);
      const onSpawn = vi.fn();
      const expected = await currentNodeIdentity();

      await expect(execute(nodeCommand(["-e", "process.exit(0)"], process.cwd()), {
        expectedExecutableIdentity: { ...expected, sha256: "0".repeat(64) },
        authorizeSpawn,
        onSpawn
      })).rejects.toMatchObject({ name: "ProcessCapabilityDriftError" });

      expect(authorizeSpawn).not.toHaveBeenCalled();
      expect(onSpawn).not.toHaveBeenCalled();
    }
  );

  it.each(spawnBoundaryRunners)(
    "fails fast with ProcessCapabilityDriftError when %s executable size or mtimeMs drifts",
    async (_kind, execute) => {
      const authorizeSpawn = vi.fn(async () => true);
      const onSpawn = vi.fn();
      const expected = await currentNodeIdentity();

      await expect(execute(nodeCommand(["-e", "process.exit(0)"], process.cwd()), {
        expectedExecutableIdentity: { ...expected, size: expected.size + 1 },
        authorizeSpawn,
        onSpawn
      })).rejects.toMatchObject({ name: "ProcessCapabilityDriftError" });

      await expect(execute(nodeCommand(["-e", "process.exit(0)"], process.cwd()), {
        expectedExecutableIdentity: { ...expected, mtimeMs: expected.mtimeMs + 1 },
        authorizeSpawn,
        onSpawn
      })).rejects.toMatchObject({ name: "ProcessCapabilityDriftError" });

      expect(authorizeSpawn).not.toHaveBeenCalled();
      expect(onSpawn).not.toHaveBeenCalled();
    }
  );

  it.each(spawnBoundaryRunners)(
    "does not spawn a %s process when authority is lost during awaited identity hashing",
    async (_kind, execute) => {
      const expected = await currentNodeIdentity();
      let allowHash!: () => void;
      const hashGate = new Promise<void>(resolve => { allowHash = resolve; });
      let identityProofStarted!: () => void;
      const identityProof = new Promise<void>(resolve => { identityProofStarted = resolve; });
      let authorized = true;
      const authorizeSpawn = vi.fn(async () => authorized);
      const onSpawn = vi.fn();
      const verifyExecutableIdentity: NonNullable<RunProcessOptions["verifyExecutableIdentity"]> = async (...args) => {
        identityProofStarted();
        await hashGate;
        return await processRunner.assertExpectedExecutableIdentity(...args);
      };

      const running = execute(nodeCommand(["-e", "process.exit(0)"], process.cwd()), {
        expectedExecutableIdentity: expected,
        verifyExecutableIdentity,
        authorizeSpawn,
        onSpawn
      });
      await identityProof;
      authorized = false;
      allowHash();

      await expect(running).rejects.toThrow("provider spawn authorization denied");
      expect(authorizeSpawn).toHaveBeenCalledTimes(1);
      expect(onSpawn).not.toHaveBeenCalled();
    }
  );
});
