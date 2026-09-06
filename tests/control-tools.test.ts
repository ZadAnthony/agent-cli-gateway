import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import Ajv from "ajv";
import { describe, expect, it } from "vitest";

import { CapabilityRegistry } from "../src/capabilities/registry.js";
import { normalizeGatewayConfig } from "../src/config/schema.js";
import { MemoryDiscoveryCache } from "../src/discovery/cache.js";
import { DiscoveryManager } from "../src/discovery/manager.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import type { CommandRunner } from "../src/providers/base.js";
import { InMemoryRoutePlanStore } from "../src/routing/planStore.js";
import { Router } from "../src/routing/router.js";
import { callControlTool, controlToolDefinitions, type ControlToolServices } from "../src/tools/controlTools.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

const NOW = "2026-07-11T00:00:00.000Z";
const PROVIDERS = ["claude", "codex", "grok", "agy"] as const;

function completed(command: PreparedCommand, stdout: string, exitCode = 0): CompletedProcess {
  return {
    command,
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    timedOut: false
  };
}

function discoveryOutput(command: PreparedCommand): string {
  const key = `${command.executable} ${command.argv.join(" ")}`;
  if (command.argv[0] === "--version") return `${command.executable} 1.0.0\n`;
  if (key === "claude auth status --json") return JSON.stringify({ loggedIn: true });
  if (key === "codex login status") return "Logged in using ChatGPT\n";
  if (key === "grok inspect --json") return JSON.stringify({ authenticated: true });
  if (key === "agy models") return "Gemini 3.5 Flash (Medium)\n";
  if (command.argv[0] === "models") return `${command.executable}-model\n`;
  if (command.argv[0] === "--help") return `${command.executable} help\n`;
  throw new Error(`unexpected discovery command: ${key}`);
}

function fixtureRunner(seen: PreparedCommand[] = []): CommandRunner {
  return async command => {
    seen.push(command);
    return completed(command, discoveryOutput(command));
  };
}

function fixtureRouter(): Router {
  let planNumber = 0;
  return new Router({
    routerRevision: "router-fixture-v1",
    providerOrder: [...PROVIDERS],
    costClasses: { claude: "standard", codex: "standard", grok: "standard", agy: "standard" },
    store: new InMemoryRoutePlanStore({
      clock: () => new Date(NOW),
      idFactory: () => `plan-fixture-${++planNumber}`
    })
  });
}

async function fixtureServices(options: {
  cache?: MemoryDiscoveryCache;
  runner?: CommandRunner;
  experimentalOptIns?: string[];
} = {}): Promise<ControlToolServices> {
  const config = normalizeGatewayConfig({
    tools: { experimental: options.experimentalOptIns ?? [], disabled: [] }
  });
  const discovery = new DiscoveryManager({
    runner: options.runner ?? fixtureRunner(),
    cache: options.cache ?? new MemoryDiscoveryCache(),
    now: () => new Date(NOW),
    platform: "linux",
    architecture: "x64",
    requestedModels: { grok: "grok-model", agy: "Gemini 3.5 Flash (Medium)" }
  });
  const snapshot = await discovery.startup();
  return {
    discovery,
    capabilities: CapabilityRegistry.catalog(snapshot, config),
    router: fixtureRouter(),
    status: () => ({
      version: "0.1.0",
      transport: "stdio",
      stateStore: "memory",
      revisions: {
        discovery: snapshot.revision,
        capability: snapshot.revision,
        router: "router-fixture-v1",
        policy: "policy-fixture-v1"
      }
    })
  };
}

function value(result: Awaited<ReturnType<typeof callControlTool>>): Record<string, unknown> {
  const text = result.content[0]?.type === "text" ? result.content[0].text : undefined;
  expect(text).toBeDefined();
  expect(text).not.toContain("\n");
  expect(result.structuredContent).toEqual(JSON.parse(text ?? "{}"));
  return (result.structuredContent?.value ?? {}) as Record<string, unknown>;
}

