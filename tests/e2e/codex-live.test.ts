import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { DiscoverySnapshot } from "../../src/discovery/types.js";
import { fingerprint, fingerprintBinary } from "../../src/discovery/fingerprint.js";
import { PROVIDER_ADAPTER_ID } from "../../src/jobs/runtimeRevisions.js";
import type { OperationSpec } from "../../src/jobs/types.js";
import { normalizeExecutionPolicy } from "../../src/policy/normalize.js";
import { runProcess } from "../../src/process/runner.js";
import {
  CODEX_APP_SERVER_METHODS,
  createCodexAppServerControlExecutor,
  createCodexAppServerTurnExecutor,
  createCodexJsonRpcClientFactory
} from "../../src/providers/drivers/codex/appServer.js";
import {
  createCodexAppServerDescriptor,
  createCodexExecReviewDescriptor,
  CODEX_SEATBELT_BASELINE,
  STRICT_CODEX_APP_SERVER_01425,
  computeCodexAppServerSchemaHash,
  type CodexAppServerAcceptedEvidence,
  type CodexExecReviewAcceptedEvidence
} from "../../src/providers/drivers/codex/descriptor.js";
import {
  createCodexExecReviewDriver,
  type CodexDriverInput
} from "../../src/providers/drivers/codex/exec.js";
import {
  normalizeCodexAppServerResult,
  verifyCodexThreadBinding
} from "../../src/providers/drivers/codex/normalize.js";

const liveEnabled = process.env.AGENT_CLI_GATEWAY_LIVE_CODEX === "1";

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function missing(path: string): Promise<boolean> {
  try { await access(path); return false; }
  catch { return true; }
}

