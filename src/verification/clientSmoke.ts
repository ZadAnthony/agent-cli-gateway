import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import Ajv from "ajv";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { normalizeGatewayConfig } from "../config/schema.js";
import type { DiscoverySnapshot, ProviderDiscovery } from "../discovery/types.js";
import { PROVIDER_ADAPTER_REVISION } from "../jobs/runtimeRevisions.js";
import { driverEnforcementMatrix } from "../policy/enforcementMatrix.js";
import type { ProviderDriver } from "../providers/drivers/types.js";
import { createGatewayServer, type ExecutionBoundProviderSpec } from "../server.js";
import type { ProviderId, PreparedCommand } from "../types.js";
import {
  toolSchemaHash,
  verifyToolContractManifest,
  type ToolContractManifest
} from "../surface/toolContract.js";

export const CLIENT_SMOKE_SERVER_ENV = "AGENT_CLI_GATEWAY_CLIENT_SMOKE_SERVER";

export interface ClientConfigurationProfile {
  client: "claude_code" | "claude_desktop" | "codex";
  transport: "stdio";
  command: string;
  args: string[];
  installation: "cli_registration" | "manual_configuration";
}

export interface ClientConfigurationVerification {
  ok: boolean;
  issues: string[];
}

export interface GenericClientCompatibilityReport {
  ok: boolean;
  stableTools: string[];
  compatibilityTools: string[];
  listingFailures: string[];
  manifestFailures: string[];
  gatedToolsPresent: string[];
  absentToolsPresent: string[];
  callCoverageFailures: string[];
  schemaFailures: string[];
  resultSchemaFailures: string[];
  compactTextFailures: string[];
  canonicalFailures: string[];
  errorCodes: string[];
  cursorVerified: boolean;
  cursorPages: number[][];
}

export function clientConfigurationProfiles(): ClientConfigurationProfile[] {
  return [
    {
      client: "claude_code",
      transport: "stdio",
      command: "agent-cli-gateway",
      args: [],
      installation: "cli_registration"
    },
    {
      client: "claude_desktop",
      transport: "stdio",
      command: "agent-cli-gateway",
      args: [],
      installation: "manual_configuration"
    },
    {
      client: "codex",
      transport: "stdio",
      command: "agent-cli-gateway",
      args: [],
      installation: "cli_registration"
    }
  ];
}

export function verifyClientConfiguration(
  profile: ClientConfigurationProfile
): ClientConfigurationVerification {
  const issues: string[] = [];
  if (profile.transport !== "stdio") issues.push("transport_must_be_stdio");
  if (profile.command !== "agent-cli-gateway") issues.push("command_must_be_direct_gateway_binary");
  if (profile.args.length !== 0) issues.push("gateway_requires_zero_arguments_for_mcp");
  if (profile.command.includes("/") || profile.args.some(value => value.includes(process.cwd()))) {
    issues.push("configuration_must_not_capture_checkout_paths");
  }
  if (["sh", "bash", "zsh", "cmd", "powershell", "pwsh"].includes(profile.command)) {
    issues.push("shell_wrappers_can_corrupt_stdio");
  }
  return { ok: issues.length === 0, issues };
}

interface SchemaValidator {
  (value: unknown): boolean;
}

interface SchemaCompiler {
  compile(schema: object): SchemaValidator;
}

const AjvConstructor = Ajv as unknown as new (options: { strict: boolean; allErrors: boolean }) => SchemaCompiler;

function schemaCompiles(ajv: SchemaCompiler, schema: unknown): boolean {
  try {
    ajv.compile(schema as object);
    return true;
  } catch {
    return false;
  }
}

function compactTextMatches(result: Awaited<ReturnType<Client["callTool"]>>): boolean {
  const content = result.content as Array<{ type?: string; text?: string }>;
  return content.length === 1 && content[0]?.type === "text" &&
    content[0].text === JSON.stringify(result.structuredContent);
}

