#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { writeDefaultConfig, type InitConfigOptions, type InitConfigResult } from "./config/init.js";
import { loadGatewayConfig, type LoadGatewayConfigOptions, type LoadedGatewayConfig } from "./config/load.js";
import {
  isNodeTimerDelayMs,
  MAX_NODE_TIMER_DELAY_MS,
  type NormalizedGatewayConfig
} from "./config/schema.js";
import { doctorText, runDoctor, type DoctorReport, type DoctorResult } from "./doctor.js";
import { detachedWorkerSpawner, JobDispatcher } from "./jobs/dispatcher.js";
import { JobRepository } from "./jobs/repository.js";
import type { DurableJobRecord } from "./jobs/types.js";
import {
  computeJobPolicyRevision,
  LegacyV2ArtifactBootstrapIncompatibleError,
  parseInternalWorkerBootstrap
} from "./jobs/bootstrap.js";
import { runInternalDurableWorker } from "./execution/internalWorkerRuntime.js";
import { createGatewayServer, type GatewayServer } from "./server.js";
import { StateStore } from "./state/store.js";
import { CONTRACT_VERSION, type ProviderId } from "./contracts/index.js";
import { callAgentTool } from "./tools/agentTools.js";
import { callRequestTool, type RequestToolName } from "./tools/requestTools.js";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  stdin?: () => Promise<string>;
}

export type CliOperation =
  | "codex.generate_image"
  | "grok.x_search"
  | "grok.generate_image"
  | "grok.edit_image"
  | "grok.generate_video";

export interface CliRunRequest {
  config: NormalizedGatewayConfig;
  prompt: string;
  provider: ProviderId;
  operation?: CliOperation;
  limit?: number;
  aspectRatio?: string;
  image?: string;
  duration?: 6 | 10;
  model?: string;
  effort?: string;
  timeoutMs?: number;
  cwd: string;
}

export interface CliDependencies {
  loadConfig: (options: LoadGatewayConfigOptions) => Promise<LoadedGatewayConfig>;
  writeConfig: (options: InitConfigOptions) => Promise<InitConfigResult>;
  runDoctor: (options: {
    config: LoadedGatewayConfig["config"];
    configPath: string;
    loaded: boolean;
    valid: boolean;
  }) => Promise<DoctorResult>;
  startMcp: (options: { config: LoadedGatewayConfig["config"]; io: CliIo }) => Promise<void>;
  runOneShot?: (request: CliRunRequest) => Promise<Record<string, unknown>>;
  runInternalJobWorker?: (
    request: { jobId: string; fence: number },
    env: NodeJS.ProcessEnv
  ) => Promise<number>;
}

export interface CliMcpStartupDependencies {
  createRuntime: (options: { config: NormalizedGatewayConfig }) => GatewayServer;
  createTransport: () => Transport;
}

const defaultMcpStartupDependencies: CliMcpStartupDependencies = {
  createRuntime: options => createGatewayServer(options),
  createTransport: () => new StdioServerTransport()
};

export async function startMcpRuntime(
  config: NormalizedGatewayConfig,
  dependencies: CliMcpStartupDependencies = defaultMcpStartupDependencies
): Promise<void> {
  const runtime = dependencies.createRuntime({ config });
  await runtime.startup();
  try {
    await runtime.server.connect(dependencies.createTransport());
  } catch (error) {
    try { await runtime.close(); } catch { /* Preserve the transport connection error. */ }
    throw error;
  }
}

