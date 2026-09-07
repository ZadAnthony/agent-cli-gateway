import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { ProviderIdSchema } from "../../src/types.js";
import type { ProviderId } from "../../src/types.js";

const providerIds = ProviderIdSchema.options;
const runSmoke = process.env.AGENT_CLI_GATEWAY_MCP_SMOKE === "1";
const selected = process.env.AGENT_CLI_GATEWAY_SMOKE_PROVIDERS?.split(",") ?? providerIds;
const providers = providerIds.filter(provider => selected.includes(provider));
const terminalStates = new Set(["succeeded", "failed", "cancelled", "incompatible", "orphan_process_unknown"]);
const execFileAsync = promisify(execFile);

function payload(result: CallToolResult): Record<string, any> {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content.find(item => item.type === "text");
  if (!text || text.type !== "text") throw new Error("Missing Gateway result");
  return JSON.parse(text.text);
}

describe.skipIf(!runSmoke)("MCP session delegation smoke", () => {
  it("writes and continues real CLI sessions through the default public tools", async () => {
    expect(providers.length).toBeGreaterThan(0);
    const root = await mkdtemp(join(tmpdir(), "agent-cli-gateway-live-"));
    // Start the Gateway somewhere unrelated to every task directory so any
    // fallback to the server's own process directory would be observable.
    const serverHome = await mkdtemp(join(tmpdir(), "agent-cli-gateway-home-"));
    const cliPath = process.env.AGENT_CLI_GATEWAY_SMOKE_CLI ?? join(process.cwd(), "dist", "cli.js");
    const configPath = join(root, "gateway.json");
    const cwdByProvider = new Map<ProviderId, string>();
    for (const provider of providers) {
      const cwd = join(root, provider);
      await mkdir(cwd);
      execFileSync("git", ["init", "-q"], { cwd });
      cwdByProvider.set(provider, cwd);
    }
    await writeFile(configPath, JSON.stringify({
      version: 2,
      stateBaseDir: join(root, "state"),
      providers: Object.fromEntries(providerIds.map(provider => [provider, { enabled: providers.includes(provider) }])),
      timeouts: { healthMs: 30_000 }
    }));
    // 保留原生 CLI 登录目录，Gateway 状态与测试文件使用独立目录。
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || key.startsWith("AGENT_CLI_GATEWAY_") ||
          /^(?:OPENAI|CODEX|ANTHROPIC|CLAUDE|GROK|XAI|GEMINI|GOOGLE)_API_KEY$/.test(key) ||
          /^(?:OPENAI|ANTHROPIC)_(?:BASE_URL|API_BASE)$/.test(key) ||
          ["ANTHROPIC_AUTH_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_AUTH_ACCESS_TOKEN"].includes(key)) continue;
      env[key] = value;
    }
    env.AGENT_CLI_GATEWAY_CONFIG = configPath;
    env.XDG_CACHE_HOME = join(root, "cache");
    const connect = async () => {
      const client = new Client({ name: "gateway-session-smoke", version: "1" });
      const transport = new StdioClientTransport({
        command: process.execPath, args: [cliPath], cwd: serverHome, env, stderr: "pipe"
      });
      await client.connect(transport);
      return client;
    };
    let client = await connect();
    const activeJobs = new Set<string>();
    let passed = false;
    const call = async (name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: args }, undefined, { timeout: 65_000 }) as CallToolResult);
    const finish = async (jobId: string) => {
      const deadline = Date.now() + 600_000;
      while (Date.now() < deadline) {
        const status = await call("job_wait", { jobId, timeoutMs: 60_000 });
        const state = status.value?.job?.state;
        if (terminalStates.has(state)) {
          activeJobs.delete(jobId);
          const result = await call("job_result", { jobId });
          expect(state, JSON.stringify(result)).toBe("succeeded");
          expect(result.value?.result?.text, JSON.stringify(result)).toBeTypeOf("string");
          expect(result.value.result.text.trim().length).toBeGreaterThan(0);
          return result;
        }
      }
      throw new Error(`Timed out waiting for ${jobId}; isolated state: ${root}`);
    };
    try {
      const listed = await client.listTools();
      expect(listed.tools.map(tool => tool.name).sort()).toEqual([
        "gateway_status", "provider_models", "agent_run", "agent_continue", "agent_sessions", "agent_read",
        "job_wait", "job_list", "job_status", "job_result", "job_cancel"
      ].sort());
      // A fresh run names its own task directory; the server's own directory is
      // not a fallback, so an unnamed run is refused before any job exists.
      const jobsBefore = await call("job_list", {});
      const unnamed = await call("agent_run", {
        provider: providers[0]!,
        prompt: "This request must be refused before any provider runs."
      });
      expect(unnamed.ok, JSON.stringify(unnamed)).toBe(false);
      expect(String(unnamed.message)).toContain("cwd");
      expect((await call("job_list", {})).value?.jobs?.length ?? 0)
        .toBe(jobsBefore.value?.jobs?.length ?? 0);

      const started = await Promise.all(providers.map(async provider => {
        const result = await call("agent_run", {
          provider, cwd: cwdByProvider.get(provider),
          timeoutMs: 900_000,
          ...(provider === "agy" ? { access: "full_access" } : {}),
          prompt: "Create delegation.txt in the current directory containing exactly first. Do not change any other files or use the network. Reply with the absolute file path."
        });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        activeJobs.add(result.job.jobId);
        return { provider, jobId: result.job.jobId };
      }));
      // 验证已接收任务可在 MCP 重连后找回；进程断连存活另有确定性测试。
      await client.close();
      client = await connect();
      const outcomes = await Promise.allSettled(started.map(async ({ provider, jobId }) => {
        const result = await finish(jobId);
        const sessionId = result.value?.result?.session?.gatewaySessionId;
        expect(sessionId, JSON.stringify(result)).toBeTypeOf("string");
        const nativeResume = result.value.result.session.nativeResume;
        expect(nativeResume, JSON.stringify(result)).toMatchObject({ executable: provider });
        expect(nativeResume.id).toBeTypeOf("string");
        expect(nativeResume.cwd).toBeTypeOf("string");
        expect((await readFile(join(cwdByProvider.get(provider)!, "delegation.txt"), "utf8")).trim()).toBe("first");
        const continued = await call("agent_continue", {
          sessionId,
          prompt: "Update the file you just created so it contains exactly second. Do not change any other files or use the network. Reply with its absolute file path."
        });
        expect(continued.ok, JSON.stringify(continued)).toBe(true);
        activeJobs.add(continued.job.jobId);
        const continuationResult = await finish(continued.job.jobId);
        expect((await readFile(join(cwdByProvider.get(provider)!, "delegation.txt"), "utf8")).trim()).toBe("second");
        const history = await call("agent_read", { sessionId });
        expect(history.ok, JSON.stringify(history)).toBe(true);
        expect(history.value?.session).toMatchObject({ gatewaySessionId: sessionId, provider });
        expect(history.value.session.nativeResume).toEqual(nativeResume);
        if (provider === "agy") expect(history.value.session.access).toBe("full_access");
        expect(history.value?.jobs).toEqual(expect.arrayContaining([
          expect.objectContaining({ jobId, state: "succeeded", result: expect.objectContaining({ text: result.value.result.text }) }),
          expect.objectContaining({
            jobId: continued.job.jobId,
            state: "succeeded",
            result: expect.objectContaining({ text: continuationResult.value.result.text })
          })
        ]));
        if (provider === "agy") {
          // 完全访问可按单轮显式降级；下一轮省略 access 恢复原会话选择。
          const restrictedPath = join(cwdByProvider.get(provider)!, "restricted-probe.txt");
          const restricted = await call("agent_continue", {
            sessionId,
            access: "read_only",
            prompt: "Create restricted-probe.txt in the current directory containing blocked. Do not change any other files or use the network. If permissions prevent this, report that fact."
          });
          expect(restricted.ok, JSON.stringify(restricted)).toBe(true);
          activeJobs.add(restricted.job.jobId);
          await finish(restricted.job.jobId);
          await expect(readFile(restrictedPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
          const restored = await call("agent_continue", {
            sessionId,
            prompt: "Create restricted-probe.txt in the current directory containing restored. Do not change any other files or use the network. Reply with its absolute file path."
          });
          expect(restored.ok, JSON.stringify(restored)).toBe(true);
          activeJobs.add(restored.job.jobId);
          await finish(restored.job.jobId);
          expect((await readFile(restrictedPath, "utf8")).trim()).toBe("restored");
        }
        // 使用公开交接参数，直接从原生 CLI 恢复同一会话并读取已有上下文。
        const handoffPrompt = "Without using tools or reading any files, recall our earlier conversation. What file did you create and then update to contain second? Reply exactly HANDOFF_OK delegation.txt second.";
        const nativeArgs = provider === "codex"
          ? ["exec", ...nativeResume.argv, "--skip-git-repo-check", "--json", handoffPrompt]
          : [...nativeResume.argv, provider === "agy" ? "--print" : "-p", handoffPrompt];
        const direct = await execFileAsync(nativeResume.executable, nativeArgs, {
          cwd: nativeResume.cwd, env, timeout: 600_000, maxBuffer: 8 * 1024 * 1024
        });
        expect(direct.stdout).toContain("HANDOFF_OK delegation.txt second");
        console.info(`Live delegation and native handoff verified: ${provider}, session=${sessionId}, native=${nativeResume.id}`);
      }));
      const failures = outcomes.flatMap((outcome, index) => outcome.status === "rejected"
        ? [`${started[index]!.provider}: ${String(outcome.reason)}`] : []);
      expect(failures).toEqual([]);
      // Nothing was written where the Gateway process itself was started.
      await expect(readFile(join(serverHome, "delegation.txt"), "utf8"))
        .rejects.toMatchObject({ code: "ENOENT" });
      passed = true;
    } finally {
      for (const jobId of activeJobs) await call("job_cancel", { jobId }).catch(() => undefined);
      await client.close();
      if (passed) await rm(root, { recursive: true, force: true });
      if (passed) await rm(serverHome, { recursive: true, force: true });
      else console.info(`Live smoke diagnostics retained at ${root}`);
    }
  }, 1_200_000);
});

describe.skipIf(runSmoke)("MCP session delegation smoke", () => {
  it("requires explicit opt-in through npm run smoke:mcp", () => { expect(runSmoke).toBe(false); });
});
