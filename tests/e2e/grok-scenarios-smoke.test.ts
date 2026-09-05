import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

const runSmoke = process.env.AGENT_CLI_GATEWAY_GROK_SCENARIOS_SMOKE === "1";
const requestTimeoutMs = 600_000;
const terminalStates = new Set(["succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"]);
const schemaSentinel = "gateway-grok-schema-sentinel-v1";
const xSearchQuery = "from:SpaceX Starship";
const xSearchLimit = 3;
const maxNativeXHistoryBytes = 4 * 1024 * 1024;
const maxNativeXHistoryLines = 20_000;
const maxNativeXBackendCalls = 3;
const nativeSessionIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

type GatewayPayload = Record<string, unknown>;

function isRecord(value: unknown): value is GatewayPayload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function diagnostics(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function record(value: unknown, label: string): GatewayPayload {
  if (!isRecord(value)) throw new Error(`${label} must be an object: ${diagnostics(value)}`);
  return value;
}

function stringField(value: GatewayPayload, field: string, label: string): string {
  if (typeof value[field] !== "string" || value[field].trim().length === 0) {
    throw new Error(`${label}.${field} must be a non-empty string: ${diagnostics(value)}`);
  }
  return value[field] as string;
}

function payload(result: CallToolResult): GatewayPayload {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const text = result.content.find(item => item.type === "text");
  if (!text || text.type !== "text") throw new Error("Gateway result has no structured or text payload.");
  return record(JSON.parse(text.text), "Gateway text payload");
}

function configuredCliPath(): string {
  const configured = process.env.AGENT_CLI_GATEWAY_SMOKE_CLI ?? join(process.cwd(), "dist", "cli.js");
  return isAbsolute(configured) ? configured : resolve(process.cwd(), configured);
}

function childEnvironment(
  root: string,
  configPath: string,
  source: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || key.startsWith("AGENT_CLI_GATEWAY_")) continue;
    // Force Grok's native CLI authentication route instead of any API-key route.
    if (/^(?:GROK|XAI|OPENAI)_(?:API_)?(?:KEY|TOKEN)$/u.test(key)) continue;
    env[key] = value;
  }

  // Intentionally retain HOME so the already authenticated native Grok CLI can use its OAuth state.
  env.AGENT_CLI_GATEWAY_CONFIG = configPath;
  env.XDG_CACHE_HOME = join(root, "cache");
  env.XDG_STATE_HOME = join(root, "xdg-state");
  env.TMPDIR = join(root, "tmp");
  env.TMP = join(root, "tmp");
  env.TEMP = join(root, "tmp");
  return env;
}

function pathIsInside(candidate: string, root: string): boolean {
  const offset = relative(resolve(root), resolve(candidate));
  return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

function failureReason(result: GatewayPayload): string | undefined {
  const details = result.details;
  return isRecord(details) && typeof details.reason === "string" ? details.reason : undefined;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<GatewayPayload> {
  const result = await client.callTool(
    { name, arguments: args },
    undefined,
    { timeout: 65_000 }
  ) as CallToolResult;
  return payload(result);
}

async function assertReferencedFiles(result: GatewayPayload, label: string): Promise<string[]> {
  if (result.files === undefined) return [];
  if (!Array.isArray(result.files)) throw new Error(`${label}.files must be an array: ${diagnostics(result)}`);

  const paths: string[] = [];
  for (const [index, value] of result.files.entries()) {
    const file = record(value, `${label}.files[${index}]`);
    const path = stringField(file, "path", `${label}.files[${index}]`);
    const metadata = await stat(path);
    expect(metadata.isFile(), `${label} file is not regular: ${path}`).toBe(true);
    expect(metadata.size, `${label} file is empty: ${path}`).toBeGreaterThan(0);
    paths.push(path);
  }
  return paths;
}

function isXStatusUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase().replace(/^www\./u, "");
    return url.protocol === "https:" && (hostname === "x.com" || hostname === "twitter.com") &&
      /^\/[^/]+\/status\/\d+\/?$/u.test(url.pathname);
  } catch {
    return false;
  }
}

