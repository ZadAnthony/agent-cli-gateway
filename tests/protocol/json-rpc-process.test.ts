import { createHash } from "node:crypto";
import { symlinkSync, unlinkSync } from "node:fs";
import { chmod, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { InvocationProcessHost } from "../../src/process/invocationProcessHost.js";
import { assertExpectedExecutableIdentity } from "../../src/process/runner.js";
import {
  JSON_RPC_CANCEL_REQUEST_ID_FIELD,
  JSON_RPC_CANCEL_REQUEST_METHOD,
  JSON_RPC_INITIALIZE_METHOD,
  JsonRpcProcessClient,
  ownedProcessGroupAlive
} from "../../src/protocol/jsonRpcProcess.js";

const serverPrelude = String.raw`
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
`;

function fixture(source: string, overrides: Partial<ConstructorParameters<typeof JsonRpcProcessClient>[0]> = {}) {
  return new JsonRpcProcessClient({
    executable: process.execPath,
    argv: ["-e", `${serverPrelude}\n${source}`],
    cwd: process.cwd(),
    initializeTimeoutMs: 300,
    requestTimeoutMs: 500,
    maxFrameBytes: 4096,
    maxStdoutBytes: 16_384,
    maxStderrBytes: 4096,
    ...overrides
  });
}

async function hostedFixture(
  source: string,
  processHost: InvocationProcessHost,
  overrides: Partial<ConstructorParameters<typeof JsonRpcProcessClient>[0]> = {}
) {
  return await JsonRpcProcessClient.create({
    executable: process.execPath,
    argv: ["-e", `${serverPrelude}\n${source}`],
    cwd: process.cwd(),
    initializeTimeoutMs: 300,
    requestTimeoutMs: 500,
    maxFrameBytes: 4096,
    maxStdoutBytes: 16_384,
    maxStderrBytes: 4096,
    ...overrides,
    processHost
  });
}

async function killFixtureProcess(pid: number): Promise<void> {
  try { process.kill(pid, "SIGKILL"); } catch { return; }
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function currentNodeIdentity() {
  const canonicalPath = await realpath(process.execPath);
  const metadata = await stat(canonicalPath);
  const contents = await readFile(canonicalPath);
  return {
    realpath: canonicalPath,
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
    sha256: createHash("sha256").update(contents).digest("hex")
  };
}

describe("JsonRpcProcessClient", () => {
  it("does not spawn JSON-RPC when invocation authority denies it", async () => {
    const authorizeSpawn = vi.fn(async () => false);
    const onSpawn = vi.fn();
    const host = new InvocationProcessHost({
      authorizeSpawn,
      authorizeControlStage: async () => true,
      onSpawn
    });

    await expect(hostedFixture("setInterval(() => {}, 1000);", host)).rejects
      .toThrow("provider spawn authorization denied");
    expect(authorizeSpawn).toHaveBeenCalledTimes(1);
    expect(onSpawn).not.toHaveBeenCalled();
    expect(host.disposition()).toBe("never_started");
  });

  it("does not consume hosted authority when executable identity has drifted", async () => {
    const expected = await currentNodeIdentity();
    const authorizeSpawn = vi.fn(async () => true);
    const onSpawn = vi.fn();
    const host = new InvocationProcessHost({
      authorizeSpawn,
      authorizeControlStage: async () => true,
      onSpawn
    }, { ...expected, sha256: "0".repeat(64) });

    await expect(JsonRpcProcessClient.create({
      executable: process.execPath,
      argv: ["-e", "process.exit(0)"],
      cwd: process.cwd(),
      processHost: host
    })).rejects.toMatchObject({ name: "ProcessCapabilityDriftError" });

    expect(authorizeSpawn).not.toHaveBeenCalled();
    expect(onSpawn).not.toHaveBeenCalled();
    expect(host.disposition()).toBe("never_started");
  });

  it("does not spawn JSON-RPC when authority is lost during awaited identity hashing", async () => {
    const expected = await currentNodeIdentity();
    let allowHash!: () => void;
    const hashGate = new Promise<void>(resolve => { allowHash = resolve; });
    let identityProofStarted!: () => void;
    const identityProof = new Promise<void>(resolve => { identityProofStarted = resolve; });
    let authorized = true;
    const authorizeSpawn = vi.fn(async () => authorized);
    const onSpawn = vi.fn();
    const host = new InvocationProcessHost({
      authorizeSpawn,
      authorizeControlStage: async () => true,
      onSpawn
    }, expected);

    const creating = JsonRpcProcessClient.create({
      executable: process.execPath,
      argv: ["-e", "process.exit(0)"],
      cwd: process.cwd(),
      processHost: host,
      executableIdentityVerifier: async (...args) => {
        identityProofStarted();
        await hashGate;
        return await assertExpectedExecutableIdentity(...args);
      }
    });
    await identityProof;
    authorized = false;
    allowHash();

    await expect(creating).rejects.toThrow("provider spawn authorization denied");
    expect(authorizeSpawn).toHaveBeenCalledTimes(1);
    expect(onSpawn).not.toHaveBeenCalled();
    expect(host.disposition()).toBe("never_started");
  });

  it.skipIf(process.platform === "win32")("spawns the checked canonical executable after a symlink switch", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-json-rpc-canonical-spawn-"));
    const binaryA = join(directory, "fixture-a");
    const binaryB = join(directory, "fixture-b");
    const executable = join(directory, "fixture-provider");
    const fixture = (label: string) => `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { label: ${JSON.stringify(label)} } }) + "\\n");
  }
});
`;
    let switched = false;
    const spawned: string[] = [];
    try {
      await writeFile(binaryA, fixture("A"), { mode: 0o755 });
      await writeFile(binaryB, fixture("B"), { mode: 0o755 });
      await chmod(binaryA, 0o755);
      await chmod(binaryB, 0o755);
      await symlink(binaryA, executable);
      const canonicalA = await realpath(binaryA);
      const metadata = await stat(binaryA);
      const contents = await readFile(binaryA);
      const expectedIdentity = {
        get realpath(): string {
          if (!switched) {
            switched = true;
            unlinkSync(executable);
            symlinkSync(binaryB, executable);
          }
          return canonicalA;
        },
        size: metadata.size,
        mtimeMs: metadata.mtimeMs,
        sha256: createHash("sha256").update(contents).digest("hex")
      };
      const host = new InvocationProcessHost({
        authorizeSpawn: async () => true,
        authorizeControlStage: async () => true,
        onSpawn: identity => { spawned.push(identity.executableRealpath); }
      }, expectedIdentity);
      const client = await JsonRpcProcessClient.create({
        executable,
        argv: [],
        cwd: directory,
        processHost: host,
        initializeTimeoutMs: 1_000
      });
      try {
        await expect(client.initialize({})).resolves.toEqual({ label: "A" });
        expect(switched).toBe(true);
        expect(spawned).toEqual([canonicalA]);
      } finally {
        await client.close().catch(() => undefined);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("verifies identity before its sole hosted authority gate and cannot cross spawn after verification aborts", async () => {
    const order: string[] = [];
    const expected = await currentNodeIdentity();
    const host = new InvocationProcessHost({
      authorizeSpawn: async () => { order.push("authorize"); return true; },
      authorizeControlStage: async () => true,
      onSpawn: () => { order.push("spawn"); }
    }, expected);
    const client = await JsonRpcProcessClient.create({
      executable: process.execPath,
      argv: ["-e", "setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
      processHost: host,
      executableIdentityVerifier: async (...args) => {
        order.push("verify");
        return await assertExpectedExecutableIdentity(...args);
      }
    });
    try {
      expect(order).toEqual(["verify", "authorize", "spawn"]);
    } finally {
      await client.close();
    }

    let releaseVerification!: () => void;
    const verification = new Promise<void>(resolve => { releaseVerification = resolve; });
    let verifyStarted!: () => void;
    const verificationStarted = new Promise<void>(resolve => { verifyStarted = resolve; });
    const controller = new AbortController();
    const authorizeSpawn = vi.fn(async () => true);
    const onSpawn = vi.fn();
    const abortedHost = new InvocationProcessHost({
      authorizeSpawn,
      authorizeControlStage: async () => true,
      onSpawn
    }, expected);
    const aborted = JsonRpcProcessClient.create({
      executable: process.execPath,
      argv: ["-e", "throw new Error('must not spawn')"],
      cwd: process.cwd(),
      signal: controller.signal,
      processHost: abortedHost,
      executableIdentityVerifier: async (...args) => {
        verifyStarted();
        await verification;
        return await assertExpectedExecutableIdentity(...args);
      }
    });
    await verificationStarted;
    controller.abort();
    releaseVerification();
    await expect(aborted).rejects.toThrow("spawn was cancelled");
    expect(authorizeSpawn).not.toHaveBeenCalled();
    expect(onSpawn).not.toHaveBeenCalled();
    expect(abortedHost.disposition()).toBe("never_started");
  });

  it("treats EPERM group probes as unclosed and prevents another hosted spawn", async () => {
    const eperm = Object.assign(new Error("permission denied"), { code: "EPERM" });
    expect(ownedProcessGroupAlive(123, () => { throw eperm; })).toBe(true);

    const authorizeSpawn = vi.fn(async () => true);
    const host = new InvocationProcessHost({
      authorizeSpawn,
      authorizeControlStage: async () => true,
      onSpawn: () => undefined
    });
    const identity = {
      pid: 123,
      pgid: 123,
      executableRealpath: "/fixture/json-rpc",
      startIdentity: "fixture-start"
    };
    host.recordSpawn(identity);
    host.recordProcessClose(identity, !ownedProcessGroupAlive(123, () => { throw eperm; }));

    expect(host.disposition()).toBe("closure_unknown");
    await expect(host.authorizeSpawn()).resolves.toBe(false);
    expect(authorizeSpawn).not.toHaveBeenCalled();
  });

  it("reports all_closed only after hosted JSON-RPC group cleanup", async () => {
    const authorizeSpawn = vi.fn(async () => true);
    const authorizeControlStage = vi.fn(async () => true);
    const onSpawn = vi.fn();
    const host = new InvocationProcessHost({ authorizeSpawn, authorizeControlStage, onSpawn });
    const client = await hostedFixture(String.raw`
setInterval(() => {}, 1000);
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: {} });
});`, host, { terminationGraceMs: 30, groupCloseTimeoutMs: 1_000 });
    try {
      await client.initialize({});
      await client.close();
      expect(host.disposition()).toBe("all_closed");
      expect(authorizeSpawn).toHaveBeenCalledTimes(1);
      expect(onSpawn).toHaveBeenCalledTimes(1);
      expect(authorizeControlStage).toHaveBeenCalledWith("sigterm");
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it("supports Codex headerless JSON-RPC requests, responses, and initialized notification", async () => {
    const client = fixture(String.raw`
let initialized = false;
rl.on("line", line => {
  const message = JSON.parse(line);
  if (Object.hasOwn(message, "jsonrpc")) {
    process.stdout.write("unexpected-jsonrpc-header\n");
    return;
  }
  if (message.method === "initialize") {
    send({ id: message.id, result: {
      userAgent: "codex_app_server/0.142.5",
      codexHome: "/fixture/codex-home",
      platformFamily: "unix",
      platformOs: "macos"
    } });
  } else if (message.method === "initialized" && message.id === undefined) {
    initialized = true;
  } else if (message.method === "echo") {
    send({ id: message.id, result: { initialized, params: message.params } });
  }
});`, { wireFormat: "headerless_jsonrpc2" } as never);
    try {
      await expect(client.initialize({ clientInfo: { name: "fixture", version: "1.0" } }))
        .resolves.toMatchObject({ userAgent: "codex_app_server/0.142.5", platformOs: "macos" });
      client.notify("initialized");
      await expect(client.request("echo", { alive: true })).resolves.toEqual({
        initialized: true,
        params: { alive: true }
      });
    } finally {
      await client.close();
    }
  });

  it("matches out-of-order responses by id and delivers notifications separately", async () => {
    const client = fixture(String.raw`
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
    send({ jsonrpc: "2.0", method: "ready", params: { stable: true } });
  } else if (message.method === "first") {
    setTimeout(() => send({ jsonrpc: "2.0", id: message.id, result: "first-result" }), 30);
  } else if (message.method === "second") {
    send({ jsonrpc: "2.0", id: message.id, result: "second-result" });
  } else if (message.method === "failure") {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "fixture failure" } });
  }
});`);
    const notifications: unknown[] = [];
    client.onNotification(notification => notifications.push(notification));
    try {
      await expect(client.initialize({ client: "fixture" })).resolves.toEqual({ protocolVersion: 1 });
      const first = client.request("first", {});
      const second = client.request("second", {});
      await expect(Promise.all([first, second])).resolves.toEqual(["first-result", "second-result"]);
      await expect(client.request("failure", {})).rejects.toThrow("provider_failure");
      expect(notifications).toEqual([{ method: "ready", params: { stable: true } }]);
    } finally {
      await client.close();
    }
  });

  it("isolates a rejected async notification observer and keeps the client healthy", async () => {
    const client = fixture(String.raw`
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    send({ jsonrpc: "2.0", method: "observed" });
  } else if (message.method === "echo") {
    send({ jsonrpc: "2.0", id: message.id, result: message.params });
  }
});`);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    let synchronousObserverCalled = false;
    let asyncObserverCalled = false;
    let closed = false;
    process.on("unhandledRejection", onUnhandled);
    client.onNotification(() => {
      synchronousObserverCalled = true;
      throw new Error("synchronous notification observer failure");
    });
    client.onNotification(async () => {
      asyncObserverCalled = true;
      throw new Error("async notification observer failure");
    });
    try {
      await client.initialize({});
      const deadline = Date.now() + 1_000;
      while ((!synchronousObserverCalled || !asyncObserverCalled) && Date.now() < deadline) {
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(synchronousObserverCalled).toBe(true);
      expect(asyncObserverCalled).toBe(true);
      await expect(client.request("echo", { alive: true })).resolves.toEqual({ alive: true });
      await client.close();
      closed = true;
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (!closed) await client.close().catch(() => {});
    }
  });

  it("writes the canonical initialize and cancellation transport frames", async () => {
    const client = fixture(String.raw`
let slowId;
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === ${JSON.stringify(JSON_RPC_INITIALIZE_METHOD)}) send({ jsonrpc: "2.0", id: message.id, result: {} });
  else if (message.method === "slow") slowId = message.id;
  else if (message.method === ${JSON.stringify(JSON_RPC_CANCEL_REQUEST_METHOD)}) {
    send({ jsonrpc: "2.0", method: "cancelObserved", params: { frame: message, matched: message.params[${JSON.stringify(JSON_RPC_CANCEL_REQUEST_ID_FIELD)}] === slowId } });
  } else if (message.method === "echo") send({ jsonrpc: "2.0", id: message.id, result: message.params });
});`);
    try {
      await client.initialize({});
      const observed = new Promise<unknown>(resolve => {
        client.onNotification(notification => {
          if (notification.method === "cancelObserved") resolve(notification.params);
        });
      });
      const controller = new AbortController();
      const slow = client.request("slow", {}, { signal: controller.signal });
      controller.abort();
      await expect(slow).rejects.toThrow("cancelled");
      await expect(observed).resolves.toEqual({
        frame: {
          jsonrpc: "2.0",
          method: JSON_RPC_CANCEL_REQUEST_METHOD,
          params: { [JSON_RPC_CANCEL_REQUEST_ID_FIELD]: 2 }
        },
        matched: true
      });
      await expect(client.request("echo", { alive: true })).resolves.toEqual({ alive: true });
    } finally {
      await client.close();
    }
  });

  it("bounds initialize time and preserves stderr outside protocol frames", async () => {
    const client = fixture(String.raw`
process.stderr.write("diagnostic-only");
// Leave enough budget for the child Node runtime itself to start on a loaded
// host; the assertion is about bounded initialization and stderr separation,
// not a 30 ms process-startup benchmark.
rl.on("line", () => {});`, { initializeTimeoutMs: 500 });
    try {
      await expect(client.initialize({})).rejects.toThrow("timeout");
      expect(client.stderr).toBe("diagnostic-only");
      await expect(client.request("after-timeout", {})).rejects.toThrow("timeout");
    } finally {
      await client.close();
    }
  });

  it("rejects non-JSON outbound params before they reach the child", async () => {
    const client = fixture(String.raw`
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: {} });
  else if (message.method === "echo") send({ jsonrpc: "2.0", id: message.id, result: message.params });
});`);
    try {
      await client.initialize({});
      await expect(client.request("bad", { value: undefined })).rejects.toThrow("protocol_incompatible");
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(() => client.notify("bad", cyclic)).toThrow("protocol_incompatible");
      await expect(client.request("echo", { alive: true })).resolves.toEqual({ alive: true });
    } finally {
      await client.close();
    }
  });

  it("fails closed on unknown frames and oversized protocol lines", async () => {
    const unknown = fixture(String.raw`
rl.on("line", line => {
  const message = JSON.parse(line);
  send({ jsonrpc: "2.0", id: message.id, unknown: true });
});`);
    try {
      await expect(unknown.initialize({})).rejects.toThrow("protocol_incompatible");
    } finally {
      await unknown.close();
    }

    const malformed = fixture(String.raw`
rl.on("line", () => process.stdout.write("not-json\n"));`);
    try {
      await expect(malformed.initialize({})).rejects.toThrow("protocol_incompatible");
    } finally {
      await malformed.close();
    }

    const oversized = fixture(String.raw`
rl.on("line", () => process.stdout.write("x".repeat(128) + "\n"));`, { maxFrameBytes: 64 });
    try {
      await expect(oversized.initialize({})).rejects.toThrow("output_overflow");
    } finally {
      await oversized.close();
    }
  });

  it("keeps bounded stderr tail and allows healthy cumulative stdout throughput", async () => {
    const client = fixture(String.raw`
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    for (let index = 0; index < 200; index += 1) {
      process.stderr.write(String(index).padStart(4, "0"));
      send({ jsonrpc: "2.0", method: "tick", params: { index } });
    }
    send({ jsonrpc: "2.0", id: message.id, result: { ok: true } });
  }
});`, { maxStdoutBytes: 256, maxStderrBytes: 32, maxFrameBytes: 256 });
    let notifications = 0;
    client.onNotification(() => { notifications += 1; });
    try {
      await expect(client.initialize({})).resolves.toEqual({ ok: true });
      expect(notifications).toBe(200);
      const stderrDeadline = Date.now() + 1_000;
      while (!client.stderr.endsWith("0199") && Date.now() < stderrDeadline) {
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(Buffer.byteLength(client.stderr, "utf8")).toBeLessThanOrEqual(32);
      expect(client.stderr.endsWith("0199")).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("turns stdin EPIPE into one fatal provider error without crashing the host", async () => {
    const client = fixture(String.raw`
process.stdin.destroy();
setTimeout(() => process.exit(0), 20);`, {
      maxFrameBytes: 16_384,
      maxOutboundBytes: 32_768
    });
    try {
      await expect(client.request("write-after-reader-close", { payload: "x".repeat(8_000) }))
        .rejects.toThrow("provider_failure");
      await expect(client.request("after-fatal", {})).rejects.toThrow("provider_failure");
    } finally {
      await client.close();
    }
  });

  it("bounds pending requests and outbound writes when the child stalls", async () => {
    const pendingClient = fixture(String.raw`
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: {} });
});`, { maxPendingRequests: 1 });
    try {
      await pendingClient.initialize({});
      const controller = new AbortController();
      const stalled = pendingClient.request("stalled", {}, { signal: controller.signal });
      await expect(pendingClient.request("over-cap", {})).rejects.toThrow("output_overflow");
      controller.abort();
      await expect(stalled).rejects.toThrow("cancelled");
    } finally {
      await pendingClient.close();
    }

    const outboundClient = fixture("process.stdin.pause(); setInterval(() => {}, 1000);", {
      maxFrameBytes: 4_096,
      maxOutboundMessages: 2,
      maxOutboundBytes: 4_096
    });
    try {
      outboundClient.notify("first", { payload: "x".repeat(2_000) });
      expect(() => outboundClient.notify("over-cap", { payload: "x".repeat(2_000) }))
        .toThrow("output_overflow");
    } finally {
      await outboundClient.close();
    }
  });

  const posixIt = process.platform === "win32" ? it.skip : it;
  posixIt("closes the complete owned process group when a descendant ignores SIGTERM", async () => {
    const signals: string[] = [];
    const client = fixture(String.raw`
const { spawn } = require("node:child_process");
const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); process.stdout.write('ready'); setInterval(()=>{},1000)"], { stdio: ["ignore", "pipe", "ignore"] });
let descendantReady = false;
let initializeMessage;
const respond = () => {
  if (descendantReady && initializeMessage) send({ jsonrpc: "2.0", id: initializeMessage.id, result: { descendantPid: descendant.pid } });
};
descendant.stdout.once("data", () => { descendantReady = true; respond(); });
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") { initializeMessage = message; respond(); }
});`, {
      terminationGraceMs: 30,
      groupCloseTimeoutMs: 1_000,
      onProcessGroupSignal: signal => signals.push(signal)
    });
    const result = await client.initialize({}) as { descendantPid: number };
    await client.close();
    const alive = (): boolean => {
      try { process.kill(result.descendantPid, 0); return true; } catch { return false; }
    };
    const deadline = Date.now() + 1_000;
    while (alive() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(alive()).toBe(false);
    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
  });

  posixIt("continues TERM and KILL cleanup when an async process-group observer rejects", async () => {
    const signals: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    const client = fixture(String.raw`
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: {} });
});`, {
      terminationGraceMs: 30,
      groupCloseTimeoutMs: 1_000,
      onProcessGroupSignal: async signal => {
        signals.push(signal);
        throw new Error("observer failure");
      }
    });
    let closed = false;
    process.on("unhandledRejection", onUnhandled);
    try {
      await client.initialize({});
      await expect(client.close()).resolves.toBeUndefined();
      closed = true;
      await new Promise(resolve => setImmediate(resolve));
      expect(signals).toEqual(expect.arrayContaining(["SIGTERM", "SIGKILL"]));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (!closed) await client.close().catch(() => {});
    }
  });

  posixIt("rejects close when escaped inherited stdio prevents close confirmation", async () => {
    const client = fixture(String.raw`
const { spawn } = require("node:child_process");
const escaped = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
  detached: true,
  stdio: ["ignore", process.stdout, process.stderr]
});
escaped.unref();
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { escapedPid: escaped.pid } });
});`, { terminationGraceMs: 20, groupCloseTimeoutMs: 50 });
    const result = await client.initialize({}) as { escapedPid: number };
    try {
      await expect(client.close()).rejects.toThrow("process close was not confirmed");
      expect(client.cleanupFailure?.code).toBe("provider_failure");
    } finally {
      await killFixtureProcess(result.escapedPid);
    }
  });

  posixIt("marks hosted JSON-RPC closure unknown when protocol group close cannot be proven", async () => {
    const host = new InvocationProcessHost({
      authorizeSpawn: async () => true,
      authorizeControlStage: async () => true,
      onSpawn() {}
    });
    const client = await hostedFixture(String.raw`
const { spawn } = require("node:child_process");
const escaped = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
  detached: true,
  stdio: ["ignore", process.stdout, process.stderr]
});
escaped.unref();
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { escapedPid: escaped.pid } });
});`, host, { terminationGraceMs: 20, groupCloseTimeoutMs: 50 });
    const result = await client.initialize({}) as { escapedPid: number };
    try {
      await expect(client.close()).rejects.toThrow("process close was not confirmed");
      expect(host.disposition()).toBe("closure_unknown");
    } finally {
      await killFixtureProcess(result.escapedPid);
    }
  });

  posixIt("retains a fatal cleanup failure when close confirmation times out", async () => {
    const client = fixture(String.raw`
const { spawn } = require("node:child_process");
const escaped = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
  detached: true,
  stdio: ["ignore", process.stdout, process.stderr]
});
escaped.unref();
rl.on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { escapedPid: escaped.pid } });
  else if (message.method === "malformed") process.stdout.write("not-json\n");
});`, { terminationGraceMs: 20, groupCloseTimeoutMs: 50 });
    const result = await client.initialize({}) as { escapedPid: number };
    try {
      await expect(client.request("malformed", {})).rejects.toThrow("protocol_incompatible");
      const deadline = Date.now() + 1_000;
      while (!client.cleanupFailure && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(client.cleanupFailure?.message).toContain("process close was not confirmed");
      await expect(client.close()).rejects.toThrow("process close was not confirmed");
    } finally {
      await killFixtureProcess(result.escapedPid);
    }
  });
});