function expectCanonical(result: Awaited<ReturnType<typeof callControlTool>>): void {
  const text = result.content[0]?.type === "text" ? result.content[0].text : undefined;
  expect(text).toBeDefined();
  expect(text).not.toContain("\n");
  expect(result.structuredContent).toEqual(JSON.parse(text ?? "{}"));
}

function normalizedRouteArguments(): Record<string, unknown> {
  return {
    requestHash: "request-hash-1",
    requestedPlanStorage: "process_local",
    policy: normalizeExecutionPolicy({
      sideEffect: "workspace_write",
      sideEffectPolicy: "allow_workspace",
      writableRoots: ["/tmp/workspace"]
    }, { provider: "codex" }),
    requiredInputModalities: ["text"],
    modelPolicy: "provider_default",
    preference: "balanced",
    originProvider: "codex",
    offloadPolicy: "allow_primary",
    allowedProviders: [...PROVIDERS],
    deniedProviders: [],
    experimentalOperationOptIns: []
  };
}

describe("control tool definitions", () => {
  it("declares exactly six stable tools with strict input and output schemas", () => {
    const definitions = controlToolDefinitions();

    expect(definitions.map(tool => tool.name)).toEqual([
      "gateway_status",
      "provider_catalog",
      "model_catalog",
      "capability_catalog",
      "route_plan",
      "discovery_refresh"
    ]);
    for (const tool of definitions) {
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(tool.outputSchema).toMatchObject({ oneOf: [expect.any(Object), expect.any(Object)] });
    }
    const routePlan = definitions.find(tool => tool.name === "route_plan");
    expect(routePlan?.inputSchema.properties?.requestedPlanStorage).toEqual({
      type: "string",
      const: "process_local"
    });
    const routeRejection = (routePlan?.outputSchema as {
      oneOf: Array<{
        properties: {
          value: {
            properties: {
              rejected: { items: { additionalProperties: boolean; required: string[]; properties: {
                reason: { enum: string[] };
              } } };
            };
          };
        };
      }>;
    }).oneOf[0]!.properties.value.properties.rejected.items;
    expect(routeRejection.additionalProperties).toBe(false);
    expect(routeRejection.required).toContain("reason");
    expect(routeRejection.properties.reason.enum).toEqual([
      "availability_unavailable",
      "maturity_gated",
      "operation_unexposed",
      "experimental_opt_in_required",
      "authentication_required",
      "model_unavailable",
      "exact_model_policy_required",
      "exact_model_binding_unverifiable",
      "input_modality_unsupported",
      "provider_denied",
      "origin_provider_excluded",
      "candidate_policy_mismatch",
      "operation_requirements_exceed_policy",
      "driver_policy_denied",
      "host_privilege_acknowledgement_required",
      "persistence_required"
    ]);
  });

  it("rejects additional fields for every control tool", async () => {
    const services = await fixtureServices();
    for (const definition of controlToolDefinitions()) {
      const result = await callControlTool(definition.name, { unexpected: true }, services);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: false, code: "unsupported_field" });
      expectCanonical(result);
    }
  });

  it("uses strict per-tool success and error output schemas", async () => {
    const services = await fixtureServices();
    const ajv = new Ajv({ strict: false });
    for (const definition of controlToolDefinitions()) {
      const args = definition.name === "route_plan" ? normalizedRouteArguments() : {};
      const result = await callControlTool(definition.name, args, services);
      const schema = definition.outputSchema ?? false;
      expect(ajv.validate(schema, result.structuredContent), definition.name).toBe(true);

      const valid = result.structuredContent as Record<string, unknown>;
      expect(ajv.validate(schema, { ...valid, unexpectedEnvelope: true }), definition.name).toBe(false);
      expect(ajv.validate(schema, { ...valid, value: {} }), definition.name).toBe(false);
      expect(ajv.validate(schema, {
        ...valid,
        value: { ...(valid.value as Record<string, unknown>), unexpectedValue: true }
      }), definition.name).toBe(false);

      const error = await callControlTool(definition.name, { unexpected: true }, services);
      expect(ajv.validate(schema, error.structuredContent), `${definition.name}:error`).toBe(true);
      const malformedError = { ...(error.structuredContent as Record<string, unknown>) };
      delete malformedError.retryable;
      expect(ajv.validate(schema, malformedError), `${definition.name}:malformed-error`).toBe(false);
    }
  });
});