export async function runGenericClientCompatibility(
  client: Client,
  options: { cursorJobId: string; manifest: ToolContractManifest }
): Promise<GenericClientCompatibilityReport> {
  const listing = await client.listTools();
  const tools = [...listing.tools].sort((left, right) => left.name.localeCompare(right.name));
  const listedNames = tools.map(tool => tool.name);
  const listedSet = new Set(listedNames);
  const expectedNames = options.manifest.tools.map(tool => tool.name);
  const expectedByName = new Map(options.manifest.tools.map(tool => [tool.name, tool]));
  const stableTools = listedNames.filter(name => expectedByName.get(name)?.contractClass === "stable");
  const compatibilityTools = listedNames.filter(name => expectedByName.get(name)?.contractClass === "compatibility");
  const listingFailures = [
    ...expectedNames.filter(name => !listedSet.has(name)).map(name => `missing:${name}`),
    ...listedNames.filter(name => !expectedByName.has(name)).map(name => `unexpected:${name}`),
    ...(new Set(listedNames).size === listedNames.length ? [] : ["duplicate_tool_name"])
  ];
  const manifestFailures = verifyToolContractManifest(options.manifest);
  const absentToolsPresent = options.manifest.absentTools
    .map(tool => tool.name)
    .filter(name => listedSet.has(name));
  const gatedToolsPresent = options.manifest.absentTools
    .filter(tool => tool.maturity === "gated" && listedSet.has(tool.name))
    .map(tool => tool.name);
  const ajv = new AjvConstructor({ strict: false, allErrors: true });
  const schemaFailures: string[] = [];
  for (const tool of tools) {
    const expected = expectedByName.get(tool.name);
    if (!schemaCompiles(ajv, tool.inputSchema)) schemaFailures.push(`${tool.name}:input_compile`);
    if (tool.outputSchema !== undefined && !schemaCompiles(ajv, tool.outputSchema)) {
      schemaFailures.push(`${tool.name}:output_compile`);
    }
    if (!expected) continue;
    if (toolSchemaHash(tool.inputSchema) !== expected.inputSchemaHash) {
      schemaFailures.push(`${tool.name}:input_hash`);
    }
    if (toolSchemaHash(tool.outputSchema) !== expected.outputSchemaHash) {
      schemaFailures.push(`${tool.name}:output_hash`);
    }
    if (expected.contractClass === "stable" && expected.outputSchemaHash === null) {
      schemaFailures.push(`${tool.name}:stable_output_missing`);
    }
  }

  const compactTextFailures: string[] = [];
  const resultSchemaFailures: string[] = [];
  const canonicalFailures: string[] = [];
  const errorCodes: string[] = [];
  const callCoverageFailures: string[] = [];
  const toolsByName = new Map(tools.map(tool => [tool.name, tool]));
  const called = new Set<string>();

  const callAndVerify = async (
    name: string,
    args: Record<string, unknown>,
    expected: { ok: boolean; code?: string },
    label = name
  ): Promise<Awaited<ReturnType<Client["callTool"]>>> => {
    called.add(name);
    const result = await client.callTool({ name, arguments: args });
    const definition = toolsByName.get(name);
    const outputSchema = definition?.outputSchema;
    if (!outputSchema || !ajv.compile(outputSchema as object)(result.structuredContent)) {
      resultSchemaFailures.push(label);
    }
    if (!compactTextMatches(result)) compactTextFailures.push(label);
    const structured = result.structuredContent as { ok?: unknown; operation?: unknown; code?: unknown } | undefined;
    if (structured?.ok !== expected.ok || structured.operation !== name || Boolean(result.isError) === expected.ok) {
      canonicalFailures.push(label);
    }
    if (expected.code !== undefined) {
      if (typeof structured?.code === "string") errorCodes.push(structured.code);
      if (structured?.code !== expected.code) canonicalFailures.push(`${label}:${expected.code}`);
    }
    return result;
  };

  const stableFixtures: Readonly<Record<string, {
    args: Record<string, unknown>;
    expected: { ok: boolean; code?: string };
  }>> = {
    gateway_status: { args: {}, expected: { ok: true } },
    provider_catalog: { args: {}, expected: { ok: true } },
    model_catalog: { args: {}, expected: { ok: true } },
    capability_catalog: { args: {}, expected: { ok: true } },
    route_plan: { args: {}, expected: { ok: false, code: "unsupported_field" } },
    discovery_refresh: { args: {}, expected: { ok: true } },
    agent_run: { args: {}, expected: { ok: false, code: "unsupported_field" } },
    agent_continue: { args: {}, expected: { ok: false, code: "unsupported_field" } },
    agent_fork: { args: {}, expected: { ok: false, code: "unsupported_field" } },
    job_list: { args: {}, expected: { ok: true } },
    job_status: {
      args: { jobId: "missing-client-compat-job" },
      expected: { ok: false, code: "unsupported_field" }
    },
    job_result: {
      args: { jobId: "missing-client-compat-job" },
      expected: { ok: false, code: "unsupported_field" }
    },
    job_cancel: {
      args: { jobId: "missing-client-compat-job" },
      expected: { ok: false, code: "unsupported_field" }
    },
    provider_native_invoke: {
      args: { operationId: "forbidden.arbitrary_method", inputSchemaVersion: "1", input: {} },
      expected: { ok: false, code: "capability_unavailable" }
    }
  };
  for (const name of options.manifest.stableTools.filter(name => name !== "job_events")) {
    const fixture = stableFixtures[name];
    if (!fixture) {
      callCoverageFailures.push(`stable_fixture_missing:${name}`);
      continue;
    }
    await callAndVerify(name, fixture.args, fixture.expected);
  }

  for (const entry of options.manifest.tools.filter(tool =>
    tool.contractClass === "compatibility" && tool.canonicalResult
  )) {
    if (entry.operationId) {
      await callAndVerify(entry.name, {
        prompt: `deterministic compatibility validation: ${entry.name}`,
        idempotencyKey: `client-compat-${entry.name}`
      }, {
        ok: false,
        code: "capability_unavailable"
      });
    } else if (entry.name === "job_start") {
      await callAndVerify(entry.name, {}, { ok: false, code: "unsupported_field" });
    } else {
      callCoverageFailures.push(`compatibility_fixture_missing:${entry.name}`);
    }
  }

  const unavailableOperations = new Map(
    [...options.manifest.absentTools, ...options.manifest.nonExposedOperations]
      .map(entry => [entry.operationId, entry] as const)
  );
  // Advanced tools may be hidden from default ListTools; only exercise when listed.
  if (listedSet.has("provider_native_invoke")) {
    for (const entry of unavailableOperations.values()) {
      const operationId = entry.operationId;
      const expectedCode = entry.maturity === "gated" ? "capability_gated" : "capability_unavailable";
      await callAndVerify("provider_native_invoke", {
        operationId,
        inputSchemaVersion: "1",
        input: {}
      }, { ok: false, code: expectedCode }, `provider_native_invoke:${operationId}`);
    }
  }

  let cursorPages: number[][] = [];
  let cursorVerified = true;
  if (listedSet.has("job_events")) {
    const first = await callAndVerify("job_events", {
      jobId: options.cursorJobId,
      limit: 2
    }, { ok: true });
    const firstValue = (first.structuredContent as {
      value?: { events?: Array<{ sequence?: number }>; nextCursor?: number | null };
    } | undefined)?.value;
    const firstSequences = firstValue?.events?.map(event => event.sequence).filter((value): value is number => typeof value === "number") ?? [];
    const cursor = firstValue?.nextCursor;
    let secondSequences: number[] = [];
    let finalCursor: number | null | undefined;
    if (typeof cursor === "number") {
      const second = await callAndVerify("job_events", {
        jobId: options.cursorJobId,
        afterSequence: cursor,
        limit: 2
      }, { ok: true });
      const secondValue = (second.structuredContent as {
        value?: { events?: Array<{ sequence?: number }>; nextCursor?: number | null };
      } | undefined)?.value;
      secondSequences = secondValue?.events?.map(event => event.sequence)
        .filter((value): value is number => typeof value === "number") ?? [];
      finalCursor = secondValue?.nextCursor;
    }
    cursorPages = [firstSequences, secondSequences];
    cursorVerified = firstSequences.length === 2 && secondSequences.length === 1 &&
      firstSequences.every((sequence, index) => index === 0 || sequence > firstSequences[index - 1]!) &&
      secondSequences[0]! > firstSequences.at(-1)! && new Set(cursorPages.flat()).size === 3 &&
      finalCursor === null;
  }
  const requiredCalls = options.manifest.tools
    .filter(tool => tool.contractClass === "stable" || tool.canonicalResult)
    .map(tool => tool.name);
  for (const name of requiredCalls) {
    if (!called.has(name)) callCoverageFailures.push(`not_called:${name}`);
  }
  const report = {
    stableTools,
    compatibilityTools,
    listingFailures,
    manifestFailures,
    gatedToolsPresent,
    absentToolsPresent,
    callCoverageFailures,
    schemaFailures,
    resultSchemaFailures,
    compactTextFailures,
    canonicalFailures,
    errorCodes,
    cursorVerified,
    cursorPages
  };
  return {
    ok: listingFailures.length === 0 && manifestFailures.length === 0 &&
      gatedToolsPresent.length === 0 && absentToolsPresent.length === 0 &&
      callCoverageFailures.length === 0 && schemaFailures.length === 0 &&
      resultSchemaFailures.length === 0 && compactTextFailures.length === 0 &&
      canonicalFailures.length === 0 && cursorVerified,
    ...report
  };
}

