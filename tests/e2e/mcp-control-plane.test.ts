import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Ajv from "ajv";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../../src/config/schema.js";
import { MemoryDiscoveryCache } from "../../src/discovery/cache.js";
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
      sideEffectPolicy: "allow_workspace",
      writableRoots: ["/tmp/workspace"]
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
        stateBaseDir: join(directory, "state"),
        artifactBaseDir: join(directory, "artifacts")
      }),
      discoveryRunner: runner,
      discoveryCache: new MemoryDiscoveryCache(),
      clock: () => new Date("2026-07-11T00:00:00.000Z"),
      routerRevision: "router-e2e-v1",
      routePlanIdFactory: () => `plan-e2e-${++planNumber}`
    });
    await runtime.startup();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "control-plane-e2e", version: "0.1.0" });

    try {
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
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
        expect(ajv.validate(definition?.outputSchema ?? false, {
          ...valid,
          unexpectedEnvelope: true
        })).toBe(false);
        expect(ajv.validate(definition?.outputSchema ?? false, {
          ...valid,
          value: { ...(valid.value as Record<string, unknown>), unexpectedValue: true }
        })).toBe(false);
        if (name === "route_plan") {
          expect(result).toMatchObject({ isError: true });
          expect(result.structuredContent).toMatchObject({
            ok: false,
            code: "capability_unavailable"
          });
          expect(result.structuredContent).not.toHaveProperty("value");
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
      expect(exact).toMatchObject({ isError: true });
      expect(exact.structuredContent).toMatchObject({ ok: false, code: "capability_unavailable" });
      expect(exact.structuredContent).not.toHaveProperty("value");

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
});
