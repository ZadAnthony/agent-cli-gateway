import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { FileDiscoveryCache, MemoryDiscoveryCache } from "../src/discovery/cache.js";
import { DiscoveryManager } from "../src/discovery/manager.js";
import {
  availableModelsForProvider,
  UnavailableNativeControlProbe,
  type NativeControlProbe,
  type ProbeEvidence
} from "../src/discovery/types.js";
import type { CommandRunner } from "../src/process/runner.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

function completed(command: PreparedCommand, stdout: string, exitCode: number | null = 0): CompletedProcess {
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

function fixtureOutput(command: PreparedCommand): string {
  const key = `${command.executable} ${command.argv.join(" ")}`;
  if (command.argv[0] === "--version") return `${command.executable} 1.0.0\n`;
  if (key === "claude auth status --json") return JSON.stringify({ loggedIn: true });
  if (key === "codex login status") return "Logged in using ChatGPT\n";
  if (key === "grok inspect --json") return JSON.stringify({ authenticated: true });
  if (key === "grok models") return "grok-4.5 (default)\n";
  if (key === "agy models") return "Gemini 3.5 Flash (Medium)\n";
  if (command.argv[0] === "--help") return `${command.executable} deterministic help\n`;
  throw new Error(`unexpected discovery command: ${key}`);
}

function fixtureRunner(seen: PreparedCommand[] = []): CommandRunner {
  return async command => {
    seen.push(command);
    return completed(command, fixtureOutput(command));
  };
}

class FixtureNativeControlProbe implements NativeControlProbe {
  readonly seen: Array<{ provider: "codex" | "grok"; operation: string }> = [];

  constructor(private readonly metadataByOperation: Record<string, Record<string, unknown> | undefined> = {}) {}

  async probe(provider: "codex" | "grok", operation: string): Promise<ProbeEvidence> {
    this.seen.push({ provider, operation });
    return {
      provider,
      probeId: operation,
      outcome: "success",
      networkDomain: "provider_control",
      observedAt: "2026-07-10T00:00:00.000Z",
      fingerprint: `${provider}:${operation}`,
      metadata: Object.hasOwn(this.metadataByOperation, operation)
        ? this.metadataByOperation[operation]
        : operation === "model/list"
          ? { models: [{ id: "gpt-5.5", displayName: "GPT-5.5" }] }
          : undefined
    };
  }
}

function fixtureDiscoveryManager(
  runner: CommandRunner,
  options: {
    cache?: MemoryDiscoveryCache;
    nativeControlProbe?: NativeControlProbe;
    executables?: Partial<Record<"claude" | "codex" | "grok" | "agy", string>>;
    enabled?: Partial<Record<"claude" | "codex" | "grok" | "agy", boolean>>;
    requestedModels?: Partial<Record<"claude" | "codex" | "grok" | "agy", string>>;
    now?: () => Date;
  } = {}
): DiscoveryManager {
  return new DiscoveryManager({
    runner,
    cache: options.cache ?? new MemoryDiscoveryCache(),
    nativeControlProbe: options.nativeControlProbe ?? new FixtureNativeControlProbe(),
    executables: options.executables,
    enabled: options.enabled,
    requestedModels: options.requestedModels,
    now: options.now ?? (() => new Date("2026-07-10T00:00:00.000Z")),
    platform: "linux",
    architecture: "x64"
  });
}

describe("deterministic discovery", () => {
  it("keeps the default startup snapshot in memory when the XDG cache path is unusable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-discovery-memory-"));
    const unusableCacheHome = join(directory, "not-a-directory");
    await writeFile(unusableCacheHome, "not a directory");
    vi.stubEnv("XDG_CACHE_HOME", unusableCacheHome);
    try {
      const manager = new DiscoveryManager({
        runner: fixtureRunner(),
        nativeControlProbe: new FixtureNativeControlProbe(),
        platform: "linux",
        architecture: "x64"
      });

      const snapshot = await manager.startup();

      expect(manager.current()).toBe(snapshot);
      expect(snapshot.providers.grok.binary).toBe("present");
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("startup discovery never executes a model-shaped command", async () => {
    const seen: PreparedCommand[] = [];
    await fixtureDiscoveryManager(fixtureRunner(seen)).startup();

    expect(seen).not.toContainEqual(expect.objectContaining({ argv: expect.arrayContaining(["-p"]) }));
    expect(seen).not.toContainEqual(expect.objectContaining({ argv: expect.arrayContaining(["exec"]) }));
    expect(seen).not.toContainEqual(expect.objectContaining({ argv: expect.arrayContaining(["--print"]) }));
  });

  it("uses only the exact command and native-control allowlists", async () => {
    const seen: PreparedCommand[] = [];
    const nativeControlProbe = new FixtureNativeControlProbe();
    await fixtureDiscoveryManager(fixtureRunner(seen), { nativeControlProbe }).startup();

    const argvByProvider = (provider: string): string[][] =>
      seen.filter(command => command.executable === provider).map(command => command.argv);
    expect(argvByProvider("claude")).toEqual([
      ["--version"], ["auth", "status", "--json"], ["--help"]
    ]);
    expect(argvByProvider("codex")).toEqual([
      ["--version"], ["login", "status"], ["--help"]
    ]);
    expect(argvByProvider("grok")).toEqual([
      ["--version"], ["inspect", "--json"], ["models"], ["--help"]
    ]);
    expect(argvByProvider("agy")).toEqual([
      ["--version"], ["models"], ["--help"]
    ]);
    expect(nativeControlProbe.seen).toHaveLength(3);
    expect(nativeControlProbe.seen).toEqual(expect.arrayContaining([
      { provider: "codex", operation: "app-server.initialize" },
      { provider: "codex", operation: "account/read" },
      { provider: "codex", operation: "model/list" }
    ]));
  });

  it("does not execute command or native-control probes for disabled providers", async () => {
    const seen: PreparedCommand[] = [];
    const nativeControlProbe = new FixtureNativeControlProbe();
    const snapshot = await fixtureDiscoveryManager(fixtureRunner(seen), {
      nativeControlProbe,
      enabled: { claude: false, codex: true, grok: false, agy: false }
    }).startup();

    expect(seen.every(command => command.executable === "codex")).toBe(true);
    expect(nativeControlProbe.seen).toEqual([
      { provider: "codex", operation: "app-server.initialize" },
      { provider: "codex", operation: "account/read" },
      { provider: "codex", operation: "model/list" }
    ]);
    expect(snapshot.providers.codex.policy).toBe("eligible");
    expect(snapshot.providers.claude.policy).toBe("blocked");
    expect(snapshot.providers.grok.policy).toBe("blocked");
    expect(snapshot.providers.agy.policy).toBe("blocked");
  });

  it("does not equate binary presence with request eligibility", async () => {
    const runner: CommandRunner = async command => {
      if (command.executable === "claude" && command.argv.join(" ") === "auth status --json") {
        return completed(command, JSON.stringify({ loggedIn: false }), 1);
      }
      return completed(command, fixtureOutput(command));
    };

    const snapshot = await fixtureDiscoveryManager(runner).startup();

    expect(snapshot.providers.claude).toMatchObject({
      binary: "present",
      authentication: "missing",
      catalog: "unavailable",
      requestedModel: "unknown",
      policy: "eligible",
      requestEligibility: "blocked"
    });
  });

  it("allows provider-default models and blocks an explicitly invalid model", async () => {
    const baseline = await fixtureDiscoveryManager(fixtureRunner()).startup();
    expect(baseline.providers.grok).toMatchObject({
      requestedModel: "unknown",
      requestEligibility: "eligible"
    });
    expect(baseline.providers.agy).toMatchObject({
      authentication: "ready",
      requestedModel: "unknown",
      requestEligibility: "eligible"
    });

    const invalid = await fixtureDiscoveryManager(fixtureRunner(), {
      requestedModels: { grok: "grok-does-not-exist" }
    }).startup();
    expect(invalid.providers.grok).toMatchObject({
      requestedModel: "invalid",
      requestEligibility: "blocked"
    });

    const verified = await fixtureDiscoveryManager(fixtureRunner(), {
      requestedModels: { grok: "grok-4.5" }
    }).startup();
    expect(verified.providers.grok).toMatchObject({
      requestedModel: "eligible",
      requestEligibility: "eligible"
    });
  });

  it("exposes model catalogs as an advisory helper without requiring a snapshot", async () => {
    const snapshot = await fixtureDiscoveryManager(fixtureRunner()).startup();

    expect(availableModelsForProvider(snapshot, "grok"))
      .toBe(snapshot.providers.grok.models);
    expect(availableModelsForProvider(undefined, "grok")).toEqual([]);
  });

  it("accepts only canonical Claude model ids for exact execution attempts", async () => {
    const canonical = await fixtureDiscoveryManager(fixtureRunner(), {
      requestedModels: { claude: "claude-sonnet-5" }
    }).startup();
    expect(canonical.providers.claude).toMatchObject({
      catalog: "unavailable",
      requestedModel: "eligible",
      requestEligibility: "eligible"
    });

    const canonicalLookingButUnverified = await fixtureDiscoveryManager(fixtureRunner(), {
      requestedModels: { claude: "claude-sonnet-999" }
    }).startup();
    expect(canonicalLookingButUnverified.providers.claude.requestedModel).toBe("invalid");

    const oldAlias = await fixtureDiscoveryManager(fixtureRunner(), {
      requestedModels: { claude: "claude-sonnet-4-5" }
    }).startup();
    expect(oldAlias.providers.claude.requestedModel).toBe("invalid");

    const alias = await fixtureDiscoveryManager(fixtureRunner(), {
      requestedModels: { claude: "sonnet" }
    }).startup();
    expect(alias.providers.claude).toMatchObject({
      requestedModel: "invalid",
      requestEligibility: "blocked"
    });
  });

  it("matches Antigravity requested models by the complete multi-word selector", async () => {
    const agyModels = [
      "Gemini 3.5 Flash (Medium)",
      "Gemini 3.5 Flash (High)",
      "Gemini 3.1 Pro (Low)",
      "Claude Sonnet 4.6 (Thinking)",
      "GPT-OSS 120B (Medium)"
    ].join("\n");
    const runner: CommandRunner = async command => {
      if (command.executable === "agy" && command.argv[0] === "models") {
        return completed(command, agyModels);
      }
      return completed(command, fixtureOutput(command));
    };

    const exact = await fixtureDiscoveryManager(runner, {
      requestedModels: { agy: "Gemini 3.5 Flash (High)" }
    }).startup();
    expect(exact.providers.agy.models.map(model => model.id)).toEqual([
      "Gemini 3.5 Flash (Medium)",
      "Gemini 3.5 Flash (High)",
      "Gemini 3.1 Pro (Low)",
      "Claude Sonnet 4.6 (Thinking)",
      "GPT-OSS 120B (Medium)"
    ]);
    expect(exact.providers.agy.requestedModel).toBe("eligible");

    const truncated = await fixtureDiscoveryManager(runner, {
      requestedModels: { agy: "Gemini" }
    }).startup();
    expect(truncated.providers.agy.requestedModel).toBe("invalid");
    expect(truncated.providers.agy.requestEligibility).toBe("blocked");
  });

  it("reports missing authentication only for explicit negative evidence", async () => {
    const runner: CommandRunner = async command => {
      const key = `${command.executable} ${command.argv.join(" ")}`;
      if (key === "claude auth status --json") return completed(command, JSON.stringify({ loggedIn: false }), 1);
      if (key === "codex login status") return completed(command, "Not logged in\n", 1);
      if (key === "grok inspect --json") return completed(command, JSON.stringify({ authenticated: false }), 1);
      return completed(command, fixtureOutput(command));
    };

    const snapshot = await fixtureDiscoveryManager(runner).startup();
    expect(snapshot.providers.claude.authentication).toBe("missing");
    expect(snapshot.providers.codex.authentication).toBe("missing");
    expect(snapshot.providers.grok.authentication).toBe("missing");
  });

  it("keeps malformed, non-auth, spawn-failure, and timeout auth probes unknown", async () => {
    const runner: CommandRunner = async command => {
      const key = `${command.executable} ${command.argv.join(" ")}`;
      if (key === "claude auth status --json") return completed(command, "{malformed", 0);
      if (key === "codex login status") return completed(command, "configuration failure\n", 2);
      if (key === "grok inspect --json") {
        return { ...completed(command, JSON.stringify({ authenticated: false }), null), timedOut: true };
      }
      return completed(command, fixtureOutput(command));
    };

    const snapshot = await fixtureDiscoveryManager(runner).startup();
    expect(snapshot.providers.claude.authentication).toBe("unknown");
    expect(snapshot.providers.codex.authentication).toBe("unknown");
    expect(snapshot.providers.grok.authentication).toBe("unknown");

    const spawnFailureRunner: CommandRunner = async command => {
      if (command.executable === "grok" && command.argv.join(" ") === "inspect --json") {
        throw new Error("spawn failed");
      }
      return completed(command, fixtureOutput(command));
    };
    const spawnFailure = await fixtureDiscoveryManager(spawnFailureRunner).startup();
    expect(spawnFailure.providers.grok.authentication).toBe("unknown");
  });

  it("accepts Grok's explicit login banner without parsing the banner as a model", async () => {
    const runner: CommandRunner = async command => {
      const key = `${command.executable} ${command.argv.join(" ")}`;
      if (key === "grok inspect --json") return completed(command, JSON.stringify({ config: "present" }));
      if (key === "grok models") {
        return completed(command, [
          "You are logged in with grok.com.",
          "",
          "Default model: grok-4.5",
          "",
          "Available models:",
          "  * grok-4.5 (default)"
        ].join("\n"));
      }
      return completed(command, fixtureOutput(command));
    };

    const snapshot = await fixtureDiscoveryManager(runner).startup();

    expect(snapshot.providers.grok).toMatchObject({
      authentication: "ready",
      catalog: "ready",
      requestEligibility: "eligible"
    });
    expect(snapshot.providers.grok.models.map(model => model.id)).toEqual(["grok-4.5"]);
  });

  it("does not infer Grok or Agy authentication from merely successful malformed output", async () => {
    const runner: CommandRunner = async command => {
      const key = `${command.executable} ${command.argv.join(" ")}`;
      if (key === "grok inspect --json") return completed(command, JSON.stringify({ config: "present" }));
      if (key === "grok models") return completed(command, "grok-4.5 (default)");
      if (key === "agy models") return completed(command, "Warning: model catalog unavailable");
      return completed(command, fixtureOutput(command));
    };

    const snapshot = await fixtureDiscoveryManager(runner).startup();

    expect(snapshot.providers.grok).toMatchObject({
      authentication: "unknown",
      requestEligibility: "unknown"
    });
    expect(snapshot.providers.agy).toMatchObject({
      authentication: "unknown",
      catalog: "degraded",
      models: [],
      requestEligibility: "unknown"
    });
  });

  it("keeps Agy fail-closed for auth prompts, errors, malformed, warning, and empty output", async () => {
    for (const output of [
      "Authentication required",
      "Please log in to continue",
      "Unable to retrieve models",
      "No available models found",
      "{malformed",
      "Warning: model catalog unavailable",
      ""
    ]) {
      const runner: CommandRunner = async command => {
        if (command.executable === "agy" && command.argv[0] === "models") {
          return completed(command, output);
        }
        return completed(command, fixtureOutput(command));
      };
      const snapshot = await fixtureDiscoveryManager(runner, {
        enabled: { claude: false, codex: false, grok: false, agy: true }
      }).startup();

      expect(snapshot.providers.agy, JSON.stringify(output)).toMatchObject({
        authentication: "unknown",
        catalog: "degraded",
        models: [],
        requestEligibility: "unknown"
      });
    }
  });

  it("accepts only verified Agy selector shapes for single and multi-model catalogs", async () => {
    for (const expectedModels of [
      ["Gemini 3.5 Flash (Medium)"],
      [
        "Gemini 3.5 Flash (Medium)",
        "Gemini 3.1 Pro (High)",
        "Claude Sonnet 4.6 (Thinking)",
        "Claude Opus 4.6 (Thinking)",
        "GPT-OSS 120B (Medium)"
      ]
    ]) {
      const runner: CommandRunner = async command => {
        if (command.executable === "agy" && command.argv[0] === "models") {
          return completed(command, expectedModels.join("\n"));
        }
        return completed(command, fixtureOutput(command));
      };
      const snapshot = await fixtureDiscoveryManager(runner, {
        enabled: { claude: false, codex: false, grok: false, agy: true }
      }).startup();

      expect(snapshot.providers.agy).toMatchObject({
        authentication: "ready",
        catalog: "ready",
        requestEligibility: "eligible"
      });
      expect(snapshot.providers.agy.models.map(model => model.id)).toEqual(expectedModels);
    }
  });

  it("discovers the complete canonical Agy catalog from the read-only live sample", async () => {
    // Test fixture copied from the read-only `agy models` output observed on
    // 2026-07-25. It is parser coverage, not historical acceptance evidence.
    const catalog = await readFile(
      new URL("./fixtures/agy/models-live-canonical.txt", import.meta.url),
      "utf8"
    );
    const expectedModels = catalog.trim().split(/\r?\n/);
    const runner: CommandRunner = async command => {
      if (command.executable === "agy" && command.argv[0] === "models") {
        return completed(command, catalog);
      }
      return completed(command, fixtureOutput(command));
    };

    const snapshot = await fixtureDiscoveryManager(runner, {
      enabled: { claude: false, codex: false, grok: false, agy: true }
    }).startup();

    expect(snapshot.providers.agy).toMatchObject({
      authentication: "ready",
      catalog: "ready",
      requestEligibility: "eligible"
    });
    const discoveredModels = snapshot.providers.agy.models.map(model => model.id);
    expect(discoveredModels).toEqual(expectedModels);
    expect(discoveredModels).toHaveLength(11);
    expect(new Set(discoveredModels)).toHaveProperty("size", 11);
  });

  it("requires valid non-empty parsed model data before marking a catalog ready", async () => {
    const emptyModelsRunner: CommandRunner = async command => {
      if (command.executable === "grok" && command.argv[0] === "models") return completed(command, "");
      if (command.executable === "agy" && command.argv[0] === "models") return completed(command, "{malformed");
      return completed(command, fixtureOutput(command));
    };
    const snapshot = await fixtureDiscoveryManager(emptyModelsRunner, {
      nativeControlProbe: new FixtureNativeControlProbe({ "model/list": { models: [{}] } })
    }).startup();

    expect(snapshot.providers.codex).toMatchObject({ catalog: "degraded", models: [] });
    expect(snapshot.providers.grok).toMatchObject({ catalog: "degraded", models: [] });
    expect(snapshot.providers.agy).toMatchObject({
      authentication: "unknown",
      catalog: "degraded",
      models: [],
      requestEligibility: "unknown"
    });
  });

  it("defaults native protocol discovery to truthful unknown evidence", async () => {
    const snapshot = await fixtureDiscoveryManager(fixtureRunner(), {
      nativeControlProbe: new UnavailableNativeControlProbe()
    }).startup();

    expect(snapshot.providers.codex.catalog).toBe("degraded");
    expect(snapshot.providers.codex.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ probeId: "app-server.initialize", outcome: "unknown" }),
        expect.objectContaining({ probeId: "account/read", outcome: "unknown" }),
        expect.objectContaining({ probeId: "model/list", outcome: "unknown" })
      ])
    );
    // Grok declares no native-control probe: the ACP driver retired with strict mode.
    expect(snapshot.providers.grok.evidence.map(item => item.probeId)).not.toContain("acp.initialize");
  });

  it("refreshes once at startup and only again when explicitly requested", async () => {
    const seen: PreparedCommand[] = [];
    const manager = fixtureDiscoveryManager(fixtureRunner(seen));

    const first = await manager.startup();
    const second = await manager.startup();
    expect(second).toBe(first);
    expect(seen).toHaveLength(13);

    const refreshed = await manager.refresh();
    expect(refreshed).not.toBe(first);
    expect(seen).toHaveLength(26);
    expect(manager.current()).toBe(refreshed);
  });

  it("stops scheduling probes and does not replace cache after the total refresh deadline", async () => {
    vi.useFakeTimers();
    class CountingCache extends MemoryDiscoveryCache {
      replacements = 0;

      override async replace(snapshot: Parameters<MemoryDiscoveryCache["replace"]>[0]): Promise<void> {
        this.replacements += 1;
        await super.replace(snapshot);
      }
    }

    try {
      const cache = new CountingCache();
      const baseline = await fixtureDiscoveryManager(fixtureRunner()).startup();
      await cache.replace(structuredClone(baseline));
      cache.replacements = 0;
      const seen: PreparedCommand[] = [];
      const nativeControlProbe = new FixtureNativeControlProbe();
      const runner: CommandRunner = command => new Promise(resolve => {
        seen.push(command);
        setTimeout(() => resolve(completed(command, fixtureOutput(command))), 20);
      });
      const manager = new DiscoveryManager({
        runner,
        cache,
        nativeControlProbe,
        timeoutMs: 5_000,
        platform: "linux",
        architecture: "x64"
      });

      const refresh = manager.refresh({ deadlineMs: 10 });
      const rejected = expect(refresh).rejects.toThrow("discovery refresh deadline exceeded");
      expect(seen).toHaveLength(13);
      expect(seen.every(command => command.timeoutMs <= 10)).toBe(true);
      expect(nativeControlProbe.seen).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(20);
      await rejected;
      expect(seen).toHaveLength(13);
      expect(nativeControlProbe.seen).toHaveLength(0);
      expect(cache.replacements).toBe(0);
      expect(manager.current()?.revision).toBe(baseline.revision);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tightens an in-flight shared refresh when a later caller supplies a deadline", async () => {
    vi.useFakeTimers();
    class CountingCache extends MemoryDiscoveryCache {
      replacements = 0;

      override async replace(snapshot: Parameters<MemoryDiscoveryCache["replace"]>[0]): Promise<void> {
        this.replacements += 1;
        await super.replace(snapshot);
      }
    }

    try {
      const cache = new CountingCache();
      const baseline = await fixtureDiscoveryManager(fixtureRunner()).startup();
      await cache.replace(structuredClone(baseline));
      cache.replacements = 0;
      const seen: PreparedCommand[] = [];
      const nativeControlProbe = new FixtureNativeControlProbe();
      const runner: CommandRunner = command => new Promise(resolve => {
        seen.push(command);
        setTimeout(() => resolve(completed(command, fixtureOutput(command))), 20);
      });
      const manager = new DiscoveryManager({
        runner,
        cache,
        nativeControlProbe,
        timeoutMs: 5_000,
        platform: "linux",
        architecture: "x64"
      });

      const unbounded = manager.refresh();
      const bounded = manager.refresh({ deadlineMs: 10 });
      const rejected = expect(bounded).rejects.toThrow("discovery refresh deadline exceeded");
      expect(bounded).toBe(unbounded);
      expect(seen).toHaveLength(13);
      expect(nativeControlProbe.seen).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(20);
      await rejected;
      expect(seen).toHaveLength(13);
      expect(nativeControlProbe.seen).toHaveLength(0);
      expect(cache.replacements).toBe(0);
      expect(manager.current()?.revision).toBe(baseline.revision);
    } finally {
      vi.useRealTimers();
    }
  });

  it("executes command probes within a provider plan concurrently and preserves evidence order", async () => {
    const started: string[] = [];
    let releaseModels!: () => void;
    const modelsGate = new Promise<void>(resolve => {
      releaseModels = resolve;
    });
    let signalHelpStarted!: () => void;
    const helpStarted = new Promise<void>(resolve => {
      signalHelpStarted = resolve;
    });

    const runner: CommandRunner = async command => {
      started.push(command.argv.join(" "));
      if (command.argv[0] === "--help") {
        signalHelpStarted();
      }
      if (command.argv[0] === "models") {
        await modelsGate;
      }
      return completed(command, fixtureOutput(command));
    };

    const manager = fixtureDiscoveryManager(runner, {
      enabled: { claude: false, codex: false, grok: true, agy: false }
    });
    const refreshPromise = manager.startup();

    await Promise.race([
      helpStarted,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("--help waited behind models")), 500))
    ]);
    expect(started).toEqual(["--version", "inspect --json", "models", "--help"]);

    releaseModels();
    const snapshot = await refreshPromise;
    expect(snapshot.providers.grok.evidence.map(item => item.probeId)).toEqual([
      "version",
      "inspect",
      "models",
      "help"
    ]);
  });

  it("completes multiple slow command probes in one provider within a tight deadline", async () => {
    vi.useFakeTimers();
    try {
      const seen: PreparedCommand[] = [];
      const runner: CommandRunner = command => new Promise(resolve => {
        seen.push(command);
        setTimeout(() => resolve(completed(command, fixtureOutput(command))), 40);
      });
      const manager = new DiscoveryManager({
        runner,
        cache: new MemoryDiscoveryCache(),
        nativeControlProbe: new FixtureNativeControlProbe(),
        enabled: { claude: false, codex: false, grok: true, agy: false },
        timeoutMs: 5_000,
        platform: "linux",
        architecture: "x64"
      });

      const refresh = manager.refresh({ deadlineMs: 100 });
      expect(seen).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(40);
      const snapshot = await refresh;

      expect(snapshot.providers.grok).toMatchObject({
        binary: "present",
        authentication: "ready",
        catalog: "ready",
        requestEligibility: "eligible"
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows startup to retry after a rejected first attempt", async () => {
    class FailOnceCache extends MemoryDiscoveryCache {
      attempts = 0;

      override async replace(snapshot: Parameters<MemoryDiscoveryCache["replace"]>[0]): Promise<void> {
        this.attempts += 1;
        if (this.attempts === 1) throw new Error("cache write failed");
        await super.replace(snapshot);
      }
    }

    const seen: PreparedCommand[] = [];
    const cache = new FailOnceCache();
    const manager = fixtureDiscoveryManager(fixtureRunner(seen), { cache });

    await expect(manager.startup()).rejects.toThrow("cache write failed");
    const recovered = await manager.startup();

    expect(recovered.providers.grok.binary).toBe("present");
    expect(cache.attempts).toBe(2);
    expect(seen).toHaveLength(26);
  });

  it("keeps the same revision when only observation time changes", async () => {
    const first = await fixtureDiscoveryManager(fixtureRunner(), {
      now: () => new Date("2026-07-10T00:00:00.000Z")
    }).startup();
    const second = await fixtureDiscoveryManager(fixtureRunner(), {
      now: () => new Date("2026-07-11T12:34:56.000Z")
    }).startup();

    expect(first.observedAt).not.toBe(second.observedAt);
    expect(first.revision).toBe(second.revision);
  });

  it("publishes exactly four deeply immutable provider snapshots", async () => {
    const snapshot = await fixtureDiscoveryManager(fixtureRunner()).startup();

    expect(Object.keys(snapshot.providers)).toEqual(["claude", "codex", "grok", "agy"]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.providers)).toBe(true);
    expect(Object.isFrozen(snapshot.providers.grok.models)).toBe(true);
    expect(() => snapshot.providers.grok.models.push({ provider: "grok", id: "mutated" })).toThrow();
  });

  it("fingerprints binary identity, help, protocol, config, platform, and adapter revision", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-discovery-"));
    const binary = join(directory, "claude-fixture");
    try {
      await writeFile(binary, "fixture binary", { mode: 0o755 });
      const snapshot = await fixtureDiscoveryManager(fixtureRunner(), {
        executables: { claude: binary }
      }).startup();
      const claude = snapshot.providers.claude;

      expect(claude.binaryIdentity).toMatchObject({
        realpath: await realpath(binary),
        version: `${binary} 1.0.0`
      });
      expect(claude.binaryIdentity?.size).toBeGreaterThan(0);
      expect(claude.binaryIdentity?.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(claude.fingerprints).toMatchObject({
        help: expect.stringMatching(/^[a-f0-9]{64}$/),
        config: expect.stringMatching(/^[a-f0-9]{64}$/),
        platform: expect.stringMatching(/^[a-f0-9]{64}$/),
        adapter: expect.stringMatching(/^[a-f0-9]{64}$/),
        protocol: expect.stringMatching(/^[a-f0-9]{64}$/),
        schema: expect.stringMatching(/^[a-f0-9]{64}$/)
      });
      expect(snapshot.revision).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("discovery cache", () => {
  it("round-trips immutable disk snapshots and honors provider invalidation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cache-"));
    const path = join(directory, "discovery.json");
    try {
      const snapshot = await fixtureDiscoveryManager(fixtureRunner()).startup();
      const writer = new FileDiscoveryCache(path);
      await writer.replace(snapshot);

      const reader = new FileDiscoveryCache(path);
      const loaded = await reader.load();
      expect(loaded).toEqual(snapshot);
      expect(Object.isFrozen(loaded)).toBe(true);
      expect(Object.isFrozen(loaded?.providers.codex.evidence)).toBe(true);

      reader.invalidate("codex");
      expect(reader.current()).toBeUndefined();
      expect(await reader.load()).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("preserves last-good memory and file bytes when persistence fails before publication", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cache-atomic-"));
    const path = join(directory, "discovery.json");
    try {
      const first = await fixtureDiscoveryManager(fixtureRunner()).startup();
      const writer = new FileDiscoveryCache(path);
      await writer.replace(first);
      const lastGoodBytes = await readFile(path, "utf8");
      const next = structuredClone(first);
      next.revision = "replacement-revision";
      next.observedAt = "2026-07-11T12:00:00.000Z";

      const failing = new FileDiscoveryCache(path, {
        mkdir,
        writeFile: async () => {
          throw new Error("injected disk failure");
        },
        rename,
        rm
      });
      await failing.load();

      await expect(failing.replace(next)).rejects.toThrow("injected disk failure");
      expect(failing.current()?.revision).toBe(first.revision);
      expect(await readFile(path, "utf8")).toBe(lastGoodBytes);
      await expect(readFile(`${path}.${process.pid}.tmp`, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