describe.skipIf(!liveEnabled)("Codex 0.142.5 live acceptance", () => {
  it("accepts account/model, exact exec, review, and bound session operations only with exact evidence", async context => {
    const execEvidencePath = process.env.AGENT_CLI_GATEWAY_LIVE_CODEX_EXEC_EVIDENCE;
    const appEvidencePath = process.env.AGENT_CLI_GATEWAY_LIVE_CODEX_APP_SERVER_EVIDENCE;
    const discoveryPath = process.env.AGENT_CLI_GATEWAY_LIVE_CODEX_DISCOVERY_SNAPSHOT;
    const requestedModel = process.env.AGENT_CLI_GATEWAY_LIVE_CODEX_MODEL;
    expect(execEvidencePath, "accepted Codex exec/review evidence is required").toBeTruthy();
    expect(appEvidencePath, "accepted Codex app-server evidence is required").toBeTruthy();
    expect(discoveryPath, "a fresh complete Codex discovery snapshot is required").toBeTruthy();
    expect(requestedModel, "an exact live Codex model id is required").toBeTruthy();
    if (!execEvidencePath || !appEvidencePath || !discoveryPath || !requestedModel) return;

    const execEvidence = JSON.parse(await readFile(execEvidencePath, "utf8")) as CodexExecReviewAcceptedEvidence;
    const appEvidence = JSON.parse(await readFile(appEvidencePath, "utf8")) as CodexAppServerAcceptedEvidence;
    const discovery = JSON.parse(await readFile(discoveryPath, "utf8")) as DiscoverySnapshot;
    const execDescriptor = createCodexExecReviewDescriptor(execEvidence);
    const appDescriptor = createCodexAppServerDescriptor(appEvidence);
    expect(CODEX_APP_SERVER_METHODS).toEqual([
      "account/read", "model/list", "thread/start", "thread/resume",
      "thread/fork", "turn/start", "turn/interrupt"
    ]);
    expect(appEvidence.schemaHash).toBe(computeCodexAppServerSchemaHash(
      appEvidence.generatedSchemaHash,
      appEvidence.generatedV2SchemaHash
    ));
    expect(appDescriptor.supportedBuilds[0]?.schemaHash).toBe(appEvidence.schemaHash);
    expect(execEvidence.seatbelt).toEqual(CODEX_SEATBELT_BASELINE);
    expect(execDescriptor.access.supports).toMatchObject({
      sandboxStrength: ["none", "provider_policy", "os_enforced"],
      writableRoots: "os_sandbox",
      networkDenial: ["gatewayDiscoveryEgress"],
      networkEnforcement: { gatewayDiscoveryEgress: "gateway_enforced" }
    });
    const discoveryEpoch = Date.parse(discovery.observedAt);
    expect(Number.isFinite(discoveryEpoch)).toBe(true);
    expect(Math.abs(Date.now() - discoveryEpoch)).toBeLessThanOrEqual(10 * 60 * 1_000);

    const executable = process.env.AGENT_CLI_GATEWAY_LIVE_CODEX_BINARY ?? "codex";
    const cwd = process.env.AGENT_CLI_GATEWAY_LIVE_CODEX_CWD ?? process.cwd();
    const strictGatedInputs = [
      {
        operationId: "codex.structured_request",
        prompt: "must gate before provider spawn",
        modelPolicy: "exact" as const,
        requestedModel,
        structuredSchema: { type: "object", additionalProperties: false, properties: {} },
        sandbox: { mode: "read_only" as const, networkAccess: false },
        session: { action: "fresh" as const },
        ephemeral: false
      },
      {
        operationId: "codex.image_input",
        prompt: "must gate before provider spawn",
        modelPolicy: "exact" as const,
        requestedModel,
        images: [{ type: "localImage" as const, path: `${cwd}/strict-gated-image.png` }],
        sandbox: { mode: "read_only" as const, networkAccess: false },
        session: { action: "fresh" as const },
        ephemeral: false
      },
      {
        operationId: "codex.web_search",
        prompt: "must gate before provider spawn",
        modelPolicy: "exact" as const,
        requestedModel,
        webSearch: true,
        sandbox: { mode: "read_only" as const, networkAccess: false },
        session: { action: "fresh" as const },
        ephemeral: false
      }
    ];
    for (const input of strictGatedInputs) {
      let clientFactoryCalled = false;
      const strictGate = createCodexAppServerTurnExecutor({
        evidence: appEvidence,
        clientFactory: () => {
          clientFactoryCalled = true;
          throw new Error("strict capability gate must run before client creation");
        },
        profile: STRICT_CODEX_APP_SERVER_01425
      });
      await expect(strictGate.execute(input, {
        executable, cwd, requestTimeoutMs: 30_000, maxOutputBytes: 1_000_000,
        signal: new AbortController().signal
      })).rejects.toMatchObject({ code: "capability_gated" });
      expect(clientFactoryCalled).toBe(false);
    }
    const versionRun = await runProcess({
      executable, argv: ["--version"], cwd, timeoutMs: 5_000, maxOutputBytes: 64 * 1024,
      stdin: "ignore", expectedOutputFormat: "text"
    });
    const helpRun = await runProcess({
      executable, argv: ["--help"], cwd, timeoutMs: 5_000, maxOutputBytes: 512 * 1024,
      stdin: "ignore", expectedOutputFormat: "text"
    });
    expect(versionRun.exitCode).toBe(0);
    expect(helpRun.exitCode).toBe(0);
    const liveVersion = (versionRun.stdout || versionRun.stderr).split(/\r?\n/u).map(line => line.trim()).find(Boolean);
    expect(liveVersion).toBe(execEvidence.version);
    const identity = await fingerprintBinary(executable, execEvidence.version);
    expect(identity?.sha256).toBe(execEvidence.binarySha256);
    expect(discovery.providers.codex.binaryIdentity).toMatchObject({
      version: execEvidence.version,
      sha256: execEvidence.binarySha256
    });
    expect(discovery.providers.codex.fingerprints).toMatchObject({
      help: execEvidence.helpHash,
      protocol: execEvidence.protocolHash,
      schema: execEvidence.schemaHash,
      config: execEvidence.configHash,
      platform: execEvidence.platformHash,
      adapter: execEvidence.adapterHash
    });
    expect(fingerprint({ stdout: helpRun.stdout, stderr: helpRun.stderr, exitCode: helpRun.exitCode }))
      .toBe(execEvidence.helpHash);

    const generatedSchemaRoot = await mkdtemp(join(tmpdir(), "agent-cli-gateway-codex-schema-"));
    try {
      const generated = await runProcess({
        executable,
        argv: ["app-server", "generate-json-schema", "--out", generatedSchemaRoot, "--experimental"],
        cwd,
        timeoutMs: 30_000,
        maxOutputBytes: 512 * 1024,
        stdin: "ignore",
        expectedOutputFormat: "text"
      });
      expect(generated.exitCode).toBe(0);
      expect(await sha256File(join(generatedSchemaRoot, "codex_app_server_protocol.schemas.json")))
        .toBe(appEvidence.generatedSchemaHash);
      expect(await sha256File(join(generatedSchemaRoot, "codex_app_server_protocol.v2.schemas.json")))
        .toBe(appEvidence.generatedV2SchemaHash);
    } finally {
      await rm(generatedSchemaRoot, { recursive: true, force: true });
    }

    const seatbeltRoot = await mkdtemp(join(cwd, ".agent-cli-gateway-codex-seatbelt-"));
    const seatbeltWorkspace = join(seatbeltRoot, "workspace");
    const seatbeltHome = join(seatbeltRoot, "codex-home");
    const deniedWritePath = join(seatbeltRoot, "outside-workspace-denied");
    const readOnlyMarker = join(seatbeltWorkspace, "read-only-denied");
    const workspaceMarker = join(seatbeltWorkspace, "workspace-write-allowed");
    await mkdir(seatbeltWorkspace);
    await mkdir(seatbeltHome);
    expect(await missing(deniedWritePath)).toBe(true);
    const sandboxRun = async (mode: "read-only" | "workspace-write", command: readonly string[]) => await runProcess({
      executable,
      argv: ["-c", `sandbox_mode=${JSON.stringify(mode)}`, "sandbox", ...command],
      cwd: seatbeltWorkspace,
      env: { CODEX_HOME: seatbeltHome },
      timeoutMs: 10_000,
      maxOutputBytes: 256 * 1024,
      stdin: "ignore",
      expectedOutputFormat: "text"
    });
    try {
      const environmentProbe = await sandboxRun("read-only", ["/usr/bin/env"]);
      expect(environmentProbe.exitCode).toBe(0);
      expect(environmentProbe.stdout).toMatch(/^CODEX_SANDBOX=seatbelt$/mu);
      const readOnlyProbe = await sandboxRun("read-only", ["/usr/bin/touch", readOnlyMarker]);
      expect(readOnlyProbe.exitCode).not.toBe(0);
      expect(await missing(readOnlyMarker)).toBe(true);
      const workspaceProbe = await sandboxRun("workspace-write", ["/usr/bin/touch", workspaceMarker]);
      expect(workspaceProbe.exitCode).toBe(0);
      expect(await missing(workspaceMarker)).toBe(false);
      const outsideProbe = await sandboxRun("workspace-write", ["/usr/bin/touch", deniedWritePath]);
      expect(outsideProbe.exitCode).not.toBe(0);
      expect(await missing(deniedWritePath)).toBe(true);
    } finally {
      await rm(seatbeltRoot, { recursive: true, force: true });
    }

    const clientFactory = createCodexJsonRpcClientFactory();
    const control = createCodexAppServerControlExecutor({ evidence: appEvidence, clientFactory });
    const turnExecutor = createCodexAppServerTurnExecutor({
      evidence: appEvidence,
      clientFactory,
      profile: STRICT_CODEX_APP_SERVER_01425
    });
    const controlContext = { executable, cwd, timeoutMs: 30_000, signal: new AbortController().signal };
    const account = normalizeCodexAppServerResult(
      "account/read",
      await control.call("account/read", {}, controlContext)
    );
    if (account.authentication !== "ready") {
      context.skip("authentication = missing");
      return;
    }
    const catalog = normalizeCodexAppServerResult(
      "model/list",
      await control.call("model/list", {}, controlContext)
    ) as { models: Array<{ id: string }> };
    expect(catalog.models.map(model => model.id)).toContain(requestedModel);

    const rawSignal = new AbortController().signal;
    const rawClient = clientFactory({ executable, cwd, requestTimeoutMs: 30_000, signal: rawSignal });
    const unsubscribeRaw = rawClient.onNotification(() => {});
    try {
      await rawClient.initialize({
        clientInfo: { name: "agent-cli-gateway-live-acceptance", version: "1.0" },
        capabilities: { experimentalApi: true }
      });
      await Promise.resolve(rawClient.notify("initialized"));
      const startedValue = await rawClient.request("thread/start", {
        cwd,
        approvalPolicy: "never",
        sandbox: "readOnly",
        ephemeral: true
      }, { signal: rawSignal, timeoutMs: 30_000 });
      verifyCodexThreadBinding("thread/start", startedValue, { cwd, ephemeral: true });
      const started = normalizeCodexAppServerResult("thread/start", startedValue);
      const rawThreadId = started.nativeSessionId;
      expect(rawThreadId).toBeTypeOf("string");
      if (typeof rawThreadId !== "string") throw new Error("live thread/start did not return a thread id");
      const turn = normalizeCodexAppServerResult("turn/start", await rawClient.request("turn/start", {
        threadId: rawThreadId,
        input: [{ type: "text", text: "Reply with OK." }],
        cwd,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" }
      }, { signal: rawSignal, timeoutMs: 30_000 }));
      expect(turn.turnId).toBeTypeOf("string");
      if (typeof turn.turnId !== "string") throw new Error("live turn/start did not return a turn id");
      expect(normalizeCodexAppServerResult("turn/interrupt", await rawClient.request("turn/interrupt", {
        threadId: rawThreadId,
        turnId: turn.turnId
      }, { signal: rawSignal, timeoutMs: 30_000 }))).toEqual({ interrupted: true });
    } finally {
      unsubscribeRaw();
      await rawClient.close();
      expect(await Promise.resolve(rawClient.terminationConfirmed())).toBe(true);
    }

    let continuedThreadId: string | undefined;
    const inputResolver = async (spec: OperationSpec): Promise<CodexDriverInput> => {
      if (spec.operationId === "codex.review") {
        return { operationId: "codex.review", target: { kind: "uncommitted" } };
      }
      if (spec.operationId === "codex.resume_session") {
        if (!continuedThreadId) throw new Error("missing captured thread");
        return {
          operationId: spec.operationId, prompt: "Reply with OK.", modelPolicy: "exact", requestedModel,
          session: { action: "resume", verifiedNativeThreadId: continuedThreadId }, sandboxMode: "read-only"
        };
      }
      if (spec.operationId === "codex.fork_session") {
        if (!continuedThreadId) throw new Error("missing captured thread");
        return {
          operationId: spec.operationId, method: "thread/fork",
          params: { threadId: continuedThreadId },
          modelPolicy: "exact", requestedModel
        };
      }
      return {
        operationId: spec.operationId, prompt: "Reply with the single word OK.", modelPolicy: "exact", requestedModel,
        session: { action: "fresh", requireCapture: spec.operationId === "codex.capture_session" }, sandboxMode: "read-only"
      };
    };
    const driver = createCodexExecReviewDriver({
      evidence: execEvidence,
      executable,
      inputResolver,
      controlExecutor: control,
      appServerTurnExecutor: turnExecutor,
      modelCatalogResolver: async () => catalog.models.map(model => model.id),
      sessionBindingResolver: async spec => {
        if (!continuedThreadId) throw new Error("missing captured thread");
        return {
          action: spec.operationId === "codex.fork_session" ? "fork" : "resume",
          verifiedNativeThreadId: continuedThreadId
        };
      },
      accessBindingResolver: async () => ({
        readableExtraRoots: [],
        imagePaths: [],
        outputSchemaPaths: []
      }),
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

    const spec = (operationId: string): OperationSpec => ({
      contractVersion: "1.0", stateSchemaVersion: 8, version: 2,
      gatewayPackageVersion: "0.1.0", workerPackageVersion: "0.1.0",
      adapterId: PROVIDER_ADAPTER_ID, adapterRevision: execEvidence.adapterRevision,
      operationId, provider: "codex", driverId: "codex.exec_review", driverRevision: "codex.exec_review-v1",
      catalogRevision: "live-accepted-catalog", routerRevision: "live-accepted-router",
      routeDecisionId: `live-${operationId}`, contextManifestId: "live-context-manifest",
      policyRevision: "live-policy", executionConfigRevision: "live-execution-config",
      executionCwd: cwd, cwdIdentity: "live-workspace", payloadId: "live-payload",
      argumentDigest: `live-${operationId}-digest`
    });
    const run = async (operationId: string, continuation = false) => {
      const operationSpec = spec(operationId);
      const prepared = await driver.prepare(operationSpec, {
        policy: normalizeExecutionPolicy({
          memory: continuation || operationId === "codex.capture_session" ? "session_only" : "disabled",
          continuationIntent: continuation,
          providerLocalPersistencePolicy: operationId === "codex.request" ? "require_suppressed" : "native"
        }, { provider: "codex" }),
        routeDecisionId: operationSpec.routeDecisionId,
        workspaceIdentity: operationSpec.cwdIdentity
      });
      const raw = await driver.execute(prepared, { emit() {} }, new AbortController().signal);
      return await driver.normalize(raw, operationId);
    };

    const captured = await run("codex.capture_session");
    expect(captured.actualModel).toBe(requestedModel);
    expect(captured.nativeSessionId).toBeTruthy();
    continuedThreadId = captured.nativeSessionId;
    expect((await run("codex.resume_session", true)).actualModel).toBe(requestedModel);
    expect((await run("codex.fork_session", true)).nativeSessionId).toBeTruthy();
    expect((await run("codex.review")).text).toBeTruthy();
  }, 600_000);
});
