import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import type { OperationSpec } from "../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import { createBuiltInExecutionDrivers } from "../src/providers/drivers/builtins.js";

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (processAlive(pid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function waitForFile(path: string, timeoutMs = 1_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, "utf8");
    } catch {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  throw new Error(`ready file was not created: ${path}`);
}

describe.skipIf(process.platform === "win32")("Grok compatibility process lifecycle", () => {
  it("owns and closes the Grok process group on provider timeout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-grok-owned-timeout-"));
    const executable = join(directory, "fake-grok");
    const ready = join(directory, "ready");
    let leaderPid = 0;
    let childPid = 0;
    try {
      await writeFile(executable, [
        "#!/bin/sh",
        "sleep 30 &",
        "child=$!",
        `pgid=$(ps -o pgid= -p $$ | tr -d ' ')`,
        `printf '%s %s %s\\n' "$$" "$child" "$pgid" > ${JSON.stringify(ready)}`,
        "wait \"$child\""
      ].join("\n"), "utf8");
      await chmod(executable, 0o700);
      const config = normalizeGatewayConfig({
        version: 1,
        executionMode: "compatibility",
        providers: { grok: { binary: executable } },
        timeouts: { requestMs: 500, idleMs: 50 }
      });
      const driver = createBuiltInExecutionDrivers({
        config,
        currentDiscovery: () => undefined
      }).find(candidate => candidate.descriptor.provider === "grok")!;
      const spec = {
        contractVersion: "1.0",
        stateSchemaVersion: 8,
        version: 2,
        gatewayPackageVersion: "0.1.0",
        workerPackageVersion: "0.1.0",
        adapterId: "gateway.provider-cli",
        adapterRevision: "adapter-v1",
        operationId: "grok.request",
        provider: "grok",
        driverId: driver.descriptor.driverId,
        driverRevision: driver.descriptor.revision,
        catalogRevision: "catalog-v1",
        routerRevision: "router-v1",
        routeDecisionId: "route-grok-timeout",
        contextManifestId: "context-grok-timeout",
        policyRevision: "policy-v1",
        executionConfigRevision: "execution-v1",
        executionCwd: directory,
        cwdIdentity: "cwd-grok-timeout",
        payloadId: "payload-grok-timeout",
        argumentDigest: "arguments-grok-timeout",
        executionBinding: {
          version: 1,
          arguments: { prompt: "fixture" },
          modelPolicy: "provider_default",
          requestedModel: null,
          effort: null,
          session: null
        }
      } as OperationSpec;
      const invocation = await driver.prepare(spec, {
        policy: normalizeExecutionPolicy({
          gatewayPersistenceMode: "durable",
          sideEffect: "read_only",
          memory: "disabled"
        }, { provider: "grok" })
      });

      const execution = driver.execute(
        invocation,
        { emit() {} },
        new AbortController().signal
      ).then(
        () => ({ error: undefined }),
        error => ({ error })
      );
      const processRecord = (await waitForFile(ready)).trim().split(/\s+/u).map(Number);
      leaderPid = processRecord[0] ?? 0;
      childPid = processRecord[1] ?? 0;
      const pgid = processRecord[2] ?? 0;
      await expect(execution).resolves.toMatchObject({
        error: expect.objectContaining({ code: "timeout" })
      });

      await waitForExit(childPid);
      expect(pgid).toBe(leaderPid);
      expect(processAlive(leaderPid)).toBe(false);
      expect(processAlive(childPid)).toBe(false);
    } finally {
      if (leaderPid > 0 && processAlive(leaderPid)) {
        try { process.kill(-leaderPid, "SIGKILL"); } catch { /* already closed */ }
      }
      if (childPid > 0 && processAlive(childPid)) {
        try { process.kill(childPid, "SIGKILL"); } catch { /* already closed */ }
      }
      await rm(directory, { recursive: true, force: true });
    }
  });
});