export async function waitForTerminalJob(
  client: Client,
  jobId: string,
  timeoutMs = 15_000
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await client.callTool({ name: "job_status", arguments: { jobId } });
    const structured = result.structuredContent as {
      ok?: boolean;
      value?: { job?: { state?: string } };
      job?: { state?: string };
    } | undefined;
    const state = structured?.value?.job?.state ?? structured?.job?.state;
    if (state && ["succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"].includes(state)) {
      return state;
    }
    await delay(25);
  }
  throw new Error(`client_smoke_job_timeout:${jobId}`);
}

function missingProvider(provider: ProviderId): ProviderDiscovery {
  return {
    provider,
    binary: "missing",
    authentication: "unknown",
    catalog: "unknown",
    requestedModel: "unknown",
    policy: "eligible",
    requestEligibility: "unknown",
    fingerprints: {},
    models: [],
    evidence: [],
    warnings: []
  };
}

function exactProvider(provider: "claude" | "codex" | "agy", binarySha256: string): ProviderDiscovery {
  return {
    provider,
    binary: "present",
    authentication: "ready",
    catalog: "ready",
    requestedModel: "unknown",
    policy: "eligible",
    requestEligibility: "eligible",
    binaryIdentity: {
      realpath: process.execPath,
      version: `node ${process.versions.node}`,
      size: 1,
      mtimeMs: 0,
      sha256: binarySha256
    },
    fingerprints: {},
    models: [],
    evidence: [],
    warnings: []
  };
}