async function assertNativeXBackendCall(
  result: GatewayPayload,
  root: string,
  sourceCount: number
): Promise<number> {
  const session = record(result.session, "grok_x_search session");
  const nativeResume = record(session.nativeResume, "grok_x_search session.nativeResume");
  const nativeId = stringField(nativeResume, "id", "grok_x_search session.nativeResume");
  if (!nativeSessionIdPattern.test(nativeId)) {
    throw new Error("Completed X result does not contain a valid native session id.");
  }

  const expectedCwd = await realpath(join(root, "state", "grok-x-search-context"));
  if (stringField(nativeResume, "executable", "grok_x_search session.nativeResume") !== "grok") {
    throw new Error("Completed X result is not bound to the Grok native CLI.");
  }
  const nativeArgv = nativeResume.argv;
  if (!Array.isArray(nativeArgv) || nativeArgv.length !== 2 || nativeArgv[0] !== "--resume" || nativeArgv[1] !== nativeId) {
    throw new Error("Completed X result has an invalid native resume binding.");
  }

  const home = process.env.HOME;
  if (typeof home !== "string" || !isAbsolute(home)) {
    throw new Error("Native X session history cannot be located because HOME is unavailable.");
  }
  const historyRoot = join(home, ".grok", "sessions", encodeURIComponent(expectedCwd));
  const historyPath = join(historyRoot, nativeId, "chat_history.jsonl");
  if (!pathIsInside(historyPath, historyRoot)) {
    throw new Error("Native X session history path is outside its expected session root.");
  }

  let historyMetadata: Awaited<ReturnType<typeof stat>>;
  try {
    historyMetadata = await stat(historyPath);
  } catch {
    throw new Error("Completed X native session history is unavailable.");
  }
  if (!historyMetadata.isFile() || historyMetadata.size <= 0) {
    throw new Error("Completed X native session history is not a non-empty regular file.");
  }
  if (historyMetadata.size > maxNativeXHistoryBytes) {
    throw new Error("Completed X native session history exceeds the bounded inspection limit.");
  }

  let history: string;
  try {
    history = await readFile(historyPath, "utf8");
  } catch {
    throw new Error("Completed X native session history could not be read.");
  }
  const frames = history.split(/\r?\n/u);
  if (frames.length > maxNativeXHistoryLines) {
    throw new Error("Completed X native session history exceeds the bounded frame limit.");
  }

  let nativeCallCount = 0;
  let nativeLimit: number | undefined;
  for (const frameText of frames) {
    if (frameText.length === 0) continue;

    let frame: unknown;
    try {
      frame = JSON.parse(frameText);
    } catch {
      throw new Error("Completed X native session history is malformed.");
    }
    if (!isRecord(frame) || frame.type !== "backend_tool_call") continue;

    nativeCallCount += 1;
    const kind = frame.kind;
    if (!isRecord(kind) || kind.tool_type !== "x_search" || kind.name !== "x_keyword_search") {
      throw new Error("Completed X native session included a non-X backend call.");
    }
    if (typeof kind.input !== "string") {
      throw new Error("Completed X native X-search call has an invalid input binding.");
    }

    let input: unknown;
    try {
      input = JSON.parse(kind.input);
    } catch {
      throw new Error("Completed X native X-search call has an invalid input binding.");
    }
    if (!isRecord(input)) throw new Error("Completed X native X-search call has an invalid input binding.");
    const inputKeys = Object.keys(input);
    if (inputKeys.length !== 3 || !["query", "limit", "mode"].every(key => inputKeys.includes(key))) {
      throw new Error("Completed X native X-search call has an invalid input binding.");
    }
    if (input.query !== xSearchQuery || input.mode !== "Latest") {
      throw new Error("Completed X native X-search call did not preserve the requested query and mode.");
    }
    const requestedNativeLimit = typeof input.limit === "string" && /^\d+$/u.test(input.limit)
      ? Number(input.limit)
      : input.limit;
    if (typeof requestedNativeLimit !== "number" || !Number.isSafeInteger(requestedNativeLimit) ||
        requestedNativeLimit < 1 || requestedNativeLimit > xSearchLimit) {
      throw new Error("Completed X native X-search call has an invalid bounded limit.");
    }
    if (nativeLimit !== undefined && requestedNativeLimit !== nativeLimit) {
      throw new Error("Completed X native X-search fan-out changed its requested limit.");
    }
    nativeLimit = requestedNativeLimit;
  }

  if (nativeCallCount === 0) {
    throw new Error("No query-bound native X backend call was recorded for this completed X session.");
  }
  if (nativeCallCount > maxNativeXBackendCalls) {
    throw new Error("Completed X native backend fan-out exceeded its bounded call count.");
  }
  if (sourceCount > nativeLimit! * nativeCallCount) {
    throw new Error("Completed X public source count exceeded verified native-call capacity.");
  }
  return nativeCallCount;
}

