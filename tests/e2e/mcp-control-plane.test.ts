import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Ajv from "ajv";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../../src/config/schema.js";
import { MemoryDiscoveryCache } from "../../src/discovery/cache.js";
import { DiscoveryManager } from "../../src/discovery/manager.js";
import { GATEWAY_PACKAGE_VERSION } from "../../src/jobs/runtimeRevisions.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import type { CommandRunner } from "../../src/providers/base.js";
import { createGatewayServer } from "../../src/server.js";
import type { CompletedProcess, PreparedCommand } from "../../src/types.js";

const CONTROL_TOOLS = [
  "gateway_status",
  "provider_catalog",
  "model_catalog",
  "capability_catalog",
  "route_plan",
  "discovery_refresh"
];

function completed(command: PreparedCommand, stdout: string): CompletedProcess {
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

function fixtureRunner(): CommandRunner & { modelInvocationCount: number } {
  const runner = (async (command: PreparedCommand) => {
    if (
      command.argv.includes("-p") || command.argv[0] === "exec" ||
      command.argv.includes("--print")
    ) {
      runner.modelInvocationCount += 1;
      throw new Error("model invocation forbidden in control-plane fixture");
    }
    const key = `${command.executable} ${command.argv.join(" ")}`;
    if (command.argv[0] === "--version") return completed(command, `${command.executable} 1.0.0\n`);
    if (key === "claude auth status --json") return completed(command, JSON.stringify({ loggedIn: true }));
    if (key === "codex login status") return completed(command, "Logged in using ChatGPT\n");
    if (key === "grok inspect --json") return completed(command, JSON.stringify({ authenticated: true }));
    if (command.argv[0] === "models") return completed(command, `${command.executable}-model\n`);
    if (command.argv[0] === "--help") return completed(command, `${command.executable} help\n`);
    throw new Error(`unexpected fixture command: ${key}`);
  }) as CommandRunner & { modelInvocationCount: number };
  runner.modelInvocationCount = 0;
  return runner;
}

function routeArguments(): Record<string, unknown> {
  return {
    requestHash: "request-e2e-1",
    requestedPlanStorage: "process_local",
    policy: normalizeExecutionPolicy({
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace"
    }),
    requiredInputModalities: ["text"],
    modelPolicy: "provider_default",
    preference: "balanced",
    originProvider: "codex",
    offloadPolicy: "allow_primary",
    allowedProviders: ["claude", "codex", "grok", "agy"],
    deniedProviders: [],
    experimentalOperationOptIns: []
  };
}

describe("MCP control plane", () => {
  it("lists and calls all six tools without a model request", { timeout: 30_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-control-plane-"));
    const runner = fixtureRunner();
    let planNumber = 0;
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        // Fixture binaries are not exact-fingerprint evidence; keep the control-plane
        // surface deterministic without activating host CLI soft-matches.
        executionMode: "strict",
        // Full ListTools so this e2e can exercise the entire control plane.
        tools: { surface: "full" },
        stateBaseDir: join(directory, "state")
      }),
      discoveryRunner: runner,
      clock: () => new Date("2026-07-11T00:00:00.000Z"),
      routerRevision: "router-e2e-v1",
      routePlanIdFactory: () => `plan-e2e-${++planNumber}`
    });
    await runtime.startup();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "control-plane-e2e", version: "0.1.0" });

    try {
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
      expect(client.getServerVersion()).toEqual({
        name: "agent-cli-gateway",
        version: GATEWAY_PACKAGE_VERSION
      });
      const listed = await client.listTools();
      const names = listed.tools.map(tool => tool.name);
      const ajv = new Ajv({ strict: false });
      expect(names).toEqual(expect.arrayContaining(CONTROL_TOOLS));
      for (const name of CONTROL_TOOLS) {
        const definition = listed.tools.find(tool => tool.name === name);
        expect(definition?.outputSchema).toBeDefined();
        const argumentsForTool = name === "route_plan" ? routeArguments() : {};
        const result = await client.callTool({ name, arguments: argumentsForTool });
        const content = result.content[0];
        expect(content?.type).toBe("text");
        if (content?.type === "text") {
          expect(result.structuredContent).toEqual(JSON.parse(content.text));
        }
        expect(ajv.validate(definition?.outputSchema ?? false, result.structuredContent)).toBe(true);
        const valid = result.structuredContent as Record<string, unknown>;
        if (name === "gateway_status") {
          // Fixture discovery reports all four CLIs present, so the
          // compatibility drivers verify and status must report ready.
          expect(valid).toMatchObject({
            ok: true,
            value: {
              version: GATEWAY_PACKAGE_VERSION,
              diagnostics: {
                ready: true,
                verifiedExecutionProviders: ["agy", "claude", "codex", "grok"],
                availability: "available"
              }
            }
          });
        }
        expect(ajv.validate(definition?.outputSchema ?? false, {
          ...valid,
          unexpectedEnvelope: true
        })).toBe(false);
        expect(ajv.validate(definition?.outputSchema ?? false, {
          ...valid,
          value: { ...(valid.value as Record<string, unknown>), unexpectedValue: true }
        })).toBe(false);
        if (name === "route_plan") {
          expect(result.structuredContent).toMatchObject({ ok: true });
          expect((result.structuredContent as { value: { candidates: unknown[] } }).value.candidates.length)
            .toBeGreaterThan(0);
          expect(definition?.inputSchema.properties?.requestedPlanStorage).toEqual({
            type: "string",
            const: "process_local"
          });
        }

        const error = await client.callTool({ name, arguments: { unexpected: true } });
        expect(ajv.validate(definition?.outputSchema ?? false, error.structuredContent)).toBe(true);
        const malformedError = { ...(error.structuredContent as Record<string, unknown>) };
        delete malformedError.retryable;
        expect(ajv.validate(definition?.outputSchema ?? false, malformedError)).toBe(false);
      }

      const exact = await client.callTool({
        name: "route_plan",
        arguments: { ...routeArguments(), modelPolicy: "exact", requestedModel: "gpt-exact" }
      });
      // An exact model the fixture CLIs cannot prove leaves the plan empty and
      // records why, instead of silently binding a different model.
      const exactPlan = (exact.structuredContent as {
        value: { candidates: unknown[]; rejected: Array<{ reason: string }> };
      }).value;
      expect(exactPlan.candidates).toEqual([]);
      expect(exactPlan.rejected.every(entry => entry.reason === "model_unavailable")).toBe(true);

      const durable = await client.callTool({
        name: "route_plan",
        arguments: { ...routeArguments(), requestedPlanStorage: "durable" }
      });
      expect(durable).toMatchObject({ isError: true });
      expect(durable.structuredContent).toMatchObject({ code: "unsupported_field" });
      expect(runner.modelInvocationCount).toBe(0);
    } finally {
      await runtime.close();
      await clientTransport.close();
      await serverTransport.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("returns a bounded catalog failure while retaining the last published generation", async () => {
    class FailRefreshCache extends MemoryDiscoveryCache {
      failPublication = false;

      override async replace(snapshot: Parameters<MemoryDiscoveryCache["replace"]>[0]): Promise<void> {
        if (this.failPublication) throw new Error("fixture catalog publication failed");
        await super.replace(snapshot);
      }
    }

    const directory = await mkdtemp(join(tmpdir(), "gateway-control-publication-failure-"));
    const runner = fixtureRunner();
    const cache = new FailRefreshCache();
    const config = normalizeGatewayConfig({
      version: 1,
      executionMode: "strict",
      tools: { surface: "full" },
      stateBaseDir: join(directory, "state")
    });
    const discovery = new DiscoveryManager({ cache, runner });
    const runtime = createGatewayServer({ config, discovery });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "control-plane-publication-failure", version: "0.1.0" });

    try {
      await runtime.startup();
      const publishedRevision = runtime.discovery.current()?.revision;
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
      cache.failPublication = true;

      const refresh = await client.callTool({ name: "discovery_refresh", arguments: {} });
      expect(refresh).toMatchObject({ isError: true });
      expect(refresh.structuredContent).toMatchObject({
        ok: false,
        code: "catalog_unavailable",
        phase: "discovery",
        retryable: true,
        details: { reason: "catalog_publication_failed" }
      });
      expect(JSON.stringify(refresh.structuredContent)).not.toContain("fixture catalog publication failed");
      expect(runtime.discovery.current()?.revision).toBe(publishedRevision);

      const status = await client.callTool({ name: "gateway_status", arguments: {} });
      expect(status.structuredContent).toMatchObject({
        ok: true,
        value: {
          revisions: { discovery: publishedRevision },
          diagnostics: {
            lastRefreshFailure: { code: "catalog_unavailable", reason: "catalog_publication_failed" }
          }
        }
      });
      expect(runner.modelInvocationCount).toBe(0);
    } finally {
      await runtime.close();
      await clientTransport.close();
      await serverTransport.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("projects incompatible queued jobs through the public MCP contract", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-control-incompatible-job-"));
    const runner = fixtureRunner();
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({ stateBaseDir: join(directory, "state") }),
      discoveryRunner: runner
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "control-plane-incompatible-job", version: "0.1.0" });

    try {
      await runtime.startup();
      await runtime.jobDispatcher?.stop();
      const repository = runtime.jobRepository!;
      const job = repository.create({
        operationSpec: { provider: "codex", operationId: "codex.request" },
        requestHash: "incompatible-public-mcp",
        sensitivity: "public",
        payload: { toolName: "codex_exec", arguments: { prompt: "fixture" } }
      });
      const dispatch = repository.claimQueued(job.jobId, "dispatcher-public-mcp");
      const worker = repository.exchangeForWorkerLease(job.jobId, dispatch.fence, "worker-public-mcp");
      repository.incompatible(
        job.jobId,
        worker.fence,
        "worker-public-mcp",
        "verified_binding_unavailable"
      );

      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
      const listed = await client.listTools();
      const definition = listed.tools.find(tool => tool.name === "job_result");
      const result = await client.callTool({ name: "job_result", arguments: { jobId: job.jobId } });
      const ajv = new Ajv({ strict: false });
      expect(ajv.validate(definition?.outputSchema ?? false, result.structuredContent)).toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: true,
        value: {
          job: { jobId: job.jobId, state: "incompatible" },
          result: {
            ok: false,
            code: "incompatible_job_version",
            retryable: false,
            details: { reason: "verified_binding_unavailable" },
            guidance: expect.stringMatching(/Do not retry.*Re-submit/u)
          }
        }
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain("operation_incompatible");
      expect(runner.modelInvocationCount).toBe(0);
    } finally {
      await runtime.close();
      await clientTransport.close();
      await serverTransport.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