async function appendLedger(ledgerPath: string, value: Record<string, unknown>): Promise<void> {
  await appendFile(ledgerPath, `${JSON.stringify(value)}\n`, "utf8");
}

function preparedPrompt(command: PreparedCommand): string {
  const prompt = command.argv[1];
  if (!prompt) throw new Error("client_smoke_prompt_missing");
  return prompt;
}

function smokeDriver(
  provider: "claude" | "codex" | "agy",
  binarySha256: string,
  ledgerPath: string
): ProviderDriver {
  const isAgy = provider === "agy";
  const isCodex = provider === "codex";
  const driverId = isAgy ? "agy.headless" : isCodex ? "codex.exec_review" : "claude.headless";
  const revision = `${driverId}-v1`;
  const descriptorHash = `${driverId}-task18-smoke-descriptor`;
  const operationIds = isAgy
    ? ["agy.resume_session"]
    : isCodex ? ["codex.request", "codex.fork_session"] : ["claude.request"];
  const access = structuredClone(driverEnforcementMatrix[driverId].descriptor);
  if (isCodex) {
    access.supports = {
      ...access.supports,
      workspaceScope: ["workspace", "workspace_plus"],
      sandboxStrength: ["none", "provider_policy", "os_enforced"],
      writableRoots: "os_sandbox"
    };
  }
  return {
    descriptor: {
      provider,
      driverId,
      revision,
      driverMaturity: "stable",
      operations: operationIds.map(operationId => ({ operationId, maturity: "stable", disposition: "exposed" })),
      supportedBuilds: [{
        platform: process.platform,
        architecture: process.arch,
        binarySha256,
        adapterRevision: PROVIDER_ADAPTER_REVISION
      }],
      model: { nativeFallbackControl: isAgy ? "unknown" : "suppressed", actualModelVerification: false },
      persistenceSuppression: isAgy ? "unavailable" : "unknown",
      access,
      sessions: {
        callerSuppliedId: true,
        gatewayCreated: !isAgy,
        nativeIdCapture: false,
        fork: isCodex
      },
      ephemeralCrashContainment: "unverified",
      evidence: { descriptorHash, observedAt: "2026-07-14T00:00:00.000Z" }
    },
    discover: async context => ({
      provider,
      driverId,
      revision,
      supported: context.snapshot.providers[provider].binaryIdentity?.sha256 === binarySha256,
      evidenceHashes: [descriptorHash, binarySha256]
    }),
    prepare: async spec => {
      const bound = spec as ExecutionBoundProviderSpec;
      const prompt = bound.executionBinding.arguments.prompt;
      if (typeof prompt !== "string") throw new Error("client_smoke_prompt_missing");
      return {
        kind: "process",
        command: {
          executable: process.execPath,
          argv: [spec.operationId, prompt],
          cwd: spec.executionCwd,
          env: {},
          timeoutMs: 5_000,
          maxOutputBytes: 4_096,
          stdin: "ignore",
          expectedOutputFormat: "text"
        }
      };
    },
    execute: async invocation => {
      const key = preparedPrompt(invocation.command);
      await appendLedger(ledgerPath, { phase: "start", key, provider, pid: process.pid, at: Date.now() });
      await delay(120);
      await appendLedger(ledgerPath, { phase: "end", key, provider, pid: process.pid, at: Date.now() });
      return { value: { text: `smoke:${key}` }, events: [] };
    },
    normalize: async (raw, normalizedOperationId) => ({
      provider,
      driverId,
      operationId: normalizedOperationId,
      text: (raw.value as { text: string }).text,
      warnings: []
    })
  };
}

