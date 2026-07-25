import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { DiscoverySnapshot } from "../../src/discovery/types.js";
import { PROVIDER_ADAPTER_ID } from "../../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { runProcess } from "../../src/process/runner.js";
import {
  createGrokHeadlessDescriptor,
  type GrokHeadlessAcceptedEvidence
} from "../../src/providers/drivers/grok/descriptor.js";
import {
  createGrokHeadlessDriver,
  type GrokHeadlessInput
} from "../../src/providers/drivers/grok/headless.js";

const liveEnabled = process.env.AGENT_CLI_GATEWAY_LIVE_GROK === "1";

function liveSpec(
  operationId: string,
  cwd: string,
  evidence: GrokHeadlessAcceptedEvidence
): OperationSpec {
  return {
    contractVersion: "1.0",
    stateSchemaVersion: 8,
    version: 2,
    gatewayPackageVersion: "0.1.0",
    workerPackageVersion: "0.1.0",
    adapterId: PROVIDER_ADAPTER_ID,
    adapterRevision: evidence.adapterRevision,
    operationId,
    provider: "grok",
    driverId: "grok.headless",
    driverRevision: "grok.headless-v1",
    catalogRevision: "live-accepted-catalog",
    routerRevision: "live-accepted-router",
    routeDecisionId: "live-route-decision",
    contextManifestId: "live-context-manifest",
    policyRevision: "live-policy",
    executionConfigRevision: "live-execution-config",
    executionCwd: cwd,
    cwdIdentity: "live-workspace",
    payloadId: "live-payload",
    argumentDigest: "live-argument-digest"
  };
}

describe.skipIf(!liveEnabled)("Grok 0.2.93 live acceptance", () => {
  it("runs exact-model headless only with separately accepted fresh evidence", async context => {
    const evidencePath = process.env.AGENT_CLI_GATEWAY_LIVE_GROK_HEADLESS_EVIDENCE;
    const discoveryPath = process.env.AGENT_CLI_GATEWAY_LIVE_GROK_DISCOVERY_SNAPSHOT;
    const requestedModel = process.env.AGENT_CLI_GATEWAY_LIVE_GROK_MODEL;
    if (!evidencePath || !discoveryPath || !requestedModel) {
      context.skip("accepted Grok evidence, fresh discovery, and an exact model are required");
      return;
    }

    const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as GrokHeadlessAcceptedEvidence;
    const discovery = JSON.parse(await readFile(discoveryPath, "utf8")) as DiscoverySnapshot;
    createGrokHeadlessDescriptor(evidence);
    const discoveryEpoch = Date.parse(discovery.observedAt);
    expect(Number.isFinite(discoveryEpoch)).toBe(true);
    expect(Math.abs(Date.now() - discoveryEpoch)).toBeLessThanOrEqual(10 * 60 * 1_000);

    const executable = process.env.AGENT_CLI_GATEWAY_LIVE_GROK_BINARY ?? "grok";
    const cwd = process.env.AGENT_CLI_GATEWAY_LIVE_GROK_CWD ?? process.cwd();
    const input: GrokHeadlessInput = {
      operationId: "grok.request",
      prompt: "Reply with the single word OK.",
      modelPolicy: "exact",
      requestedModel,
      session: { action: "fresh", requireCapture: false }
    };
    const driver = createGrokHeadlessDriver({
      evidence,
      executable,
      inputResolver: async () => input,
      sessionBindingResolver: async () => input.session,
      modelBindingResolver: async () => ({ modelPolicy: input.modelPolicy, requestedModel: input.requestedModel }),
      executor: {
        async run(command, signal) {
          const completed = await runProcess(command, { signal });
          return {
            exitCode: completed.exitCode,
            stdout: completed.stdout,
            timedOut: completed.timedOut,
            cancelled: signal.aborted,
            outputOverflow: completed.stdoutTruncated,
            terminationConfirmed: completed.termination.closeConfirmed
          };
        }
      }
    });
    await expect(driver.discover({
      snapshot: discovery,
      platform: process.platform,
      architecture: process.arch
    })).resolves.toMatchObject({ supported: true });

    const spec = liveSpec("grok.request", cwd, evidence);
    const prepared = await driver.prepare(spec, {
      policy: normalizeExecutionPolicy({}, { provider: "grok" }),
      routeDecisionId: spec.routeDecisionId,
      workspaceIdentity: spec.cwdIdentity
    });
    expect(prepared.command.argv).not.toEqual(expect.arrayContaining(["--continue", "--always-approve"]));
    const raw = await driver.execute(prepared, { emit() {} }, new AbortController().signal);
    const result = await driver.normalize(raw, spec.operationId);
    expect(result.actualModel).toBe(requestedModel);
    expect(result.nativeSessionId).toBeTruthy();
    expect(result.text).toBeTruthy();
  }, 600_000);
});
