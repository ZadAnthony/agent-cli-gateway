import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createReadStream, readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { hrtime } from "node:process";

import type { CompletedProcess, PreparedCommand } from "../types.js";
import type { ProcessControlStage, ProcessIdentity } from "../jobs/types.js";
import { buildChildEnv } from "./env.js";

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const FORCE_KILL_AFTER_MS = 1_000;

export type CommandRunner = (command: PreparedCommand) => Promise<CompletedProcess>;

export interface RunProcessOptions {
  signal?: AbortSignal;
  authorizeSpawn?: () => Promise<boolean> | boolean;
  authorizeControlStage?: (stage: ProcessControlStage) => Promise<boolean> | boolean;
  nativeInterrupt?: () => Promise<void> | void;
  onProcessGroupSignal?: (signal: "SIGINT" | "SIGTERM" | "SIGKILL") => void;
  nativeInterruptTimeoutMs?: number;
  terminationGraceMs?: number;
  groupCloseTimeoutMs?: number;
  onSpawn?: (identity: ProcessIdentity) => void;
  /** Called only with process-group closure proof, never merely on leader exit. */
  onProcessClose?: (identity: ProcessIdentity, allClosed: boolean) => void;
  /** Verified before the one final spawn-authorization gate. */
  expectedExecutableIdentity?: ExpectedExecutableIdentity;
  /** @internal Deterministic seam for testing an asynchronous identity proof. */
  verifyExecutableIdentity?: ExecutableIdentityVerifier;
}

/** The executable facts frozen into a verified provider binding. */
export interface ExpectedExecutableIdentity {
  readonly realpath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

export type ExecutableIdentityVerifier = (
  executable: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  expected: ExpectedExecutableIdentity | undefined
) => Promise<string>;

export class ProcessCapabilityDriftError extends Error {
  constructor(message = "provider executable identity changed after binding") {
    super(`capability_drift: ${message}`);
    this.name = "ProcessCapabilityDriftError";
  }
}

export interface ProcessStartIdentityDependencies {
  readFileSync: (path: string, encoding: BufferEncoding) => string;
  execFileSync: (file: string, args: readonly string[], options: { encoding: BufferEncoding }) => string;
}

export function captureProcessStartIdentity(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  dependencies: ProcessStartIdentityDependencies = { readFileSync, execFileSync }
): string {
  try {
    if (platform === "linux") {
      const statLine = dependencies.readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = statLine.slice(statLine.lastIndexOf(") ") + 2).trim().split(/\s+/u);
      const startTicks = fields[19];
      if (!startTicks || !/^\d+$/u.test(startTicks)) throw new Error("malformed_proc_stat");
      return `linux:start_ticks:${startTicks}`;
    }
    if (platform === "darwin") {
      const started = dependencies.execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
      if (!started) throw new Error("empty_ps_start");
      return `darwin:ps_lstart:${started}`;
    }
    return `unavailable:${platform}:unsupported_platform`;
  } catch (error) {
    const reason = error instanceof Error ? error.name : "unknown";
    return `unavailable:${platform}:${reason}`;
  }
}

function abortError(): Error {
  const error = new Error("process execution cancelled before spawn");
  error.name = "AbortError";
  return error;
}

export class ProcessAuthorityRevokedError extends Error {
  readonly stage: ProcessControlStage;
  readonly cause: unknown;

  constructor(stage: ProcessControlStage, cause?: unknown) {
    super(`process control authority revoked at ${stage}`);
    this.name = "ProcessAuthorityRevokedError";
    this.stage = stage;
    this.cause = cause;
  }
}

export class ProcessGroupUnclosedError extends Error {
  readonly pid: number;
  readonly pgid: number;