async function runClientSmokeServer(): Promise<void> {
  const stateBaseDir = process.env.AGENT_CLI_GATEWAY_SMOKE_STATE_DIR;
  const artifactBaseDir = process.env.AGENT_CLI_GATEWAY_SMOKE_ARTIFACT_DIR;
  const ledgerPath = process.env.AGENT_CLI_GATEWAY_SMOKE_LEDGER;
  const cwd = process.env.AGENT_CLI_GATEWAY_SMOKE_CWD;
  if (!stateBaseDir || !artifactBaseDir || !ledgerPath || !cwd) {
    throw new Error("client_smoke_environment_incomplete");
  }
  const binarySha256 = createHash("sha256").update(await readFile(process.execPath)).digest("hex");
  const snapshot: DiscoverySnapshot = {
    revision: "task18-client-smoke-discovery",
    observedAt: "2026-07-14T00:00:00.000Z",
    providers: {
      claude: exactProvider("claude", binarySha256),
      codex: exactProvider("codex", binarySha256),
      grok: missingProvider("grok"),
      agy: exactProvider("agy", binarySha256)
    }
  };
  const runtime = createGatewayServer({
    config: normalizeGatewayConfig({
      version: 1,
      stateBaseDir,
      artifactBaseDir,
      providers: {
        claude: { binary: process.execPath },
        codex: { binary: process.execPath },
        grok: { binary: process.execPath },
        agy: { binary: process.execPath }
      }
    }),
    discovery: {
      startup: async () => snapshot,
      current: () => snapshot
    } as never,
    executionDrivers: [
      smokeDriver("claude", binarySha256, ledgerPath),
      smokeDriver("codex", binarySha256, ledgerPath),
      smokeDriver("agy", binarySha256, ledgerPath)
    ]
  });
  await runtime.startup();
  if (!runtime.sessionService?.get("task18-smoke-agy-session")) {
    runtime.sessionService?.create({
      gatewaySessionId: "task18-smoke-agy-session",
      provider: "agy",
      nativeConversationId: "task18-shared-native-conversation",
      nativeIdentityVerified: true,
      driverId: "agy.headless",
      workspaceIdentity: "task18-smoke-workspace",
      modelPolicy: "provider_default",
      requestedModel: null,
      actualModel: null,
      effort: null,
      executionAccessProfile: {
        workspaceScope: "workspace",
        memory: "native",
        sandboxStrength: "none",
        sideEffect: "external_write"
      },
      policyRevision: "task18-smoke-policy",
      providerFingerprint: "agy.headless-task18-smoke-descriptor",
      contextManifestId: "task18-smoke-context",
      sensitivity: "internal",
      origin: "known_native"
    });
  }
  if (!runtime.sessionService?.get("task18-smoke-codex-session")) {
    runtime.sessionService?.create({
      gatewaySessionId: "task18-smoke-codex-session",
      provider: "codex",
      nativeConversationId: "task18-shared-native-conversation",
      nativeIdentityVerified: true,
      driverId: "codex.exec_review",
      workspaceIdentity: "task18-smoke-workspace",
      modelPolicy: "provider_default",
      requestedModel: null,
      actualModel: null,
      effort: null,
      executionAccessProfile: {
        workspaceScope: "workspace",
        memory: "session_only",
        sandboxStrength: "provider_policy",
        sideEffect: "workspace_write"
      },
      policyRevision: "task18-smoke-policy",
      providerFingerprint: "codex.exec_review-task18-smoke-descriptor",
      contextManifestId: "task18-smoke-context",
      sensitivity: "internal",
      origin: "known_native"
    });
  }
  await runtime.server.connect(new StdioServerTransport());
}

if (process.env[CLIENT_SMOKE_SERVER_ENV] === "1") {
  runClientSmokeServer().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
