import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { InvocationRuntime } from "../src/execution/invocationRuntime.js";
import type { BoundInvocationV1 } from "../src/execution/invocationTypes.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { runOwnedProcess } from "../src/process/runner.js";
import type {
  DriverEventSink,
  DriverRawResult,
  PreparedInvocation,
  ProviderDriver
} from "../src/providers/drivers/types.js";
import type { InvocationProcessHost } from "../src/process/invocationProcessHost.js";

function bound(cwd: string): BoundInvocationV1 {
  return {
    version: 1,
    provider: "claude",
    operationId: "claude.request",
    driver: {
      driverId: "fixture.driver",
      driverRevision: "fixture-r1",
      descriptorHash: "fixture-descriptor",
      discoveryRevision: "fixture-discovery",
      evidenceHashes: [],
      gatewayPackageVersion: "0.1.0",
      workerPackageVersion: "0.1.0",
      adapterId: "gateway.provider-cli",
      adapterRevision: "fixture-adapter"
    },
    arguments: { prompt: "fixture" },
    cwd: { executionCwd: cwd, cwdIdentity: "fixture-cwd" },
    policy: normalizeExecutionPolicy({
      gatewayPersistenceMode: "durable",
      sideEffect: "read_only",
      memory: "disabled"
    }, { provider: "claude" }),
    model: { policy: "provider_default", requestedModel: null, effort: null },
    session: null,
    context: {
      contractVersion: "1.0",
      stateSchemaVersion: 8,
      operationSpecVersion: 2,
      catalogRevision: "fixture-catalog",
      routerRevision: "fixture-router",
      routeDecisionId: "fixture-route",
      contextManifestId: "fixture-context",
      policyRevision: "fixture-policy",
      executionConfigRevision: "fixture-execution",
      payloadId: "fixture-payload",
      argumentDigest: "fixture-args",
      contextTransferMode: "task_only"
    },
    limits: { timeoutMs: 2_000, maxOutputBytes: 64 * 1024 }
  };
}

function fixtureDriver(execute: (
  invocation: PreparedInvocation,
  sink: DriverEventSink,
  signal: AbortSignal,
  processHost?: InvocationProcessHost
) => Promise<DriverRawResult>): ProviderDriver {
  return {
    descriptor: {
      provider: "claude",
      driverId: "fixture.driver",
      revision: "fixture-r1",
      driverMaturity: "stable",
      operations: [{ operationId: "claude.request", maturity: "stable", disposition: "enabled" }],
      supportedBuilds: [],
      model: { nativeFallbackControl: "verified_absent", actualModelVerification: false },
      persistenceSuppression: "verified",
      access: { provider: "claude", driverId: "fixture.driver" },
      sessions: { callerSuppliedId: false, gatewayCreated: false, nativeIdCapture: false, fork: false },
      ephemeralCrashContainment: "verified",
      evidence: { descriptorHash: "fixture-descriptor", observedAt: "2026-08-10T00:00:00.000Z" }
    },
    async discover() {
      return {
        provider: "claude",
        driverId: "fixture.driver",
        revision: "fixture-r1",
        supported: true,
        evidenceHashes: []
      };
    },
    async prepare() {
      return {
        kind: "process",
        command: {
          executable: process.execPath,
          argv: ["-e", "process.stdout.write('fixture')"],
          cwd: process.cwd(),
          timeoutMs: 2_000,
          maxOutputBytes: 64 * 1024,
          expectedOutputFormat: "text"
        }
      };
    },
    execute,
    async normalize(raw) {
      return raw.value as Awaited<ReturnType<ProviderDriver["normalize"]>>;
    }
  };
}

function authority(spawned: number[], permitSpawn = true) {
  return {
    authorizeSpawn: async () => permitSpawn,
    authorizeControlStage: async () => true,
    onSpawn(identity: { pid: number }) { spawned.push(identity.pid); }
  };
}