describe("Grok scenario smoke environment isolation", () => {
  it("keeps native HOME OAuth while removing Grok, xAI, and OpenAI API credentials", () => {
    const env = childEnvironment("/tmp/gateway-grok-smoke-fixture", "/tmp/gateway-grok-smoke-fixture/gateway.json", {
      HOME: "/fixture/native-grok-home",
      PATH: "/fixture/bin",
      GROK_API_KEY: "fixture-grok-key",
      GROK_API_TOKEN: "fixture-grok-token",
      XAI_API_KEY: "fixture-xai-key",
      XAI_API_TOKEN: "fixture-xai-token",
      OPENAI_API_KEY: "fixture-openai-key",
      OPENAI_API_TOKEN: "fixture-openai-token",
      AGENT_CLI_GATEWAY_CONFIG: "/fixture/ignored-gateway.json"
    });

    expect(env).toMatchObject({
      HOME: "/fixture/native-grok-home",
      PATH: "/fixture/bin",
      AGENT_CLI_GATEWAY_CONFIG: "/tmp/gateway-grok-smoke-fixture/gateway.json",
      XDG_CACHE_HOME: "/tmp/gateway-grok-smoke-fixture/cache",
      XDG_STATE_HOME: "/tmp/gateway-grok-smoke-fixture/xdg-state",
      TMPDIR: "/tmp/gateway-grok-smoke-fixture/tmp"
    });
    for (const key of [
      "GROK_API_KEY", "GROK_API_TOKEN", "XAI_API_KEY", "XAI_API_TOKEN", "OPENAI_API_KEY", "OPENAI_API_TOKEN"
    ]) {
      expect(env).not.toHaveProperty(key);
    }
  });
});

