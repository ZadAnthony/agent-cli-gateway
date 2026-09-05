import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { main, providerScopedConfig, type CliDependencies } from "../src/cli.js";
import { normalizeGatewayConfig, normalizeQueuedV1GatewayConfig } from "../src/config/schema.js";
import { MemoryDiscoveryCache } from "../src/discovery/cache.js";
import { runDoctor } from "../src/doctor.js";
import { detachedWorkerSpawner, JobDispatcher } from "../src/jobs/dispatcher.js";
import {
  computeJobPolicyRevision,
  computeExecutionConfigRevision,
  createInternalWorkerBootstrapEnv,
  executionConfigProjection,
  INTERNAL_WORKER_CONFIG_ENV,
  INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV,
  INTERNAL_WORKER_STATE_PATH_ENV,
  LegacyV2ArtifactBootstrapIncompatibleError,
  parseInternalWorkerBootstrap
} from "../src/jobs/bootstrap.js";
import { canonicalJson } from "../src/jobs/idempotency.js";
import { JobRepository } from "../src/jobs/repository.js";
import { StateStore } from "../src/state/store.js";
import { createGatewayServer } from "../src/server.js";
import { callAgentTool } from "../src/tools/agentTools.js";
import type { WorkerSpawnRequest } from "../src/jobs/types.js";
import { openFixtureStateStore } from "../src/state/testing.js";

function operation(suffix: string, overrides: Record<string, unknown> = {}) {
  return {
    operationSpec: {
      version: 1 as const,
      operationId: "codex.request",
      provider: "codex" as const,
      driverId: "codex.exec",
      routeDecisionId: `decision-${suffix}`,
      contextManifestId: `context-${suffix}`,
      policyRevision: "policy-1",
      payloadId: `payload-${suffix}`,
      argumentDigest: `sha256:${suffix}`
    },
    requestHash: `sha256:request-${suffix}`,
    sensitivity: "internal" as const,
    payload: { prompt: suffix },
    ...overrides
  };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("observable condition timed out");
}

function waitForChild(child: ReturnType<typeof spawn>): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", chunk => { stdout += chunk.toString(); });
  child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
}

