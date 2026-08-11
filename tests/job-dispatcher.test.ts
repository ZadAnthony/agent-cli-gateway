import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import type { WorkerSpawnRequest } from "../src/jobs/types.js";
import { openFixtureStateStore } from "../src/state/testing.js";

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
