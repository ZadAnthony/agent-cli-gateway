import { runProcess } from "../process/runner.js";
import type {
  CompletedProcess,
  PreparedCommand,
  ProviderCapabilities,
  ProviderHealth,
  ProviderModel,
  ProviderWarning
} from "../types.js";
import type { CommandRunner, ProviderAdapter, ProviderAdapterOptions, ProviderDefinition } from "./base.js";

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;

function warning(code: string, message: string, details?: Record<string, unknown>): ProviderWarning {
  return { code, message, details };
}

function firstNonEmptyLine(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
}

function isBinaryMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function outputSummary(run: CompletedProcess): string {
  return firstNonEmptyLine(run.stderr) ?? firstNonEmptyLine(run.stdout) ?? "command exited without output";
}

export function createCommand(definition: ProviderDefinition, options: ProviderAdapterOptions, argv: string[]): PreparedCommand {
  return {
    executable: options.executable ?? definition.executable,
    argv,
    cwd: options.cwd ?? process.cwd(),
    timeoutMs: options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    maxOutputBytes: 256 * 1024,
    stdin: "ignore",
    expectedOutputFormat: "text"
  };
}

export abstract class StaticProviderAdapter implements ProviderAdapter {
  readonly id: ProviderModel["provider"];
  readonly executable: string;
  protected readonly cwd: string;
  protected readonly probeTimeoutMs: number;
  protected readonly requestTimeoutMs: number;
  protected readonly runner: CommandRunner;

  protected constructor(
    protected readonly definition: ProviderDefinition,
    options: ProviderAdapterOptions = {}
  ) {
    this.id = definition.id;
    this.executable = options.executable ?? definition.executable;
    this.cwd = options.cwd ?? process.cwd();
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.runner = options.runner ?? runProcess;
  }

  async probe(): Promise<ProviderHealth> {
    const command = createCommand(
      this.definition,
      { executable: this.executable, cwd: this.cwd, probeTimeoutMs: this.probeTimeoutMs },
      this.definition.versionArgs
    );

    try {
      const run = await this.runner(command);
      if (run.exitCode === 0) {
        return {
          provider: this.id,
          status: "degraded",
          binaryPath: this.executable,
          version: firstNonEmptyLine(run.stdout) ?? firstNonEmptyLine(run.stderr),
          auth: "unknown",
          warnings: [
            warning(
              "readiness_not_probed",
              `${this.executable} is present, but version output alone does not prove authentication or request eligibility`
            )
          ]
        };
      }

      return {
        provider: this.id,
        status: "unavailable",
        binaryPath: this.executable,
        auth: "unknown",
        warnings: [
          warning("provider_exit", `${this.executable} version probe failed`, {
            exitCode: run.exitCode,
            signal: run.signal,
            output: outputSummary(run)
          })
        ]
      };
    } catch (error) {
      return {
        provider: this.id,
        status: "unavailable",
        binaryPath: this.executable,
        auth: "unknown",
        warnings: [
          warning(isBinaryMissing(error) ? "binary_not_found" : "spawn_failed", `${this.executable} version probe could not run`, {
            error: error instanceof Error ? error.message : String(error)
          })
        ]
      };
    }
  }

  capabilities(): ProviderCapabilities {
    return this.definition.capabilities;
  }

  async listModels(): Promise<ProviderModel[]> {
    if (!this.definition.modelArgs) {
      throw new Error(`Provider ${this.id} does not expose a verified model listing command`);
    }

    const command = createCommand(
      this.definition,
      { executable: this.executable, cwd: this.cwd, probeTimeoutMs: this.probeTimeoutMs },
      this.definition.modelArgs
    );
    const run = await this.runner(command);

    if (run.exitCode !== 0) {
      throw new Error(`${this.executable} model listing failed: ${outputSummary(run)}`);
    }

    return this.definition.parseModels?.(run.stdout) ?? parseLineModels(this.id, run.stdout);
  }

  protected makeRequestCommand(
    argv: string[],
    expectedOutputFormat: PreparedCommand["expectedOutputFormat"] = "text"
  ): PreparedCommand {
    return {
      executable: this.executable,
      argv,
      cwd: this.cwd,
      timeoutMs: this.requestTimeoutMs,
      maxOutputBytes: 10 * 1024 * 1024,
      stdin: "ignore",
      expectedOutputFormat
    };
  }

  abstract prepareRequest(input: unknown): PreparedCommand;
}

export function parseLineModels(provider: ProviderModel["provider"], stdout: string): ProviderModel[] {
  const seen = new Set<string>();
  const models: ProviderModel[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^[-*]\s*/, "")
      .replace(/^\d+[.)]\s*/, "");

    if (!line || /^(available|default|models?|logged in|current)/i.test(line)) {
      continue;
    }

    const id = line.split(/\s+/)[0]?.replace(/[,:]$/, "");
    if (!id || seen.has(id)) {
      continue;
    }

    seen.add(id);
    models.push({
      provider,
      id,
      displayName: line,
      isDefault: /\bdefault\b/i.test(line)
    });
  }

  return models;
}

export function parseJsonModels(provider: ProviderModel["provider"], stdout: string): ProviderModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return parseLineModels(provider, stdout);
  }

  const candidates: ProviderModel[] = [];
  const seen = new Set<string>();

  function addModel(id: unknown, displayName?: unknown): void {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) return;
    seen.add(id);
    candidates.push({
      provider,
      id,
      displayName: typeof displayName === "string" ? displayName : id
    });
  }

  function visit(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }

    if (typeof value !== "object" || value === null) {
      return;
    }

    const record = value as Record<string, unknown>;
    addModel(record.id ?? record.name ?? record.model, record.displayName ?? record.name);

    for (const child of Object.values(record)) {
      if (typeof child === "object" && child !== null) {
        visit(child);
      }
    }
  }

  visit(parsed);
  return candidates;
}