describe("JobDispatcher", () => {
  it("fingerprints every retained v2 execution setting", () => {
    const base = normalizeGatewayConfig({
      version: 2,
      executionMode: "strict",
      stateBaseDir: "/runtime/state",
      providers: { codex: { binary: "/runtime/codex-a", enabled: true } }
    });
    const changes = [
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", providers: { codex: { binary: "/runtime/codex-b", enabled: true } } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", providers: { codex: { binary: "/runtime/codex-a", enabled: false } } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", tools: { experimental: ["grok.x_search"] } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", tools: { allowlist: ["gateway_status"] } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", tools: { disabled: ["job_cancel"] } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", tools: { surface: "full" } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", routing: { providerOrder: ["codex", "claude", "grok", "agy"] } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", routing: { costClasses: { codex: "premium" } } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", sideEffects: { hostPrivilegedRouting: "trusted_workspace" } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", timeouts: { requestMs: base.timeouts.requestMs + 1 } }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/state", output: { maxBytes: base.output.maxBytes + 1 } }),
      normalizeGatewayConfig({ version: 2, executionMode: "compatibility", stateBaseDir: "/runtime/state" }),
      normalizeGatewayConfig({ version: 2, executionMode: "strict", stateBaseDir: "/runtime/alternate-state" })
    ];

    const revision = computeExecutionConfigRevision(base);
    expect(changes.map(computeExecutionConfigRevision)).not.toContain(revision);
  });

  it("projects only the safe child environment into a real detached worker", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-detached-env-"));
    const script = join(directory, "capture-env.mjs");
    const output = join(directory, "environment.json");
    const previous = {
      secret: process.env.AGENT_CLI_GATEWAY_SECRET_CANARY,
      apiKey: process.env.OPENAI_API_KEY,
      config: process.env.AGENT_CLI_GATEWAY_CONFIG
    };
    process.env.AGENT_CLI_GATEWAY_SECRET_CANARY = "must-not-leak";
    process.env.OPENAI_API_KEY = "must-not-leak";
    process.env.AGENT_CLI_GATEWAY_CONFIG = "/tmp/must-not-leak.json";
    try {
      await writeFile(script, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], JSON.stringify(process.env));", "utf8");
      const config = normalizeGatewayConfig({});
      const reserved = createInternalWorkerBootstrapEnv(
        config,
        computeJobPolicyRevision(config),
        join(directory, "state.sqlite")
      );
      await detachedWorkerSpawner(script)({
        jobId: "job-env",
        fence: 1,
        detached: true,
        argv: [output],
        env: reserved
      });
      await waitUntil(async () => {
        try { await readFile(output, "utf8"); return true; } catch { return false; }
      });
      const childEnv = JSON.parse(await readFile(output, "utf8")) as NodeJS.ProcessEnv;

      for (const key of ["PATH", "HOME", "USER", "TMPDIR", "TEMP", "TMP"] as const) {
        if (process.env[key] !== undefined) expect(childEnv[key]).toBe(process.env[key]);
      }
      expect(childEnv).toMatchObject(reserved);
      expect(childEnv.AGENT_CLI_GATEWAY_SECRET_CANARY).toBeUndefined();
      // Provider auth is deliberately allowlisted so the detached durable
      // worker can authenticate the CLI it later spawns.
      expect(childEnv.OPENAI_API_KEY).toBe("must-not-leak");
      expect(childEnv.AGENT_CLI_GATEWAY_CONFIG).toBeUndefined();
    } finally {
      if (previous.secret === undefined) delete process.env.AGENT_CLI_GATEWAY_SECRET_CANARY;
      else process.env.AGENT_CLI_GATEWAY_SECRET_CANARY = previous.secret;
      if (previous.apiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous.apiKey;
      if (previous.config === undefined) delete process.env.AGENT_CLI_GATEWAY_CONFIG;
      else process.env.AGENT_CLI_GATEWAY_CONFIG = previous.config;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects when the detached child fails before the OS spawn barrier", async () => {
    const spawnError = new Error("synthetic OS spawn failure");
    const fakeSpawn = vi.fn(() => {
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = vi.fn();
      queueMicrotask(() => child.emit("error", spawnError));
      return child;
    });
    const request: WorkerSpawnRequest = {
      jobId: "job-spawn-error",
      fence: 1,
      detached: true,
      argv: [],
      env: {}
    };

    await expect(detachedWorkerSpawner("/missing/cli.js", fakeSpawn as never)(request))
      .rejects.toBe(spawnError);
  });

  it("loads the TypeScript internal worker entrypoint without inheriting parent flags", async () => {
    const fakeSpawn = vi.fn(() => {
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = vi.fn();
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    const request: WorkerSpawnRequest = {
      jobId: "job-source-worker",
      fence: 1,
      detached: true,
      argv: ["internal-job-worker", "--job-id", "job-source-worker", "--fence", "1"],
      env: {}
    };

    await detachedWorkerSpawner("/fixture/src/cli.ts", fakeSpawn as never)(request);

    expect(fakeSpawn).toHaveBeenCalledWith(process.execPath, [
      "--import", "tsx", "/fixture/src/cli.ts", ...request.argv
    ], expect.objectContaining({
      cwd: "/fixture/src",
      detached: true,
      stdio: "ignore",
      shell: false
    }));
  });

  it("catches interval scan rejection and exposes it without an unhandled rejection", async () => {
    const fixture = openFixtureStateStore();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const repository = new JobRepository(fixture.store);
      repository.create(operation("interval-rejection"));
      const expected = new Error("worker spawn rejected");
      const onError = vi.fn();
      const dispatcher = new JobDispatcher(repository, async () => { throw expected; }, {
        ownerId: "dispatcher-interval-error",
        intervalMs: 5,
        onError
      });

      dispatcher.start();
      await waitUntil(() => onError.mock.calls.length > 0);
      await dispatcher.stop();

      expect(dispatcher.lastError).toBe(expected);
      expect(onError).toHaveBeenCalledWith(expected);
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      fixture.close();
    }
  });

  it("runs at most one interval scan and stop waits for the in-flight scan", async () => {
    const fixture = openFixtureStateStore();
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let active = 0;
    let maxActive = 0;
    try {
      const repository = new JobRepository(fixture.store);
      for (let index = 0; index < 4; index += 1) repository.create(operation(`overlap-${index}`));
      const dispatcher = new JobDispatcher(repository, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
      }, { ownerId: "dispatcher-no-overlap", intervalMs: 5 });

      dispatcher.start();
      await waitUntil(() => active > 0);
      await new Promise(resolve => setTimeout(resolve, 30));
      const stopping = dispatcher.stop();
      let stopped = false;
      void stopping.then(() => { stopped = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(stopped).toBe(false);
      expect(maxActive).toBe(1);

      release?.();
      await stopping;
      expect(active).toBe(0);
      expect(repository.list().filter(job => job.state === "queued")).toHaveLength(3);
      await dispatcher.scanOnce();
      expect(repository.list().filter(job => job.state === "queued")).toHaveLength(0);
    } finally {
      release?.();
      fixture.close();
    }
  });

  it("startup scan claims committed queued work before detached worker spawn", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation("creator-died"));
      const spawn = vi.fn(async (request: { jobId: string; fence: number; detached: boolean; argv: string[] }) => {
        expect(repository.get(request.jobId)?.state).toBe("dispatching");
      });
      const dispatcher = new JobDispatcher(repository, spawn, { ownerId: "dispatcher-a" });

      await dispatcher.startupScan();

      expect(repository.get(job.jobId)?.state).toBe("dispatching");
      expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
        jobId: job.jobId,
        fence: expect.any(Number),
        detached: true,
        argv: ["internal-job-worker", "--job-id", job.jobId, "--fence", expect.any(String)]
      }));
    } finally {
      fixture.close();
    }
  });

  it("uses a short scanner lease so concurrent dispatchers spawn a job once", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      repository.create(operation("once"));
      const spawn = vi.fn(async () => undefined);
      const a = new JobDispatcher(repository, spawn, { ownerId: "dispatcher-a" });
      const b = new JobDispatcher(repository, spawn, { ownerId: "dispatcher-b" });

      await Promise.all([a.scanOnce(), b.scanOnce()]);

      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it("serializes a target handoff with scans and idempotent replays", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation("handoff-scan-race"));
      const spawn = vi.fn(async () => undefined);
      const dispatcher = new JobDispatcher(repository, spawn, { ownerId: "dispatcher-handoff-race" });

      await Promise.all([
        dispatcher.handoffJob(job.jobId),
        dispatcher.handoffJob(job.jobId),
        dispatcher.scanOnce()
      ]);

      expect(spawn).toHaveBeenCalledTimes(1);
      expect(repository.get(job.jobId)).toMatchObject({ state: "dispatching" });
    } finally {
      fixture.close();
    }
  });

  it("records a terminal spawn_failed result when the OS spawn barrier rejects", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation("handoff-spawn-failure"));
      const expected = new Error("synthetic detached worker spawn failure");
      const spawn = vi.fn(async () => { throw expected; });
      const dispatcher = new JobDispatcher(repository, spawn, { ownerId: "dispatcher-handoff-failure" });

      await expect(dispatcher.handoffJob(job.jobId)).rejects.toBe(expected);
      expect(repository.get(job.jobId)).toMatchObject({
        state: "failed",
        result: {
          ok: false,
          code: "spawn_failed",
          details: { stage: "provider_process", reason: "spawn_failure" }
        }
      });
      await dispatcher.scanOnce();
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it("does not execute queued same-session peers after an older handoff spawn failure", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const sessionPayload = (gatewaySessionId: string) => ({
        toolName: "codex_exec",
        arguments: { prompt: "queued session turn", sessionId: "handoff-failure-native", cwd: process.cwd() },
        sessionBinding: {
          gatewaySessionId,
          provider: "codex",
          providerFingerprint: "fixture-descriptor",
          nativeConversationId: "handoff-failure-native"
        }
      });
      fixture.setNow("2026-07-11T00:00:01.000Z");
      const first = repository.create(operation("handoff-failure-first", {
        payload: sessionPayload("gateway-handoff-failure-first")
      }));
      fixture.setNow("2026-07-11T00:00:02.000Z");
      const second = repository.create(operation("handoff-failure-second", {
        payload: sessionPayload("gateway-handoff-failure-second")
      }));
      fixture.setNow("2026-07-11T00:00:03.000Z");
      const third = repository.create(operation("handoff-failure-third", {
        payload: sessionPayload("gateway-handoff-failure-third")
      }));
      const expected = new Error("synthetic older detached worker spawn failure");
      const spawn = vi.fn(async () => { throw expected; });
      const dispatcher = new JobDispatcher(repository, spawn, { ownerId: "dispatcher-handoff-session-failure" });

      await expect(dispatcher.handoffJob(third.jobId)).rejects.toBe(expected);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ jobId: first.jobId }));
      for (const jobId of [first.jobId, second.jobId, third.jobId]) {
        expect(repository.get(jobId)).toMatchObject({
          state: "failed",
          result: { ok: false, code: "spawn_failed" }
        });
      }

      await expect(dispatcher.handoffJob(third.jobId)).rejects.toThrow("spawn_failed");
      await dispatcher.scanOnce();
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it("requeues an expired dispatch claim before worker lease acquisition", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 100 });
      const job = repository.create(operation("pre-worker"));
      repository.claimQueued(job.jobId, "dead-dispatcher");
      fixture.setNow("2026-07-11T00:00:00.101Z");

      expect(repository.reconcile(job.jobId)).toMatchObject({ state: "queued" });
      const spawn = vi.fn(async () => undefined);
      await new JobDispatcher(repository, spawn, { ownerId: "dispatcher-b" }).scanOnce();
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it("does not dispatch an expired post-spawn_intent job", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 100, workerLeaseMs: 100 });
      const job = repository.create(operation("post-spawn"));
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-a");
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-a");
      fixture.setNow("2026-07-11T00:00:00.101Z");
      repository.reconcile(job.jobId);
      const spawn = vi.fn(async () => undefined);

      await new JobDispatcher(repository, spawn, { ownerId: "dispatcher-b" }).scanOnce();

      expect(spawn).not.toHaveBeenCalled();
      expect(repository.get(job.jobId)).toMatchObject({ state: "orphan_process_unknown" });
    } finally {
      fixture.close();
    }
  });

  it("keeps internal-job-worker hidden while forwarding only job id and fence", async () => {
    const calls: unknown[] = [];
    const stdout: string[] = [];
    const dependencies = {
      runInternalJobWorker: async (request: unknown) => { calls.push(request); return 0; },
      loadConfig: async () => { throw new Error("hidden worker must not load MCP config"); },
      writeConfig: async () => { throw new Error("not used"); },
      runDoctor: async () => { throw new Error("not used"); },
      startMcp: async () => { throw new Error("not used"); }
    } as unknown as CliDependencies;

    const code = await main(
      ["internal-job-worker", "--job-id", "job-1", "--fence", "7"],
      { stdout: text => stdout.push(text), stderr: () => undefined, env: {} },
      dependencies
    );

    expect(code).toBe(0);
    expect(calls).toEqual([{ jobId: "job-1", fence: 7 }]);
    expect(stdout.join("")).not.toContain("internal-job-worker");
  });

  it("binds a detached worker bootstrap to the dispatcher's exact non-default state database", async () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.setNow(new Date().toISOString());
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 60_000 });
      const job = repository.create(operation("state-locator"));
      const wrongConfigPath = `${fixture.directory}/ambient-config.json`;
      await writeFile(wrongConfigPath, JSON.stringify({
        version: 2,
        stateBaseDir: `${fixture.directory}/wrong-state`
      }), "utf8");
      let childCode: number | undefined;
      const childStderr: string[] = [];
      let spawned: Record<string, unknown> | undefined;
      const dispatcher = new JobDispatcher(repository, async request => {
        spawned = request as unknown as Record<string, unknown>;
        const internalEnv = (spawned.env ?? {}) as NodeJS.ProcessEnv;
        childCode = await main(request.argv, {
          stdout: () => undefined,
          stderr: text => childStderr.push(text),
          env: { AGENT_CLI_GATEWAY_CONFIG: wrongConfigPath, ...internalEnv }
        });
      }, { ownerId: "dispatcher-state-locator" });

      await dispatcher.startupScan();

      expect({ childCode, childStderr }).toEqual({ childCode: 0, childStderr: [] });
      expect(repository.get(job.jobId)).toMatchObject({ state: "incompatible" });
      expect(spawned).toMatchObject({
        argv: ["internal-job-worker", "--job-id", job.jobId, "--fence", expect.any(String)],
        env: { AGENT_CLI_GATEWAY_INTERNAL_STATE_PATH: fixture.databasePath }
      });
    } finally {
      fixture.close();
    }
  });

  it("exchanges the dispatch lease before delayed detached discovery", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-delayed-worker-"));
    const statePath = join(directory, "state.sqlite");
    const versionStarted = join(directory, "worker-version-started");
    const versionCompleted = join(directory, "worker-version-completed");
    const fakeAgy = join(directory, "fake-agy.mjs");
    let store: StateStore | undefined;
    let runtime: ReturnType<typeof createGatewayServer> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let childDone: Promise<{ code: number | null; stdout: string; stderr: string }> | undefined;
    try {
      await writeFile(fakeAgy, `#!${process.execPath}
import { writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  writeFileSync(${JSON.stringify(versionStarted)}, "started\\n");
  setTimeout(() => {
    writeFileSync(${JSON.stringify(versionCompleted)}, "1.1.0\\n");
    process.stdout.write("1.1.0\\n");
  }, 2_000);
} else if (argv[0] === "models") {
  process.stdout.write("Gemini 3.5 Flash (Medium)\\n");
} else if (argv[0] === "--help") {
  process.stdout.write("fake Antigravity help\\n");
} else if (argv[0] === "--print") {
  const logIndex = argv.indexOf("--log-file");
  if (logIndex >= 0 && argv[logIndex + 1]) {
    writeFileSync(argv[logIndex + 1], "Created conversation 11111111-1111-4111-8111-111111111111\\n");
  }
  process.stdout.write("delayed discovery completed\\n");
} else {
  process.exitCode = 2;
}
`, "utf8");
      await chmod(fakeAgy, 0o700);
      const config = normalizeGatewayConfig({
        version: 2,
        executionMode: "compatibility",
        stateBaseDir: directory,
        providers: {
          claude: { enabled: false, binary: fakeAgy },
          codex: { enabled: false, binary: fakeAgy },
          grok: { enabled: false, binary: fakeAgy },
          agy: { enabled: true, binary: fakeAgy }
        },
        timeouts: { healthMs: 3_000, requestMs: 3_000, idleMs: 250 }
      });
      store = StateStore.open({ path: statePath, backupDirectory: join(directory, "backups") });
      const repository = new JobRepository(store, { dispatchLeaseMs: 750, workerLeaseMs: 100 });
      const detachedSpawn = vi.fn(async () => undefined);
      runtime = createGatewayServer({
        config,
        stateStore: store,
        jobRepository: repository,
        workerSpawner: detachedSpawn
      });
      await runtime.startup();
      expect(runtime.discovery.current()?.providers.agy.binaryIdentity).toMatchObject({
        realpath: expect.stringMatching(/fake-agy\.mjs$/u),
        version: "unknown",
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/u)
      });
      await runtime.jobDispatcher!.stop();
      await rm(versionStarted, { force: true });
      await rm(versionCompleted, { force: true });
      const submitted = await callAgentTool("agent_run", {
        prompt: "delayed detached discovery",
        responseMode: "async",
        routingMode: "manual",
        provider: "agy",
        operationId: "agy.request",
        cwd: process.cwd(),
        idempotencyKey: "delayed-detached-discovery",
        policy: { riskAcknowledgement: "host_privileged_native_memory" }
      }, {
        resolveExecutionService: () => runtime!.executionService,
        hostPrivilegedRouting: config.sideEffects.hostPrivilegedRouting
      });
      if (submitted.structuredContent?.ok !== true) {
        throw new Error(`delayed_discovery_enqueue_failed:${JSON.stringify(submitted.structuredContent)}`);
      }
      const jobId = submitted.structuredContent.job.jobId;
      const claim = repository.get(jobId);
      expect(claim).toMatchObject({ state: "dispatching" });
      expect(detachedSpawn).toHaveBeenCalledWith(expect.objectContaining({ jobId, fence: claim!.fence }));

      const bootstrap = createInternalWorkerBootstrapEnv(
        config,
        computeJobPolicyRevision(config),
        statePath
      );
      child = spawn(process.execPath, [
        "--import", "tsx", join(process.cwd(), "src", "cli.ts"),
        "internal-job-worker", "--job-id", jobId, "--fence", String(claim!.fence)
      ], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ...bootstrap
        },
        stdio: ["ignore", "ignore", "pipe"]
      });
      childDone = waitForChild(child);

      // The version probe begins only after the child has acquired the worker
      // lease. Its 2s delay exceeds the 750ms dispatch lease; with the old
      // bootstrap order this reconcile would requeue a still-discovering job.
      await waitUntil(async () => {
        try {
          await readFile(versionStarted, "utf8");
          return true;
        } catch {
          return false;
        }
      }, 4_000);
      await waitUntil(() => repository.get(jobId)?.state === "running", 4_000);
      await delay(900);
      expect(repository.get(jobId)).toMatchObject({ state: "running", fence: claim!.fence });
      repository.reconcileExpired();
      expect(repository.get(jobId)).toMatchObject({ state: "running", fence: claim!.fence });
      await waitUntil(async () => {
        try {
          return (await readFile(versionCompleted, "utf8")) === "1.1.0\n";
        } catch {
          return false;
        }
      }, 4_000);

      const exited = await childDone;
      expect(exited.code, exited.stderr).toBe(0);
      expect(repository.get(jobId)).toMatchObject({
        state: "succeeded",
        fence: claim!.fence,
        result: {
          structuredContent: expect.objectContaining({
            ok: true,
            text: "delayed discovery completed"
          })
        }
      });
    } finally {
      if (child && child.exitCode === null) child.kill("SIGTERM");
      await childDone?.catch(() => undefined);
      await runtime?.close();
      store?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it("hands a queued same-session successor across accepting-server close", { timeout: 20_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-detached-close-"));
    const statePath = join(directory, "state.sqlite");
    const fakeGrok = join(directory, "fake-grok");
    const orderPath = join(directory, "native-order.log");
    let store: StateStore | undefined;
    let runtime: ReturnType<typeof createGatewayServer> | undefined;
    try {
      const fakeNativeProgram = [
        "const fs = require('node:fs');",
        "const [orderPath, ...argv] = process.argv.slice(1);",
        "const command = argv.join(' ');",
        "const label = command.includes('chain-first') ? 'first' : command.includes('chain-second') ? 'second' : 'seed';",
        "const option = name => { const index = argv.indexOf(name); return index < 0 ? undefined : argv[index + 1]; };",
        "const sessionId = option('--resume') ?? option('--session-id');",
        "if (!sessionId) process.exit(3);",
        "fs.appendFileSync(orderPath, label + ':start\\n');",
        "setTimeout(() => { fs.appendFileSync(orderPath, label + ':done\\n'); process.stdout.write(JSON.stringify({ type: 'result', text: label, sessionId }) + '\\n'); }, label === 'first' ? 700 : 20);"
      ].join(" ");
      await writeFile(fakeGrok, [
        "#!/bin/sh",
        "case \"$1\" in",
        "  --version) printf '%s\\n' 'grok 1.0.0' ;;",
        "  inspect) printf '%s\\n' '{\"authenticated\":true}' ;;",
        "  models) printf '%s\\n' 'grok-real (default)' ;;",
        "  --help) printf '%s\\n' 'grok fixture help' ;;",
        "  acp) exit 2 ;;",
        `  *) exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(fakeNativeProgram)} ${JSON.stringify(orderPath)} "$@" ;;`,
        "esac"
      ].join("\n"), "utf8");
      await chmod(fakeGrok, 0o700);
      const config = normalizeGatewayConfig({
        version: 2,
        executionMode: "compatibility",
        stateBaseDir: directory,
        providers: {
          claude: { enabled: false, binary: fakeGrok },
          codex: { enabled: false, binary: fakeGrok },
          grok: { enabled: true, binary: fakeGrok },
          agy: { enabled: false, binary: fakeGrok }
        },
        timeouts: { healthMs: 500, requestMs: 5_000, idleMs: 500 }
      });
      store = StateStore.open({ path: statePath, backupDirectory: join(directory, "backups") });
      const repository = new JobRepository(store);
      runtime = createGatewayServer({ config, stateStore: store, jobRepository: repository });
      await runtime.startup();

      const options = {
        resolveExecutionService: () => runtime!.executionService,
        resolveSessionService: () => runtime!.sessionService,
        resolveJobRepository: () => runtime!.jobRepository,
        hostPrivilegedRouting: config.sideEffects.hostPrivilegedRouting
      };
      const seed = await callAgentTool("agent_run", {
        prompt: "chain-seed",
        responseMode: "async",
        routingMode: "manual",
        provider: "grok",
        operationId: "grok.request",
        cwd: directory,
        idempotencyKey: "detached-close-seed",
        policy: { riskAcknowledgement: "host_privileged_native_memory" }
      }, options);
      if (seed.structuredContent?.ok !== true) {
        throw new Error(`detached_close_seed_failed:${JSON.stringify(seed.structuredContent)}`);
      }
      await waitUntil(() => repository.get(seed.structuredContent!.job.jobId)?.state === "succeeded", 10_000);
      const session = runtime.sessionService?.list({ provider: "grok" })[0];
      if (!session) throw new Error("detached_close_session_missing");

      const first = await callAgentTool("agent_continue", {
        sessionId: session.gatewaySessionId,
        prompt: "chain-first",
        responseMode: "async",
        cwd: directory,
        idempotencyKey: "detached-close-first"
      }, options);
      const second = await callAgentTool("agent_continue", {
        sessionId: session.gatewaySessionId,
        prompt: "chain-second",
        responseMode: "async",
        cwd: directory,
        idempotencyKey: "detached-close-second"
      }, options);
      if (first.structuredContent?.ok !== true || second.structuredContent?.ok !== true) {
        throw new Error(`detached_close_continuations_failed:${JSON.stringify({ first: first.structuredContent, second: second.structuredContent })}`);
      }
      const firstJobId = first.structuredContent.job.jobId;
      const secondJobId = second.structuredContent.job.jobId;
      expect(repository.get(secondJobId)).toMatchObject({ state: "queued" });

      await runtime.close();
      runtime = undefined;
      await waitUntil(() =>
        repository.get(firstJobId)?.state === "succeeded" && repository.get(secondJobId)?.state === "succeeded",
      15_000);
      expect(repository.get(firstJobId)).toMatchObject({
        state: "succeeded", result: { structuredContent: { ok: true, text: "first" } }
      });
      expect(repository.get(secondJobId)).toMatchObject({
        state: "succeeded", result: { structuredContent: { ok: true, text: "second" } }
      });
      expect(await readFile(orderPath, "utf8")).toBe(
        "seed:start\nseed:done\nfirst:start\nfirst:done\nsecond:start\nsecond:done\n"
      );
    } finally {
      await runtime?.close().catch(() => undefined);
      store?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("returns the canonical async result when the detached spawn barrier rejects", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-detached-spawn-failure-"));
    const statePath = join(directory, "state.sqlite");
    const fakeGrok = join(directory, "fake-grok");
    let store: StateStore | undefined;
    let runtime: ReturnType<typeof createGatewayServer> | undefined;
    try {
      await writeFile(fakeGrok, [
        "#!/bin/sh",
        "case \"$1\" in",
        "  --version) printf '%s\\n' 'grok 1.0.0' ;;",
        "  inspect) printf '%s\\n' '{\"authenticated\":true}' ;;",
        "  models) printf '%s\\n' 'grok-real (default)' ;;",
        "  --help) printf '%s\\n' 'grok fixture help' ;;",
        "  acp) exit 2 ;;",
        "  *) exit 2 ;;",
        "esac"
      ].join("\n"), "utf8");
      await chmod(fakeGrok, 0o700);
      const config = normalizeGatewayConfig({
        version: 2,
        executionMode: "compatibility",
        stateBaseDir: directory,
        providers: {
          claude: { enabled: false, binary: fakeGrok },
          codex: { enabled: false, binary: fakeGrok },
          grok: { enabled: true, binary: fakeGrok },
          agy: { enabled: false, binary: fakeGrok }
        },
        timeouts: { healthMs: 500, requestMs: 5_000, idleMs: 500 }
      });
      store = StateStore.open({ path: statePath, backupDirectory: join(directory, "backups") });
      const repository = new JobRepository(store);
      const spawnFailure = new Error("synthetic detached spawn failure");
      runtime = createGatewayServer({
        config,
        stateStore: store,
        jobRepository: repository,
        workerSpawner: async () => { throw spawnFailure; }
      });
      await runtime.startup();

      const result = await callAgentTool("agent_run", {
        prompt: "surface detached spawn failure",
        responseMode: "async",
        routingMode: "manual",
        provider: "grok",
        operationId: "grok.request",
        cwd: directory,
        idempotencyKey: "detached-spawn-failure",
        policy: { riskAcknowledgement: "host_privileged_native_memory" }
      }, {
        resolveExecutionService: () => runtime!.executionService,
        hostPrivilegedRouting: config.sideEffects.hostPrivilegedRouting
      });

      expect(result.structuredContent).toMatchObject({
        ok: false,
        code: "spawn_failed",
        phase: "dispatch",
        details: { jobId: expect.any(String), state: "failed" }
      });
      expect(repository.list()).toEqual([expect.objectContaining({
        state: "failed",
        result: expect.objectContaining({ ok: false, code: "spawn_failed" })
      })]);
    } finally {
      await runtime?.close().catch(() => undefined);
      store?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("projects a strict non-secret worker bootstrap and rejects partial or tampered reserved env", () => {
    const config = normalizeGatewayConfig({
      version: 2,
      stateBaseDir: "/tmp/parent-state",
      providers: { codex: { binary: "/tmp/fake-codex" } }
    });
    const policyRevision = computeJobPolicyRevision(config);
    const env = createInternalWorkerBootstrapEnv(config, policyRevision, "/tmp/parent-state/state.sqlite");

    expect(env[INTERNAL_WORKER_CONFIG_ENV]).not.toContain("loopback_http");
    expect(parseInternalWorkerBootstrap(env)).toMatchObject({
      statePath: "/tmp/parent-state/state.sqlite",
      policyRevision,
      config: {
        providers: { codex: { binary: "/tmp/fake-codex" } },
        version: 2
      }
    });
    expect(() => parseInternalWorkerBootstrap({
      [INTERNAL_WORKER_STATE_PATH_ENV]: env[INTERNAL_WORKER_STATE_PATH_ENV]
    })).toThrow("Incomplete internal worker bootstrap");
    expect(() => parseInternalWorkerBootstrap({
      ...env,
      [INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV]: "sha256:" + "0".repeat(64)
    })).toThrow("Invalid internal worker bootstrap fingerprint");
    expect(() => parseInternalWorkerBootstrap({
      ...env,
      [INTERNAL_WORKER_STATE_PATH_ENV]: "/tmp/other-parent-state/state.sqlite"
    })).toThrow("Invalid internal worker bootstrap fingerprint");
    expect(() => parseInternalWorkerBootstrap({
      ...env,
      [INTERNAL_WORKER_CONFIG_ENV]: "x".repeat(65_537)
    })).toThrow("Internal worker bootstrap exceeds size limit");
  });

  it("does not serialize CLI-scoped model or effort into a v2 worker bootstrap", () => {
    const scoped = providerScopedConfig(
      normalizeGatewayConfig({ version: 2, providers: { codex: { binary: "/tmp/fake-codex" } } }),
      "codex",
      "gpt-5.6-sol",
      "high"
    );
    const policyRevision = computeJobPolicyRevision(scoped);
    const env = createInternalWorkerBootstrapEnv(scoped, policyRevision, "/tmp/scoped-state.sqlite");

    expect(JSON.parse(env[INTERNAL_WORKER_CONFIG_ENV])).toMatchObject({
      config: { version: 2, providers: { codex: { binary: "/tmp/fake-codex", enabled: true } } }
    });
    expect(env[INTERNAL_WORKER_CONFIG_ENV]).not.toContain("gpt-5.6-sol");
    expect(parseInternalWorkerBootstrap(env)?.config.providers.codex).toEqual({
      enabled: true,
      binary: "/tmp/fake-codex"
    });
  });

  it("terminalizes a canonical historical v2 artifact bootstrap before provider startup", async () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.setNow(new Date().toISOString());
      const repository = new JobRepository(fixture.store);
      const job = repository.create(operation("legacy-v2-artifact-bootstrap"));
      const claim = repository.claimQueued(job.jobId, "dispatcher-legacy-v2-artifact");
      const current = normalizeGatewayConfig({ version: 2, stateBaseDir: fixture.directory });
      const policyRevision = computeJobPolicyRevision(current);
      const config = {
        ...executionConfigProjection(current),
        artifactBaseDir: "/tmp/legacy-v2-artifacts"
      };
      const serialized = canonicalJson({
        version: 1,
        statePath: fixture.databasePath,
        policyRevision,
        config
      });
      const env = {
        [INTERNAL_WORKER_STATE_PATH_ENV]: fixture.databasePath,
        [INTERNAL_WORKER_CONFIG_ENV]: serialized,
        [INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV]: `sha256:${createHash("sha256").update(serialized, "utf8").digest("hex")}`
      };

      expect(() => parseInternalWorkerBootstrap(env)).toThrow(LegacyV2ArtifactBootstrapIncompatibleError);
      const code = await main(
        ["internal-job-worker", "--job-id", job.jobId, "--fence", String(claim.fence)],
        { stdout: () => undefined, stderr: () => undefined, env }
      );

      expect(code).toBe(0);
      expect(repository.get(job.jobId)).toMatchObject({ state: "incompatible" });
    } finally {
      fixture.close();
    }
  });

  it("preserves a queued v1 bootstrap instead of applying v2 tool semantics", () => {
    // This is the exact config projection produced by the pre-v2 worker
    // bootstrap. It deliberately has no executionMode and always uses stdio.
    const historicalConfig = {
      version: 1,
      artifactBaseDir: "/tmp/legacy-v1-artifacts",
      stateBaseDir: "/tmp/legacy-v1-state",
      providers: {
        claude: { enabled: true, binary: "claude" },
        codex: { enabled: true, binary: "codex" },
        grok: { enabled: true, binary: "grok", driver: "grok.headless", model: "legacy-model", effort: "high" },
        agy: { enabled: true, binary: "agy" }
      },
      tools: { enabled: ["grok.x_search", "provider_health"], disabled: [], surface: "default" },
      routing: {
        primaryProvider: "grok",
        offloadPolicy: "cost_aware",
        providerOrder: ["claude", "codex", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      },
      context: { mode: "scoped", budgetBytes: 1_024 },
      access: {
        workspaceScope: "workspace",
        ambientConfig: "native",
        memory: "disabled",
        toolAllowlist: [],
        toolDenylist: [],
        requiredSandboxStrength: "none",
        writableRoots: []
      },
      network: {
        gatewayDiscoveryEgress: "local_only",
        providerControlEgress: "allow",
        modelEgress: "require",
        agentToolEgress: "allow"
      },
      sideEffects: { policy: "read_only", hostPrivilegedRouting: "trusted_workspace" },
      persistence: { gatewayPersistenceMode: "auto" },
      concurrency: { maxConcurrentJobs: 4, maxConcurrentPerProvider: 1 },
      timeouts: { healthMs: 30_000, requestMs: 180_000, idleMs: 30_000 },
      output: { maxBytes: 1_048_576 },
      transport: { kind: "stdio" }
    };
    const queued = normalizeQueuedV1GatewayConfig(historicalConfig);
    const policyRevision = computeJobPolicyRevision(queued);
    const statePath = "/tmp/legacy-v1-state.sqlite";
    const serialized = canonicalJson({ version: 1, statePath, policyRevision, config: historicalConfig });
    const env = {
      [INTERNAL_WORKER_STATE_PATH_ENV]: statePath,
      [INTERNAL_WORKER_CONFIG_ENV]: serialized,
      [INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV]: `sha256:${createHash("sha256").update(serialized, "utf8").digest("hex")}`
    };

    expect(parseInternalWorkerBootstrap(env)).toMatchObject({
      config: {
        version: 1,
        providers: { grok: { model: "legacy-model", effort: "high" } },
        tools: {
          experimental: ["grok.x_search", "provider_health"],
          allowlist: ["grok.x_search", "provider_health"]
        }
      }
    });
  });

  it("accepts the historical default-primary v1 policy hash while keeping its serialized projection sparse", () => {
    // Captured pre-v2 shape: primaryProvider was absent in the serialized
    // execution projection but represented as null in the policy revision.
    const historicalConfig = {
      version: 1,
      artifactBaseDir: "/tmp/legacy-default-primary-artifacts",
      stateBaseDir: "/tmp/legacy-default-primary-state",
      providers: {
        claude: { enabled: true, binary: "claude" },
        codex: { enabled: true, binary: "codex" },
        grok: { enabled: true, binary: "grok" },
        agy: { enabled: true, binary: "agy" }
      },
      tools: { enabled: [], disabled: [], surface: "default" },
      routing: {
        offloadPolicy: "disabled",
        providerOrder: ["claude", "codex", "grok", "agy"],
        costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" }
      },
      context: { mode: "auto", budgetBytes: 262_144 },
      access: {
        workspaceScope: "workspace",
        ambientConfig: "native",
        memory: "disabled",
        toolAllowlist: [],
        toolDenylist: [],
        requiredSandboxStrength: "none",
        writableRoots: []
      },
      network: {
        gatewayDiscoveryEgress: "local_only",
        providerControlEgress: "allow",
        modelEgress: "require",
        agentToolEgress: "allow"
      },
      sideEffects: { policy: "read_only", hostPrivilegedRouting: "trusted_workspace" },
      persistence: { gatewayPersistenceMode: "auto" },
      concurrency: { maxConcurrentJobs: 4, maxConcurrentPerProvider: 1 },
      timeouts: { healthMs: 30_000, requestMs: 180_000, idleMs: 30_000 },
      output: { maxBytes: 1_048_576 },
      transport: { kind: "stdio" }
    };
    const historicalPolicyRevision = "38675583c4f58065684896f7ef9925d04f85c56f84f24c9ec6076cab38702f5e";
    const queued = normalizeQueuedV1GatewayConfig(historicalConfig);
    const statePath = "/tmp/legacy-default-primary-state.sqlite";
    const serialized = canonicalJson({
      version: 1,
      statePath,
      policyRevision: historicalPolicyRevision,
      config: historicalConfig
    });
    const env = {
      [INTERNAL_WORKER_STATE_PATH_ENV]: statePath,
      [INTERNAL_WORKER_CONFIG_ENV]: serialized,
      [INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV]: `sha256:${createHash("sha256").update(serialized, "utf8").digest("hex")}`
    };

    expect(queued.legacyV1ExecutionProjection.routing).not.toHaveProperty("primaryProvider");
    expect(computeJobPolicyRevision(queued)).toBe(historicalPolicyRevision);
    expect(parseInternalWorkerBootstrap(env)).toMatchObject({
      policyRevision: historicalPolicyRevision,
      config: { version: 1, legacyV1ExecutionProjection: { routing: { offloadPolicy: "disabled" } } }
    });
  });

  it("rejects a relative internal state locator before opening durable state", async () => {
    const stderr: string[] = [];
    const config = normalizeGatewayConfig({});
    const env = createInternalWorkerBootstrapEnv(
      config,
      computeJobPolicyRevision(config),
      "/tmp/internal-worker-state.sqlite"
    );

    const code = await main(
      ["internal-job-worker", "--job-id", "job-relative", "--fence", "1"],
      {
        stdout: () => undefined,
        stderr: text => stderr.push(text),
        env: { ...env, AGENT_CLI_GATEWAY_INTERNAL_STATE_PATH: "relative/state.sqlite" }
      }
    );

    expect(code).toBe(2);
    expect(stderr.join("")).toContain("Invalid internal worker state locator");
  });

  it("keeps the configured default state path when no internal locator is present", async () => {
    const fixture = openFixtureStateStore();
    try {
      fixture.setNow(new Date().toISOString());
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 60_000 });
      const job = repository.create(operation("default-state-path"));
      const claim = repository.claimQueued(job.jobId, "dispatcher-default-state");
      const configPath = `${fixture.directory}/default-config.json`;
      await writeFile(configPath, JSON.stringify({
        version: 2,
        stateBaseDir: fixture.directory
      }), "utf8");

      const stderr: string[] = [];
      const code = await main(
        ["internal-job-worker", "--job-id", job.jobId, "--fence", String(claim.fence)],
        {
          stdout: () => undefined,
          stderr: text => stderr.push(text),
          env: { AGENT_CLI_GATEWAY_CONFIG: configPath }
        }
      );

      expect({ code, stderr }).toEqual({ code: 0, stderr: [] });
      expect(repository.get(job.jobId)).toMatchObject({ state: "incompatible" });
    } finally {
      fixture.close();
    }
  });

  it("doctor exposes orphaned jobs and quarantined locks for operator-guided recovery without signalling", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, {
        dispatchLeaseMs: 100,
        workerLeaseMs: 100
      });
      const request = {
        ...operation("doctor"),
        locks: [
          { type: "provider", key: "codex" },
          { type: "cwd", key: "sha256:cwd" },
          { type: "conversation", key: "conversation-doctor" }
        ]
      };
      const job = repository.create(request);
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-a");
      repository.acquireLocks(job.jobId, claim.fence, "worker-a", request.locks);
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-a");
      fixture.setNow("2026-07-11T00:00:00.101Z");
      repository.reconcile(job.jobId);

      const result = await runDoctor({
        config: normalizeGatewayConfig({}),
        configPath: "/tmp/config.json",
        loaded: false,
        valid: true,
        discoveryCache: new MemoryDiscoveryCache(),
        nodeVersion: "22.13.0",
        platform: "linux",
        jobRepository: repository,
        // Focus this fixture on job recovery, not live host probes.
        liveProbe: false
      });

      expect(result.report.jobRecovery).toMatchObject({
        operatorActionRequired: true,
        orphaned: [expect.objectContaining({
          jobId: job.jobId,
          state: "orphan_process_unknown",
          quarantinedLocks: expect.arrayContaining(request.locks.map(lock => expect.objectContaining(lock)))
        })]
      });
    } finally {
      fixture.close();
    }
  });
});
