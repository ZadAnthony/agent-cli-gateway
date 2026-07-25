import { describe, expect, it, vi } from "vitest";

import { unknownDiscoverySnapshot } from "../src/capabilities/registry.js";
import { normalizeGatewayConfig, type NormalizedGatewayConfig } from "../src/config/schema.js";
import { MemoryDiscoveryCache } from "../src/discovery/cache.js";
import { DiscoveryManager } from "../src/discovery/manager.js";
import type { DiscoverySnapshot } from "../src/discovery/types.js";
import { runDoctor, doctorText } from "../src/doctor.js";
import { JobRepository } from "../src/jobs/repository.js";
import { PolicyDenialRepository } from "../src/policy/denials.js";
import type { CommandRunner } from "../src/providers/base.js";
import { openFixtureStateStore } from "../src/state/testing.js";

function cachedSnapshot(config: NormalizedGatewayConfig): DiscoverySnapshot {
  const snapshot = structuredClone(unknownDiscoverySnapshot(config));
  snapshot.revision = "cached-discovery-v1";
  snapshot.observedAt = "2026-07-11T00:00:00.000Z";
  for (const provider of Object.values(snapshot.providers)) {
    provider.binary = "present";
    provider.authentication = provider.provider === "agy" ? "unknown" : "ready";
    provider.catalog = provider.provider === "claude" ? "unavailable" : "ready";
    provider.requestedModel = provider.provider === "agy" ? "unknown" : "eligible";
    provider.requestEligibility = provider.provider === "agy" ? "unknown" : "eligible";
    provider.evidence = [{
      provider: provider.provider,
      probeId: "version",
      outcome: "success",
      networkDomain: "local",
      observedAt: snapshot.observedAt
    }];
  }
  return snapshot;
}

async function cacheWith(snapshot: DiscoverySnapshot): Promise<MemoryDiscoveryCache> {
  const cache = new MemoryDiscoveryCache();
  await cache.replace(snapshot);
  return cache;
}

function forbiddenRunner(counter: { count: number }): CommandRunner {
  return async () => {
    counter.count += 1;
    throw new Error("doctor must not execute discovery or model commands");
  };
}