describe.skipIf(!runSmoke)("Grok full-scenario smoke", () => {
  it("verifies structured request, X search, image edit, and image-to-video through the public async surface", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-cli-gateway-grok-scenarios-"));
    const workspace = join(root, "workspace");
    const configPath = join(root, "gateway.json");
    const cliPath = configuredCliPath();
    const activeJobs = new Set<string>();
    const nativeMediaPaths = new Set<string>();
    let client: Client | undefined;
    let passed = false;

    try {
      await Promise.all([
        mkdir(workspace),
        mkdir(join(root, "cache")),
        mkdir(join(root, "xdg-state")),
        mkdir(join(root, "tmp"))
      ]);
      await stat(cliPath);
      await writeFile(configPath, JSON.stringify({
        version: 2,
        stateBaseDir: join(root, "state"),
        providers: {
          claude: { enabled: false },
          codex: { enabled: false },
          grok: { enabled: true },
          agy: { enabled: false }
        },
        tools: {
          surface: "full",
          experimental: ["grok.x_search"]
        },
        timeouts: { healthMs: 30_000, requestMs: requestTimeoutMs }
      }), "utf8");

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cliPath],
        cwd: root,
        env: childEnvironment(root, configPath),
        stderr: "pipe"
      });
      client = new Client({ name: "gateway-grok-scenarios-smoke", version: "1" });
      await client.connect(transport);

      const listed = await client.listTools();
      const toolNames = listed.tools.map(tool => tool.name);
      expect(toolNames).toEqual(expect.arrayContaining([
        "grok_request", "grok_x_search", "grok_generate_image", "grok_edit_image", "grok_generate_video",
        "job_start", "job_wait", "job_result", "job_cancel"
      ]));
      for (const name of ["claude_request", "codex_exec", "agy_request"]) {
        expect(toolNames).not.toContain(name);
      }

      const start = async (toolName: string, arguments_: Record<string, unknown>): Promise<string> => {
        const started = await call(client!, "job_start", {
          toolName,
          arguments: arguments_,
          idempotencyKey: randomUUID()
        });
        expect(started.ok, `${toolName}: ${diagnostics(started)}`).toBe(true);
        const job = record(started.job, `${toolName} job_start.job`);
        const jobId = stringField(job, "jobId", `${toolName} job_start.job`);
        activeJobs.add(jobId);
        return jobId;
      };

      const finish = async (jobId: string, toolName: string): Promise<GatewayPayload> => {
        const deadline = Date.now() + requestTimeoutMs;
        let lastWait: GatewayPayload | undefined;
        while (Date.now() < deadline) {
          const waited = await call(client!, "job_wait", { jobId, timeoutMs: 60_000 });
          lastWait = waited;
          expect(waited.ok, diagnostics(waited)).toBe(true);
          const waitValue = record(waited.value, `${toolName} job_wait.value`);
          const job = record(waitValue.job, `${toolName} job_wait.value.job`);
          const state = stringField(job, "state", `${toolName} job_wait.value.job`);
          if (!terminalStates.has(state)) continue;

          activeJobs.delete(jobId);
          const completed = await call(client!, "job_result", { jobId });
          expect(completed.ok, diagnostics(completed)).toBe(true);
          const completedValue = record(completed.value, `${toolName} job_result.value`);
          const result = record(completedValue.result, `${toolName} job_result.value.result`);
          if (state !== "succeeded") {
            if (toolName === "grok_generate_video" && failureReason(result) === "zdr_upload_url_required") {
              throw new Error(
                `grok_generate_video hit the current provider ZDR upload_url limitation; this is a failed live verification: ${diagnostics(result)}`
              );
            }
            expect(state, diagnostics(result)).toBe("succeeded");
          }
          expect(result.ok, diagnostics(result)).toBe(true);
          return result;
        }
        throw new Error(`${toolName} timed out after ${requestTimeoutMs}ms: ${diagnostics(lastWait)}`);
      };

      const structuredSchema = JSON.stringify({
        type: "object",
        properties: { answer: { type: "string" } },
        required: ["answer"],
        additionalProperties: false
      });

      // These independent scenarios deliberately start together. The subsequent edit and video use the image result.
      const starts = await Promise.allSettled([
        start("grok_request", {
          cwd: workspace,
          prompt: `Return only a JSON object with answer exactly ${schemaSentinel}.`,
          jsonSchema: structuredSchema,
          disableWebSearch: true
        }),
        start("grok_x_search", { cwd: workspace, query: xSearchQuery, limit: xSearchLimit }),
        start("grok_generate_image", {
          cwd: workspace,
          prompt: "Create a small abstract image of one solid blue circle centered on a plain white square background. Do not include text.",
          aspectRatio: "1:1"
        })
      ]);
      const assertMedia = async (
        result: GatewayPayload,
        toolName: string,
        kind: "image" | "video"
      ): Promise<string> => {
        const structured = record(result.structured, `${toolName} structured result`);
        const path = stringField(structured, "path", `${toolName} structured result`);
        expect(stringField(structured, "kind", `${toolName} structured result`)).toBe(kind);
        expect(stringField(result, "text", `${toolName} result`)).toBe(path);
        const files = await assertReferencedFiles(result, `${toolName} result`);
        expect(files).toContain(path);
        nativeMediaPaths.add(path);
        return path;
      };

      const startedJob = (outcome: PromiseSettledResult<string>, toolName: string): string => {
        if (outcome.status === "rejected") {
          const detail = outcome.reason instanceof Error ? outcome.reason.message : diagnostics(outcome.reason);
          throw new Error(`${toolName} job_start failed: ${detail}`);
        }
        return outcome.value;
      };

      const scenarioResults = await Promise.allSettled([
        (async () => {
          const structuredResult = await finish(startedJob(starts[0]!, "grok_request"), "grok_request");
          const structured = record(structuredResult.structured, "grok_request structured result");
          expect(stringField(structured, "answer", "grok_request structured result")).toBe(schemaSentinel);
          expect(stringField(structuredResult, "text", "grok_request result")).toContain(schemaSentinel);
          await assertReferencedFiles(structuredResult, "grok_request result");
          console.info(`Grok scenario PASS: structured request sentinel=${schemaSentinel}`);
        })(),
        (async () => {
          const xSearchResult = await finish(startedJob(starts[1]!, "grok_x_search"), "grok_x_search");
          const xSearchStructured = record(xSearchResult.structured, "grok_x_search structured result");
          expect(stringField(xSearchStructured, "query", "grok_x_search structured result")).toBe(xSearchQuery);
          if (!Array.isArray(xSearchStructured.results) || xSearchStructured.results.length < 1) {
            throw new Error(`grok_x_search returned no public X results: ${diagnostics(xSearchResult)}`);
          }
          const xUrls = xSearchStructured.results.map((value, index) => {
            const source = record(value, `grok_x_search structured results[${index}]`);
            const url = stringField(source, "url", `grok_x_search structured results[${index}]`);
            expect(isXStatusUrl(url), `grok_x_search returned a non-status X URL: ${url}`).toBe(true);
            expect(stringField(source, "text", `grok_x_search structured results[${index}]`).trim().length).toBeGreaterThan(0);
            return url;
          });
          const xText = stringField(xSearchResult, "text", "grok_x_search result");
          expect(record(JSON.parse(xText), "grok_x_search public text")).toEqual(xSearchStructured);
          if (!Array.isArray(xSearchResult.links)) {
            throw new Error(`grok_x_search has no public links: ${diagnostics(xSearchResult)}`);
          }
          expect(xSearchResult.links).toEqual(expect.arrayContaining(xUrls));
          await assertReferencedFiles(xSearchResult, "grok_x_search result");
          const nativeCallCount = await assertNativeXBackendCall(xSearchResult, root, xUrls.length);
          console.info(`Grok scenario PASS: X search sources=${xUrls.length} nativeCalls=${nativeCallCount}`);
        })(),
        (async () => {
          const imageResult = await finish(startedJob(starts[2]!, "grok_generate_image"), "grok_generate_image");
          const imagePath = await assertMedia(imageResult, "grok_generate_image", "image");
          const editJob = await start("grok_edit_image", {
            cwd: workspace,
            image: imagePath,
            prompt: "Edit the supplied image so its blue circle becomes a solid orange circle. Keep the plain white square background and do not add text."
          });
          const editResult = await finish(editJob, "grok_edit_image");
          const editedImagePath = await assertMedia(editResult, "grok_edit_image", "image");
          expect(editedImagePath).not.toBe(imagePath);

          const videoJob = await start("grok_generate_video", {
            cwd: workspace,
            image: editedImagePath,
            duration: 6,
            prompt: "Animate the supplied orange circle for six seconds with a subtle smooth pulse and a gentle slow zoom."
          });
          const videoResult = await finish(videoJob, "grok_generate_video");
          const videoPath = await assertMedia(videoResult, "grok_generate_video", "video");
          expect(videoPath).not.toBe(editedImagePath);
          expect(videoPath).not.toBe(imagePath);
          console.info("Grok scenario PASS: image generation, edit, and 6s video");
        })()
      ]);
      const scenarioNames = ["structured request", "X search", "image/edit/video"];
      const failures = scenarioResults.flatMap((outcome, index) => {
        if (outcome.status === "fulfilled") return [];
        const detail = outcome.reason instanceof Error ? outcome.reason.message : diagnostics(outcome.reason);
        return [`${scenarioNames[index]}: ${detail}`];
      });
      if (failures.length > 0) {
        throw new Error(`Grok scenario smoke failed after independent completion:\n${failures.join("\n")}`);
      }

      passed = true;
    } finally {
      if (client) {
        for (const jobId of activeJobs) {
          await call(client, "job_cancel", { jobId }).catch(() => undefined);
        }
        await client.close().catch(() => undefined);
      }
      if (!passed) {
        console.info(`Grok scenario smoke diagnostics retained at ${root}`);
      } else if ([...nativeMediaPaths].some(path => pathIsInside(path, root))) {
        // Do not delete a native media original merely because it was saved in our owned scratch root.
        console.info(`Grok scenario scratch retained to preserve native media at ${root}`);
      } else {
        await rm(root, { recursive: true, force: true });
      }
    }
  }, 1_800_000);
});

describe.skipIf(runSmoke)("Grok full-scenario smoke", () => {
  it("requires AGENT_CLI_GATEWAY_GROK_SCENARIOS_SMOKE=1", () => {
    expect(runSmoke).toBe(false);
  });
});
