import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import Ajv from "ajv";
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeGatewayConfig } from "../../src/config/schema.js";
import { createGatewayServer, type ExecutionBoundProviderSpec } from "../../src/server.js";
import { registerTools } from "../../src/tools/registerTools.js";
import type { CompletedProcess, PreparedCommand } from "../../src/types.js";
import { driverEnforcementMatrix } from "../../src/policy/enforcementMatrix.js";
import { PROVIDER_ADAPTER_REVISION } from "../../src/jobs/runtimeRevisions.js";
import type { ProviderDriver } from "../../src/providers/drivers/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { executionRequestHash } from "../../src/execution/service.js";
import { runOwnedProcess } from "../../src/process/runner.js";

function discovered(command: PreparedCommand): CompletedProcess {
  const argv = command.argv.join(" ");
  const stdout = argv === "auth status --json"
    ? JSON.stringify({ loggedIn: true })
    : argv === "login status" ? "Logged in using ChatGPT\n"
      : argv === "inspect --json" ? JSON.stringify({ authenticated: true })
        : argv === "models" ? "fixture-model\n"
          : argv === "--version" ? "fixture 1.0.0\n"
            : "fixture help\n";
  return {
    command, exitCode: 0, signal: null, stdout, stderr: "", stdoutTruncated: false,
    stderrTruncated: false, durationMs: 1, timedOut: false
  };
}

