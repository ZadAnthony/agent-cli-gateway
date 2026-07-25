import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { fingerprint, fingerprintBinary } from "../../src/discovery/fingerprint.js";
import type { DiscoverySnapshot } from "../../src/discovery/types.js";
import { PROVIDER_ADAPTER_ID } from "../../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { runProcess } from "../../src/process/runner.js";
import {
  createClaudeHeadlessDescriptor,
  type ClaudeAcceptedBuildEvidence
} from "../../src/providers/drivers/claude/descriptor.js";
import {
  createClaudeHeadlessDriver,
  type ClaudeHeadlessInput
} from "../../src/providers/drivers/claude/headless.js";
import { normalizeClaudeAuthStatus } from "../../src/providers/drivers/claude/normalize.js";

const liveEnabled = process.env.AGENT_CLI_GATEWAY_LIVE_CLAUDE === "1";

describe.skipIf(!liveEnabled)("Claude live acceptance", () => {
  it("runs exact-model headless only with accepted evidence and ready authentication", async context => {
    const evidencePath = process.env.AGENT_CLI_GATEWAY_LIVE_CLAUDE_EVIDENCE;
    const discoveryPath = process.env.AGENT_CLI_GATEWAY_LIVE_CLAUDE_DISCOVERY_SNAPSHOT;
    const requestedModel = process.env.AGENT_CLI_GATEWAY_LIVE_CLAUDE_MODEL;
    expect(evidencePath, "an independently accepted Claude evidence file is required").toBeTruthy();
    expect(discoveryPath, "a fresh independently produced complete discovery snapshot is required").toBeTruthy();
    expect(requestedModel, "an exact live Claude model id is required").toBeTruthy();
    if (!evidencePath || !discoveryPath || !requestedModel) return;

    const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as ClaudeAcceptedBuildEvidence;
    const discovery = JSON.parse(await readFile(discoveryPath, "utf8")) as DiscoverySnapshot;
    createClaudeHeadlessDescriptor(evidence);
    const discoveryEpoch = Date.parse(discovery.observedAt);
    expect(Number.isFinite(discoveryEpoch)).toBe(true);
    expect(Math.abs(Date.now() - discoveryEpoch)).toBeLessThanOrEqual(10 * 60 * 1_000);
    const executable = process.env.AGENT_CLI_GATEWAY_LIVE_CLAUDE_BINARY ?? "claude";
    const cwd = process.env.AGENT_CLI_GATEWAY_LIVE_CLAUDE_CWD ?? process.cwd();

    let versionRun;
    let helpRun;
    let authRun;
    try {
      versionRun = await runProcess({
        executable, argv: ["--version"], cwd, timeoutMs: 5_000, maxOutputBytes: 64 * 1024,
        stdin: "ignore", expectedOutputFormat: "text"
      });
      helpRun = await runProcess({
        executable, argv: ["--help"], cwd, timeoutMs: 5_000, maxOutputBytes: 256 * 1024,
        stdin: "ignore", expectedOutputFormat: "text"
      });
      authRun = await runProcess({
        executable, argv: ["auth", "status", "--json"], cwd, timeoutMs: 10_000, maxOutputBytes: 64 * 1024,
        stdin: "ignore", expectedOutputFormat: "json"
      });
    } catch {
      context.skip("authentication = missing");
      return;
    }
    for (const probe of [versionRun, helpRun]) {
      expect(probe.exitCode).toBe(0);
      expect(probe.timedOut).toBe(false);
      expect(probe.stdoutTruncated).toBe(false);
      expect(probe.stderrTruncated).toBe(false);
    }
    const liveVersion = (versionRun.stdout || versionRun.stderr).split(/\r?\n/u).map(line => line.trim()).find(Boolean);
    expect(liveVersion).toBe(evidence.version);
    const identity = await fingerprintBinary(executable, evidence.version);
    expect(identity).toBeDefined();
    expect(identity?.sha256).toBe(evidence.binarySha256);
    const currentHelpHash = fingerprint({ stdout: helpRun.stdout, stderr: helpRun.stderr, exitCode: helpRun.exitCode });
    expect(discovery.providers.claude.binaryIdentity?.sha256).toBe(identity?.sha256);
    expect(discovery.providers.claude.binaryIdentity?.version).toBe(evidence.version);
    expect(discovery.providers.claude.fingerprints.help).toBe(currentHelpHash);
    expect(evidence.platformHash).toBe(fingerprint({ platform: process.platform, architecture: process.arch }));
    expect(evidence.adapterHash).toBe(fingerprint(evidence.adapterRevision));
    expect(discovery.providers.claude.fingerprints).toMatchObject({
      help: evidence.helpHash,
      protocol: evidence.protocolHash,
      schema: evidence.schemaHash,
      config: evidence.configHash,
      platform: evidence.platformHash,
      adapter: evidence.adapterHash
    });
    expect(authRun.timedOut).toBe(false);
    expect(authRun.stdoutTruncated).toBe(false);
    expect(authRun.stderrTruncated).toBe(false);
    if (authRun.exitCode !== 0 || normalizeClaudeAuthStatus(authRun.stdout).structured.authentication !== "ready") {
      context.skip("authentication = missing");
      return;
    }
    expect(discovery.providers.claude).toMatchObject({ binary: "present", authentication: "ready" });

    const input: ClaudeHeadlessInput = {
      operationId: "claude.request",
      prompt: "Reply with the single word OK.",
      modelPolicy: "exact",
      requestedModel,
      session: { action: "fresh", requireCapture: false }
    };
    const driver = createClaudeHeadlessDriver({
      evidence,
      executable,
      inputResolver: async () => input,
      executor: {
        async run(command, signal) {
          const completed = await runProcess(command, { signal });
          return {
            exitCode: completed.exitCode,
            signal: completed.signal,
            stdout: completed.stdout,
            timedOut: completed.timedOut,
            cancelled: signal.aborted,
            outputOverflow: completed.stdoutTruncated
          };
        }
      }
    });
    const spec: OperationSpec = {
      contractVersion: "1.0",
      stateSchemaVersion: 8,
      version: 2,
      gatewayPackageVersion: "0.1.0",
      workerPackageVersion: "0.1.0",
      adapterId: PROVIDER_ADAPTER_ID,
      adapterRevision: evidence.adapterRevision,
      operationId: "claude.request",
      provider: "claude",
      driverId: "claude.headless",
      driverRevision: "claude.headless-v1",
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
    const discovered = await driver.discover({
      snapshot: discovery,
      platform: process.platform,
      architecture: process.arch
    });
    expect(discovered).toMatchObject({ supported: true });
    const prepared = await driver.prepare(spec, {
      policy: normalizeExecutionPolicy({ providerLocalPersistencePolicy: "require_suppressed" }, { provider: "claude" }),
      routeDecisionId: spec.routeDecisionId,
      workspaceIdentity: spec.cwdIdentity
    });
    expect(prepared.command.argv).not.toContain("--fallback-model");
    const raw = await driver.execute(prepared, { emit() {} }, new AbortController().signal);
    const result = await driver.normalize(raw, spec.operationId);
    expect(result.actualModel).toBe(requestedModel);
    expect(result.nativeSessionId).toBeTruthy();
    expect(result.text).toBeTruthy();
  });
});