  constructor(pid: number) {
    super(`owned process group ${pid} remained alive after provider leader close`);
    this.name = "ProcessGroupUnclosedError";
    this.pid = pid;
    this.pgid = pid;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

interface OutputBuffer {
  text: string;
  bytes: number;
  truncated: boolean;
}

function appendWithCap(buffer: OutputBuffer, chunk: Buffer, maxBytes: number): void {
  if (buffer.bytes >= maxBytes) {
    buffer.truncated = true;
    return;
  }

  const remaining = maxBytes - buffer.bytes;
  const accepted = chunk.subarray(0, remaining);
  buffer.text += accepted.toString("utf8");
  buffer.bytes += accepted.length;

  if (accepted.length < chunk.length) {
    buffer.truncated = true;
  }
}

async function assertValidCwd(cwd: string): Promise<void> {
  let info;
  try {
    info = await stat(cwd);
  } catch {
    throw new Error(`cwd does not exist: ${cwd}`);
  }

  if (!info.isDirectory()) {
    throw new Error(`cwd is not a directory: ${cwd}`);
  }
}

export async function resolveExecutableIdentity(
  executable: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<string> {
  const candidates = isAbsolute(executable)
    ? [executable]
    : executable.includes("/")
      ? [resolve(cwd, executable)]
      : (env.PATH ?? "").split(delimiter).filter(Boolean).map(directory => join(directory, executable));
  for (const candidate of candidates) {
    try { return await realpath(candidate); } catch { /* try the next PATH entry */ }
  }
  return executable;
}

/**
 * Prove that the resolved executable still matches the binding immediately
 * before crossing the provider-spawn boundary. This catches PATH symlink
 * switches and in-place replacement without re-discovery, re-binding, retry,
 * or provider fallback.
 */
async function hashFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", chunk => { hash.update(chunk); });
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function assertExpectedExecutableIdentity(
  executable: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  expected: ExpectedExecutableIdentity | undefined
): Promise<string> {
  const executableRealpath = await resolveExecutableIdentity(executable, cwd, env);
  if (!expected) return executableRealpath;
  if (executableRealpath !== expected.realpath) {
    throw new ProcessCapabilityDriftError();
  }
  try {
    const metadata = await stat(executableRealpath);
    if (metadata.size !== expected.size || metadata.mtimeMs !== expected.mtimeMs) {
      throw new ProcessCapabilityDriftError();
    }
    const sha256 = await hashFileSha256(executableRealpath);
    if (sha256 !== expected.sha256) {
      throw new ProcessCapabilityDriftError();
    }
    return executableRealpath;
  } catch (error) {
    if (error instanceof ProcessCapabilityDriftError) throw error;
    throw new ProcessCapabilityDriftError("provider executable is unavailable after binding");
  }
}

async function assertSpawnAuthorized(
  authorizeSpawn: RunProcessOptions["authorizeSpawn"]
): Promise<void> {
  if (!authorizeSpawn) return;
  let authorized = false;
  try { authorized = await authorizeSpawn(); } catch { authorized = false; }
  if (!authorized) throw new Error("provider spawn authorization denied");
}

export async function runProcess(command: PreparedCommand, options: RunProcessOptions = {}): Promise<CompletedProcess> {
  if (options.signal?.aborted) throw abortError();
  await assertValidCwd(command.cwd);
  if (options.signal?.aborted) throw abortError();

  const maxOutputBytes = command.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const started = hrtime.bigint();
  const stdout: OutputBuffer = { text: "", bytes: 0, truncated: false };
  const stderr: OutputBuffer = { text: "", bytes: 0, truncated: false };
  let timedOut = false;
  let forceKill: NodeJS.Timeout | undefined;
  let terminating = false;
  let controlRevoked = false;
  const termination = {
    nativeInterruptAttempted: false,
    termSent: false,
    killSent: false,
    closeConfirmed: false
  };
  const childEnv = buildChildEnv(command.env);
  if (options.signal?.aborted) throw abortError();
  const executableRealpath = await (options.verifyExecutableIdentity ?? assertExpectedExecutableIdentity)(
    command.executable,
    command.cwd,
    childEnv,
    options.expectedExecutableIdentity
  );
  if (options.signal?.aborted) throw abortError();
  // Identity hashing can await filesystem I/O long enough for a lease/fence
  // to be lost. Do not consume durable spawn authority until that complete
  // proof succeeds; the one authority check is the final awaited operation
  // before the synchronous provider-spawn boundary.
  await assertSpawnAuthorized(options.authorizeSpawn);
  if (options.signal?.aborted) throw abortError();

  return await new Promise<CompletedProcess>((resolve, reject) => {
    const child = spawn(executableRealpath, command.argv, {
      cwd: command.cwd,
      env: childEnv,
      shell: false,
      stdio: [command.stdin ?? "ignore", "pipe", "pipe"],
      detached: process.platform !== "win32"
    });
    let leaderClose: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined;
    let settled = false;
    let spawnCleanupPending = false;
    let normalCloseConfirmationPending = false;
    let timeout: NodeJS.Timeout | undefined;
    let processIdentity: ProcessIdentity | undefined;
    let processCloseReported = false;

    const reportProcessClose = (allClosed: boolean): void => {
      if (!processIdentity || processCloseReported) return;
      processCloseReported = true;
      try { options.onProcessClose?.(processIdentity, allClosed); } catch { /* durable caller will reconcile */ }
    };

    const stdoutData = (chunk: Buffer): void => appendWithCap(stdout, chunk, maxOutputBytes);
    const stderrData = (chunk: Buffer): void => appendWithCap(stderr, chunk, maxOutputBytes);
    const abort = (): void => { startTermination(); };
    const childError = (error: Error): void => {
      if (spawnCleanupPending) return;
      settle({ error });
    };
    const childClose = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      leaderClose = { exitCode, signal };
      if (spawnCleanupPending) return;
      if (terminating) {
        if (!groupAlive()) finish(true);
        return;
      }
      if (!groupAlive()) {
        finish(true);
        return;
      }
      startNormalCloseConfirmation();
    };

    const cleanup = (detachChild: boolean): void => {
      if (timeout) clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      options.signal?.removeEventListener("abort", abort);
      child.stdout?.off("data", stdoutData);
      child.stderr?.off("data", stderrData);
      child.off("error", childError);
      child.off("close", childClose);
      if (detachChild) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
    };

    const settle = (outcome: { result?: CompletedProcess; error?: unknown }): void => {
      if (settled) return;
      settled = true;
      const failed = "error" in outcome;
      if (failed) reportProcessClose(false);
      cleanup(failed);
      if (failed) reject(outcome.error);
      else resolve(outcome.result!);
    };

    const groupAlive = (): boolean => {
      if (child.pid === undefined) return false;
      if (process.platform === "win32") return child.exitCode === null && child.signalCode === null;
      try { process.kill(-child.pid, 0); return true; } catch (error) {
        return Boolean(error instanceof Error && "code" in error && error.code === "EPERM");
      }
    };

    const signalGroup = (signal: "SIGINT" | "SIGTERM" | "SIGKILL"): void => {
      if (child.pid === undefined) return;
      options.onProcessGroupSignal?.(signal);
      let delivered = false;
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
        delivered = true;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error)) throw error;
        if (error.code === "ESRCH") return;
        if (error.code !== "EPERM") throw error;
        if (leaderClose || child.exitCode !== null || child.signalCode !== null) return;
        delivered = child.kill(signal);
      }
      if (delivered && signal === "SIGTERM") termination.termSent = true;
      if (delivered && signal === "SIGKILL") termination.killSent = true;
    };

    const authorizeControlStage = async (stage: ProcessControlStage): Promise<void> => {
      if (controlRevoked) throw new ProcessAuthorityRevokedError(stage);
      if (!options.authorizeControlStage) return;
      try {
        if (await options.authorizeControlStage(stage)) return;
        controlRevoked = true;
        throw new ProcessAuthorityRevokedError(stage);
      } catch (error) {
        controlRevoked = true;
        if (error instanceof ProcessAuthorityRevokedError) throw error;
        throw new ProcessAuthorityRevokedError(stage, error);
      }
    };

    const authorizedSignal = async (
      stage: "sigint" | "sigterm" | "sigkill",
      signal: "SIGINT" | "SIGTERM" | "SIGKILL"
    ): Promise<void> => {
      await authorizeControlStage(stage);
      signalGroup(signal);
    };

    const finish = (closeConfirmed: boolean): void => {
      if (settled || !leaderClose) return;
      const ended = hrtime.bigint();
      termination.closeConfirmed = closeConfirmed;
      reportProcessClose(closeConfirmed);
      settle({
        result: {
          command,
          exitCode: leaderClose.exitCode,
          signal: leaderClose.signal,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
          durationMs: Number((ended - started) / 1_000_000n),
          timedOut,
          termination: { ...termination }
        }
      });
    };

    const confirmGroupClosed = async (): Promise<boolean> => {
      const deadline = Date.now() + (options.groupCloseTimeoutMs ?? 1_000);
      while (groupAlive() && Date.now() < deadline) await delay(10);
      return !groupAlive();
    };

    const confirmNormalClose = async (): Promise<void> => {
      if (normalCloseConfirmationPending || settled || terminating) return;
      normalCloseConfirmationPending = true;
      const closed = await confirmGroupClosed();
      if (settled || terminating) return;
      if (closed) {
        finish(true);
        return;
      }
      settle({ error: new ProcessGroupUnclosedError(child.pid!) });
    };

    function startNormalCloseConfirmation(): void {
      void confirmNormalClose().catch(error => settle({ error }));
    }

    const terminate = async (): Promise<void> => {
      if (terminating || settled) return;
      terminating = true;
      if (options.nativeInterrupt) {
        await authorizeControlStage("native_interrupt");
        termination.nativeInterruptAttempted = true;
        try {
          await Promise.race([options.nativeInterrupt(), delay(options.nativeInterruptTimeoutMs ?? 100)]);
        } catch { /* continue with owned process-group cleanup */ }
      } else {
        await authorizedSignal("sigint", "SIGINT");
      }
      await authorizedSignal("sigterm", "SIGTERM");
      forceKill = setTimeout(() => {
        void (async () => {
          if (groupAlive()) await authorizedSignal("sigkill", "SIGKILL");
          const closed = await confirmGroupClosed();
          finish(closed);
        })().catch(error => settle({ error }));
      }, options.terminationGraceMs ?? FORCE_KILL_AFTER_MS);
      if (leaderClose && !groupAlive()) finish(true);
    };

    function startTermination(): void {
      void terminate().catch(error => settle({ error }));
    }

    const cleanupSpawnFailure = async (originalError: unknown): Promise<void> => {
      try {
        await authorizedSignal("sigkill", "SIGKILL");
        if (!leaderClose) {
          const deadline = Date.now() + (options.groupCloseTimeoutMs ?? 1_000);
          while (!leaderClose && Date.now() < deadline) await delay(10);
        }
        settle({ error: originalError });
      } catch (cleanupError) {
        if (cleanupError instanceof ProcessAuthorityRevokedError) {
          settle({ error: originalError });
          return;
        }
        settle({
          error: new AggregateError(
            [originalError, cleanupError],
            "onSpawn failed and provider cleanup signalling also failed"
          )
        });
      }
    };

    timeout = setTimeout(() => {
      timedOut = true;
      startTermination();
    }, command.timeoutMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", stdoutData);
    child.stderr?.on("data", stderrData);
    child.on("error", childError);
    child.on("close", childClose);
    if (options.signal?.aborted) abort();

    if (child.pid !== undefined && options.onSpawn) {
      try {
        processIdentity = {
          pid: child.pid,
          pgid: child.pid,
          executableRealpath,
          startIdentity: captureProcessStartIdentity(child.pid),
          spawnedAt: new Date().toISOString(),
          workerNonce: randomUUID()
        };
        options.onSpawn(processIdentity);
      } catch (error) {
        spawnCleanupPending = true;
        terminating = true;
        if (timeout) clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abort);
        void cleanupSpawnFailure(error).catch(cleanupError => settle({
          error: new AggregateError(
            [error, cleanupError],
            "onSpawn cleanup failed unexpectedly"
          )
        }));
      }
    }
  });
}