describe("doctor", () => {
  it("surfaces only bounded aggregate policy-denial diagnostics", async () => {
    const fixture = openFixtureStateStore();
    try {
      const denials = new PolicyDenialRepository(fixture.store);
      const input = {
        publicOperation: "grok_x_search",
        operationId: "grok.x_search",
        provider: "grok" as const,
        phase: "routing",
        code: "policy_denied",
        reason: "experimental_opt_in_required",
        routeMode: "manual" as const,
        responseMode: "sync" as const
      };
      denials.record(input);
      denials.record(input);
      const config = normalizeGatewayConfig({});
      const result = await runDoctor({
        config,
        configPath: "/tmp/config.json",
        loaded: false,
        valid: true,
        discoveryCache: await cacheWith(cachedSnapshot(config)),
        nodeVersion: "22.0.0",
        platform: "linux",
        liveProbe: false,
        jobRepository: new JobRepository(fixture.store)
      });

      expect(result.report.policyDenials).toEqual({
        windowDays: 7,
        total: 2,
        top: [{
          ...input,
          count: 2,
          firstSeenAt: "2026-07-11T00:00:00.000Z",
          lastSeenAt: "2026-07-11T00:00:00.000Z"
        }]
      });
      expect(JSON.stringify(result.report.policyDenials)).not.toContain("prompt");
      expect(doctorText(result.report)).toContain("Policy denials (7d): 2");
    } finally {
      fixture.close();
    }
  });

  it("reports load-only cached readiness when liveProbe is false", async () => {
    const config = normalizeGatewayConfig({});
    const counter = { count: 0 };
    const result = await runDoctor({
      config,
      configPath: "/tmp/config.json",
      loaded: false,
      valid: true,
      discoveryCache: await cacheWith(cachedSnapshot(config)),
      runner: forbiddenRunner(counter),
      nodeVersion: "22.0.0",
      platform: "linux",
      liveProbe: false
    });

    expect(result.exitCode).toBe(0);
    expect(result.report.ok).toBe(true);
    expect(result.report.status).toBe("ok");
    expect(result.report.providers.find(provider => provider.provider === "grok")).toMatchObject({
      binary: "present",
      authentication: "ready",
      requestedModel: "eligible",
      requestEligibility: "eligible",
      summary: "ready"
    });
    expect(result.report.catalogs?.source).toBe("cache");
    expect(result.report.nextSteps.length).toBeGreaterThan(0);
    expect(counter.count).toBe(0);
  });

  it("live-probes when cache is empty (default product behavior)", async () => {
    const config = normalizeGatewayConfig({});
    const counter = { count: 0 };
    const runner: CommandRunner = async command => {
      counter.count += 1;
      return {
        command,
        exitCode: 127,
        signal: null,
        stdout: "",
        stderr: "not found",
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: 1,
        timedOut: false
      };
    };
    const result = await runDoctor({
      config,
      configPath: "/tmp/config.json",
      loaded: false,
      valid: true,
      discoveryCache: new MemoryDiscoveryCache(),
      runner,
      nodeVersion: "22.0.0",
      platform: "linux"
    });

    expect(counter.count).toBeGreaterThan(0);
    expect(result.report.catalogs?.source).toBe("live");
    expect(result.report.nextSteps.length).toBeGreaterThan(0);
    expect(doctorText(result.report)).toContain("Next steps:");
  });

  it("can skip probes when liveProbe is false and cache is empty", async () => {
    const config = normalizeGatewayConfig({});
    const counter = { count: 0 };
    const result = await runDoctor({
      config,
      configPath: "/tmp/config.json",
      loaded: false,
      valid: true,
      discoveryCache: new MemoryDiscoveryCache(),
      runner: forbiddenRunner(counter),
      nodeVersion: "22.0.0",
      platform: "linux",
      liveProbe: false
    });

    expect(result.exitCode).toBe(1);
    expect(result.report.status).toBe("provider_unavailable");
    expect(result.report.providers).toHaveLength(4);
    expect(result.report.providers.every(provider => provider.binary === "unknown")).toBe(true);
    expect(result.report.catalogs?.source).toBe("unknown");
    expect(result.report.nextSteps.some(step => /Install|login|probe|doctor/i.test(step))).toBe(true);
    expect(counter.count).toBe(0);
  });

  it("marks stale cache explicitly when a requested live probe fails", async () => {
    const config = normalizeGatewayConfig({});
    class RejectRefreshCache extends MemoryDiscoveryCache {
      failReplace = false;

      override async replace(snapshot: Parameters<MemoryDiscoveryCache["replace"]>[0]): Promise<void> {
        if (this.failReplace) throw new Error("cache write failed");
        await super.replace(snapshot);
      }
    }
    const cache = new RejectRefreshCache();
    await cache.replace(cachedSnapshot(config));
    cache.failReplace = true;
    const result = await runDoctor({
      config,
      configPath: "/tmp/config.json",
      loaded: false,
      valid: true,
      discoveryCache: cache,
      runner: async () => {
        throw new Error("probe failed");
      },
      nodeVersion: "22.13.0",
      platform: "linux",
      liveProbe: true
    });

    expect(result.report.catalogs).toMatchObject({
      source: "cache",
      observedAt: "2026-07-11T00:00:00.000Z"
    });
    expect(result.report.warnings).toEqual([
      expect.stringContaining("cached snapshot from 2026-07-11T00:00:00.000Z")
    ]);
  });

  it("forces a fresh refresh when a manager already has current data and clears its deadline timer", async () => {
    vi.useFakeTimers();
    try {
      const config = normalizeGatewayConfig({});
      const cache = await cacheWith(cachedSnapshot(config));
      const counter = { count: 0 };
      const manager = new DiscoveryManager({
        cache,
        runner: async () => {
          counter.count += 1;
          const error = new Error("missing");
          Object.assign(error, { code: "ENOENT" });
          throw error;
        },
        platform: "linux",
        architecture: "x64"
      });

      const result = await runDoctor({
        config,
        configPath: "/tmp/config.json",
        loaded: false,
        valid: true,
        discovery: manager,
        nodeVersion: "22.13.0",
        platform: "linux",
        liveProbe: true
      });

      expect(counter.count).toBeGreaterThan(0);
      expect(result.report.catalogs?.source).toBe("live");
      expect(result.report.catalogs?.observedAt).not.toBe("2026-07-11T00:00:00.000Z");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("directs an authenticated provider with an invalid requested model to fix config", async () => {
    const config = normalizeGatewayConfig({});
    const snapshot = cachedSnapshot(config);
    snapshot.providers.grok.requestedModel = "invalid";
    snapshot.providers.grok.requestEligibility = "blocked";

    const result = await runDoctor({
      config,
      configPath: "/tmp/config.json",
      loaded: false,
      valid: true,
      discoveryCache: await cacheWith(snapshot),
      nodeVersion: "22.13.0",
      platform: "linux",
      liveProbe: false
    });
    const grok = result.report.providers.find(provider => provider.provider === "grok");

    expect(grok).toMatchObject({
      summary: "blocked (invalid requested model)",
      nextStep: expect.stringContaining("providers.grok.model")
    });
    expect(grok?.nextStep).not.toMatch(/login|authentication/i);
  });

  it("returns exit code 2 for unsupported runtime without touching discovery", async () => {
    const counter = { count: 0 };
    const result = await runDoctor({
      config: normalizeGatewayConfig({}),
      configPath: "/tmp/config.json",
      loaded: false,
      valid: true,
      runner: forbiddenRunner(counter),
      nodeVersion: "20.0.0",
      platform: "linux",
      liveProbe: false
    });

    expect(result.exitCode).toBe(2);
    expect(result.report.status).toBe("runtime_error");
    expect(result.report.nextSteps.some(step => /Node/i.test(step))).toBe(true);
    expect(counter.count).toBe(0);
  });
});