describe("MCP unified execution surface", () => {
  it("accepts the explicit worker-spawner test seam", async () => {
    const workerSpawner = vi.fn(async () => undefined);
    const runtime = createGatewayServer({ workerSpawner });
    try {
      expect(workerSpawner).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });

  it("registers Stable common tools with validating output schemas and compact text", async () => {
    const execute = vi.fn(async input => ({
      contractVersion: "1.0" as const,
      requestId: input.requestId,
      operation: input.publicOperation,
      provider: "codex" as const,
      ok: true as const,
      warnings: [],
      job: { jobId: "job-mcp", state: "queued" }
    }));
    const server = new Server({ name: "task17-fixture", version: "0.1.0" }, { capabilities: { tools: {} } });
    registerTools(server, {
      config: normalizeGatewayConfig({}),
      executionService: { execute } as never
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "task17-client", version: "0.1.0" });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const listed = await client.listTools();
      const product = [
        "agent_run", "agent_continue", "agent_sessions", "agent_read", "provider_models",
        "job_list", "job_wait", "job_status", "job_result", "job_cancel"
      ];
      const names = listed.tools.map(tool => tool.name);
      expect(names).toEqual(expect.arrayContaining(product));
      for (const hidden of ["job_events", "agent_fork", "provider_native_invoke"]) expect(names).not.toContain(hidden);
      const definition = listed.tools.find(tool => tool.name === "agent_run")!;
      const result = await client.callTool({
        name: "agent_run",
        arguments: {
          provider: "codex",
          prompt: "fixture",
          cwd: process.cwd(),
          responseMode: "async",
          idempotencyKey: "key-mcp"
        }
      });
      expect(new Ajv({ strict: false }).validate(definition.outputSchema ?? false, result.structuredContent)).toBe(true);
      expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
      const jobDefinition = listed.tools.find(tool => tool.name === "job_status")!;
      const jobs = await client.callTool({ name: "job_status", arguments: { jobId: "missing-job" } });
      expect(new Ajv({ strict: false }).validate(jobDefinition.outputSchema ?? false, jobs.structuredContent)).toBe(true);
      expect(jobs.content[0]).toEqual({ type: "text", text: JSON.stringify(jobs.structuredContent) });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
      await clientTransport.close();
      await serverTransport.close();
    }
  });

  it("queues a real Gateway MCP invocation through the lifecycle-owned unified service", { timeout: 30_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-task17-e2e-"));
    const binary = process.execPath;
    const binarySha256 = createHash("sha256").update(await readFile(binary)).digest("hex");
    let providerExecutions = 0;
    let driverDiscoveries = 0;
    let driverPreparations = 0;
    let driverNormalizations = 0;
    let driftDiscoveryEvidence = false;
    const preparedPrompts: string[] = [];
    const driver: ProviderDriver = {
      descriptor: {
        provider: "claude",
        driverId: "claude.headless",
        revision: "claude.headless-v1",
        driverMaturity: "stable",
        operations: [
          { operationId: "claude.request", maturity: "stable", disposition: "exposed" },
          { operationId: "claude.structured_request", maturity: "stable", disposition: "exposed" }
        ],
        supportedBuilds: [{
          platform: process.platform,
          architecture: process.arch,
          binarySha256,
          adapterRevision: PROVIDER_ADAPTER_REVISION
        }],
        model: { nativeFallbackControl: "suppressed", actualModelVerification: false },
        persistenceSuppression: "unknown",
        access: structuredClone(driverEnforcementMatrix["claude.headless"].descriptor),
        sessions: { callerSuppliedId: true, gatewayCreated: true, nativeIdCapture: true, fork: true },
        ephemeralCrashContainment: "unverified",
        evidence: { descriptorHash: "fixture-descriptor", observedAt: new Date().toISOString() }
      },
      discover: async context => {
        driverDiscoveries += 1;
        const supported = context.snapshot.providers.claude.binaryIdentity?.sha256 === binarySha256;
        return {
          provider: "claude", driverId: "claude.headless", revision: "claude.headless-v1",
          supported,
          evidenceHashes: supported
            ? driftDiscoveryEvidence ? ["drifted-evidence"] : ["fixture-descriptor", binarySha256]
            : [],
          ...(supported ? {} : { reason: "fixture fingerprint mismatch" })
        };
      },
      prepare: async spec => {
        driverPreparations += 1;
        const bound = spec as ExecutionBoundProviderSpec;
        const prompt = bound.executionBinding.arguments.prompt;
        if (typeof prompt !== "string") throw new Error("missing bound prompt");
        preparedPrompts.push(prompt);
        return {
          kind: "process",
          command: {
            executable: binary,
            // Exercise the production invocation host with a harmless Node
            // process while retaining operation/prompt fixture metadata.
            argv: ["-e", "", spec.operationId, prompt],
            cwd: spec.executionCwd,
            env: {},
            timeoutMs: 1_000,
            maxOutputBytes: 1024,
            stdin: "ignore",
            expectedOutputFormat: "text"
          }
        };
      },
      execute: async (invocation, _sink, signal, processHost) => {
        if (!processHost) throw new Error("fixture driver requires the invocation process host");
        await runOwnedProcess(invocation.command, processHost.processOptions(signal));
        providerExecutions += 1;
        return {
          value: {
            text: "fixture-result",
            ...(invocation.command.argv[2] === "claude.structured_request"
              ? { structured: { answer: "fixture" } }
              : {})
          },
          events: [],
          actualModel: "fixture-model",
          nativeSessionId: `native-${invocation.command.argv[3]}`
        };
      },
      normalize: async (raw, operationId) => {
        driverNormalizations += 1;
        const value = raw.value as { text: string; structured?: unknown };
        return {
          provider: "claude", driverId: "claude.headless", operationId,
          text: value.text,
          ...(value.structured === undefined ? {} : { structured: value.structured }),
          actualModel: "fixture-model",
          ...(raw.nativeSessionId ? { nativeSessionId: raw.nativeSessionId } : {}),
          warnings: [{ code: "fixture_warning", message: "fixture warning" }]
        };
      }
    };
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state"),
        timeouts: { requestMs: 1_000 },
        output: { maxBytes: 1_024 },
        // This lifecycle fixture calls route_plan directly below.
        tools: { surface: "full" },
        providers: {
          claude: { binary }, codex: { binary }, grok: { binary }, agy: { binary }
        }
      }),
      discoveryRunner: async command => discovered(command),
      executionDrivers: [driver]
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "task17-runtime-client", version: "0.1.0" });
    try {
      await runtime.startup();
      // Keep this fixture deterministic across fast and slow CI hosts. The
      // assertions below explicitly drive one scan after all four jobs are
      // queued; a live interval can otherwise hold the scanner lease while
      // the explicit scan returns without doing work.
      await runtime.jobDispatcher?.stop();
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
      const unavailableTools = await client.listTools();
      const unavailableToolNames = unavailableTools.tools.map(tool => tool.name);
      expect(unavailableToolNames).toEqual(expect.arrayContaining([
        "claude_request", "agent_run", "agent_continue"
      ]));
      expect(unavailableToolNames).not.toEqual(expect.arrayContaining([
        "codex_exec", "grok_request", "agy_request", "claude_structured_request"
      ]));
      const missingDriver = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "fixture",
          routingMode: "manual",
          provider: "codex",
          operationId: "codex.request",
          cwd: process.cwd(),
          responseMode: "async",
          idempotencyKey: "task17-missing-driver",
          policy: { writableRoots: [process.cwd()] }
        }
      });
      expect(missingDriver.structuredContent).toMatchObject({
        ok: false, code: "capability_unavailable", artifact: null
      });
      expect(runtime.jobRepository?.list()).toEqual([]);
      const result = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "fixture",
          routingMode: "manual",
          provider: "claude",
          operationId: "claude.request",
          cwd: process.cwd(),
          responseMode: "async",
          idempotencyKey: "task17-runtime",
          policy: { writableRoots: [process.cwd()] }
        }
      });

      expect(result.structuredContent).toMatchObject({
        ok: true, provider: "claude", job: { state: "queued" }
      });
      const listed = await client.listTools();
      // This lifecycle fixture explicitly opts into the full public surface.
      expect(listed.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        "agent_run", "agent_continue", "claude_request", "route_plan"
      ]));
      const semantic = await client.callTool({
        name: "claude_request",
        arguments: {
          prompt: "fixture",
          cwd: process.cwd(),
          responseMode: "async",
          idempotencyKey: "task17-semantic", policy: { writableRoots: [process.cwd()] }
        }
      });
      const automatic = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "fixture-auto", routingMode: "auto", cwd: process.cwd(), responseMode: "async",
          idempotencyKey: "task17-auto", policy: { writableRoots: [process.cwd()] }
        }
      });
      const agentPolicy = normalizeExecutionPolicy({
        sideEffect: "read_only",
        sideEffectPolicy: "read_only",
        continuationIntent: false,
        gatewayPersistenceMode: "durable",
        requiresDurablePersistence: true
      }, { provider: "codex", continuation: false });
      const agentRequestHash = executionRequestHash({
        requestId: "hash-only",
        publicOperation: "agent_run",
        responseMode: "async",
        route: { mode: "agent", routePlanId: "pending", candidateId: "pending", requestHash: "pending" },
        arguments: { prompt: "fixture-agent", cwd: process.cwd() },
        policy: agentPolicy,
        modelPolicy: "provider_default",
        idempotencyKey: "task17-agent"
      });
      const planned = await client.callTool({
        name: "route_plan",
        arguments: {
          requestHash: agentRequestHash,
          requestedPlanStorage: "process_local",
          policy: agentPolicy,
          requiredInputModalities: ["text"],
          modelPolicy: "provider_default",
          preference: "balanced",
          offloadPolicy: "allow_primary",
          allowedProviders: ["claude"],
          deniedProviders: ["codex", "grok", "agy"],
          experimentalOperationOptIns: []
        }
      });
      if (planned.structuredContent?.ok !== true) throw new Error(JSON.stringify(planned.structuredContent));
      const plan = planned.structuredContent?.value as {
        routePlanId: string;
        candidates: Array<{ candidateId: string }>;
      };
      const agentSelected = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "fixture-agent",
          routingMode: "agent",
          routePlanId: plan.routePlanId,
          candidateId: plan.candidates[0]!.candidateId,
          requestHash: agentRequestHash,
          cwd: process.cwd(),
          responseMode: "async",
          idempotencyKey: "task17-agent",
          policy: { sideEffect: "read_only", sideEffectPolicy: "read_only" }
        }
      });
      expect(semantic.structuredContent).toMatchObject({ ok: true, provider: "claude" });
      expect(automatic.structuredContent).toMatchObject({ ok: true, provider: "claude" });
      expect(agentSelected.structuredContent).toMatchObject({ ok: true, provider: "claude" });
      expect(runtime.executionService).toBeDefined();
      expect(runtime.jobRepository?.list()).toHaveLength(4);
      expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
      await runtime.jobDispatcher?.scanOnce();
      expect(providerExecutions).toBe(4);
      expect(driverPreparations).toBe(4);
      expect(driverNormalizations).toBe(4);
      const stored = await client.callTool({
        name: "job_result",
        arguments: { jobId: (result.structuredContent?.job as { jobId: string }).jobId }
      });
      const storedSessionId = (stored.structuredContent?.value as {
        result?: { session?: { gatewaySessionId?: string } };
      }).result?.session?.gatewaySessionId;
      expect(stored.structuredContent).toMatchObject({
        ok: true,
        warnings: [{ code: "fixture_warning", message: "fixture warning" }],
        value: {
          result: {
            ok: true,
            text: "fixture-result",
            actualModel: "fixture-model",
            session: { gatewaySessionId: expect.stringMatching(/^[0-9a-f-]{36}$/u) }
          }
        }
      });
      expect(storedSessionId).not.toBe((result.structuredContent?.job as { jobId: string }).jobId);
      const synchronous = client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "fixture-sync",
          routingMode: "manual",
          provider: "claude",
          operationId: "claude.request",
          cwd: process.cwd(),
          responseMode: "sync",
          idempotencyKey: "task17-sync",
          policy: { writableRoots: [process.cwd()] }
        }
      });
      const queuedDeadline = Date.now() + 500;
      while (runtime.jobRepository!.list().length < 5 && Date.now() < queuedDeadline) {
        await new Promise<void>(resolve => setTimeout(resolve, 5));
      }
      const beforeSynchronousScan = runtime.jobRepository!.list().map(job => ({ jobId: job.jobId, state: job.state }));
      expect(beforeSynchronousScan).toHaveLength(5);
      await runtime.jobDispatcher?.scanOnce();
      const synchronousResult = await synchronous;
      if (synchronousResult.structuredContent?.ok !== true) {
        throw new Error(JSON.stringify({
          result: synchronousResult.structuredContent,
          beforeSynchronousScan,
          afterSynchronousScan: runtime.jobRepository!.list().map(job => ({ jobId: job.jobId, state: job.state })),
          dispatcherError: runtime.jobDispatcher?.lastError instanceof Error
            ? runtime.jobDispatcher.lastError.message
            : runtime.jobDispatcher?.lastError
        }));
      }
      expect(synchronousResult).toMatchObject({
        structuredContent: {
          ok: true,
          provider: "claude",
          warnings: [{ code: "fixture_warning", message: "fixture warning" }],
          value: {
            text: "fixture-result",
            actualModel: "fixture-model",
            session: { gatewaySessionId: expect.any(String) }
          }
        }
      });
      const synchronousJobId = (synchronousResult.structuredContent?.job as { jobId: string }).jobId;
      const synchronousSessionId = (synchronousResult.structuredContent?.value as {
        session?: { gatewaySessionId?: string };
      }).session?.gatewaySessionId;
      expect(synchronousSessionId).not.toBe(synchronousJobId);
      expect(runtime.sessionService?.get(synchronousSessionId!)).toMatchObject({
        gatewaySessionId: synchronousSessionId,
        provider: "claude",
        nativeSessionId: "native-fixture-sync",
        actualModel: "fixture-model"
      });
      expect(providerExecutions).toBe(5);
      expect(driverDiscoveries).toBeGreaterThanOrEqual(5);
      expect(driverPreparations).toBe(5);
      expect(driverNormalizations).toBe(5);
      expect(preparedPrompts).toEqual(expect.arrayContaining([
        "fixture", "fixture-auto", "fixture-agent", "fixture-sync"
      ]));
      driftDiscoveryEvidence = true;
      const drifted = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "fixture-drift", routingMode: "manual", provider: "claude",
          operationId: "claude.request", cwd: process.cwd(), responseMode: "async", idempotencyKey: "task17-drift",
          policy: { writableRoots: [process.cwd()] }
        }
      });
      expect(drifted.structuredContent).toMatchObject({ ok: true, job: { state: "queued" } });
      await runtime.jobDispatcher?.scanOnce();
      expect(runtime.jobRepository?.get((drifted.structuredContent?.job as { jobId: string }).jobId)).toMatchObject({
        // The ordinary compatibility lane accepts a live, provider-scoped
        // probe-evidence change after rebinding the same accepted driver.
        state: "succeeded"
      });
      expect(driverPreparations).toBe(6);
      expect(providerExecutions).toBe(6);
      driftDiscoveryEvidence = false;
      const ephemeral = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "fixture-ephemeral", routingMode: "manual", provider: "claude",
          operationId: "claude.request", cwd: process.cwd(), responseMode: "sync", idempotencyKey: "task17-ephemeral",
          policy: { gatewayPersistenceMode: "ephemeral", writableRoots: [process.cwd()] }
        }
      });
      const sensitive = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "fixture-sensitive", routingMode: "manual", provider: "claude",
          operationId: "claude.request", cwd: process.cwd(), responseMode: "async", idempotencyKey: "task17-sensitive",
          policy: {
            sensitivity: "sensitive", acknowledgeSensitiveStorage: true,
            acknowledgeProviderServiceRetention: true, writableRoots: [process.cwd()]
          }
        }
      });
      const inapplicableFork = await client.callTool({
        name: "agent_fork",
        arguments: {
          prompt: "fixture-fork", routingMode: "auto", responseMode: "async",
          sessionId: "verified-session", idempotencyKey: "task17-fork",
          policy: { writableRoots: [process.cwd()] }
        }
      });
      expect(ephemeral.structuredContent).toMatchObject({
        ok: false, code: "ephemeral_containment_unavailable", artifact: null
      });
      expect(sensitive.structuredContent).toMatchObject({
        ok: false, code: "capability_gated", details: { reason: "sensitive_execution_gated" }, artifact: null
      });
      expect(inapplicableFork.structuredContent).toMatchObject({
        ok: false, code: "session_continuation_unavailable", artifact: null
      });
      // The inapplicable fork is rejected before it can create another job or execution.
      expect(runtime.jobRepository?.list()).toHaveLength(6);
      expect(providerExecutions).toBe(6);
    } finally {
      await client.close().catch(() => undefined);
      await runtime.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("commits a successful Antigravity continuation to the verified Gateway session", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-task17-agy-session-"));
    const binary = process.execPath;
    const binarySha256 = createHash("sha256").update(await readFile(binary)).digest("hex");
    const binaryMetadata = await stat(binary);
    let clockTick = 0;
    let providerExecutions = 0;
    const driver: ProviderDriver = {
      descriptor: {
        provider: "agy",
        driverId: "agy.headless",
        revision: "agy.headless-v1",
        driverMaturity: "stable",
        operations: [{ operationId: "agy.resume_session", maturity: "stable", disposition: "exposed" }],
        supportedBuilds: [{
          platform: process.platform,
          architecture: process.arch,
          binarySha256,
          adapterRevision: PROVIDER_ADAPTER_REVISION
        }],
        model: { nativeFallbackControl: "unknown", actualModelVerification: false },
        persistenceSuppression: "unavailable",
        access: structuredClone(driverEnforcementMatrix["agy.headless"].descriptor),
        sessions: { callerSuppliedId: true, gatewayCreated: false, nativeIdCapture: false, fork: false },
        ephemeralCrashContainment: "unverified",
        evidence: { descriptorHash: "fixture-agy-descriptor", observedAt: new Date().toISOString() }
      },
      discover: async context => ({
        provider: "agy",
        driverId: "agy.headless",
        revision: "agy.headless-v1",
        supported: context.snapshot.providers.agy.binaryIdentity?.sha256 === binarySha256,
        evidenceHashes: ["fixture-agy-descriptor", binarySha256]
      }),
      prepare: async spec => {
        const bound = spec as ExecutionBoundProviderSpec;
        expect(bound.executionBinding.session).toMatchObject({
          gatewaySessionId: "gateway-agy-session",
          nativeConversationId: "native-agy-conversation"
        });
        return {
          kind: "process",
          command: {
            executable: binary,
            argv: ["-e", "", spec.operationId],
            cwd: spec.executionCwd,
            env: {},
            timeoutMs: 1_000,
            maxOutputBytes: 1_024,
            stdin: "ignore",
            expectedOutputFormat: "text"
          }
        };
      },
      execute: async (invocation, _sink, signal, processHost) => {
        if (!processHost) throw new Error("fixture driver requires the invocation process host");
        await runOwnedProcess(invocation.command, processHost.processOptions(signal));
        providerExecutions += 1;
        return { value: { text: "continued" }, events: [] };
      },
      normalize: async (_raw, operationId) => ({
        provider: "agy",
        driverId: "agy.headless",
        operationId,
        text: "continued",
        warnings: []
      })
    };
    const unavailableProvider = (provider: "claude" | "codex" | "grok") => ({
      provider,
      binary: "missing" as const,
      authentication: "unknown" as const,
      catalog: "unknown" as const,
      requestedModel: "unknown" as const,
      policy: "eligible" as const,
      requestEligibility: "unknown" as const,
      fingerprints: {},
      models: [],
      evidence: [],
      warnings: []
    });
    const exactSnapshot = {
      revision: "task17-agy-discovery",
      observedAt: "2026-07-14T08:00:00.000Z",
      providers: {
        claude: unavailableProvider("claude"),
        codex: unavailableProvider("codex"),
        grok: unavailableProvider("grok"),
        agy: {
          provider: "agy" as const,
          binary: "present" as const,
          authentication: "ready" as const,
          catalog: "ready" as const,
          requestedModel: "unknown" as const,
          policy: "eligible" as const,
          requestEligibility: "eligible" as const,
          binaryIdentity: {
            realpath: binary,
            version: "fixture 1.0.0",
            size: binaryMetadata.size,
            mtimeMs: binaryMetadata.mtimeMs,
            sha256: binarySha256
          },
          fingerprints: {},
          models: [],
          evidence: [],
          warnings: []
        }
      }
    };
    const runtime = createGatewayServer({
      clock: () => new Date(Date.UTC(2026, 6, 14, 8, 0, clockTick++)),
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state"),
        timeouts: { requestMs: 1_000 },
        output: { maxBytes: 1_024 },
        // This verifies the retained legacy Antigravity resume entry point.
        tools: { surface: "full" },
        providers: {
          claude: { binary }, codex: { binary }, grok: { binary }, agy: { binary }
        }
      }),
      discovery: {
        startup: async () => exactSnapshot,
        current: () => exactSnapshot
      } as never,
      executionDrivers: [driver]
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "task17-agy-session-client", version: "0.1.0" });
    try {
      await runtime.startup();
      const original = runtime.sessionService!.create({
        gatewaySessionId: "gateway-agy-session",
        provider: "agy",
        nativeConversationId: "native-agy-conversation",
        nativeIdentityVerified: true,
        driverId: "agy.headless",
        workspaceIdentity: "workspace-agy",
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
        policyRevision: "fixture-policy",
        providerFingerprint: "fixture-agy-descriptor",
        contextManifestId: "fixture-context",
        sensitivity: "internal",
        origin: "known_native"
      });
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
      const blockedLease = runtime.sessionService!.beginContinuation("gateway-agy-session");
      const blocked = await client.callTool({
        name: "agy_resume_conversation",
        arguments: {
          prompt: "blocked continuation",
          conversation: "gateway-agy-session",
          cwd: process.cwd(),
          responseMode: "async",
          idempotencyKey: "task17-agy-blocked-continuation",
          policy: {
            continuationIntent: true,
            riskAcknowledgement: "host_privileged_native_memory"
          }
        }
      });
      expect(blocked.structuredContent).toMatchObject({ ok: true, provider: "agy", job: { state: "queued" } });
      await runtime.jobDispatcher?.scanOnce();
      expect(runtime.jobRepository?.get(
        (blocked.structuredContent?.job as { jobId: string }).jobId
      )).toMatchObject({ state: "failed" });
      expect(providerExecutions).toBe(0);
      runtime.sessionService!.endContinuation(blockedLease);
      const beforeSuccess = runtime.sessionService!.get("gateway-agy-session")!;
      const result = await client.callTool({
        name: "agy_resume_conversation",
        arguments: {
          prompt: "continue",
          conversation: "gateway-agy-session",
          cwd: process.cwd(),
          responseMode: "async",
          idempotencyKey: "task17-agy-continuation",
          policy: {
            continuationIntent: true,
            riskAcknowledgement: "host_privileged_native_memory"
          }
        }
      });
      if (result.structuredContent?.ok !== true) throw new Error(JSON.stringify(result.structuredContent));
      expect(result.structuredContent).toMatchObject({ ok: true, provider: "agy", job: { state: "queued" } });
      await runtime.jobDispatcher?.scanOnce();
      const jobId = (result.structuredContent?.job as { jobId: string }).jobId;
      expect(runtime.jobRepository?.get(jobId)).toMatchObject({ state: "succeeded" });
      expect(runtime.sessionService?.get("gateway-agy-session")).toMatchObject({
        nativeConversationId: "native-agy-conversation",
        nativeIdentityVerified: true
      });
      expect(runtime.sessionService!.get("gateway-agy-session")!.lastUsedAt > beforeSuccess.lastUsedAt).toBe(true);
      expect(runtime.sessionService!.get("gateway-agy-session")!.lastUsedAt > original.lastUsedAt).toBe(true);
      expect(providerExecutions).toBe(1);
    } finally {
      await client.close().catch(() => undefined);
      await runtime.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