describe("control tool handlers", () => {
  it("returns canonical compact output for every catalog and status tool", async () => {
    const services = await fixtureServices();
    for (const name of ["gateway_status", "provider_catalog", "model_catalog", "capability_catalog"] as const) {
      const result = await callControlTool(name, {}, services);
      expect(result.isError).toBeUndefined();
      value(result);
    }
  });

  it("preserves readiness states, source evidence, observation time, and catalog truth", async () => {
    const services = await fixtureServices();
    const providers = value(await callControlTool("provider_catalog", {}, services));
    const models = value(await callControlTool("model_catalog", {}, services));
    const capabilities = value(await callControlTool("capability_catalog", {}, services));

    expect(providers).toMatchObject({ revision: expect.any(String), observedAt: NOW });
    expect(providers.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "agy", authentication: "ready", evidence: expect.any(Array) })
    ]));
    expect(models.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        provider: "claude",
        availability: "unavailable",
        source: "discovery",
        observedAt: NOW,
        evidence: expect.any(Array),
        models: []
      })
    ]));
    expect(capabilities).toMatchObject({ source: "capability_registry", observedAt: NOW });
    expect(capabilities.capabilities).toEqual(expect.arrayContaining([
      expect.objectContaining({
        operationId: "grok.x_search",
        maturity: "experimental",
        source: "capability_registry",
        observedAt: NOW
      }),
      expect.objectContaining({ operationId: "grok.generate_image", maturity: "stable", disposition: "exposed" }),
      expect.objectContaining({ operationId: "grok.login", disposition: "out_of_scope" }),
      expect.objectContaining({ availability: "unknown", evidence: expect.any(Array) })
    ]));
  });

  it("reports registered and callable independently from maturity and disposition", async () => {
    const defaults = value(await callControlTool("capability_catalog", {}, await fixtureServices()));
    const opted = value(await callControlTool("capability_catalog", {}, await fixtureServices({
      experimentalOptIns: ["grok.x_search"]
    })));
    const byId = (catalog: Record<string, unknown>, operationId: string) =>
      (catalog.capabilities as Array<Record<string, unknown>>).find(item => item.operationId === operationId);

    expect(byId(defaults, "grok.request")).toMatchObject({
      maturity: "stable",
      disposition: "exposed",
      availability: "available",
      registered: true,
      callable: true
    });
    expect(byId(defaults, "grok.x_search")).toMatchObject({
      maturity: "experimental",
      registered: false,
      callable: false
    });
    expect(byId(opted, "grok.x_search")).toMatchObject({
      maturity: "experimental",
      disposition: "exposed",
      availability: "available",
      registered: true,
      callable: true
    });
    expect(byId(defaults, "grok.generate_image")).toMatchObject({
      maturity: "stable",
      disposition: "exposed",
      registered: true
    });
    expect(byId(defaults, "codex.fork_session")).toMatchObject({
      availability: "unknown",
      registered: true,
      callable: false
    });
  });

  it("plans from Gateway-owned candidates and revisions without binding or execution", async () => {
    const seen: PreparedCommand[] = [];
    const services = await fixtureServices({ runner: fixtureRunner(seen) });
    const before = seen.length;
    const result = await callControlTool("route_plan", normalizedRouteArguments(), services);
    const plan = value(result);

    expect(result.isError).toBeUndefined();
    expect(plan).toMatchObject({
      routePlanId: "plan-fixture-1",
      revisions: {
        catalog: services.discovery.current()?.revision,
        router: "router-fixture-v1",
        policy: "policy-fixture-v1"
      },
      candidates: expect.any(Array),
      rejected: expect.any(Array)
    });
    expect(plan).not.toHaveProperty("routeDecisionId");
    expect(plan).not.toHaveProperty("job");
    expect((plan.candidates as unknown[]).length).toBeGreaterThan(0);
    expect(seen).toHaveLength(before);

    const injected = await callControlTool("route_plan", {
      ...normalizedRouteArguments(),
      candidates: [],
      catalogRevision: "caller-controlled"
    }, services);
    expect(injected.isError).toBe(true);
    expect(injected.structuredContent).toMatchObject({ ok: false, code: "unsupported_field" });
  });

  it.each([
    ["sensitive", "auto"],
    ["sensitive", "durable"],
    ["restricted", "auto"],
    ["restricted", "durable"]
  ] as const)("gates %s %s route_plan candidates through the shared policy evaluation", async (sensitivity, gatewayPersistenceMode) => {
    const services = await fixtureServices();
    const plan = value(await callControlTool("route_plan", {
      ...normalizedRouteArguments(),
      policy: normalizeExecutionPolicy({
        sensitivity,
        gatewayPersistenceMode,
        acknowledgeSensitiveStorage: true,
        acknowledgeProviderServiceRetention: true,
        providerLocalPersistencePolicy: "native",
        providerServiceRetentionPolicy: "accept_provider_terms"
      }, { provider: "codex" })
    }, services));

    expect(plan.candidates).toEqual([]);
    expect(plan.rejected).not.toEqual([]);
    expect((plan.rejected as Array<{ code?: unknown }>).every(rejection => rejection.code === "capability_gated")).toBe(true);
  });

  it("rejects contradictory normalized policy and public durable plan storage before routing", async () => {
    const services = await fixtureServices();
    const normalized = normalizedRouteArguments();
    const contradictory = await callControlTool("route_plan", {
      ...normalized,
      policy: {
        ...(normalized.policy as Record<string, unknown>),
        gatewayPersistenceMode: "ephemeral",
        gatewayPersistence: "durable"
      }
    }, services);
    expect(contradictory).toMatchObject({ isError: true });
    expect(contradictory.structuredContent).toMatchObject({ code: "unsupported_field", phase: "validation" });

    const durable = await callControlTool("route_plan", {
      ...normalized,
      requestedPlanStorage: "durable"
    }, services);
    expect(durable).toMatchObject({ isError: true });
    expect(durable.structuredContent).toMatchObject({ code: "unsupported_field", phase: "validation" });
  });

  it("keeps exact-model routing fail-closed while provider-default remains eligible", async () => {
    const services = await fixtureServices();
    const exact = value(await callControlTool("route_plan", {
      ...normalizedRouteArguments(),
      modelPolicy: "exact",
      requestedModel: "gpt-exact"
    }, services));

    expect(exact.candidates).toEqual([]);
    expect(exact.rejected).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: expect.stringMatching(/model_(?:unavailable|binding_unverifiable)/) })
    ]));
  });

  it("refreshes atomically and reports deterministic current revisions", async () => {
    class FailNextCache extends MemoryDiscoveryCache {
      fail = false;

      override async replace(snapshot: Parameters<MemoryDiscoveryCache["replace"]>[0]): Promise<void> {
        if (this.fail) throw new Error("cache write failed");
        await super.replace(snapshot);
      }
    }

    const cache = new FailNextCache();
    const services = await fixtureServices({ cache });
    const first = services.discovery.current();
    const refreshed = value(await callControlTool("discovery_refresh", {}, services));
    expect(refreshed).toMatchObject({ revision: first?.revision, observedAt: NOW });
    expect(services.discovery.current()?.revision).toBe(first?.revision);

    cache.fail = true;
    const failed = await callControlTool("discovery_refresh", {}, services);
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toMatchObject({ ok: false, phase: "discovery" });
    expectCanonical(failed);
    expect(services.discovery.current()).toEqual(first);
  });
});
