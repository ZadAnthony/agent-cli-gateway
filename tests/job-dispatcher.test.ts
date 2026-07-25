import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { main, type CliDependencies } from "../src/cli.js";
import { normalizeGatewayConfig } from "../src/config/schema.js";
import { MemoryDiscoveryCache } from "../src/discovery/cache.js";
import { runDoctor } from "../src/doctor.js";
import { detachedWorkerSpawner, JobDispatcher } from "../src/jobs/dispatcher.js";
import {
  computeJobPolicyRevision,
  computeExecutionConfigRevision,
  createInternalWorkerBootstrapEnv,
  INTERNAL_WORKER_CONFIG_ENV,
  INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV,
  INTERNAL_WORKER_STATE_PATH_ENV,
  parseInternalWorkerBootstrap
} from "../src/jobs/bootstrap.js";
import { JobRepository } from "../src/jobs/repository.js";
import { JobWorker } from "../src/jobs/worker.js";
import type { WorkerSpawnRequest } from "../src/jobs/types.js";
import { openFixtureStateStore } from "../src/state/testing.js";
import { callJobTool } from "../src/tools/jobTools.js";

function operation(suffix: string) {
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
    payload: { prompt: suffix }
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

describe("JobDispatcher", () => {
  it("fingerprints the complete secret-free execution config", () => {
    const base = normalizeGatewayConfig({
      version: 1,
      providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } },
      transport: { kind: "loopback_http", bearerToken: "secret-a" }
    });
    const changes = [
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-b", model: "model-a", enabled: true } } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-b", enabled: true } } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: false } } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true, driver: "alternate-driver" } } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true, effort: "high" } } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, tools: { disabled: ["codex_exec"] } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, routing: { providerOrder: ["codex", "claude", "grok", "agy"] } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, context: { budgetBytes: base.context.budgetBytes + 1 } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, access: { memory: "session_only" } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, network: { agentToolEgress: "deny" } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, sideEffects: { policy: "allow_workspace" } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, concurrency: { maxConcurrentJobs: base.concurrency.maxConcurrentJobs + 1 } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, timeouts: { requestMs: base.timeouts.requestMs + 1 } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, output: { maxBytes: base.output.maxBytes + 1 } }),
      normalizeGatewayConfig({ version: 1, providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } }, persistence: { gatewayPersistenceMode: "durable" } }),
      normalizeGatewayConfig({ version: 1, artifactBaseDir: "/runtime/alternate-artifacts", providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } } })
    ];

    const revision = computeExecutionConfigRevision(base);
    expect(changes.map(computeExecutionConfigRevision)).not.toContain(revision);
    expect(computeExecutionConfigRevision(normalizeGatewayConfig({
      version: 1,
      providers: { codex: { binary: "/runtime/codex-a", model: "model-a", enabled: true } },
      transport: { kind: "loopback_http", bearerToken: "secret-b" }
    }))).toBe(revision);
  });

  it("marks a queued job incompatible when restart changes only the configured provider binary", async () => {
    const fixture = openFixtureStateStore();
    try {
      const configA = normalizeGatewayConfig({ providers: { codex: { binary: "/runtime/codex-a" } } });
      const configB = normalizeGatewayConfig({ providers: { codex: { binary: "/runtime/codex-b" } } });
      expect(computeJobPolicyRevision(configA)).toBe(computeJobPolicyRevision(configB));
      const repository = new JobRepository(fixture.store);
      const started = await callJobTool("job_start", {
        toolName: "codex_exec",
        arguments: { prompt: "must not spawn either configured binary" },
        idempotencyKey: "restart-config-drift"
      }, { jobRepository: repository, config: configA });
      if (started.isError || started.content[0]?.type !== "text") throw new Error("job creation failed");
      const jobId = String((JSON.parse(started.content[0].text) as { jobId: string }).jobId);
      const execute = vi.fn(async () => ({ impossible: true }));
      const dispatcher = new JobDispatcher(repository, async request => {
        await new JobWorker(repository, {
          ownerId: "worker-config-b", config: configB, execute
        }).run(request.jobId, request.fence);
      }, { ownerId: "dispatcher-config-b", config: configB });

      await dispatcher.scanOnce();

      expect(repository.get(jobId)).toMatchObject({ state: "incompatible" });
      expect(repository.get(jobId)?.spawnIntentAt).toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("forces a non-Codex provider to the persisted execution cwd after ambient cwd drift", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-worker-cwd-"));
    const creationCwd = join(directory, "creation");
    const workerCwd = join(directory, "worker");
    const marker = join(directory, "provider-cwd.txt");
    const binary = join(directory, "fake-grok");
    const originalCwd = process.cwd();
    try {
      await Promise.all([mkdir(creationCwd), mkdir(workerCwd)]);
      await writeFile(binary, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(marker)},process.cwd());process.stdout.write('fake output');\n`, "utf8");
      await chmod(binary, 0o700);
      fixture.setNow(new Date().toISOString());
      const config = normalizeGatewayConfig({
        version: 1,
        artifactBaseDir: join(directory, "artifacts"),
        providers: { grok: { binary } }
      });
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 60_000 });
      process.chdir(creationCwd);
      const started = await callJobTool("job_start", {
        toolName: "grok_request",
        arguments: { prompt: "persisted cwd" },
        idempotencyKey: "persisted-non-codex-cwd"
      }, {
        jobRepository: repository,
        config,
        artifactRevisions: {
          driver: "grok.headless-v1",
          catalog: "catalog-cwd",
          router: "router-cwd",
          policy: computeJobPolicyRevision(config)
        }
      });
      if (started.isError || started.content[0]?.type !== "text") throw new Error("job creation failed");
      const jobId = String((JSON.parse(started.content[0].text) as { jobId: string }).jobId);
      process.chdir(workerCwd);
      const dispatcher = new JobDispatcher(repository, async request => {
        const stderr: string[] = [];
        const code = await main(request.argv, {
          stdout: () => undefined,
          stderr: value => stderr.push(value),
          env: request.env
        });
        expect({ code, stderr }).toEqual({ code: 0, stderr: [] });
      }, { ownerId: "dispatcher-persisted-cwd", config });

      await dispatcher.scanOnce();

      expect(repository.get(jobId)).toMatchObject({ state: "succeeded" });
      expect(await readFile(marker, "utf8")).toBe(await realpath(creationCwd));
    } finally {
      process.chdir(originalCwd);
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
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
        version: 1,
        stateBaseDir: `${fixture.directory}/wrong-state`,
        artifactBaseDir: `${fixture.directory}/wrong-artifacts`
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

  it("projects a strict non-secret worker bootstrap and rejects partial or tampered reserved env", () => {
    const config = normalizeGatewayConfig({
      version: 1,
      artifactBaseDir: "/tmp/parent-artifacts",
      stateBaseDir: "/tmp/parent-state",
      providers: { codex: { binary: "/tmp/fake-codex" } },
      transport: { kind: "loopback_http", bearerToken: "must-not-cross-worker-boundary" }
    });
    const policyRevision = computeJobPolicyRevision(config);
    const env = createInternalWorkerBootstrapEnv(config, policyRevision, "/tmp/parent-state/state.sqlite");

    expect(env[INTERNAL_WORKER_CONFIG_ENV]).not.toContain("must-not-cross-worker-boundary");
    expect(parseInternalWorkerBootstrap(env)).toMatchObject({
      statePath: "/tmp/parent-state/state.sqlite",
      policyRevision,
      config: {
        artifactBaseDir: "/tmp/parent-artifacts",
        providers: { codex: { binary: "/tmp/fake-codex" } },
        transport: { kind: "stdio" }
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

  it("executes a bound job with the immutable parent bootstrap and rejects policy drift before provider spawn", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-bound-bootstrap-"));
    const parentArtifacts = join(directory, "parent-artifacts");
    const wrongArtifacts = join(directory, "wrong-artifacts");
    const parentMarker = join(directory, "parent-provider.log");
    const wrongMarker = join(directory, "wrong-provider.log");
    const parentBinary = join(directory, "parent-codex");
    const wrongBinary = join(directory, "wrong-codex");
    const script = (marker: string, output: string) => `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(marker)},'spawn\\n');process.stdout.write(${JSON.stringify(output)});\n`;
    try {
      fixture.setNow(new Date().toISOString());
      await writeFile(parentBinary, script(parentMarker, "parent fake output"), "utf8");
      await writeFile(wrongBinary, script(wrongMarker, "wrong ambient output"), "utf8");
      await chmod(parentBinary, 0o700);
      await chmod(wrongBinary, 0o700);
      const ambientConfigPath = join(directory, "ambient-config.json");
      await writeFile(ambientConfigPath, JSON.stringify({
        version: 1,
        artifactBaseDir: wrongArtifacts,
        stateBaseDir: join(directory, "wrong-state"),
        providers: { codex: { binary: wrongBinary } }
      }), "utf8");
      const config = normalizeGatewayConfig({
        version: 1,
        artifactBaseDir: parentArtifacts,
        stateBaseDir: join(directory, "configured-parent-state"),
        providers: { codex: { binary: parentBinary } },
        transport: { kind: "loopback_http", bearerToken: "bootstrap-secret-canary" }
      });
      const policyRevision = computeJobPolicyRevision(config);
      const repository = new JobRepository(fixture.store, { dispatchLeaseMs: 60_000 });
      const create = async (suffix: string, persistedPolicyRevision: string) => {
        const result = await callJobTool("job_start", {
          toolName: "codex_exec",
          arguments: { prompt: suffix },
          idempotencyKey: `bootstrap-${suffix}`
        }, {
          jobRepository: repository,
          config,
          artifactBaseDir: config.artifactBaseDir,
          artifactRevisions: {
            driver: "adapter-v0",
            catalog: "catalog-bootstrap",
            router: "router-bootstrap",
            policy: persistedPolicyRevision
          }
        });
        if (result.isError || result.content[0]?.type !== "text") throw new Error("bound job creation failed");
        return repository.get(String((JSON.parse(result.content[0].text) as { jobId: string }).jobId))!;
      };
      const execute = await create("execute", policyRevision);
      let capturedEnv: NodeJS.ProcessEnv | undefined;
      const spawn = async (request: WorkerSpawnRequest) => {
        capturedEnv = request.env;
        const stderr: string[] = [];
        const code = await main(request.argv, {
          stdout: () => undefined,
          stderr: text => stderr.push(text),
          env: { AGENT_CLI_GATEWAY_CONFIG: ambientConfigPath, ...request.env }
        });
        expect({ code, stderr }).toEqual({ code: 0, stderr: [] });
      };
      const dispatcher = new JobDispatcher(repository, spawn, {
        ownerId: "dispatcher-bound-bootstrap",
        config
      });

      await dispatcher.scanOnce();

      expect(repository.get(execute.jobId)).toMatchObject({ state: "succeeded" });
      expect(await readFile(parentMarker, "utf8")).toBe("spawn\n");
      await expect(readFile(wrongMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(parentArtifacts)).not.toEqual([]);
      await expect(readdir(wrongArtifacts)).rejects.toMatchObject({ code: "ENOENT" });
      expect(capturedEnv?.[INTERNAL_WORKER_CONFIG_ENV]).not.toContain("bootstrap-secret-canary");

      const tamperedEnv = {
        ...capturedEnv,
        [INTERNAL_WORKER_CONFIG_FINGERPRINT_ENV]: "sha256:" + "0".repeat(64)
      };
      const tamperedStderr: string[] = [];
      expect(await main(
        ["internal-job-worker", "--job-id", "tampered", "--fence", "1"],
        { stdout: () => undefined, stderr: text => tamperedStderr.push(text), env: tamperedEnv }
      )).toBe(2);
      expect(tamperedStderr.join("")).toContain("Invalid internal worker bootstrap fingerprint");

      const mismatch = await create("policy-mismatch", "policy-wrong");
      await dispatcher.scanOnce();
      expect(repository.get(mismatch.jobId)).toMatchObject({ state: "incompatible" });
      expect(repository.get(mismatch.jobId)?.spawnIntentAt).toBeUndefined();
      expect(await readFile(parentMarker, "utf8")).toBe("spawn\n");
    } finally {
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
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
        version: 1,
        stateBaseDir: fixture.directory,
        artifactBaseDir: `${fixture.directory}/artifacts`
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
