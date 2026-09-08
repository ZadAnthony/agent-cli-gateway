import { chmod, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import { MemoryDiscoveryCache } from "../src/discovery/cache.js";
import { DiscoveryManager, type DiscoveryPreviewOptions } from "../src/discovery/manager.js";
import type { DiscoverySnapshot, NativeControlProbe, ProbeEvidence } from "../src/discovery/types.js";
import { DiscoveryGenerationOwner } from "../src/execution/freshnessGeneration.js";
import { runOwnedProcess } from "../src/process/runner.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";
import { PROVIDER_ADAPTER_REVISION } from "../src/jobs/runtimeRevisions.js";
import type { ProviderDriver } from "../src/providers/drivers/types.js";
import { createGatewayServer } from "../src/server.js";

function discoveryResult(command: PreparedCommand): CompletedProcess {
  const argv = command.argv.join(" ");
  const stdout = argv === "--version" ? "fixture-cli 1.0.0\n"
    : argv === "auth status --json" ? JSON.stringify({ loggedIn: true })
      : argv === "login status" ? "Logged in using fixture\n"
      : "fixture help\n";
  return {
    command,
    exitCode: 0,
    signal: null,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    timedOut: false
  };
}

async function writeFixtureCli(path: string, label: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\nprintf '${label}'\n`, { mode: 0o755 });
  await chmod(path, 0o755);
}

class FailRefreshCache extends MemoryDiscoveryCache {
  failRefresh = false;

  override async replace(snapshot: DiscoverySnapshot): Promise<void> {
    if (this.failRefresh) throw new Error("fixture discovery publication failed");
    await super.replace(snapshot);
  }
}

function fixtureClaudeDriver(executable: string, onExecution: () => void): ProviderDriver {
  return {
    descriptor: {
      provider: "claude",
      driverId: "claude.headless",
      revision: "claude.headless-v1",
      driverMaturity: "stable",
      operations: [{ operationId: "claude.request", maturity: "stable", disposition: "exposed" }],
      supportedBuilds: [{
        platform: process.platform,
        architecture: process.arch,
        binarySha256: "compat-any-binary",
        adapterRevision: PROVIDER_ADAPTER_REVISION
      }],
      model: { nativeFallbackControl: "suppressed", actualModelVerification: false },
      access: { fullAccess: false },
      sessions: { callerSuppliedId: false, gatewayCreated: false, nativeIdCapture: false, fork: false },
      evidence: { descriptorHash: "fixture-hot-refresh", observedAt: "2026-08-11T00:00:00.000Z" }
    },
    async discover(context) {
      const identity = context.snapshot.providers.claude.binaryIdentity;
      return {
        provider: "claude",
        driverId: "claude.headless",
        revision: "claude.headless-v1",
        supported: Boolean(identity),
        evidenceHashes: identity ? ["fixture-hot-refresh", identity.sha256] : []
      };
    },
    async prepare(spec) {
      return {
        kind: "process",
        command: {
          executable,
          argv: [],
          cwd: spec.executionCwd,
          env: {},
          timeoutMs: 1_000,
          maxOutputBytes: 1_024,
          expectedOutputFormat: "text"
        }
      };
    },
    async execute(invocation, _sink, signal, host) {
      if (!host) throw new Error("fixture driver requires InvocationProcessHost");
      const completed = await runOwnedProcess(invocation.command, host.processOptions(signal));
      onExecution();
      return { value: completed, events: [] };
    },
    async normalize(raw, operationId) {
      const completed = raw.value as CompletedProcess;
      return {
        provider: "claude",
        driverId: "claude.headless",
        operationId,
        text: completed.stdout,
        warnings: []
      };
    }
  };
}

function fixtureCodexDriver(executable: string, onExecution: () => void): ProviderDriver {
  return {
    descriptor: {
      provider: "codex",
      driverId: "codex.exec_review",
      revision: "codex.exec_review-v1",
      driverMaturity: "stable",
      operations: [{ operationId: "codex.request", maturity: "stable", disposition: "exposed" }],
      supportedBuilds: [{
        platform: process.platform,
        architecture: process.arch,
        binarySha256: "compat-any-binary",
        adapterRevision: PROVIDER_ADAPTER_REVISION
      }],
      model: { nativeFallbackControl: "suppressed", actualModelVerification: false },
      access: { fullAccess: false },
      sessions: { callerSuppliedId: false, gatewayCreated: false, nativeIdCapture: false, fork: false },
      evidence: { descriptorHash: "fixture-hot-refresh-codex", observedAt: "2026-08-11T00:00:00.000Z" }
    },
    async discover(context) {
      const identity = context.snapshot.providers.codex.binaryIdentity;
      return {
        provider: "codex",
        driverId: "codex.exec_review",
        revision: "codex.exec_review-v1",
        supported: Boolean(identity),
        evidenceHashes: identity ? ["fixture-hot-refresh-codex", identity.sha256] : []
      };
    },
    async prepare(spec) {
      return {
        kind: "process",
        command: {
          executable,
          argv: [],
          cwd: spec.executionCwd,
          env: {},
          timeoutMs: 1_000,
          maxOutputBytes: 1_024,
          expectedOutputFormat: "text"
        }
      };
    },
    async execute(invocation, _sink, signal, host) {
      if (!host) throw new Error("fixture driver requires InvocationProcessHost");
      const completed = await runOwnedProcess(invocation.command, host.processOptions(signal));
      onExecution();
      return { value: completed, events: [] };
    },
    async normalize(raw, operationId) {
      const completed = raw.value as CompletedProcess;
      return {
        provider: "codex",
        driverId: "codex.exec_review",
        operationId,
        text: completed.stdout,
        warnings: []
      };
    }
  };
}

describe("resident provider CLI hot refresh", () => {
  it.each([
    ["a PATH symlink replacement"],
    ["an explicit binary in-place replacement"]
  ])("binds a new manual request to %s without repeating unchanged probes", async replacement => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-"));
    const binaryA = join(directory, "fixture-a");
    const binaryB = join(directory, "fixture-b");
    const binaryC = join(directory, "fixture-c");
    const binaryLink = join(directory, "fixture-claude");
    const executable = replacement === "a PATH symlink replacement" ? binaryLink : binaryA;
    const stateDirectory = join(directory, "state");
    const probes: PreparedCommand[] = [];
    let executions = 0;
    await writeFixtureCli(binaryA, "A");
    await writeFixtureCli(binaryB, "B");
    await writeFixtureCli(binaryC, "C");
    if (replacement === "a PATH symlink replacement") await symlink(binaryA, binaryLink);

    const driver = fixtureClaudeDriver(executable, () => { executions += 1; });

    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: stateDirectory,
        timeouts: { healthMs: 1_000, requestMs: 1_000 },
        output: { maxBytes: 1_024 },
        providers: {
          claude: { binary: executable },
          codex: { enabled: false },
          grok: { enabled: false },
          agy: { enabled: false }
        }
      }),
      discoveryRunner: async command => {
        probes.push(command);
        return discoveryResult(command);
      },
      executionDrivers: [driver]
    });
    const request = async (requestId: string, responseMode: "sync" | "async" = "sync") => await runtime.executionService!.execute({
      requestId,
      publicOperation: "claude_request",
      responseMode,
      route: { provider: "claude", operationId: "claude.request" },
      arguments: { prompt: requestId, cwd: process.cwd() },
      access: "read_only",
      modelPolicy: "provider_default",
      ...(responseMode === "async" ? { idempotencyKey: requestId } : {})
    });

    try {
      await runtime.startup();
      const first = await request("hot-refresh-a");
      expect(first).toMatchObject({ ok: true, provider: "claude", value: { text: "A" } });
      const startupAndFirstProbeCount = probes.length;

      if (replacement === "a PATH symlink replacement") {
        await unlink(binaryLink);
        await symlink(binaryB, binaryLink);
      } else {
        await writeFixtureCli(binaryA, "B");
      }
      const second = await request("hot-refresh-b");

      expect(second).toMatchObject({ ok: true, provider: "claude", value: { text: "B" } });
      expect(probes.slice(startupAndFirstProbeCount)).toHaveLength(3);
      expect(probes.slice(startupAndFirstProbeCount).every(command => command.executable === executable)).toBe(true);

      const afterRefreshProbeCount = probes.length;
      const unchanged = await request("hot-refresh-unchanged");
      expect(unchanged).toMatchObject({ ok: true, provider: "claude", value: { text: "B" } });
      expect(probes).toHaveLength(afterRefreshProbeCount);

      if (replacement === "a PATH symlink replacement") {
        await unlink(binaryLink);
        await symlink(binaryC, binaryLink);
      } else {
        await writeFixtureCli(binaryA, "C");
      }
      const beforeConcurrentRefresh = probes.length;
      // The assertion is about freshness acquisition, not queue throughput;
      // freeze dispatch so all eight requests remain independently inspectable.
      await runtime.jobDispatcher?.stop();
      const concurrent = await Promise.all(Array.from({ length: 8 }, (_, index) =>
        request(`hot-refresh-concurrent-${index}`, "async")
      ));
      expect(concurrent.map(result => result.ok ? result.job.state : {
        code: result.code,
        message: result.message
      })).toEqual(Array(8).fill("queued"));
      // Eight requests all saw the same post-refresh generation; only the
      // changed provider performed one complete discovery cycle.
      expect(probes.slice(beforeConcurrentRefresh)).toHaveLength(3);
      expect(executions).toBe(3);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails a queued A binding before spawn after A changes, then permits a new B binding", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-durable-"));
    const executable = join(directory, "fixture-claude");
    let executions = 0;
    await writeFixtureCli(executable, "A");
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state"),
        timeouts: { healthMs: 1_000, requestMs: 1_000 },
        output: { maxBytes: 1_024 },
        providers: {
          claude: { binary: executable },
          codex: { enabled: false },
          grok: { enabled: false },
          agy: { enabled: false }
        }
      }),
      discoveryRunner: async command => discoveryResult(command),
      executionDrivers: [fixtureClaudeDriver(executable, () => { executions += 1; })]
    });
    const request = async (requestId: string) => await runtime.executionService!.execute({
      requestId,
      publicOperation: "claude_request",
      responseMode: "async",
      route: { provider: "claude", operationId: "claude.request" },
      arguments: { prompt: requestId, cwd: process.cwd() },
      access: "read_only",
      modelPolicy: "provider_default",
      idempotencyKey: requestId
    });

    try {
      await runtime.startup();
      await runtime.jobDispatcher?.stop();
      const queuedA = await request("queued-on-a");
      if (!queuedA.ok) throw new Error(queuedA.message);
      expect(queuedA.job).toMatchObject({ state: "queued" });

      await writeFixtureCli(executable, "B");
      await runtime.jobDispatcher!.scanOnce();
      const staleJob = runtime.jobRepository!.get(queuedA.job.jobId)!;
      expect(staleJob).toMatchObject({
        state: "incompatible",
        result: {
          ok: false,
          code: "capability_drift",
          details: { reason: "binding_manifest_mismatch" }
        }
      });
      expect(staleJob.processIdentity).toBeUndefined();
      expect(executions).toBe(0);

      const queuedB = await request("bound-on-b");
      if (!queuedB.ok) throw new Error(queuedB.message);
      await runtime.jobDispatcher!.scanOnce();
      expect(runtime.jobRepository!.get(queuedB.job.jobId)).toMatchObject({ state: "succeeded" });
      expect(executions).toBe(1);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not invalidate a queued Claude binding when only Codex refreshes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-isolation-"));
    const claude = join(directory, "fixture-claude");
    const codex = join(directory, "fixture-codex");
    const probes: PreparedCommand[] = [];
    const executions = { claude: 0, codex: 0 };
    await writeFixtureCli(claude, "CLAUDE");
    await writeFixtureCli(codex, "CODEX-A");
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state"),
        timeouts: { healthMs: 1_000, requestMs: 1_000 },
        output: { maxBytes: 1_024 },
        providers: {
          claude: { binary: claude },
          codex: { binary: codex },
          grok: { enabled: false },
          agy: { enabled: false }
        }
      }),
      discoveryRunner: async command => {
        probes.push(command);
        return discoveryResult(command);
      },
      executionDrivers: [
        fixtureClaudeDriver(claude, () => { executions.claude += 1; }),
        fixtureCodexDriver(codex, () => { executions.codex += 1; })
      ]
    });
    const request = async (
      provider: "claude" | "codex",
      requestId: string
    ) => await runtime.executionService!.execute({
      requestId,
      publicOperation: provider === "claude" ? "claude_request" : "codex_exec",
      responseMode: "async",
      route: {
        provider,
        operationId: provider === "claude" ? "claude.request" : "codex.request"
      },
      arguments: { prompt: requestId, cwd: process.cwd() },
      access: "read_only",
      modelPolicy: "provider_default",
      idempotencyKey: requestId
    });

    try {
      await runtime.startup();
      await runtime.jobDispatcher?.stop();
      const queuedClaude = await request("claude", "queued-claude-a");
      if (!queuedClaude.ok) throw new Error(queuedClaude.message);
      expect(queuedClaude.job).toMatchObject({ state: "queued" });

      await writeFixtureCli(codex, "CODEX-B");
      const beforeCodexRefresh = probes.length;
      const queuedCodex = await request("codex", "fresh-codex-b");
      if (!queuedCodex.ok) throw new Error(queuedCodex.message);
      expect(probes.slice(beforeCodexRefresh)).toHaveLength(3);
      expect(probes.slice(beforeCodexRefresh).every(command => command.executable === codex)).toBe(true);

      await runtime.jobDispatcher!.scanOnce();
      expect(runtime.jobRepository!.get(queuedClaude.job.jobId)).toMatchObject({ state: "succeeded" });
      expect(runtime.jobRepository!.get(queuedCodex.job.jobId)).toMatchObject({ state: "succeeded" });
      expect(executions).toEqual({ claude: 1, codex: 1 });
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains the published generation and creates no job when refresh publication fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-failure-"));
    const executable = join(directory, "fixture-claude");
    const cache = new FailRefreshCache();
    let executions = 0;
    await writeFixtureCli(executable, "A");
    const discovery = new DiscoveryManager({
      cache,
      runner: async command => discoveryResult(command),
      executables: { claude: executable },
      enabled: { claude: true, codex: false, grok: false, agy: false },
      timeoutMs: 1_000
    });
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state"),
        timeouts: { healthMs: 1_000, requestMs: 1_000 },
        output: { maxBytes: 1_024 },
        providers: {
          claude: { binary: executable },
          codex: { enabled: false },
          grok: { enabled: false },
          agy: { enabled: false }
        }
      }),
      discovery,
      executionDrivers: [fixtureClaudeDriver(executable, () => { executions += 1; })]
    });
    const request = async (requestId: string) => await runtime.executionService!.execute({
      requestId,
      publicOperation: "claude_request",
      responseMode: "async",
      route: { provider: "claude", operationId: "claude.request" },
      arguments: { prompt: requestId, cwd: process.cwd() },
      access: "read_only",
      modelPolicy: "provider_default",
      idempotencyKey: requestId
    });

    try {
      await runtime.startup();
      await runtime.jobDispatcher?.stop();
      // GatewayServer.startup() no longer probes discovery: the first request
      // for a provider is what establishes its generation. Prime one here
      // (with the dispatcher stopped, so it stays queued rather than
      // executing) so the assertions below observe an actual refresh.
      const primed = await request("prime-generation-a");
      if (!primed.ok) throw new Error(primed.message);
      const publishedA = runtime.discovery.current();
      const beforeFailedRequest = runtime.jobRepository!.list();
      await writeFixtureCli(executable, "B");
      cache.failRefresh = true;
      const failed = await request("refresh-publication-fails");
      expect(failed).toMatchObject({
        ok: false,
        code: "catalog_unavailable",
        phase: "binding",
        details: { reason: "catalog_publication_failed" }
      });
      expect(runtime.jobRepository!.list()).toEqual(beforeFailedRequest);
      expect(runtime.discovery.current()?.revision).toBe(publishedA?.revision);
      expect(executions).toBe(0);

      cache.failRefresh = false;
      const recovered = await request("refresh-publication-recovers");
      if (!recovered.ok) throw new Error(recovered.message);
      await runtime.jobDispatcher!.scanOnce();
      expect(runtime.jobRepository!.get(recovered.job.jobId)).toMatchObject({ state: "succeeded" });
      expect(executions).toBe(1);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects an authentication-probe timeout before publishing or creating a job, then recovers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-auth-timeout-"));
    const executable = join(directory, "fixture-claude");
    let authenticationTimedOut = false;
    let executions = 0;
    await writeFixtureCli(executable, "A");
    const discovery = new DiscoveryManager({
      runner: async command => {
        const result = discoveryResult(command);
        return authenticationTimedOut && command.argv.join(" ") === "auth status --json"
          ? { ...result, exitCode: null, timedOut: true }
          : result;
      },
      executables: { claude: executable },
      enabled: { claude: true, codex: false, grok: false, agy: false },
      timeoutMs: 1_000
    });
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state"),
        timeouts: { healthMs: 1_000, requestMs: 1_000 },
        output: { maxBytes: 1_024 },
        providers: {
          claude: { binary: executable },
          codex: { enabled: false },
          grok: { enabled: false },
          agy: { enabled: false }
        }
      }),
      discovery,
      executionDrivers: [fixtureClaudeDriver(executable, () => { executions += 1; })]
    });
    const request = async (requestId: string) => await runtime.executionService!.execute({
      requestId,
      publicOperation: "claude_request",
      responseMode: "async",
      route: { provider: "claude", operationId: "claude.request" },
      arguments: { prompt: requestId, cwd: process.cwd() },
      access: "read_only",
      modelPolicy: "provider_default",
      idempotencyKey: requestId
    });

    try {
      await runtime.startup();
      await runtime.jobDispatcher?.stop();
      // GatewayServer.startup() no longer probes discovery: prime a
      // generation for "A" first so the auth-timeout below is an actual
      // refresh (drift-triggered), not the bootstrap acquire.
      const primed = await request("prime-generation-a");
      if (!primed.ok) throw new Error(primed.message);
      const publishedA = runtime.discovery.current();
      const beforeFailedRequest = runtime.jobRepository!.list();
      await writeFixtureCli(executable, "B");
      authenticationTimedOut = true;

      const failed = await request("refresh-auth-timeout");
      expect(failed).toMatchObject({ ok: false, phase: "binding" });
      expect(runtime.discovery.current()?.revision).toBe(publishedA?.revision);
      expect(runtime.jobRepository!.list()).toEqual(beforeFailedRequest);
      expect(executions).toBe(0);

      authenticationTimedOut = false;
      const recovered = await request("refresh-auth-timeout-recovery");
      if (!recovered.ok) throw new Error(recovered.message);
      await runtime.jobDispatcher!.scanOnce();
      expect(runtime.jobRepository!.get(recovered.job.jobId)).toMatchObject({ state: "succeeded" });
      expect(executions).toBe(1);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a timed-out native-control candidate before it can replace the published generation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-native-timeout-"));
    const executable = join(directory, "fixture-codex");
    let nativeControlTimedOut = false;
    await writeFixtureCli(executable, "A");
    const nativeControlProbe: NativeControlProbe = {
      async probe(provider, operation): Promise<ProbeEvidence> {
        if (nativeControlTimedOut && operation === "account/read") {
          return {
            provider,
            probeId: operation,
            outcome: "failure",
            networkDomain: "provider_control",
            observedAt: "2026-08-11T00:00:00.000Z",
            timedOut: true,
            errorCode: "probe_failed"
          };
        }
        return {
          provider,
          probeId: operation,
          outcome: "success",
          networkDomain: "provider_control",
          observedAt: "2026-08-11T00:00:00.000Z",
          ...(operation === "model/list" ? { metadata: { models: [{ id: "fixture-model" }] } } : {})
        };
      }
    };
    const discovery = new DiscoveryManager({
      runner: async command => discoveryResult(command),
      nativeControlProbe,
      executables: { codex: executable },
      enabled: { claude: false, codex: true, grok: false, agy: false },
      timeoutMs: 1_000
    });

    try {
      const publishedA = await discovery.startup();
      await writeFixtureCli(executable, "B");
      nativeControlTimedOut = true;
      await expect(discovery.previewRefresh({ providers: ["codex"], deadlineMs: 1_000 }))
        .rejects.toThrow("discovery required probe timed out");
      expect(discovery.current()?.revision).toBe(publishedA.revision);

      nativeControlTimedOut = false;
      const recovered = await discovery.previewRefresh({ providers: ["codex"], deadlineMs: 1_000 });
      await discovery.publish(recovered);
      expect(discovery.current()?.revision).not.toBe(publishedA.revision);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a slow unchanged identity observation at the caller deadline before routing or job creation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-observation-deadline-"));
    const executable = join(directory, "fixture-claude");
    const probes: PreparedCommand[] = [];
    let executions = 0;
    await writeFixtureCli(executable, "A");
    const discovery = new DiscoveryManager({
      runner: async command => {
        probes.push(command);
        return discoveryResult(command);
      },
      executables: { claude: executable },
      enabled: { claude: true, codex: false, grok: false, agy: false },
      timeoutMs: 1_000
    });
    const observe = discovery.observeBinaryIdentity.bind(discovery);
    let releaseObservation!: () => void;
    const observationGate = new Promise<void>(resolve => { releaseObservation = resolve; });
    let signalObservationComplete!: () => void;
    const observationComplete = new Promise<void>(resolve => { signalObservationComplete = resolve; });
    vi.spyOn(discovery, "observeBinaryIdentity").mockImplementation(async provider => {
      await observationGate;
      try {
        return await observe(provider);
      } finally {
        signalObservationComplete();
      }
    });
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state"),
        timeouts: { healthMs: 1_000, requestMs: 20 },
        output: { maxBytes: 1_024 },
        providers: {
          claude: { binary: executable },
          codex: { enabled: false },
          grok: { enabled: false },
          agy: { enabled: false }
        }
      }),
      discovery,
      executionDrivers: [fixtureClaudeDriver(executable, () => { executions += 1; })]
    });
    const request = async (requestId: string) => await runtime.executionService!.execute({
      requestId,
      publicOperation: "claude_request",
      responseMode: "async",
      route: { provider: "claude", operationId: "claude.request" },
      arguments: { prompt: requestId, cwd: process.cwd() },
      access: "read_only",
      modelPolicy: "provider_default",
      idempotencyKey: requestId
    });

    try {
      await runtime.startup();
      await runtime.jobDispatcher?.stop();
      // GatewayServer.startup() no longer probes discovery. Prime a
      // generation first (this bootstrap acquire never calls
      // observeBinaryIdentity, so it does not touch the gate below); only the
      // later request should hit the spied, gated identity observation.
      const primed = await request("prime-generation-a");
      if (!primed.ok) throw new Error(primed.message);
      const published = runtime.discovery.current();
      const beforeFailedRequest = runtime.jobRepository!.list();
      const startupProbeCount = probes.length;
      const releaseTimer = setTimeout(releaseObservation, 80);
      const startedAtMs = Date.now();
      const failed = await request("slow-unchanged-observation");
      const elapsedMs = Date.now() - startedAtMs;
      await observationComplete;
      clearTimeout(releaseTimer);

      expect(elapsedMs).toBeLessThan(70);
      expect(failed).toMatchObject({ ok: false, code: "capability_unavailable", phase: "binding" });
      expect(runtime.jobRepository!.list()).toEqual(beforeFailedRequest);
      expect(runtime.discovery.current()?.revision).toBe(published?.revision);
      expect(probes).toHaveLength(startupProbeCount);
      expect(executions).toBe(0);
    } finally {
      releaseObservation();
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not let a short caller shorten a shared provider refresh needed by a later caller", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-shared-deadline-"));
    const executable = join(directory, "fixture-claude");
    await writeFixtureCli(executable, "A");
    const baseline = await new DiscoveryManager({
      runner: async command => discoveryResult(command),
      executables: { claude: executable },
      enabled: { claude: true, codex: false, grok: false, agy: false },
      timeoutMs: 1_000
    }).startup();
    const identity = baseline.providers.claude.binaryIdentity;
    if (!identity) throw new Error("fixture discovery did not produce a binary identity");
    const refreshed = structuredClone(baseline);
    refreshed.revision = "provider-generation";
    refreshed.providers.claude.binaryIdentity = { ...identity, sha256: "b".repeat(64) };
    const previewCalls: DiscoveryPreviewOptions[] = [];
    let signalFirstObservation!: () => void;
    const firstObservation = new Promise<void>(resolve => { signalFirstObservation = resolve; });
    let signalProviderRefresh!: () => void;
    const providerRefreshStarted = new Promise<void>(resolve => { signalProviderRefresh = resolve; });
    let releaseProviderRefresh!: () => void;
    const providerRefreshGate = new Promise<void>(resolve => { releaseProviderRefresh = resolve; });
    let observations = 0;
    const discovery = {
      startup: async () => baseline,
      observeBinaryIdentity: async () => {
        observations += 1;
        if (observations === 1) {
          signalFirstObservation();
          await new Promise<void>(resolve => setTimeout(resolve, 40));
        }
        return refreshed.providers.claude.binaryIdentity;
      },
      previewRefresh: async (options: DiscoveryPreviewOptions = {}) => {
        previewCalls.push(options);
        signalProviderRefresh();
        await providerRefreshGate;
        return refreshed;
      },
      publish: async (snapshot: DiscoverySnapshot) => snapshot
    } as unknown as DiscoveryManager;
    const config = normalizeGatewayConfig({
      version: 1,
      stateBaseDir: join(directory, "state"),
      timeouts: { healthMs: 1_000, requestMs: 60 },
      output: { maxBytes: 1_024 },
      providers: {
        claude: { binary: executable },
        codex: { enabled: false },
        grok: { enabled: false },
        agy: { enabled: false }
      }
    });
    const owner = new DiscoveryGenerationOwner({ discovery, config, resolveDrivers: () => [] });
    let shortOutcome: "pending" | "fulfilled" | "rejected" = "pending";

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T00:00:00.000Z"));
    try {
      await owner.startup();
      const shortCaller = owner.acquire(["claude"]);
      void shortCaller.then(
        () => { shortOutcome = "fulfilled"; },
        () => { shortOutcome = "rejected"; }
      );
      await firstObservation;
      await vi.advanceTimersByTimeAsync(40);
      await providerRefreshStarted;

      const longCaller = owner.acquire(["claude"]);
      void longCaller.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20);
      expect(shortOutcome).toBe("rejected");

      releaseProviderRefresh();
      await expect(longCaller).resolves.toMatchObject({ snapshot: { revision: "provider-generation" } });
      expect(previewCalls).toHaveLength(1);
      expect(previewCalls[0]?.deadlineMs).toBe(config.timeouts.requestMs);
      expect(owner.current()?.revision).toBe("provider-generation");
      await expect(shortCaller).rejects.toThrow("discovery refresh deadline exceeded");
    } finally {
      releaseProviderRefresh();
      vi.useRealTimers();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("probes concurrently requested providers in parallel on a cold start and keeps both fresh", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-cold-parallel-"));
    const claudeExecutable = join(directory, "fixture-claude");
    const codexExecutable = join(directory, "fixture-codex");
    await writeFixtureCli(claudeExecutable, "A");
    await writeFixtureCli(codexExecutable, "B");
    const baseline = await new DiscoveryManager({
      runner: async command => discoveryResult(command),
      executables: { claude: claudeExecutable, codex: codexExecutable },
      enabled: { claude: true, codex: true, grok: false, agy: false },
      timeoutMs: 1_000
    }).startup();
    const fresh = (provider: "claude" | "codex", sha: string): DiscoverySnapshot => {
      const snapshot = structuredClone(baseline);
      snapshot.revision = `${provider}-fresh`;
      const identity = snapshot.providers[provider].binaryIdentity;
      if (!identity) throw new Error("fixture discovery did not produce a binary identity");
      snapshot.providers[provider].binaryIdentity = { ...identity, sha256: sha };
      return snapshot;
    };
    let releaseClaude!: () => void;
    const claudeGate = new Promise<void>(resolve => { releaseClaude = resolve; });
    let assembled = 0;
    const discovery = {
      startup: async () => baseline,
      observeBinaryIdentity: async () => undefined,
      previewRefresh: async (options: DiscoveryPreviewOptions = {}) => {
        if (options.providers?.[0] === "claude") {
          await claudeGate;
          return fresh("claude", "c".repeat(64));
        }
        return fresh("codex", "d".repeat(64));
      },
      assemble: (providers: DiscoverySnapshot["providers"]) => ({
        revision: `merged-${assembled += 1}`,
        observedAt: new Date().toISOString(),
        providers
      }),
      publish: async (snapshot: DiscoverySnapshot) => snapshot
    } as unknown as DiscoveryManager;
    const config = normalizeGatewayConfig({
      version: 2,
      stateBaseDir: join(directory, "state"),
      timeouts: { healthMs: 1_000, requestMs: 5_000 },
      providers: {
        claude: { binary: claudeExecutable },
        codex: { binary: codexExecutable },
        grok: { enabled: false },
        agy: { enabled: false }
      }
    });
    const owner = new DiscoveryGenerationOwner({ discovery, config, resolveDrivers: () => [] });
    try {
      const claudeAcquire = owner.acquire(["claude"]);
      const codexAcquire = owner.acquire(["codex"]);
      // Codex must not wait behind the still-gated claude probe.
      const codexGeneration = await Promise.race([
        codexAcquire,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("codex waited behind claude")), 500))
      ]);
      expect(codexGeneration.snapshot.providers.codex.binaryIdentity?.sha256).toBe("d".repeat(64));

      releaseClaude();
      const claudeGeneration = await claudeAcquire;
      // The later publication merges into the generation published meanwhile:
      // neither provider's fresh facts are overwritten by the other's stale copy.
      expect(claudeGeneration.snapshot.providers.claude.binaryIdentity?.sha256).toBe("c".repeat(64));
      expect(claudeGeneration.snapshot.providers.codex.binaryIdentity?.sha256).toBe("d".repeat(64));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("passes the request deadline to force refresh and pre-bind singleflight refreshes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-hot-refresh-deadline-"));
    const executable = join(directory, "fixture-claude");
    await writeFixtureCli(executable, "A");
    const baseline = await new DiscoveryManager({
      runner: async command => discoveryResult(command),
      executables: { claude: executable },
      enabled: { claude: true, codex: false, grok: false, agy: false },
      timeoutMs: 1_000
    }).startup();
    const identity = baseline.providers.claude.binaryIdentity;
    if (!identity) throw new Error("fixture discovery did not produce a binary identity");
    const forced = structuredClone(baseline);
    forced.revision = "forced-generation";
    forced.providers.claude.binaryIdentity = { ...identity, sha256: "b".repeat(64) };
    const refreshed = structuredClone(forced);
    refreshed.revision = "provider-generation";
    refreshed.providers.claude.binaryIdentity = {
      ...forced.providers.claude.binaryIdentity!,
      sha256: "c".repeat(64)
    };
    const previewCalls: DiscoveryPreviewOptions[] = [];
    let startupDeadline: number | undefined;
    let observedIdentity = forced.providers.claude.binaryIdentity;
    let releaseProviderRefresh!: () => void;
    const providerRefreshGate = new Promise<void>(resolve => { releaseProviderRefresh = resolve; });
    let signalProviderRefresh!: () => void;
    const providerRefreshStarted = new Promise<void>(resolve => { signalProviderRefresh = resolve; });
    const discovery = {
      startup: async (options?: { deadlineMs?: number }) => {
        startupDeadline = options?.deadlineMs;
        return baseline;
      },
      observeBinaryIdentity: async () => observedIdentity,
      previewRefresh: async (options: DiscoveryPreviewOptions = {}) => {
        previewCalls.push(options);
        if (options.providers !== undefined) {
          signalProviderRefresh();
          await providerRefreshGate;
          return refreshed;
        }
        return forced;
      },
      publish: async (snapshot: DiscoverySnapshot) => snapshot
    } as unknown as DiscoveryManager;
    const config = normalizeGatewayConfig({
      version: 1,
      stateBaseDir: join(directory, "state"),
      timeouts: { healthMs: 1_000, requestMs: 200 },
      output: { maxBytes: 1_024 },
      providers: {
        claude: { binary: executable },
        codex: { enabled: false },
        grok: { enabled: false },
        agy: { enabled: false }
      }
    });
    const owner = new DiscoveryGenerationOwner({ discovery, config, resolveDrivers: () => [] });

    try {
      await owner.startup();
      await owner.refresh();
      observedIdentity = refreshed.providers.claude.binaryIdentity;
      const first = owner.acquire(["claude"]);
      await providerRefreshStarted;
      const second = owner.acquire(["claude"]);
      releaseProviderRefresh();
      await Promise.all([first, second]);

      const forceCalls = previewCalls.filter(call => call.providers === undefined);
      const providerCalls = previewCalls.filter(call => call.providers?.length === 1 && call.providers[0] === "claude");
      expect(startupDeadline).toBeGreaterThan(0);
      expect(startupDeadline).toBeLessThanOrEqual(config.timeouts.requestMs);
      expect(forceCalls).toHaveLength(1);
      expect(providerCalls).toHaveLength(1);
      expect([...forceCalls, ...providerCalls].every(call =>
        call.deadlineMs !== undefined && call.deadlineMs > 0 && call.deadlineMs <= config.timeouts.requestMs
      )).toBe(true);
      expect(owner.current()?.revision).toBe("provider-generation");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
