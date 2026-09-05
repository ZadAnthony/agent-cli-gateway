import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFile, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { normalizeGatewayConfig } from "../config/schema.js";
import type { BinaryIdentity, DiscoverySnapshot, ProviderDiscovery } from "../discovery/types.js";
import { runInternalDurableWorkerForTest } from "../execution/internalWorkerRuntime.js";
import { EventRepository } from "../events/repository.js";
import { computeJobPolicyRevision } from "../jobs/bootstrap.js";
import { JobRepository } from "../jobs/repository.js";
import { PROVIDER_ADAPTER_REVISION } from "../jobs/runtimeRevisions.js";
import type { WorkerSpawnRequest } from "../jobs/types.js";
import { driverEnforcementMatrix } from "../policy/enforcementMatrix.js";
import { runOwnedProcess } from "../process/runner.js";
import type { ProviderDriver } from "../providers/drivers/types.js";
import { createGatewayServer, type ExecutionBoundProviderSpec } from "../server.js";
import { SessionRepository } from "../sessions/repository.js";
import { SessionService } from "../sessions/service.js";
import { StateStore } from "../state/store.js";
import type { ProviderId, PreparedCommand } from "../types.js";
import { VerifiedDriverCatalog } from "../execution/verifiedDriverCatalog.js";

export const CLIENT_SMOKE_SERVER_ENV = "AGENT_CLI_GATEWAY_CLIENT_SMOKE_SERVER";
const CLIENT_SMOKE_WORKER_ENV = "AGENT_CLI_GATEWAY_CLIENT_SMOKE_WORKER";
const CLIENT_SMOKE_WORKER_JOB_ENV = "AGENT_CLI_GATEWAY_CLIENT_SMOKE_WORKER_JOB";
const CLIENT_SMOKE_WORKER_FENCE_ENV = "AGENT_CLI_GATEWAY_CLIENT_SMOKE_WORKER_FENCE";
const CLIENT_SMOKE_RENDEZVOUS_ENV = "AGENT_CLI_GATEWAY_SMOKE_RENDEZVOUS";

export interface ClientConfigurationProfile {
  client: "claude_code" | "claude_desktop" | "codex";
  transport: "stdio";
  command: string;
  args: string[];
  installation: "cli_registration" | "manual_configuration";
}

export interface ClientConfigurationVerification {
  ok: boolean;
  issues: string[];
}

export function clientConfigurationProfiles(): ClientConfigurationProfile[] {
  return [
    {
      client: "claude_code",
      transport: "stdio",
      command: "agent-cli-gateway",
      args: [],
      installation: "cli_registration"
    },
    {
      client: "claude_desktop",
      transport: "stdio",
      command: "agent-cli-gateway",
      args: [],
      installation: "manual_configuration"
    },
    {
      client: "codex",
      transport: "stdio",
      command: "agent-cli-gateway",
      args: [],
      installation: "cli_registration"
    }
  ];
}

export function verifyClientConfiguration(
  profile: ClientConfigurationProfile
): ClientConfigurationVerification {
  const issues: string[] = [];
  if (profile.transport !== "stdio") issues.push("transport_must_be_stdio");
  if (profile.command !== "agent-cli-gateway") issues.push("command_must_be_direct_gateway_binary");
  if (profile.args.length !== 0) issues.push("gateway_requires_zero_arguments_for_mcp");
  if (profile.command.includes("/") || profile.args.some(value => value.includes(process.cwd()))) {
    issues.push("configuration_must_not_capture_checkout_paths");
  }
  if (["sh", "bash", "zsh", "cmd", "powershell", "pwsh"].includes(profile.command)) {
    issues.push("shell_wrappers_can_corrupt_stdio");
  }
  return { ok: issues.length === 0, issues };
}

export async function waitForTerminalJob(
  client: Client,
  jobId: string,
  timeoutMs = 15_000
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await client.callTool({ name: "job_status", arguments: { jobId } });
    const structured = result.structuredContent as {
      ok?: boolean;
      value?: { job?: { state?: string } };
      job?: { state?: string };
    } | undefined;
    const state = structured?.value?.job?.state ?? structured?.job?.state;
    if (state && ["succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"].includes(state)) {
      return state;
    }
    await delay(25);
  }
  throw new Error(`client_smoke_job_timeout:${jobId}`);
}

function missingProvider(provider: ProviderId): ProviderDiscovery {
  return {
    provider,
    binary: "missing",
    authentication: "unknown",
    catalog: "unknown",
    requestedModel: "unknown",
    policy: "eligible",
    requestEligibility: "unknown",
    fingerprints: {},
    models: [],
    evidence: [],
    warnings: []
  };
}

