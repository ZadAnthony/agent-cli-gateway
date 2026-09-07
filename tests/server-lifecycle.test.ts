import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import { JobRepository } from "../src/jobs/repository.js";
import { createGatewayServer } from "../src/server.js";
import { StateStore } from "../src/state/store.js";
import type { CommandRunner } from "../src/process/runner.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

const execFileAsync = promisify(execFile);

function completed(command: PreparedCommand): CompletedProcess {
  return {
    command,
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 1,
    timedOut: false
  };
}

const discoveryRunner: CommandRunner = async command => completed(command);

function textPayload(result: { content?: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const content = result.content?.[0];
  return content?.type === "text" ? JSON.parse(content.text ?? "{}") as Record<string, unknown> : {};
}

describe("Gateway durable lifecycle", () => {
  it("accepts an explicit worker-spawner test seam", async () => {
    const workerSpawner = vi.fn(async () => undefined);
    const runtime = createGatewayServer({ workerSpawner });
    try {
      expect(runtime.jobDispatcher).toBeUndefined();
      expect(workerSpawner).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
    }
  });

  it("imports the compatibility singleton without filesystem effects", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-cli-gateway-index-import-"));
    try {
      await execFileAsync(process.execPath, ["--import", "tsx", "-e", "import('./src/index.ts')"], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, HOME: home, USER: process.env.USER, TMPDIR: process.env.TMPDIR }
      });
      expect(await readdir(home)).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("starts with fake probes and retains discovery in memory when XDG cache storage is unusable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-memory-startup-"));
    const unusableCacheHome = join(directory, "not-a-directory");
    await writeFile(unusableCacheHome, "not a directory");
    vi.stubEnv("XDG_CACHE_HOME", unusableCacheHome);
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state")
      }),
      discoveryRunner
    });
    try {
      const snapshot = await runtime.startup();

      expect(runtime.discovery.current()).toBe(snapshot);
      expect(snapshot.providers.codex.binary).toBe("present");
    } finally {
      await runtime.close().catch(() => undefined);
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("constructs without durable I/O, exposes jobs only after startup, and closes owned state idempotently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-lifecycle-"));
    const stateBaseDir = join(directory, "state");
    const config = normalizeGatewayConfig({
      version: 1,
      stateBaseDir
    });
    const runtime = createGatewayServer({
      config,
      discoveryRunner
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "lifecycle-test", version: "1" });
    try {
      await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
      await expect(stat(stateBaseDir)).rejects.toMatchObject({ code: "ENOENT" });
      expect(runtime.stateStore).toBeUndefined();
      expect(runtime.jobRepository).toBeUndefined();
      expect(runtime.jobDispatcher).toBeUndefined();
      expect(runtime.sessionService).toBeUndefined();
      expect(runtime.eventRepository).toBeUndefined();

      const unavailable = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "before",
          provider: "codex",
          responseMode: "async",
          idempotencyKey: "before-startup"
        }
      });
      expect(textPayload(unavailable).ok).toBe(false);
      await expect(stat(stateBaseDir)).rejects.toMatchObject({ code: "ENOENT" });

      await runtime.startup();
      expect(runtime.stateStore).toBeDefined();
      expect(runtime.jobRepository).toBeDefined();
      expect(runtime.jobDispatcher).toBeDefined();
      expect(runtime.sessionService?.repository.store).toBe(runtime.stateStore);
      expect(runtime.eventRepository?.store).toBe(runtime.stateStore);
      await expect(stat(join(stateBaseDir, "state.sqlite"))).resolves.toBeDefined();

      const started = await client.callTool({
        name: "agent_run",
        arguments: {
          prompt: "after",
          provider: "codex",
          responseMode: "async",
          idempotencyKey: "after-startup"
        }
      });
      // After startup the durable execution plane is live and returns a canonical result.
      expect(textPayload(started)).toMatchObject({ contractVersion: "1.0", operation: "agent_run" });
      expect(typeof textPayload(started).ok).toBe("boolean");

      await runtime.close();
      await runtime.close();
      expect(runtime.sessionService).toBeUndefined();
      expect(runtime.eventRepository).toBeUndefined();
      expect(() => StateStore.open({ path: join(stateBaseDir, "state.sqlite") }).close()).not.toThrow();
      await expect(runtime.startup()).rejects.toThrow("closed");
    } finally {
      await client.close().catch(() => undefined);
      await runtime.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("serializes concurrent startup/close and ends deterministically closed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-lifecycle-race-"));
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({ version: 1, stateBaseDir: join(directory, "state") }),
      discoveryRunner
    });
    try {
      const starting = runtime.startup();
      const closing = runtime.close();
      await Promise.all([starting, closing]);
      await expect(runtime.startup()).rejects.toThrow("closed");
    } finally {
      await runtime.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("derives injected ownership consistently and never closes injected state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-injection-"));
    const injected = StateStore.open({ path: join(directory, "injected.sqlite") });
    const repository = new JobRepository(injected);
    const defaultState = join(directory, "must-not-open");
    try {
      const fromRepository = createGatewayServer({
        config: normalizeGatewayConfig({ version: 1, stateBaseDir: defaultState }),
        jobRepository: repository,
        discoveryRunner
      });
      expect(fromRepository.stateStore).toBe(injected);
      await expect(stat(defaultState)).rejects.toMatchObject({ code: "ENOENT" });
      await fromRepository.startup();
      await fromRepository.close();
      expect(repository.list()).toEqual([]);

      const fromStore = createGatewayServer({
        config: normalizeGatewayConfig({ version: 1, stateBaseDir: defaultState }),
        stateStore: injected,
        discoveryRunner
      });
      await fromStore.startup();
      expect(fromStore.jobRepository?.store).toBe(injected);
      expect(fromStore.sessionService?.repository.store).toBe(injected);
      expect(fromStore.eventRepository?.store).toBe(injected);
      await fromStore.close();
      expect(repository.list()).toEqual([]);

      const other = StateStore.open({ path: join(directory, "other.sqlite") });
      try {
        expect(() => createGatewayServer({ stateStore: other, jobRepository: repository }))
          .toThrow("different StateStore");
      } finally {
        other.close();
      }
    } finally {
      injected.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