export async function runOwnedProcess(
  command: PreparedCommand,
  options: RunProcessOptions = {}
): Promise<CompletedProcess & { termination: NonNullable<CompletedProcess["termination"]> }> {
  return await runProcess(command, options) as CompletedProcess & {
    termination: NonNullable<CompletedProcess["termination"]>;
  };
}

/**
 * Compatibility-mode process runner: wait for the leader only.
 *
 * Product CLIs (notably Codex's node wrapper + native binary + short-lived
 * helper children) often leave process-group bookkeeping noisy under the
 * owned-group runner. Compatibility only needs argv → exit → stdout/stderr.
 * It must never present a leader close as process-group closure proof.
 */
export async function runSimpleProcess(
  command: PreparedCommand,
  options: Pick<
    RunProcessOptions,
    "signal" | "onSpawn" | "authorizeSpawn" | "expectedExecutableIdentity" | "verifyExecutableIdentity"
  > = {}
): Promise<CompletedProcess & { termination: NonNullable<CompletedProcess["termination"]> }> {
  if (options.signal?.aborted) throw abortError();
  await assertValidCwd(command.cwd);
  if (options.signal?.aborted) throw abortError();

  const maxOutputBytes = command.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const started = hrtime.bigint();
  const stdout: OutputBuffer = { text: "", bytes: 0, truncated: false };
  const stderr: OutputBuffer = { text: "", bytes: 0, truncated: false };
  let timedOut = false;
  const termination = {
    nativeInterruptAttempted: false,
    termSent: false,
    killSent: false,
    closeConfirmed: false
  };
  const childEnv = buildChildEnv(command.env);
  if (options.signal?.aborted) throw abortError();
  const executableRealpath = await (options.verifyExecutableIdentity ?? assertExpectedExecutableIdentity)(
    command.executable,
    command.cwd,
    childEnv,
    options.expectedExecutableIdentity
  );
  if (options.signal?.aborted) throw abortError();
  // Keep the compatibility runner on the same final-authority boundary as
  // the owned runner; it still crosses a real provider spawn boundary.
  await assertSpawnAuthorized(options.authorizeSpawn);
  if (options.signal?.aborted) throw abortError();

  return await new Promise((resolve, reject) => {
    const child = spawn(executableRealpath, command.argv, {
      cwd: command.cwd,
      env: childEnv,
      shell: false,
      // Not detached: compatibility tracks the leader only.
      stdio: [command.stdin ?? "ignore", "pipe", "pipe"]
    });
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    let forceKill: NodeJS.Timeout | undefined;

    const settle = (outcome: { result?: CompletedProcess; error?: unknown }): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("close", onClose);
      if ("error" in outcome) reject(outcome.error);
      else resolve(outcome.result! as CompletedProcess & {
        termination: NonNullable<CompletedProcess["termination"]>;
      });
    };

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      closeConfirmed: boolean
    ): void => {
      const ended = hrtime.bigint();
      termination.closeConfirmed = closeConfirmed;
      settle({
        result: {
          command,
          exitCode,
          signal,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
          durationMs: Number((ended - started) / 1_000_000n),
          timedOut,
          termination: { ...termination }
        }
      });
    };

    const signalChild = (signal: "SIGTERM" | "SIGKILL"): void => {
      if (child.pid === undefined) return;
      try {
        child.kill(signal);
        if (signal === "SIGTERM") termination.termSent = true;
        if (signal === "SIGKILL") termination.killSent = true;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
      }
    };

    const startTermination = (): void => {
      if (settled) return;
      signalChild("SIGTERM");
      forceKill = setTimeout(() => {
        signalChild("SIGKILL");
      }, FORCE_KILL_AFTER_MS);
    };

    const onStdout = (chunk: Buffer): void => appendWithCap(stdout, chunk, maxOutputBytes);
    const onStderr = (chunk: Buffer): void => appendWithCap(stderr, chunk, maxOutputBytes);
    const onError = (error: Error): void => settle({ error });
    const onClose = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      // Leader closed: settle the compatibility helper, but do not claim the
      // group's descendants are closed. Product execution uses runOwnedProcess
      // through InvocationProcessHost instead.
      finish(exitCode, signal, false);
    };
    const onAbort = (): void => startTermination();

    timeout = setTimeout(() => {
      timedOut = true;
      startTermination();
    }, command.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.on("error", onError);
    child.on("close", onClose);
    if (options.signal?.aborted) onAbort();

    if (child.pid !== undefined && options.onSpawn) {
      try {
        options.onSpawn({
          pid: child.pid,
          pgid: child.pid,
          executableRealpath,
          startIdentity: captureProcessStartIdentity(child.pid),
          spawnedAt: new Date().toISOString(),
          workerNonce: randomUUID()
        });
      } catch (error) {
        signalChild("SIGKILL");
        settle({ error });
      }
    }
  });
}
