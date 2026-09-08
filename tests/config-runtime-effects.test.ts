import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import { createGatewayServer } from "../src/server.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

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

describe("v2 configuration runtime effects", () => {
  it("passes v2 healthMs to each live discovery command", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-config-health-"));
    const seen: PreparedCommand[] = [];
    const runtime = createGatewayServer({
      config: normalizeGatewayConfig({
        version: 2,
        stateBaseDir: join(directory, "state"),
        timeouts: { healthMs: 73 }
      }),
      discoveryRunner: async command => {
        seen.push(command);
        return completed(command);
      }
    });
    try {
      await runtime.startup();
      // GatewayServer.startup() no longer probes discovery (it is lazy, on
      // the first request for a provider); force the full probe directly so
      // this test can inspect the commands it issues.
      await runtime.discovery.startup();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(command => command.timeoutMs === 73)).toBe(true);
    } finally {
      await runtime.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
