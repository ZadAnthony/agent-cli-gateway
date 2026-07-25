import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { CONTRACT_VERSION } from "../../src/contracts/index.js";
import {
  GATEWAY_PACKAGE_VERSION,
  OPERATION_SPEC_VERSION,
  PROVIDER_ADAPTER_ID,
  PROVIDER_ADAPTER_REVISION,
  WORKER_PACKAGE_VERSION
} from "../../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { runOwnedProcess } from "../../src/process/runner.js";
import type { AgyHeadlessAcceptedEvidence } from "../../src/providers/drivers/agy/descriptor.js";
import { createAgyHeadlessDriver } from "../../src/providers/drivers/agy/headless.js";
import { CURRENT_SCHEMA_VERSION } from "../../src/state/schema.js";

const live = process.env.AGENT_CLI_GATEWAY_LIVE_AGY === "1";
const authorized = live && process.env.AGENT_CLI_GATEWAY_LIVE_AGY_AUTHORIZED === "1";
const describeLive = authorized ? describe : describe.skip;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for separately authorized Antigravity live verification`);
  return value;
}

describeLive("Antigravity exact live acceptance", () => {
  it("runs acknowledged text and optional caller-id resume only with supplied exact evidence", async () => {
    const evidence = JSON.parse(await readFile(required("AGENT_CLI_GATEWAY_LIVE_AGY_EVIDENCE"), "utf8")) as AgyHeadlessAcceptedEvidence;
    const modelCatalogText = await readFile(required("AGENT_CLI_GATEWAY_LIVE_AGY_MODELS"), "utf8");
    const conversationId = process.env.AGENT_CLI_GATEWAY_LIVE_AGY_CONVERSATION_ID?.trim();
    const operationId = conversationId ? "agy.resume_session" : "agy.request";
    let driverFingerprint = "";
    const session = conversationId
      ? {
        action: "resume" as const,
        origin: "known_native" as const,
        verifiedNativeConversationId: conversationId,
        get providerFingerprint() { return driverFingerprint; }
      }
      : { action: "fresh" as const };
    const driver = createAgyHeadlessDriver({
      evidence,
      modelCatalogText,
      inputResolver: async () => ({
        operationId,
        prompt: required("AGENT_CLI_GATEWAY_LIVE_AGY_PROMPT"),
        session
      }),
      sessionBindingResolver: async () => session,
      modelSelectionResolver: async () => ({}),
      workspaceBindingResolver: async spec => ({ executionCwd: spec.executionCwd, addDirs: [] }),
      executor: {
        async run(command, signal) {
          const result = await runOwnedProcess(command, { signal });
          return {
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            timedOut: result.timedOut,
            outputOverflow: result.stdoutTruncated || result.stderrTruncated,
            terminationConfirmed: result.termination.closeConfirmed
          };
        }
      }
    });
    driverFingerprint = driver.descriptor.evidence.descriptorHash;
    const spec: OperationSpec = {
      contractVersion: CONTRACT_VERSION,
      stateSchemaVersion: CURRENT_SCHEMA_VERSION,
      version: OPERATION_SPEC_VERSION,
      gatewayPackageVersion: GATEWAY_PACKAGE_VERSION,
      workerPackageVersion: WORKER_PACKAGE_VERSION,
      adapterId: PROVIDER_ADAPTER_ID,
      adapterRevision: PROVIDER_ADAPTER_REVISION,
      operationId,
      provider: "agy",
      driverId: "agy.headless",
      driverRevision: driver.descriptor.revision,
      catalogRevision: "live-catalog",
      routerRevision: "live-router",
      routeDecisionId: "live-route",
      contextManifestId: "live-context",
      policyRevision: "live-policy",
      executionConfigRevision: "live-config",
      executionCwd: required("AGENT_CLI_GATEWAY_LIVE_AGY_CWD"),
      cwdIdentity: "live-cwd",
      payloadId: "live-payload",
      argumentDigest: "live-argument"
    };
    const invocation = await driver.prepare(spec, {
      policy: normalizeExecutionPolicy({
        riskAcknowledgement: "host_privileged_native_memory",
        continuationIntent: Boolean(conversationId)
      }, { provider: "agy" })
    });
    const raw = await driver.execute(invocation, { emit: () => undefined }, new AbortController().signal);
    const result = await driver.normalize(raw, operationId);
    expect(result.text).toBeTruthy();
    expect(result.actualModel).toBeUndefined();
    expect(result.nativeSessionId).toBeUndefined();
  }, 600_000);
});
