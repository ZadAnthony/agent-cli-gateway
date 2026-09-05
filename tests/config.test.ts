import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  defaultConfigPath,
  defaultStateBackupDirectory,
  defaultStateDirectory,
  defaultStatePath,
  expandHomePath
} from "../src/config/paths.js";
import { loadGatewayConfig } from "../src/config/load.js";
import {
  defaultGatewayConfig,
  isSupportedNode,
  isSupportedPlatform,
  MAX_NODE_TIMER_DELAY_MS,
  normalizeGatewayConfig
} from "../src/config/schema.js";
import { writeDefaultConfig } from "../src/config/init.js";

describe("gateway config", () => {
  it("uses zero-config defaults for all four providers", () => {
    const config = defaultGatewayConfig();

    expect(config.stateBaseDir).toBe(defaultStateDirectory());
    expect(config.version).toBe(2);
    expect(Object.keys(config.providers)).toEqual(["claude", "codex", "grok", "agy"]);
    expect(config.providers.codex).toEqual({ enabled: true, binary: "codex" });
    expect(config.tools).toEqual({ experimental: [], allowlist: [], disabled: [], surface: "default" });
    expect(config.timeouts).toEqual({ healthMs: 30_000, requestMs: 600_000, idleMs: 30_000 });
  });

  it("reuses the v0.1 XDG state database path on upgrade", () => {
    const dataHome = "/tmp/alternate-gateway-data-home";
    const historical = join(dataHome, "agent-cli-gateway", "state");
    vi.stubEnv("XDG_DATA_HOME", dataHome);
    try {
      expect(defaultStateDirectory()).toBe(historical);
      expect(defaultStatePath()).toBe(join(historical, "state.sqlite"));
      expect(defaultStateBackupDirectory()).toBe(join(historical, "backups"));
      expect(normalizeGatewayConfig({ version: 2 }).stateBaseDir).toBe(historical);
      expect(normalizeGatewayConfig({ version: 2, stateBaseDir: "/tmp/explicit-gateway-state" }).stateBaseDir)
        .toBe("/tmp/explicit-gateway-state");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("normalizes partial overrides and expands home paths", () => {
    const config = normalizeGatewayConfig({
      stateBaseDir: "~/gateway-state",
      providers: {
        grok: { enabled: false, binary: "~/bin/grok" }
      },
      tools: {
        experimental: ["grok.x_search"],
        allowlist: ["provider_health", "grok_x_search"],
        disabled: ["grok_generate_video"]
      },
      timeouts: {
        requestMs: 12_000
      }
    });

    expect(config.stateBaseDir).toContain("gateway-state");
    expect(config.providers.grok).toEqual({ enabled: false, binary: join(homedir(), "bin/grok") });
    expect(config.providers.claude).toEqual({ enabled: true, binary: "claude" });
    expect(config.tools.experimental).toEqual(["grok.x_search"]);
    expect(config.tools.allowlist).toEqual(["provider_health", "grok_x_search"]);
    expect(config.tools.disabled).toEqual(["grok_generate_video"]);
    expect(config.timeouts).toEqual({ healthMs: 30_000, requestMs: 12_000, idleMs: 30_000 });
  });

  it("accepts only timer-safe durable timeout budgets", () => {
    expect(normalizeGatewayConfig({
      timeouts: { requestMs: MAX_NODE_TIMER_DELAY_MS }
    }).timeouts.requestMs).toBe(MAX_NODE_TIMER_DELAY_MS);
    expect(() => normalizeGatewayConfig({
      timeouts: { requestMs: MAX_NODE_TIMER_DELAY_MS + 1 }
    })).toThrow(/positive safe integer/u);
  });

  it("reports supported runtime helpers", () => {
    expect(isSupportedNode("22.0.0")).toBe(true);
    expect(isSupportedNode("20.0.0")).toBe(false);
    expect(isSupportedPlatform("linux")).toBe(true);
    expect(isSupportedPlatform("darwin")).toBe(true);
    expect(isSupportedPlatform("win32")).toBe(false);
  });

  it("loads missing default config as valid zero-config defaults", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-config-"));
    try {
      const loaded = await loadGatewayConfig({ env: { XDG_CONFIG_HOME: dir } as NodeJS.ProcessEnv, platform: "linux" });
      expect(loaded.loaded).toBe(false);
      expect(loaded.valid).toBe(true);
      expect(loaded.config.providers.agy.binary).toBe("agy");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a missing explicit config path instead of falling back to zero-config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-config-"));
    try {
      const path = join(dir, "missing.json");
      await expect(loadGatewayConfig({ path })).rejects.toThrow(`Gateway config not found at ${path}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a missing AGENT_CLI_GATEWAY_CONFIG override instead of falling back to zero-config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-config-"));
    try {
      const path = join(dir, "missing-env.json");
      await expect(
        loadGatewayConfig({ env: { AGENT_CLI_GATEWAY_CONFIG: path } as NodeJS.ProcessEnv })
      ).rejects.toThrow(`Gateway config not found at ${path}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a missing process AGENT_CLI_GATEWAY_CONFIG override when no env is injected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-config-"));
    const previous = process.env.AGENT_CLI_GATEWAY_CONFIG;
    try {
      const path = join(dir, "missing-process-env.json");
      process.env.AGENT_CLI_GATEWAY_CONFIG = path;
      await expect(loadGatewayConfig()).rejects.toThrow(`Gateway config not found at ${path}`);
    } finally {
      if (previous === undefined) {
        delete process.env.AGENT_CLI_GATEWAY_CONFIG;
      } else {
        process.env.AGENT_CLI_GATEWAY_CONFIG = previous;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects obsolete artifact configuration with migration guidance", () => {
    expect(() => normalizeGatewayConfig({ artifactBaseDir: "~/gateway-runs" }))
      .toThrow("artifactBaseDir has no production effect");
    expect(() => normalizeGatewayConfig({ artifacts: { retentionDays: 7 } })).toThrow();
  });

  it("rejects invalid config JSON with a typed load error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-config-"));
    try {
      const path = join(dir, "config.json");
      await writeFile(path, "{bad json", "utf8");
      await expect(loadGatewayConfig({ path })).rejects.toThrow("Invalid gateway config");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes a default config without overwriting by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-config-"));
    try {
      const path = join(dir, "config.json");
      const created = await writeDefaultConfig({ path });
      expect(created.created).toBe(true);
      const first = await readFile(path, "utf8");
      const parsed = JSON.parse(first);
      expect(parsed).toEqual({ version: 2 });
      expect(parsed.artifacts).toBeUndefined();

      const second = await writeDefaultConfig({ path });
      expect(second.created).toBe(false);
      expect(second.path).toBe(path);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses AGENT_CLI_GATEWAY_CONFIG before default XDG path", () => {
    expect(defaultConfigPath({ AGENT_CLI_GATEWAY_CONFIG: "/tmp/custom.json" } as NodeJS.ProcessEnv)).toBe("/tmp/custom.json");
    expect(defaultConfigPath({ XDG_CONFIG_HOME: "/tmp/xdg" } as NodeJS.ProcessEnv, "linux")).toBe("/tmp/xdg/agent-cli-gateway/config.json");
    expect(expandHomePath("~/runs", "/home/tester")).toBe("/home/tester/runs");
  });
});