describe("InvocationRuntime process disposition", () => {
  it("rejects prepared frozen-limit drift before execute or spawn", async () => {
    let executed = false;
    const driver = fixtureDriver(async () => {
      executed = true;
      return { value: {}, events: [] };
    });
    driver.prepare = async () => ({
      kind: "process",
      command: {
        executable: process.execPath,
        argv: ["-e", ""],
        cwd: process.cwd(),
        timeoutMs: 1,
        maxOutputBytes: 64 * 1024,
        expectedOutputFormat: "text"
      }
    });
    const outcome = await new InvocationRuntime().invoke({
      bound: bound(process.cwd()),
      driver,
      signal: new AbortController().signal,
      processAuthority: authority([])
    });

    expect(outcome).toMatchObject({ ok: false, processDisposition: "never_started" });
    expect(executed).toBe(false);
  });

  it("retains all_closed when a parse or normalization error happens after a proven close", async () => {
    const spawned: number[] = [];
    const runtime = new InvocationRuntime();
    const driver = fixtureDriver(async (invocation, _sink, signal, host) => {
      if (!host) throw new Error("missing host");
      await runOwnedProcess(invocation.command, host.processOptions(signal));
      throw new Error("protocol_incompatible: fixture parse failed after close");
    });

    const outcome = await runtime.invoke({
      bound: bound(process.cwd()),
      driver,
      signal: new AbortController().signal,
      processAuthority: authority(spawned)
    });

    expect(outcome).toMatchObject({ ok: false, processDisposition: "all_closed" });
    expect(spawned).toHaveLength(1);
  });

  it("reports never_started when durable authority denies spawn", async () => {
    const spawned: number[] = [];
    const runtime = new InvocationRuntime();
    const driver = fixtureDriver(async (invocation, _sink, signal, host) => {
      if (!host) throw new Error("missing host");
      return {
        value: await runOwnedProcess(invocation.command, host.processOptions(signal)),
        events: []
      };
    });

    const outcome = await runtime.invoke({
      bound: bound(process.cwd()),
      driver,
      signal: new AbortController().signal,
      processAuthority: authority(spawned, false)
    });

    expect(outcome).toMatchObject({ ok: false, processDisposition: "never_started" });
    expect(spawned).toEqual([]);
  });

  it.each([false, true])("rejects bind-to-spawn executable drift before any provider side effect (compatibility: %s)", async compatibility => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-invocation-runtime-drift-"));
    const executable = join(directory, "fixture-provider");
    const sideEffect = join(directory, "provider-started");
    const script = (value: string) => `#!/bin/sh\nprintf '${value}' > ${JSON.stringify(sideEffect)}\n`;
    const spawned: number[] = [];
    try {
      await writeFile(executable, script("A"), { mode: 0o755 });
      await chmod(executable, 0o755);
      const metadata = await stat(executable);
      const identity = {
        realpath: executable,
        version: "fixture 1.0.0",
        size: metadata.size,
        mtimeMs: metadata.mtimeMs,
        sha256: createHash("sha256").update(await readFile(executable)).digest("hex")
      };
      const frozen = {
        ...bound(directory),
        driver: { ...bound(directory).driver, binaryIdentity: identity }
      };
      const driver = fixtureDriver(async (invocation, _sink, signal, host) => {
        if (!host) throw new Error("missing host");
        // This happens after route/bind and durable authorization, but before
        // runOwnedProcess crosses the provider spawn boundary.
        await writeFile(executable, script("B"), { mode: 0o755 });
        await chmod(executable, 0o755);
        return {
          value: await runOwnedProcess(invocation.command, host.processOptions(signal)),
          events: []
        };
      });
      if (compatibility) {
        driver.descriptor = {
          ...driver.descriptor,
          supportedBuilds: [{
            platform: process.platform,
            architecture: process.arch,
            binarySha256: "compat-any-binary",
            adapterRevision: "fixture-adapter"
          }]
        };
      }
      driver.prepare = async () => ({
        kind: "process",
        command: {
          executable,
          argv: [],
          cwd: directory,
          timeoutMs: 2_000,
          maxOutputBytes: 64 * 1024,
          expectedOutputFormat: "text"
        }
      });

      const outcome = await new InvocationRuntime().invoke({
        bound: frozen,
        driver,
        signal: new AbortController().signal,
        processAuthority: authority(spawned)
      });

      expect(outcome).toMatchObject({ ok: false, processDisposition: "never_started" });
      if (!outcome.ok) expect(String(outcome.error)).toContain("capability_drift");
      expect(spawned).toEqual([]);
      await expect(readFile(sideEffect, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "quarantines a leader whose descendant survives without group-closure proof",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "gateway-invocation-runtime-"));
      const spawned: number[] = [];
      const runtime = new InvocationRuntime();
      const driver = fixtureDriver(async (invocation, _sink, signal, host) => {
        if (!host) throw new Error("missing host");
        const escaped = [
          "const { spawn } = require('node:child_process');",
          "const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });",
          "child.unref();"
        ].join("");
        return {
          value: await runOwnedProcess({
            ...invocation.command,
            cwd: directory,
            argv: ["-e", escaped]
          }, { ...host.processOptions(signal), groupCloseTimeoutMs: 30 }),
          events: []
        };
      });
      try {
        const outcome = await runtime.invoke({
          bound: bound(directory),
          driver,
          signal: new AbortController().signal,
          processAuthority: authority(spawned)
        });
        expect(outcome).toMatchObject({ ok: false, processDisposition: "closure_unknown" });
        expect(spawned).toHaveLength(1);
      } finally {
        if (spawned[0]) {
          try { process.kill(-spawned[0], "SIGKILL"); } catch { /* test cleanup */ }
        }
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
});
