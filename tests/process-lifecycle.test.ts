import { readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";

import { JobRepository } from "../src/jobs/repository.js";
import { JobWorker } from "../src/jobs/worker.js";
import { defaultGatewayConfig } from "../src/config/schema.js";
import { ExecutionService, type ExecutionCreateRequest } from "../src/execution/service.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { driverEnforcementMatrix } from "../src/policy/enforcementMatrix.js";
import { runOwnedProcess } from "../src/process/runner.js";
import { createGatewayRouterAuthority } from "../src/routing/planStore.js";
import type { RouterPlanInput } from "../src/routing/types.js";
import { openFixtureStateStore } from "../src/state/testing.js";

async function waitForFile(path: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { return await readFile(path, "utf8"); } catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  throw new Error(`observable ready barrier timed out: ${path}`);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killGroup(pid: number): void {
  if (pid <= 0) return;
  try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch { /* already closed */ }
}

async function within<T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("worker settlement timeout")), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const lifecycleConfig = defaultGatewayConfig();
const lifecyclePolicy = normalizeExecutionPolicy({
  gatewayPersistenceMode: "durable",
  sideEffect: "read_only",
  memory: "disabled"
}, { provider: "codex" });

function lifecycleRouting(input: ExecutionCreateRequest, requestHash: string): RouterPlanInput {
  const operationId = input.route.mode === "manual" ? input.route.operationId : "codex.request";
  return {
    requestHash,
    catalogRevision: "lifecycle-catalog",
    policyRevision: "lifecycle-policy",
    requestedPlanStorage: "process_local",
    candidates: [{
      provider: "codex",
      operationId,
      driverId: "codex.exec_review",
      availability: "available",
      maturity: "stable",
      driverMaturity: "stable",
      disposition: "exposed",
      registered: true,
      authentication: "ready",
      requestedModelEligibility: "eligible",
      inputModalities: ["text"],
      operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace", networkDomains: [], tools: [] },
      policyDescriptor: driverEnforcementMatrix["codex.exec_review"].descriptor,
      nativeFallbackControl: "verified_absent",
      actualModelVerification: true,
      uniqueCapabilityFit: 1,
      taskAffinity: 1,
      quality: 0.5,
      speed: 0.5
    }],
    policy: input.policy,
    requiredInputModalities: ["text"],
    modelPolicy: input.modelPolicy,
    preference: "balanced",
    originProvider: "codex",
    offloadPolicy: "allow_primary",
    allowedProviders: ["codex"],
    deniedProviders: [],
    experimentalOperationOptIns: []
  };
}

function canonicalJob(repository: JobRepository, suffix: string, continuation = false) {
  const authority = createGatewayRouterAuthority({
    routerRevision: "lifecycle-router",
    providerOrder: lifecycleConfig.routing.providerOrder,
    costClasses: lifecycleConfig.routing.costClasses
  });
  const service = new ExecutionService({
    repository,
    config: lifecycleConfig,
    ...authority,
    routing: lifecycleRouting,
    driverBinding: () => ({
      descriptorHash: "lifecycle-descriptor",
      discoveryRevision: "lifecycle-discovery",
      evidenceHashes: ["lifecycle-evidence"]
    })
  });
  const nativeConversationId = `lifecycle-native-${suffix}`;
  return service.createJob({
    requestId: `lifecycle-${suffix}`,
    publicOperation: continuation ? "agent_continue" : "job_start",
    responseMode: "async",
    route: {
      mode: "manual",
      provider: "codex",
      operationId: continuation ? "codex.resume_session" : "codex.request"
    },
    arguments: continuation
      ? { prompt: suffix, sessionId: nativeConversationId, cwd: process.cwd() }
      : { prompt: suffix, cwd: process.cwd() },
    policy: lifecyclePolicy,
    modelPolicy: "provider_default",
    idempotencyKey: `lifecycle-${suffix}`,
    ...(continuation ? {
      sessionBinding: {
        gatewaySessionId: `lifecycle-session-${suffix}`,
        provider: "codex" as const,
        providerFingerprint: "lifecycle-descriptor",
        nativeConversationId
      }
    } : {})
  }).job;
}

describe("owned process lifecycle", () => {
  it.skipIf(process.platform === "win32")(
    "quarantines a durable job when the provider leader exits but its process group survives",
    async () => {
      const fixture = openFixtureStateStore();
      const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-durable-group-open-"));
      const ready = join(directory, "ready.json");
      const childReady = join(directory, "child-ready");
      let leaderPid = 0;
      let childPid = 0;
      try {
        const descendant = [
          "const fs=require('fs');",
          "process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});",
          `fs.writeFileSync(${JSON.stringify(childReady)},'ready');`,
          "setInterval(()=>{},1000);"
        ].join("");
        const script = [
          "const fs=require('fs'),{spawn}=require('child_process');",
          `const child=spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});`,
          "child.unref();",
          `fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({childPid:child.pid}));`
        ].join("");
        const repository = new JobRepository(fixture.store);
        const job = await canonicalJob(repository, "normal-close-live-descendant", true);
        const claim = repository.claimQueued(job.jobId, "dispatcher-normal-close-live-descendant");
        if (!claim) throw new Error("job was not claimable");
        const worker = new JobWorker(repository, {
          ownerId: "worker-normal-close-live-descendant",
          execute: async context => {
            const result = await runOwnedProcess({
              executable: process.execPath,
              argv: ["-e", script],
              cwd: directory,
              timeoutMs: 2_000,
              expectedOutputFormat: "text"
            }, {
              authorizeSpawn: context.authorizeProviderSpawn,
              authorizeControlStage: context.authorizeProcessControl,
              groupCloseTimeoutMs: 50,
              onSpawn: identity => {
                leaderPid = identity.pid;
                context.recordSpawnedProcess(identity);
              }
            });
            if (result.termination.closeConfirmed) context.recordProcessCloseConfirmed();
            return result;
          }
        });

        const running = worker.run(job.jobId, claim.fence);
        childPid = (JSON.parse(await waitForFile(ready)) as { childPid: number }).childPid;
        await waitForFile(childReady);
        const result = await within(running);

        expect(result).toMatchObject({
          state: "orphan_process_unknown",
          terminationConfirmed: false,
          quarantined: true
        });
        expect(alive(childPid)).toBe(true);
        expect(repository.locksFor(job.jobId)).toEqual(expect.arrayContaining([
          expect.objectContaining({ jobId: job.jobId, type: "conversation", quarantined: true })
        ]));
      } finally {
        killGroup(leaderPid);
        if (childPid > 0 && alive(childPid)) {
          try { process.kill(childPid, "SIGKILL"); } catch { /* already closed */ }
        }
        fixture.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it("quarantines an autonomous provider termination failure while durable state is still running", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-autonomous-signal-failure-"));
    const ready = join(directory, "ready");
    let pid = 0;
    try {
      const repository = new JobRepository(fixture.store);
        const job = await canonicalJob(repository, "autonomous-signal-failure", true);
      const claim = repository.claimQueued(job.jobId, "dispatcher-autonomous-signal-failure");
      if (!claim) throw new Error("job was not claimable");
      const worker = new JobWorker(repository, {
        ownerId: "worker-autonomous-signal-failure",
        execute: async ({ recordSpawnedProcess, authorizeProviderSpawn, authorizeProcessControl }) =>
          await runOwnedProcess({
            executable: process.execPath,
            argv: ["-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`],
            cwd: directory,
            timeoutMs: 25,
            expectedOutputFormat: "text"
          }, {
            authorizeSpawn: authorizeProviderSpawn,
            authorizeControlStage: authorizeProcessControl,
            onSpawn: identity => { pid = identity.pid; recordSpawnedProcess(identity); },
            onProcessGroupSignal: () => { throw new Error("synthetic signal hook failure"); }
          })
      });

      const result = await within(worker.run(job.jobId, claim.fence));

      await waitForFile(ready);
      expect(result).toMatchObject({
        state: "orphan_process_unknown", quarantined: true, terminationConfirmed: false
      });
      expect(alive(pid)).toBe(true);
      expect(repository.locksFor(job.jobId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ jobId: job.jobId, quarantined: true })
      ]));
    } finally {
      killGroup(pid);
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("quarantines direct cancellation after spawn_intent when process identity is absent", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "direct-ambiguous-spawn", true);
      const claim = repository.claimQueued(job.jobId, "dispatcher-direct-ambiguous-spawn");
      if (!claim) throw new Error("job was not claimable");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-direct-ambiguous-spawn");
      repository.acquireLocks(
        job.jobId, claim.fence, "worker-direct-ambiguous-spawn", repository.lockRequests(job.jobId)
      );
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-direct-ambiguous-spawn");
      const worker = new JobWorker(repository, {
        ownerId: "worker-direct-ambiguous-spawn",
        execute: async () => undefined
      });

      const result = await worker.cancel(job.jobId, claim.fence);

      expect(result).toMatchObject({
        state: "orphan_process_unknown", quarantined: true, terminationConfirmed: false
      });
      expect(repository.locksFor(job.jobId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ jobId: job.jobId, quarantined: true })
      ]));
    } finally {
      fixture.close();
    }
  });

  it("reauthorizes immediately before provider spawn after async preparation", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-provider-spawn-authority-"));
    const marker = join(directory, "provider-spawned");
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = await canonicalJob(repository, "provider-spawn-authority");
      const claim = repository.claimQueued(job.jobId, "dispatcher-provider-spawn-authority");
      if (!claim) throw new Error("job was not claimable");
      let processSpawns = 0;
      const worker = new JobWorker(repository, {
        ownerId: "worker-provider-spawn-authority",
        heartbeatIntervalMs: 250,
        execute: async ({ recordSpawnedProcess, authorizeProviderSpawn }) => {
          fixture.setNow("2026-07-11T00:00:00.101Z");
          return await runOwnedProcess({
            executable: process.execPath,
            argv: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'spawned')`],
            cwd: directory,
            timeoutMs: 1_000,
            expectedOutputFormat: "text"
          }, {
            authorizeSpawn: authorizeProviderSpawn,
            onSpawn: identity => { processSpawns += 1; recordSpawnedProcess(identity); }
          });
        }
      });

      await expect(worker.run(job.jobId, claim.fence)).resolves.toMatchObject({
        state: "orphan_process_unknown",
        quarantined: true
      });
      expect(processSpawns).toBe(0);
      await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("propagates cancellation at the hidden-worker spawn boundary without starting a process", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "pre-spawn-cancel");
      const claim = repository.claimQueued(job.jobId, "dispatcher-cancel-boundary");
      let processSpawns = 0;
      const worker = new JobWorker(repository, {
        ownerId: "worker-cancel-boundary",
        heartbeatIntervalMs: 5,
        crashInjector: point => {
          if (point === "after_spawn_intent") repository.requestCancellation(job.jobId, claim.fence);
        },
        execute: async ({ signal, recordSpawnedProcess }) => await runOwnedProcess({
          executable: process.execPath,
          argv: ["-e", "setInterval(()=>{},1000)"],
          cwd: process.cwd(),
          timeoutMs: 10_000,
          expectedOutputFormat: "text"
        }, {
          signal,
          onSpawn: identity => { processSpawns += 1; recordSpawnedProcess(identity); }
        })
      });

      await expect(worker.run(job.jobId, claim.fence)).resolves.toMatchObject({ state: "cancelled" });
      expect(processSpawns).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it("observes a durable cancellation request from another process and confirms termination", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "durable-cancel");
      const claim = repository.claimQueued(job.jobId, "dispatcher-cancel");
      if (!claim) throw new Error("job was not claimable");
      let ready!: () => void;
      const executionReady = new Promise<void>(resolve => { ready = resolve; });
      const worker = new JobWorker(repository, {
        ownerId: "worker-cancel",
        heartbeatIntervalMs: 5,
        execute: async ({ signal }) => await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          ready();
        })
      });

      const running = worker.run(job.jobId, claim.fence);
      await executionReady;
      repository.requestCancellation(job.jobId, claim.fence);

      await expect(running).resolves.toMatchObject({
        state: "cancelled",
        terminationConfirmed: true
      });
    } finally {
      fixture.close();
    }
  });

  it("waits for an observable ready barrier then TERM->KILLs the whole group and confirms close", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-process-group-"));
    const ready = join(directory, "ready.json");
    const childReady = join(directory, "child-ready");
    const controller = new AbortController();
    let childPid = 0;
    try {
      const script = [
        "const fs=require('fs'),{spawn}=require('child_process');",
        "process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});",
        `const child=spawn(process.execPath,['-e',${JSON.stringify(`process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(childReady)},'ready');setInterval(()=>{},1000)`)}],{stdio:'ignore'});`,
        `fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({pid:process.pid,childPid:child.pid}));`,
        "setInterval(()=>{},1000);"
      ].join("");
      const running = runOwnedProcess({
        executable: process.execPath,
        argv: ["-e", script],
        cwd: directory,
        timeoutMs: 10_000,
        expectedOutputFormat: "text"
      }, { signal: controller.signal, terminationGraceMs: 100 });
      const observed = JSON.parse(await waitForFile(ready)) as { childPid: number };
      childPid = observed.childPid;
      await waitForFile(childReady);
      controller.abort();

      const result = await running;
      expect(result.termination).toMatchObject({ termSent: true, killSent: true, closeConfirmed: true });
      expect(alive(childPid)).toBe(false);
    } finally {
      if (childPid && alive(childPid)) process.kill(childPid, "SIGKILL");
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses native interrupt before process-group termination", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-native-interrupt-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    const order: string[] = [];
    try {
      const running = runOwnedProcess({
        executable: process.execPath,
        argv: ["-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)`],
        cwd: directory,
        timeoutMs: 10_000,
        expectedOutputFormat: "text"
      }, {
        signal: controller.signal,
        nativeInterrupt: async () => { order.push("native"); },
        onProcessGroupSignal: signal => order.push(signal)
      });
      await waitForFile(ready);
      controller.abort();
      await running;
      expect(order[0]).toBe("native");
      expect(order).toContain("SIGTERM");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses baseline process-group SIGINT before TERM when no provider interrupt exists", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-baseline-interrupt-"));
    const ready = join(directory, "ready");
    const controller = new AbortController();
    const order: string[] = [];
    try {
      const running = runOwnedProcess({
        executable: process.execPath,
        argv: ["-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');process.on('SIGINT',()=>{});process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)`],
        cwd: directory,
        timeoutMs: 10_000,
        expectedOutputFormat: "text"
      }, { signal: controller.signal, onProcessGroupSignal: signal => order.push(signal) });
      await waitForFile(ready);
      controller.abort();
      await running;
      expect(order.slice(0, 2)).toEqual(["SIGINT", "SIGTERM"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("revokes delayed KILL when heartbeat loses ownership after cancellation abort", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-heartbeat-authority-"));
    const ready = join(directory, "ready");
    const signals: string[] = [];
    let processSettled: Promise<unknown> | undefined;
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = await canonicalJob(repository, "heartbeat-revocation");
      const claim = repository.claimQueued(job.jobId, "dispatcher-heartbeat-revocation");
      if (!claim) throw new Error("job was not claimable");
      const worker = new JobWorker(repository, {
        ownerId: "worker-heartbeat-revocation",
        heartbeatIntervalMs: 5,
        cancellationGraceMs: 25,
        execute: async ({ signal, recordSpawnedProcess, authorizeProcessControl }) => {
          const running = runOwnedProcess({
            executable: process.execPath,
            argv: ["-e", `process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>process.exit(0),250)`],
            cwd: directory,
            timeoutMs: 10_000,
            expectedOutputFormat: "text"
          }, {
            signal,
            onSpawn: recordSpawnedProcess,
            authorizeControlStage: authorizeProcessControl,
            nativeInterrupt: async () => undefined,
            onProcessGroupSignal: processSignal => {
              signals.push(processSignal);
              if (processSignal === "SIGTERM") fixture.setNow("2026-07-11T00:00:10.000Z");
            },
            terminationGraceMs: 25
          });
          processSettled = running.then(
            () => undefined,
            error => error
          );
          return await running;
        }
      });

      const runningJob = worker.run(job.jobId, claim.fence);
      await waitForFile(ready);
      repository.requestCancellation(job.jobId, claim.fence);
      await expect(runningJob).resolves.toMatchObject({ state: "orphan_process_unknown", quarantined: true });
      await expect(processSettled).resolves.toMatchObject({
        name: "ProcessAuthorityRevokedError",
        stage: "sigkill"
      });

      expect(signals.filter(signal => signal === "SIGTERM")).toHaveLength(1);
      expect(signals.filter(signal => signal === "SIGKILL")).toHaveLength(0);
    } finally {
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("quarantines a live process when process-control authorization throws", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-control-authority-error-"));
    const ready = join(directory, "ready");
    const signals: string[] = [];
    let pid = 0;
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "control-authority-error", true);
      const claim = repository.claimQueued(job.jobId, "dispatcher-control-authority-error");
      if (!claim) throw new Error("job was not claimable");
      const reconcile = repository.reconcile.bind(repository);
      vi.spyOn(repository, "authorizeProcessControl").mockImplementation(() => {
        throw new Error("synthetic authority store failure");
      });
      vi.spyOn(repository, "reconcile").mockImplementation(jobId => {
        fixture.setNow("2026-07-11T00:01:00.000Z");
        return reconcile(jobId);
      });
      const worker = new JobWorker(repository, {
        ownerId: "worker-control-authority-error",
        heartbeatIntervalMs: 5,
        execute: async ({ signal, recordSpawnedProcess, authorizeProcessControl }) => await runOwnedProcess({
          executable: process.execPath,
          argv: ["-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`],
          cwd: directory,
          timeoutMs: 10_000,
          expectedOutputFormat: "text"
        }, {
          signal,
          authorizeControlStage: authorizeProcessControl,
          onSpawn: identity => { pid = identity.pid; recordSpawnedProcess(identity); },
          onProcessGroupSignal: signalName => signals.push(signalName),
          terminationGraceMs: 25
        })
      });

      const running = worker.run(job.jobId, claim.fence);
      await waitForFile(ready);
      repository.requestCancellation(job.jobId, claim.fence);
      const result = await within(running);

      expect(result).toMatchObject({
        state: "orphan_process_unknown",
        quarantined: true,
        terminationConfirmed: false
      });
      expect(signals).toEqual([]);
      expect(alive(pid)).toBe(true);
      expect(repository.locksFor(job.jobId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ jobId: job.jobId, quarantined: true })
      ]));
    } finally {
      killGroup(pid);
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("quarantines an observed provider process when execution rejects during cancellation", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-observed-process-error-"));
    const ready = join(directory, "ready");
    let pid = 0;
    let announceSpawned!: () => void;
    const spawned = new Promise<void>(resolve => { announceSpawned = resolve; });
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "observed-process-error", true);
      const claim = repository.claimQueued(job.jobId, "dispatcher-observed-process-error");
      if (!claim) throw new Error("job was not claimable");
      const worker = new JobWorker(repository, {
        ownerId: "worker-observed-process-error",
        heartbeatIntervalMs: 5,
        execute: async ({ signal, recordSpawnedProcess }) => {
          const child = spawn(process.execPath, [
            "-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`
          ], { cwd: directory, detached: process.platform !== "win32", stdio: "ignore" });
          pid = child.pid ?? 0;
          recordSpawnedProcess({
            pid, pgid: pid, executableRealpath: process.execPath, startIdentity: "test-owned-observed-process"
          });
          announceSpawned();
          return await new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("provider cancellation failed")), { once: true });
          });
        }
      });

      const running = worker.run(job.jobId, claim.fence);
      await spawned;
      await waitForFile(ready);
      repository.requestCancellation(job.jobId, claim.fence);
      const result = await within(running);

      expect(result).toMatchObject({
        state: "orphan_process_unknown",
        terminationConfirmed: false,
        quarantined: true
      });
      expect(alive(pid)).toBe(true);
      expect(repository.locksFor(job.jobId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ jobId: job.jobId, quarantined: true })
      ]));
    } finally {
      killGroup(pid);
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("announces ownership loss when provider-spawn authorization throws before process creation", async () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "spawn-authority-error", true);
      const claim = repository.claimQueued(job.jobId, "dispatcher-spawn-authority-error");
      if (!claim) throw new Error("job was not claimable");
      const reconcile = repository.reconcile.bind(repository);
      vi.spyOn(repository, "authorizeProviderSpawn").mockImplementation(() => {
        throw new Error("synthetic spawn authority store failure");
      });
      vi.spyOn(repository, "reconcile").mockImplementation(jobId => {
        fixture.setNow("2026-07-11T00:01:00.000Z");
        return reconcile(jobId);
      });
      let processSpawns = 0;
      const worker = new JobWorker(repository, {
        ownerId: "worker-spawn-authority-error",
        heartbeatIntervalMs: 250,
        execute: async ({ authorizeProviderSpawn }) => {
          await authorizeProviderSpawn();
          processSpawns += 1;
          return { impossible: true };
        }
      });

      await expect(within(worker.run(job.jobId, claim.fence))).resolves.toMatchObject({
        state: "orphan_process_unknown",
        quarantined: true,
        terminationConfirmed: false
      });
      expect(processSpawns).toBe(0);
      expect(repository.locksFor(job.jobId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ jobId: job.jobId, quarantined: true })
      ]));
    } finally {
      fixture.close();
    }
  });

  it("quarantines direct cancellation when every authorized signal hook fails", async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-direct-signal-error-"));
    const ready = join(directory, "ready");
    const signals: string[] = [];
    let pid = 0;
    try {
      const child = spawn(process.execPath, [
        "-e", `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`
      ], { cwd: directory, detached: process.platform !== "win32", stdio: "ignore" });
      pid = child.pid ?? 0;
      await waitForFile(ready);

      const repository = new JobRepository(fixture.store);
      const job = await canonicalJob(repository, "direct-signal-error", true);
      const claim = repository.claimQueued(job.jobId, "dispatcher-direct-signal-error");
      if (!claim) throw new Error("job was not claimable");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-direct-signal-error");
      repository.acquireLocks(
        job.jobId, claim.fence, "worker-direct-signal-error", repository.lockRequests(job.jobId)
      );
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-direct-signal-error");
      repository.recordProcessIdentity(job.jobId, claim.fence, "worker-direct-signal-error", {
        pid, pgid: pid, executableRealpath: process.execPath, startIdentity: "test-owned-live-process"
      });
      const worker = new JobWorker(repository, {
        ownerId: "worker-direct-signal-error",
        execute: async () => undefined,
        signalProcessGroup: async (_identity, signal) => {
          signals.push(signal);
          throw new Error(`synthetic ${signal} failure`);
        },
        cancellationGraceMs: 10
      });

      const result = await within(worker.cancel(job.jobId, claim.fence));
      expect(result).toMatchObject({
        state: "orphan_process_unknown",
        terminationConfirmed: false,
        quarantined: true
      });
      expect(signals).toEqual(["SIGINT", "SIGTERM", "SIGKILL"]);
      expect(alive(pid)).toBe(true);
      expect(repository.locksFor(job.jobId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ jobId: job.jobId, quarantined: true })
      ]));
    } finally {
      killGroup(pid);
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("kills a TERM-ignoring descendant after the process-group leader exits", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-descendant-kill-"));
    const ready = join(directory, "ready.json");
    const childReady = join(directory, "child-ready");
    const controller = new AbortController();
    let childPid = 0;
    try {
      const script = [
        "const fs=require('fs'),{spawn}=require('child_process');",
        "process.on('SIGINT',()=>{});process.on('SIGTERM',()=>process.exit(0));",
        `const child=spawn(process.execPath,['-e',${JSON.stringify(`process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(childReady)},'ready');setInterval(()=>{},1000)`)}],{stdio:'ignore'});`,
        `fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({childPid:child.pid}));`,
        "setInterval(()=>{},1000);"
      ].join("");
      const running = runOwnedProcess({
        executable: process.execPath,
        argv: ["-e", script],
        cwd: directory,
        timeoutMs: 10_000,
        expectedOutputFormat: "text"
      }, { signal: controller.signal, nativeInterruptTimeoutMs: 20, terminationGraceMs: 100 });
      childPid = (JSON.parse(await waitForFile(ready)) as { childPid: number }).childPid;
      await waitForFile(childReady);
      controller.abort();
      const result = await running;
      expect(result.termination).toMatchObject({ killSent: true, closeConfirmed: true });
      expect(alive(childPid)).toBe(false);
    } finally {
      if (childPid && alive(childPid)) process.kill(childPid, "SIGKILL");
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("never signals PID or PGID after worker ownership is lost", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new JobRepository(fixture.store, {
        dispatchLeaseMs: 100,
        workerLeaseMs: 100
      });
      const job = repository.create({
        operationSpec: {
          version: 1, operationId: "codex.request", provider: "codex", driverId: "codex.exec",
          routeDecisionId: "decision-owner-loss", contextManifestId: "context-owner-loss",
          policyRevision: "policy-1", payloadId: "payload-owner-loss", argumentDigest: "sha256:owner-loss"
        },
        requestHash: "sha256:owner-loss",
        sensitivity: "internal",
        payload: { prompt: "x" },
        locks: [{ type: "provider", key: "codex" }]
      });
      const claim = repository.claimQueued(job.jobId, "dispatcher-a");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-a");
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-a");
      repository.recordProcessIdentity(job.jobId, claim.fence, "worker-a", {
        pid: 123, pgid: 123, executableRealpath: "/fixture/codex", startIdentity: "start-1"
      });
      fixture.setNow("2026-07-11T00:00:00.101Z");

      expect(repository.reconcile(job.jobId)).toMatchObject({ state: "orphan_process_unknown", quarantined: true });
    } finally {
      fixture.close();
    }
  });
});
