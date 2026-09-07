import type { CompletedProcess, PreparedCommand } from "../types.js";
import type { CommandRunner } from "../process/runner.js";
import { fingerprint } from "./fingerprint.js";
import type { CommandProbeDefinition, ProbeEvidence } from "./types.js";

const FORBIDDEN_MODEL_ARGV = new Set(["-p", "exec", "--print"]);

export interface CommandProbeResult {
  evidence: ProbeEvidence;
  stdout: string;
  stderr: string;
}

export interface ProbeRunnerOptions {
  runner: CommandRunner;
  cwd: string;
  timeoutMs: number;
  now: () => Date;
}

function firstLine(value: string): string | undefined {
  return value.split(/\r?\n/).map(line => line.trim()).find(Boolean);
}

function isMissingBinary(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as { code?: unknown }).code === "ENOENT";
}

function commandFor(executable: string, definition: CommandProbeDefinition, options: ProbeRunnerOptions): PreparedCommand {
  if (definition.argv.some(argument => FORBIDDEN_MODEL_ARGV.has(argument))) {
    throw new Error(`discovery probe ${definition.probeId} contains a forbidden model invocation argument`);
  }

  return {
    executable,
    argv: [...definition.argv],
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: 256 * 1024,
    stdin: "ignore",
    expectedOutputFormat: "text"
  };
}

function completedEvidence(
  definition: CommandProbeDefinition,
  command: PreparedCommand,
  run: CompletedProcess,
  observedAt: string
): ProbeEvidence {
  const summary = definition.networkDomain === "provider_control"
    ? run.exitCode === 0 && !run.timedOut
      ? "probe succeeded"
      : `probe failed with exit code ${run.exitCode ?? "unknown"}`
    : firstLine(run.stderr) ?? firstLine(run.stdout);
  return {
    provider: definition.provider,
    probeId: definition.probeId,
    outcome: run.exitCode === 0 && !run.timedOut ? "success" : "failure",
    networkDomain: definition.networkDomain,
    observedAt,
    executable: command.executable,
    argv: [...command.argv],
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    fingerprint: fingerprint({ stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode }),
    summary,
    errorCode: run.exitCode === 0 && !run.timedOut ? undefined : "probe_failed"
  };
}

export async function runCommandProbe(
  executable: string,
  definition: CommandProbeDefinition,
  options: ProbeRunnerOptions
): Promise<CommandProbeResult> {
  const command = commandFor(executable, definition, options);
  const observedAt = options.now().toISOString();

  try {
    const run = await options.runner(command);
    return {
      evidence: completedEvidence(definition, command, run, observedAt),
      stdout: run.stdout,
      stderr: run.stderr
    };
  } catch (error) {
    return {
      evidence: {
        provider: definition.provider,
        probeId: definition.probeId,
        outcome: "failure",
        networkDomain: definition.networkDomain,
        observedAt,
        executable: command.executable,
        argv: [...command.argv],
        summary: error instanceof Error ? error.message : String(error),
        errorCode: isMissingBinary(error) ? "binary_not_found" : "probe_failed"
      },
      stdout: "",
      stderr: ""
    };
  }
}