function exactProvider(
  provider: "claude" | "codex" | "agy",
  binaryIdentity: BinaryIdentity
): ProviderDiscovery {
  return {
    provider,
    binary: "present",
    authentication: "ready",
    catalog: "ready",
    requestedModel: "unknown",
    policy: "eligible",
    requestEligibility: "eligible",
    binaryIdentity: { ...binaryIdentity },
    fingerprints: {},
    models: [],
    evidence: [],
    warnings: []
  };
}

async function appendLedger(ledgerPath: string, value: Record<string, unknown>): Promise<void> {
  await appendFile(ledgerPath, `${JSON.stringify(value)}\n`, "utf8");
}

async function waitForRendezvous(path: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error("client_smoke_rendezvous_cancelled");
    try {
      await readFile(path, "utf8");
      return;
    } catch {
      await delay(10);
    }
  }
  throw new Error("client_smoke_rendezvous_timeout");
}

function preparedPrompt(command: PreparedCommand): string {
  const prompt = command.argv[2];
  if (!prompt) throw new Error("client_smoke_prompt_missing");
  return prompt;
}

function smokeDriver(
  provider: "claude" | "codex" | "agy",
  binarySha256: string,
  ledgerPath: string,
  config: ReturnType<typeof normalizeGatewayConfig>,
  rendezvousPath: string | undefined
): ProviderDriver {
  const isAgy = provider === "agy";
  const isCodex = provider === "codex";
  const driverId = isAgy ? "agy.headless" : isCodex ? "codex.exec_review" : "claude.headless";
  const revision = `${driverId}-v1`;
  const descriptorHash = `${driverId}-task18-smoke-descriptor`;
  const operationIds = isAgy
    ? ["agy.resume_session"]
    : isCodex ? ["codex.request", "codex.fork_session"] : ["claude.request"];
  const access = structuredClone(driverEnforcementMatrix[driverId].descriptor);
  if (isCodex) {
    access.supports = {
      ...access.supports,
      workspaceScope: ["workspace", "workspace_plus"],
      sandboxStrength: ["none", "provider_policy", "os_enforced"],
      writableRoots: "os_sandbox"
    };
  }
  return {
    descriptor: {
      provider,
      driverId,
      revision,
      driverMaturity: "stable",
      operations: operationIds.map(operationId => ({ operationId, maturity: "stable", disposition: "exposed" })),
      supportedBuilds: [{
        platform: process.platform,
        architecture: process.arch,
        binarySha256,
        adapterRevision: PROVIDER_ADAPTER_REVISION
      }],
      model: { nativeFallbackControl: isAgy ? "unknown" : "suppressed", actualModelVerification: false },
      persistenceSuppression: isAgy ? "unavailable" : "unknown",
      access,
      sessions: {
        callerSuppliedId: true,
        gatewayCreated: !isAgy,
        nativeIdCapture: isCodex,
        fork: isCodex
      },
      ephemeralCrashContainment: "unverified",
      evidence: { descriptorHash, observedAt: "2026-07-14T00:00:00.000Z" }
    },
    discover: async context => ({
      provider,
      driverId,
      revision,
      supported: context.snapshot.providers[provider].binaryIdentity?.sha256 === binarySha256,
      evidenceHashes: [descriptorHash, binarySha256]
    }),
    prepare: async spec => {
      const bound = spec as ExecutionBoundProviderSpec;
      const prompt = bound.executionBinding.arguments.prompt;
      if (typeof prompt !== "string") throw new Error("client_smoke_prompt_missing");
      return {
        kind: "process",
        command: {
          executable: process.execPath,
          argv: ["-e", "setTimeout(() => process.exit(0), 120)", prompt],
          cwd: spec.executionCwd,
          env: {},
          timeoutMs: config.timeouts.requestMs,
          maxOutputBytes: config.output.maxBytes,
          stdin: "ignore",
          expectedOutputFormat: "text"
        }
      };
    },
    execute: async (invocation, _sink, signal, processHost) => {
      if (!processHost) throw new Error("client_smoke_process_host_required");
      const key = preparedPrompt(invocation.command);
      await appendLedger(ledgerPath, { phase: "start", key, provider, pid: process.pid, at: Date.now() });
      if (rendezvousPath) await waitForRendezvous(rendezvousPath, signal);
      const completed = await runOwnedProcess(invocation.command, processHost.processOptions(signal));
      if (completed.exitCode !== 0 || !completed.termination.closeConfirmed) {
        throw new Error("client_smoke_owned_process_failed");
      }
      await appendLedger(ledgerPath, { phase: "end", key, provider, pid: process.pid, at: Date.now() });
      return { value: { text: `smoke:${key}` }, events: [] };
    },
    normalize: async (raw, normalizedOperationId) => ({
      provider,
      driverId,
      operationId: normalizedOperationId,
      text: (raw.value as { text: string }).text,
      ...(isCodex && normalizedOperationId === "codex.fork_session"
        ? { nativeSessionId: "task18-smoke-codex-forked-conversation" }
        : {}),
      warnings: []
    })
  };
}