export async function readStandardInput(
  input: AsyncIterable<unknown> = process.stdin
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(Buffer.from(chunk as string | Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handoffTerminalSessionSuccessor(
  repository: JobRepository,
  terminal: DurableJobRecord,
  config: NormalizedGatewayConfig
): Promise<void> {
  const ownerId = `dispatcher:${process.pid}:${randomUUID()}`;
  const successor = repository.claimSessionSuccessor(terminal.jobId, ownerId);
  if (!successor) return;
  const dispatcher = new JobDispatcher(
    repository,
    detachedWorkerSpawner(fileURLToPath(import.meta.url)),
    { ownerId, config }
  );
  await dispatcher.handoffClaim(successor);
}

function defaultIo(): CliIo {
  return {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
    env: process.env,
    stdin: () => readStandardInput()
  };
}

export function providerScopedConfig(
  config: NormalizedGatewayConfig,
  provider: ProviderId,
  model?: string,
  effort?: string,
  operation?: CliOperation,
  timeoutMs?: number
): NormalizedGatewayConfig {
  const providers = { ...config.providers };
  for (const providerId of ["claude", "codex", "grok", "agy"] as const) {
    providers[providerId] = {
      ...providers[providerId],
      enabled: providerId === provider ? providers[providerId].enabled : false,
      ...(providerId === provider && model ? { model } : {}),
      ...(providerId === provider && effort ? { effort } : {})
    };
  }
  if (operation === "grok.x_search") {
    const { model: _model, effort: _effort, ...providerDefaultGrok } = providers.grok;
    providers.grok = providerDefaultGrok;
  }
  return {
    ...config,
    providers,
    ...(timeoutMs === undefined ? {} : {
      timeouts: { ...config.timeouts, requestMs: timeoutMs }
    }),
    ...(operation === "grok.x_search" ? {
      tools: {
        ...config.tools,
        experimental: [...new Set([...config.tools.experimental, operation])]
      }
    } : {})
  };
}

const CLI_REQUEST_TOOLS: Record<CliOperation, RequestToolName> = {
  "codex.generate_image": "codex_generate_image",
  "grok.x_search": "grok_x_search",
  "grok.generate_image": "grok_generate_image",
  "grok.edit_image": "grok_edit_image",
  "grok.generate_video": "grok_generate_video"
};

export function oneShotRequestInvocation(
  request: CliRunRequest,
  idempotencyKey: string
): { toolName: RequestToolName; arguments: Record<string, unknown> } {
  const operation = request.operation;
  if (!operation) throw new Error("A one-shot request operation is required.");

  let args: Record<string, unknown>;
  if (operation === "grok.x_search") {
    args = {
      query: request.prompt,
      ...(request.limit === undefined ? {} : { limit: request.limit }),
      idempotencyKey
    };
  } else if (operation === "codex.generate_image") {
    args = {
      prompt: request.prompt,
      ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
      workingDir: request.cwd,
      idempotencyKey
    };
  } else if (operation === "grok.generate_image") {
    args = {
      prompt: request.prompt,
      ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
      idempotencyKey
    };
  } else if (operation === "grok.edit_image") {
    args = { prompt: request.prompt, image: request.image, idempotencyKey };
  } else {
    args = {
      prompt: request.prompt,
      ...(request.image === undefined ? {} : { image: request.image }),
      ...(request.duration === undefined ? {} : { duration: request.duration }),
      idempotencyKey
    };
  }
  return { toolName: CLI_REQUEST_TOOLS[operation], arguments: args };
}

async function runOneShot(request: CliRunRequest): Promise<Record<string, unknown>> {
  const previousCwd = process.cwd();
  process.chdir(request.cwd);
  // A manual one-shot call needs only the selected provider. Starting discovery
  // for every configured provider multiplies unrelated health-probe timeouts.
  const scopedConfig = providerScopedConfig(
    request.config,
    request.provider,
    request.model,
    request.effort,
    request.operation,
    request.timeoutMs
  );
  const cancellation = new AbortController();
  const runtime = createGatewayServer({
    config: scopedConfig,
    signal: cancellation.signal
  });
  let interrupted: NodeJS.Signals | undefined;
  let shutdown: Promise<void> | undefined;
  const interrupt = (signal: NodeJS.Signals): void => {
    if (interrupted) return;
    interrupted = signal;
    shutdown = runtime.cancelActiveWorkers();
    cancellation.abort(signal);
    void shutdown.catch(() => undefined);
  };
  const sigterm = (): void => interrupt("SIGTERM");
  const sigint = (): void => interrupt("SIGINT");
  process.on("SIGTERM", sigterm);
  process.on("SIGINT", sigint);
  try {
    await runtime.startup();
    if (interrupted) {
      return {
        contractVersion: CONTRACT_VERSION, requestId: randomUUID(), operation: "agent_run",
        provider: request.provider, ok: false, code: "cancelled", phase: "execution",
        message: "One-shot invocation was interrupted before submission.", retryable: false,
        warnings: [], artifact: null
      };
    }
    const invocation = request.operation
      ? oneShotRequestInvocation(request, `cli:${request.operation}:${randomUUID()}`)
      : undefined;
    const result = invocation
      ? await callRequestTool(invocation.toolName, invocation.arguments, {
          config: scopedConfig,
          resolveExecutionService: () => runtime.executionService
        })
      : await callAgentTool("agent_run", {
          prompt: request.prompt,
          responseMode: "sync",
          routingMode: "manual",
          provider: request.provider,
          ...(request.model ? { model: request.model } : {}),
          ...(request.effort ? { effort: request.effort } : {}),
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
          // Keep the public one-shot input aligned with MCP: all providers
          // receive the canonical cwd, while Codex retains its native alias.
          cwd: request.cwd,
          ...(request.provider === "codex" ? { arguments: { workingDir: request.cwd } } : {})
        }, {
          resolveExecutionService: () => runtime.executionService,
          resolveSessionService: () => runtime.sessionService,
          resolveJobRepository: () => runtime.jobRepository
        });
    const payload = canonicalPayloadFromToolResult(result);
    return payload;
  } finally {
    await shutdown?.catch(() => undefined);
    await runtime.close().catch(() => undefined);
    process.off("SIGTERM", sigterm);
    process.off("SIGINT", sigint);
    process.chdir(previousCwd);
  }
}

export function canonicalPayloadFromToolResult(result: {
  structuredContent?: unknown;
  content?: unknown;
}): Record<string, unknown> {
    const payload = result.structuredContent;
    if (!payload || Array.isArray(payload) || typeof payload !== "object") {
      if (Array.isArray(result.content) && result.content.length === 1) {
        const item = result.content[0];
        if (item && typeof item === "object" && !Array.isArray(item) &&
            (item as Record<string, unknown>).type === "text" &&
            typeof (item as Record<string, unknown>).text === "string") {
          let parsed: unknown;
          try {
            parsed = JSON.parse((item as Record<string, unknown>).text as string);
          } catch {
            throw new Error("Gateway one-shot text payload is not canonical JSON.");
          }
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        }
      }
      throw new Error("Gateway one-shot result has no canonical payload.");
    }
    return payload as Record<string, unknown>;
}

const defaultDependencies: CliDependencies = {
  loadConfig: options => loadGatewayConfig(options),
  writeConfig: options => writeDefaultConfig(options),
  runDoctor: async options => {
    const store = StateStore.open({
      path: join(options.config.stateBaseDir, "state.sqlite"),
      backupDirectory: join(options.config.stateBaseDir, "backups")
    });
    try {
      return await runDoctor({
        ...options,
        jobRepository: new JobRepository(store),
        liveProbe: true
      });
    } finally {
      store.close();
    }
  },
  startMcp: async ({ config }) => startMcpRuntime(config),
  runOneShot,
  runInternalJobWorker: async ({ jobId, fence }, env) => {
    let bootstrap;
    try {
      bootstrap = parseInternalWorkerBootstrap(env);
    } catch (error) {
      if (!(error instanceof LegacyV2ArtifactBootstrapIncompatibleError)) throw error;
      const store = StateStore.open({
        path: error.statePath,
        backupDirectory: join(dirname(error.statePath), "backups")
      });
      try {
        const repository = new JobRepository(store);
        const ownerId = `worker:${process.pid}:${randomUUID()}`;
        repository.exchangeForWorkerLease(jobId, fence, ownerId);
        repository.incompatible(jobId, fence, ownerId);
        return 0;
      } finally {
        store.close();
      }
    }
    const loaded = bootstrap ?? await loadGatewayConfig({ env });
    const locatedStatePath = bootstrap?.statePath;
    const policyRevision = bootstrap?.policyRevision ?? computeJobPolicyRevision(loaded.config);
    const store = StateStore.open({
      path: locatedStatePath ?? join(loaded.config.stateBaseDir, "state.sqlite"),
      backupDirectory: locatedStatePath
        ? join(dirname(locatedStatePath), "backups")
        : join(loaded.config.stateBaseDir, "backups")
    });
    try {
      const repository = new JobRepository(store);
      const terminal = await runInternalDurableWorker({
        jobId,
        fence,
        config: loaded.config,
        policyRevision,
        repository,
        ownerId: `worker:${process.pid}:${randomUUID()}`
      });
      await handoffTerminalSessionSuccessor(repository, terminal, loaded.config);
      return 0;
    } finally {
      store.close();
    }
  }
};

function usage(): string {
  return [
    "Usage: agent-cli-gateway [doctor|init|run|help]",
    "",
    "No arguments starts the stdio MCP server.",
    "",
    "Commands:",
    "  doctor [--config PATH] [--json]   Check Node, config, and provider CLIs",
    "  init [--config PATH] [--force]    Write a minimal optional config file",
    "  run --provider ID [options]        Run one prompt from stdin and print canonical JSON",
    "    --cwd PATH --config PATH",
    "    --model ID --effort LEVEL          Ordinary agent run only (not media operations)",
    "    --timeout-ms N                    Per-job execution budget in milliseconds",
    "    --operation grok.x_search --limit 1..25",
    "    --operation codex.generate_image|grok.generate_image [--aspect-ratio W:H]",
    "    --operation grok.edit_image --image PATH",
    "    --operation grok.generate_video [--image PATH] [--duration 6|10]",
    "  help                              Show this help",
    ""
  ].join("\n");
}

const RUN_PROVIDERS = new Set<ProviderId>(["claude", "codex", "grok", "agy"]);
const CLI_OPERATIONS = new Set<CliOperation>(Object.keys(CLI_REQUEST_TOOLS) as CliOperation[]);
const MEDIA_OPERATIONS = new Set<CliOperation>([
  "codex.generate_image",
  "grok.generate_image",
  "grok.edit_image",
  "grok.generate_video"
]);
const OPERATION_PROVIDERS: Record<CliOperation, ProviderId> = {
  "codex.generate_image": "codex",
  "grok.x_search": "grok",
  "grok.generate_image": "grok",
  "grok.edit_image": "grok",
  "grok.generate_video": "grok"
};

function runProviderFromArgs(argv: string[]): ProviderId | undefined {
  const index = argv.indexOf("--provider");
  const value = index >= 0 ? argv[index + 1] : undefined;
  return RUN_PROVIDERS.has(value as ProviderId) ? value as ProviderId : undefined;
}

function publicOperationName(operation?: CliOperation): string {
  return operation ? CLI_REQUEST_TOOLS[operation] : "agent_run";
}

function runFailure(
  message: string,
  code = "unsupported_field",
  provider?: ProviderId,
  operation?: CliOperation,
  retryable = false
): Record<string, unknown> {
  return {
    contractVersion: CONTRACT_VERSION,
    requestId: randomUUID(),
    operation: publicOperationName(operation),
    ...(provider ? { provider } : {}),
    ok: false,
    code,
    phase: "cli",
    message,
    retryable,
    warnings: [],
    artifact: null
  };
}

class CliInputError extends Error {
  constructor(cause: unknown) {
    super(`stdin transport failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "CliInputError";
  }
}

async function readRunPrompt(io: CliIo): Promise<string | undefined> {
  try {
    return (await io.stdin?.())?.trim();
  } catch (error) {
    throw new CliInputError(error);
  }
}

function assertRunOptions(argv: string[]): void {
  const allowed = new Set([
    "--provider",
    "--operation",
    "--limit",
    "--aspect-ratio",
    "--image",
    "--duration",
    "--model",
    "--effort",
    "--timeout-ms",
    "--cwd",
    "--config"
  ]);
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!flag || !allowed.has(flag)) throw optionError(`Unknown run option: ${flag ?? "<missing>"}`);
    if (argv[index + 1] === undefined || argv[index + 1]!.startsWith("-")) {
      throw optionError(`Missing value for ${flag}`);
    }
  }
}

function unknownCommand(command: string): string {
  return `Unknown command: ${command}\n${usage()}`;
}

function optionError(message: string): Error {
  return new Error(`${message}\n${usage()}`);
}

function optionValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) {
    return undefined;
  }

  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw optionError(`Missing value for ${name}`);
  }

  return value;
}

function runtimeErrorReport(path: string, loaded: boolean, message: string): DoctorReport {
  return {
    ok: false,
    status: "runtime_error",
    node: {
      version: `v${process.versions.node}`,
      supported: true
    },
    config: {
      path,
      loaded,
      valid: false,
      error: message
    },
    executionMode: "compatibility",
    providers: [],
    nextSteps: [message],
    warnings: [message]
  };
}

async function runMcp(io: CliIo, deps: CliDependencies): Promise<number> {
  const loaded = await deps.loadConfig({ env: io.env });
  await deps.startMcp({ config: loaded.config, io });
  return 0;
}

export async function main(
  argv: string[] = process.argv.slice(2),
  io: CliIo = defaultIo(),
  deps: CliDependencies = defaultDependencies
): Promise<number> {
  const command = argv[0];

  try {
    if (!command) {
      return await runMcp(io, deps);
    }

    if (command === "doctor") {
      const configPath = optionValue(argv, "--config");
      try {
        const loaded = await deps.loadConfig({
          path: configPath,
          env: io.env
        });
        const result = await deps.runDoctor({
          config: loaded.config,
          configPath: loaded.path,
          loaded: loaded.loaded,
          valid: loaded.valid
        });

        if (argv.includes("--json")) {
          io.stdout(`${JSON.stringify(result.report, null, 2)}\n`);
        } else {
          io.stdout(doctorText(result.report));
        }

        return result.exitCode;
      } catch (error) {
        if (argv.includes("--json")) {
          const path = configPath ?? io.env.AGENT_CLI_GATEWAY_CONFIG ?? "";
          io.stdout(
            `${JSON.stringify(
              runtimeErrorReport(path, false, error instanceof Error ? error.message : String(error)),
              null,
              2
            )}\n`
          );
          return 2;
        }
        throw error;
      }
    }

    if (command === "run") {
      try {
        assertRunOptions(argv);
        const providerValue = optionValue(argv, "--provider");
        if (!providerValue || !RUN_PROVIDERS.has(providerValue as ProviderId)) {
          throw optionError("run requires --provider claude|codex|grok|agy");
        }
        const provider = providerValue as ProviderId;
        const operationValue = optionValue(argv, "--operation");
        if (operationValue !== undefined && !CLI_OPERATIONS.has(operationValue as CliOperation)) {
          throw optionError(`unsupported run operation: ${operationValue}`);
        }
        const operation = operationValue as CliOperation | undefined;
        if (operation !== undefined && OPERATION_PROVIDERS[operation] !== provider) {
          throw optionError(`--operation ${operation} requires --provider ${OPERATION_PROVIDERS[operation]}`);
        }
        const limitValue = optionValue(argv, "--limit");
        const limit = limitValue === undefined ? undefined : Number(limitValue);
        if (limitValue !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 25)) {
          throw optionError("--limit must be an integer from 1 to 25");
        }
        if (limit !== undefined && operation !== "grok.x_search") {
          throw optionError("--limit requires --operation grok.x_search");
        }
        const aspectRatio = optionValue(argv, "--aspect-ratio");
        if (aspectRatio !== undefined &&
            operation !== "codex.generate_image" && operation !== "grok.generate_image") {
          throw optionError("--aspect-ratio requires an image-generation operation");
        }
        if (aspectRatio !== undefined && !/^[1-9]\d{0,2}:[1-9]\d{0,2}$/u.test(aspectRatio)) {
          throw optionError("--aspect-ratio must use W:H with positive integers");
        }
        const imageValue = optionValue(argv, "--image");
        if (imageValue !== undefined &&
            operation !== "grok.edit_image" && operation !== "grok.generate_video") {
          throw optionError("--image requires --operation grok.edit_image or grok.generate_video");
        }
        if (operation === "grok.edit_image" && imageValue === undefined) {
          throw optionError("--operation grok.edit_image requires --image PATH");
        }
        const image = imageValue === undefined ? undefined : realpathSync(imageValue);
        const durationValue = optionValue(argv, "--duration");
        const duration = durationValue === undefined ? undefined : Number(durationValue);
        if (durationValue !== undefined && operation !== "grok.generate_video") {
          throw optionError("--duration requires --operation grok.generate_video");
        }
        if (duration !== undefined && duration !== 6 && duration !== 10) {
          throw optionError("--duration must be 6 or 10");
        }
        const timeoutValue = optionValue(argv, "--timeout-ms");
        const timeoutMs = timeoutValue === undefined ? undefined : Number(timeoutValue);
        if (timeoutValue !== undefined && !isNodeTimerDelayMs(timeoutMs)) {
          throw optionError(`--timeout-ms must be a positive safe integer no greater than ${MAX_NODE_TIMER_DELAY_MS}`);
        }
        if (operation !== undefined && MEDIA_OPERATIONS.has(operation) &&
            (optionValue(argv, "--model") !== undefined || optionValue(argv, "--effort") !== undefined)) {
          throw optionError("media operations use the provider media skill and do not accept --model or --effort");
        }
        if (operation === "grok.x_search" &&
            (optionValue(argv, "--model") !== undefined || optionValue(argv, "--effort") !== undefined)) {
          throw optionError("grok.x_search uses the provider default and does not accept --model or --effort");
        }
        const prompt = await readRunPrompt(io);
        if (!prompt) throw optionError("run requires a non-empty prompt on stdin");
        const cwd = realpathSync(optionValue(argv, "--cwd") ?? process.cwd());
        const loaded = await deps.loadConfig({ path: optionValue(argv, "--config"), env: io.env });
        const payload = await (deps.runOneShot ?? runOneShot)({
          config: loaded.config,
          prompt,
          provider,
          ...(operation === undefined ? {} : { operation }),
          ...(limit === undefined ? {} : { limit }),
          ...(aspectRatio === undefined ? {} : { aspectRatio }),
          ...(image === undefined ? {} : { image }),
          ...(duration === undefined ? {} : { duration: duration as 6 | 10 }),
          ...(optionValue(argv, "--model") ? { model: optionValue(argv, "--model") } : {}),
          ...(optionValue(argv, "--effort") ? { effort: optionValue(argv, "--effort") } : {}),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          cwd
        });
        io.stdout(`${JSON.stringify(payload)}\n`);
        return payload.ok === true ? 0 : 1;
      } catch (error) {
        const provider = runProviderFromArgs(argv);
        const operationIndex = argv.indexOf("--operation");
        const operationValue = operationIndex >= 0 ? argv[operationIndex + 1] : undefined;
        const operation = operationValue !== undefined && CLI_OPERATIONS.has(operationValue as CliOperation)
          ? operationValue as CliOperation
          : undefined;
        const inputFailure = error instanceof CliInputError;
        io.stdout(`${JSON.stringify(runFailure(
          error instanceof Error ? error.message : String(error),
          inputFailure ? "provider_failure" : "unsupported_field",
          provider,
          operation,
          inputFailure
        ))}\n`);
        return 2;
      }
    }

    if (command === "init") {
      const result = await deps.writeConfig({
        path: optionValue(argv, "--config"),
        force: argv.includes("--force")
      });
      io.stdout(result.created ? `Created ${result.path}\n` : `Config already exists: ${result.path}\n`);
      return 0;
    }

    if (command === "internal-job-worker") {
      const jobId = optionValue(argv, "--job-id");
      const fenceValue = optionValue(argv, "--fence");
      const fence = Number(fenceValue);
      if (!jobId || !Number.isSafeInteger(fence) || fence < 1 || !deps.runInternalJobWorker) {
        throw new Error("Invalid internal job worker invocation");
      }
      return await deps.runInternalJobWorker({ jobId, fence }, io.env);
    }

    if (command === "--help" || command === "-h" || command === "help") {
      io.stdout(usage());
      return 0;
    }

    io.stderr(unknownCommand(command));
    return 2;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

export function isCliEntrypoint(moduleUrl: string, argvPath?: string): boolean {
  if (!argvPath) {
    return false;
  }

  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argvPath);
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url, process.argv[1])) {
  main().then(code => {
    process.exitCode = code;
  });
}