interface SmokeRuntimeFixture {
  readonly stateBaseDir: string;
  readonly ledgerPath: string;
  readonly workspaceIdentity: string;
  readonly config: ReturnType<typeof normalizeGatewayConfig>;
  readonly snapshot: DiscoverySnapshot;
  readonly drivers: readonly ProviderDriver[];
}

async function smokeRuntimeFixture(): Promise<SmokeRuntimeFixture> {
  const stateBaseDir = process.env.AGENT_CLI_GATEWAY_SMOKE_STATE_DIR;
  const ledgerPath = process.env.AGENT_CLI_GATEWAY_SMOKE_LEDGER;
  const cwd = process.env.AGENT_CLI_GATEWAY_SMOKE_CWD;
  if (!stateBaseDir || !ledgerPath || !cwd) {
    throw new Error("client_smoke_environment_incomplete");
  }
  const workspaceCwd = await realpath(cwd);
  const workspaceIdentity = `sha256:${createHash("sha256").update(workspaceCwd, "utf8").digest("hex")}`;
  const executable = await realpath(process.execPath);
  const [binaryContents, binaryMetadata] = await Promise.all([readFile(executable), stat(executable)]);
  const binarySha256 = createHash("sha256").update(binaryContents).digest("hex");
  const binaryIdentity: BinaryIdentity = {
    realpath: executable,
    version: `node ${process.versions.node}`,
    size: binaryMetadata.size,
    mtimeMs: binaryMetadata.mtimeMs,
    sha256: binarySha256
  };
  const snapshot: DiscoverySnapshot = {
    revision: "task18-client-smoke-discovery",
    observedAt: "2026-07-14T00:00:00.000Z",
    providers: {
      claude: exactProvider("claude", binaryIdentity),
      codex: exactProvider("codex", binaryIdentity),
      grok: missingProvider("grok"),
      agy: exactProvider("agy", binaryIdentity)
    }
  };
  const config = normalizeGatewayConfig({
    version: 2,
    stateBaseDir,
    // This shared-process fixture exercises advanced facades including
    // agent_fork; make that test-only surface choice explicit.
    tools: { surface: "full" },
    providers: {
      claude: { binary: process.execPath },
      codex: { binary: process.execPath },
      grok: { binary: process.execPath },
      agy: { binary: process.execPath }
    }
  });
  const rendezvousPath = process.env[CLIENT_SMOKE_RENDEZVOUS_ENV];
  return {
    stateBaseDir,
    ledgerPath,
    workspaceIdentity,
    config,
    snapshot,
    drivers: [
      smokeDriver("claude", binarySha256, ledgerPath, config, rendezvousPath),
      smokeDriver("codex", binarySha256, ledgerPath, config, rendezvousPath),
      smokeDriver("agy", binarySha256, ledgerPath, config, rendezvousPath)
    ]
  };
}

/**
 * The ordinary server keeps a detached handoff boundary. This fixture needs
 * its injected drivers on the other side of that boundary, so it starts the
 * existing test worker assembly in a tracked child process instead of falling
 * back to the server's synchronous injected-driver seam.
 */
async function spawnSmokeWorker(request: WorkerSpawnRequest): Promise<void> {
  const modulePath = fileURLToPath(import.meta.url);
  const checkout = join(dirname(modulePath), "..", "..");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", modulePath], {
      cwd: checkout,
      detached: false,
      stdio: "ignore",
      env: {
        ...process.env,
        ...request.env,
        [CLIENT_SMOKE_WORKER_ENV]: "1",
        [CLIENT_SMOKE_WORKER_JOB_ENV]: request.jobId,
        [CLIENT_SMOKE_WORKER_FENCE_ENV]: String(request.fence)
      }
    });
    const onError = (error: Error) => reject(error);
    child.once("error", onError);
    child.once("spawn", () => {
      child.off("error", onError);
      // Keep the child referenced: fixture server shutdown waits for any
      // handed-off test turn to close instead of orphaning it.
      child.on("error", () => undefined);
      resolve();
    });
  });
}

async function runClientSmokeWorker(): Promise<void> {
  const jobId = process.env[CLIENT_SMOKE_WORKER_JOB_ENV];
  const fence = Number(process.env[CLIENT_SMOKE_WORKER_FENCE_ENV]);
  if (!jobId || !Number.isSafeInteger(fence) || fence < 1) {
    throw new Error("client_smoke_worker_arguments_invalid");
  }
  const fixture = await smokeRuntimeFixture();
  const store = StateStore.open({
    path: join(fixture.stateBaseDir, "state.sqlite"),
    backupDirectory: join(fixture.stateBaseDir, "backups")
  });
  try {
    const repository = new JobRepository(store);
    const catalog = new VerifiedDriverCatalog({
      config: fixture.config,
      resolveDrivers: () => fixture.drivers
    });
    await catalog.verify(fixture.snapshot);
    await runInternalDurableWorkerForTest({
      jobId,
      fence,
      config: fixture.config,
      policyRevision: computeJobPolicyRevision(fixture.config),
      repository,
      ownerId: `client-smoke-worker:${process.pid}`
    }, {
      discovery: { current: () => fixture.snapshot },
      catalog,
      sessionService: new SessionService(new SessionRepository(store)),
      eventRepository: new EventRepository(store)
    });
  } finally {
    store.close();
  }
}

async function runClientSmokeServer(): Promise<void> {
  const fixture = await smokeRuntimeFixture();
  const runtime = createGatewayServer({
    config: fixture.config,
    discovery: {
      startup: async () => fixture.snapshot,
      current: () => fixture.snapshot
    } as never,
    executionDrivers: fixture.drivers,
    workerSpawner: spawnSmokeWorker
  });
  await runtime.startup();
  if (!runtime.sessionService?.get("task18-smoke-agy-session")) {
    runtime.sessionService?.create({
      gatewaySessionId: "task18-smoke-agy-session",
      provider: "agy",
      nativeConversationId: "task18-shared-native-conversation",
      nativeIdentityVerified: true,
      driverId: "agy.headless",
      workspaceIdentity: fixture.workspaceIdentity,
      modelPolicy: "provider_default",
      requestedModel: null,
      actualModel: null,
      effort: null,
      executionAccessProfile: {
        workspaceScope: "workspace",
        memory: "native",
        sandboxStrength: "none",
        sideEffect: "external_write"
      },
      policyRevision: "task18-smoke-policy",
      providerFingerprint: "agy.headless-task18-smoke-descriptor",
      contextManifestId: "task18-smoke-context",
      sensitivity: "internal",
      origin: "known_native"
    });
  }
  if (!runtime.sessionService?.get("task18-smoke-agy-alias-session")) {
    runtime.sessionService?.create({
      gatewaySessionId: "task18-smoke-agy-alias-session",
      provider: "agy",
      nativeConversationId: "task18-shared-native-conversation",
      nativeIdentityVerified: true,
      driverId: "agy.headless",
      workspaceIdentity: fixture.workspaceIdentity,
      modelPolicy: "provider_default",
      requestedModel: null,
      actualModel: null,
      effort: null,
      executionAccessProfile: {
        workspaceScope: "workspace",
        memory: "native",
        sandboxStrength: "none",
        sideEffect: "external_write"
      },
      policyRevision: "task18-smoke-policy",
      providerFingerprint: "agy.headless-task18-smoke-descriptor",
      contextManifestId: "task18-smoke-context",
      sensitivity: "internal",
      origin: "known_native"
    });
  }
  if (!runtime.sessionService?.get("task18-smoke-codex-session")) {
    runtime.sessionService?.create({
      gatewaySessionId: "task18-smoke-codex-session",
      provider: "codex",
      nativeConversationId: "task18-shared-native-conversation",
      nativeIdentityVerified: true,
      driverId: "codex.exec_review",
      workspaceIdentity: fixture.workspaceIdentity,
      modelPolicy: "provider_default",
      requestedModel: null,
      actualModel: null,
      effort: null,
      executionAccessProfile: {
        workspaceScope: "workspace",
        memory: "session_only",
        sandboxStrength: "provider_policy",
        sideEffect: "workspace_write"
      },
      policyRevision: "task18-smoke-policy",
      providerFingerprint: "codex.exec_review-task18-smoke-descriptor",
      contextManifestId: "task18-smoke-context",
      sensitivity: "internal",
      origin: "known_native"
    });
  }
  await runtime.server.connect(new StdioServerTransport());
}

if (process.env[CLIENT_SMOKE_WORKER_ENV] === "1") {
  runClientSmokeWorker().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
} else if (process.env[CLIENT_SMOKE_SERVER_ENV] === "1") {
  runClientSmokeServer().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
