import { mkdir, readFile, rm, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  CLIENT_SMOKE_SERVER_ENV,
  waitForTerminalJob
} from "../../src/verification/clientSmoke.js";

const transports: StdioClientTransport[] = [];
const checkout = process.cwd();
const tsxPath = join(checkout, "node_modules", ".bin", "tsx");
const serverPath = join(checkout, "src", "verification", "clientSmoke.ts");

afterEach(async () => {
  await Promise.all(transports.splice(0).map(transport => transport.close().catch(() => undefined)));
});

async function connectClient(
  name: string,
  sharedDirectory: string,
  ledgerPath: string,
  serverCwd: string,
  rendezvousPath?: string
): Promise<Client> {
  const transport = new StdioClientTransport({
    command: tsxPath,
    args: [serverPath],
    cwd: serverCwd,
    env: {
      ...process.env,
      [CLIENT_SMOKE_SERVER_ENV]: "1",
      AGENT_CLI_GATEWAY_SMOKE_STATE_DIR: join(sharedDirectory, "state"),
      AGENT_CLI_GATEWAY_SMOKE_LEDGER: ledgerPath,
      AGENT_CLI_GATEWAY_SMOKE_CWD: serverCwd,
      ...(rendezvousPath ? { AGENT_CLI_GATEWAY_SMOKE_RENDEZVOUS: rendezvousPath } : {})
    },
    stderr: "pipe"
  });
  transports.push(transport);
  const client = new Client({ name, version: "1.0.0" });
  let stderr = "";
  transport.stderr?.on("data", chunk => { stderr += chunk.toString(); });
  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(`smoke client ${name} failed to connect: ${stderr.trim()}`, { cause: error });
  }
  return client;
}

function asyncRun(input: {
  provider: "claude" | "codex";
  operationId: "claude.request" | "codex.request";
  idempotencyKey: string;
  prompt: string;
  workingDir?: string;
}): Record<string, unknown> {
  return {
    prompt: input.prompt,
    routingMode: "manual",
    provider: input.provider,
    operationId: input.operationId,
    responseMode: "async",
    idempotencyKey: input.idempotencyKey,
    // Every dispatch names its own task directory.
    cwd: input.workingDir ?? process.cwd(),
    arguments: input.workingDir ? { workingDir: input.workingDir } : {},
    policy: {
      writableRoots: [input.workingDir ?? process.cwd()],
      ...(input.provider === "codex" ? { requiredSandboxStrength: "os_enforced" } : {})
    }
  };
}

interface LedgerRecord {
  phase: "start" | "end";
  key: string;
  provider: string;
  pid: number;
  at: number;
}

async function records(path: string): Promise<LedgerRecord[]> {
  return (await readFile(path, "utf8")).trim().split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line) as LedgerRecord);
}

async function waitForLedger(
  path: string,
  predicate: (values: LedgerRecord[]) => boolean,
  timeoutMs = 10_000
): Promise<LedgerRecord[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await records(path);
      if (predicate(value)) return value;
    } catch {
      // The first worker has not opened the append-only ledger yet.
    }
    await delay(10);
  }
  throw new Error("client_smoke_ledger_timeout");
}

function expectSerialized(input: LedgerRecord[], keys: readonly string[]): void {
  expect(input.filter(record => keys.includes(record.key)).map(record => `${record.phase}:${record.key}`)).toEqual([
    expect.stringMatching(/^start:/u),
    expect.stringMatching(/^end:/u),
    expect.stringMatching(/^start:/u),
    expect.stringMatching(/^end:/u)
  ]);
}

function expectConcurrentStarts(input: LedgerRecord[], keys: readonly string[]): void {
  const relevant = input.filter(record => keys.includes(record.key));
  expect(relevant.filter(record => record.phase === "start").map(record => record.key))
    .toEqual(expect.arrayContaining([...keys]));
  expect(relevant.filter(record => record.phase === "end")).toHaveLength(0);
}

function jobId(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const value = (result.structuredContent?.job as { jobId?: unknown } | undefined)?.jobId;
  if (typeof value !== "string") throw new Error(`missing smoke job id: ${JSON.stringify(result.structuredContent)}`);
  return value;
}

async function terminalPair(first: Client, second: Client, left: string, right: string): Promise<void> {
  expect(await Promise.all([
    waitForTerminalJob(first, left),
    waitForTerminalJob(second, right)
  ])).toEqual(["succeeded", "succeeded"]);
}

describe("two independent stdio clients sharing SQLite", () => {
  it("deduplicates one idempotent request across two Gateway processes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-two-client-idempotency-"));
    const cwd = join(directory, "workspace");
    const ledger = join(directory, "ledger.jsonl");
    await mkdir(cwd);
    try {
      const first = await connectClient("task18-idempotency-a", directory, ledger, cwd);
      const second = await connectClient("task18-idempotency-b", directory, ledger, cwd);
      const request = asyncRun({
        provider: "claude", operationId: "claude.request", idempotencyKey: "shared-key", prompt: "same work"
      });
      const [left, right] = await Promise.all([
        first.callTool({ name: "agent_run", arguments: request }),
        second.callTool({ name: "agent_run", arguments: request })
      ]);
      const shared = jobId(left);
      expect(jobId(right)).toBe(shared);
      expect(await waitForTerminalJob(first, shared)).toBe("succeeded");
      expect((await records(ledger)).filter(record => record.phase === "start" && record.key === "same work")).toHaveLength(1);
    } finally {
      await Promise.all(transports.splice(0).map(transport => transport.close().catch(() => undefined)));
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("runs independent fresh turns concurrently in one provider workspace", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-two-client-provider-"));
    const cwd = join(directory, "workspace");
    const ledger = join(directory, "ledger.jsonl");
    const rendezvous = join(directory, "release");
    await Promise.all([mkdir(cwd), writeFile(ledger, "", "utf8")]);
    try {
      const first = await connectClient("task18-provider-a", directory, ledger, cwd, rendezvous);
      const second = await connectClient("task18-provider-b", directory, ledger, cwd, rendezvous);
      const [left, right] = await Promise.all([
        first.callTool({ name: "agent_run", arguments: asyncRun({
          provider: "codex", operationId: "codex.request", idempotencyKey: "provider-a",
          prompt: "provider lock a", workingDir: cwd
        }) }),
        second.callTool({ name: "agent_run", arguments: asyncRun({
          provider: "codex", operationId: "codex.request", idempotencyKey: "provider-b",
          prompt: "provider lock b", workingDir: cwd
        }) })
      ]);
      expectConcurrentStarts(await waitForLedger(
        ledger,
        value => value.filter(record => record.phase === "start").length === 2
      ), ["provider lock a", "provider lock b"]);
      await writeFile(rendezvous, "release", "utf8");
      await terminalPair(first, second, jobId(left), jobId(right));
    } finally {
      await Promise.all(transports.splice(0).map(transport => transport.close().catch(() => undefined)));
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("runs independent providers concurrently in one workspace", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-two-client-cwd-"));
    const cwd = join(directory, "workspace");
    const ledger = join(directory, "ledger.jsonl");
    const rendezvous = join(directory, "release");
    await Promise.all([mkdir(cwd), writeFile(ledger, "", "utf8")]);
    try {
      const first = await connectClient("task18-cwd-a", directory, ledger, cwd, rendezvous);
      const second = await connectClient("task18-cwd-b", directory, ledger, cwd, rendezvous);
      const [left, right] = await Promise.all([
        first.callTool({ name: "agent_run", arguments: asyncRun({
          provider: "claude", operationId: "claude.request", idempotencyKey: "cwd-a", prompt: "cwd lock a"
        }) }),
        second.callTool({ name: "agent_run", arguments: asyncRun({
          provider: "codex", operationId: "codex.request", idempotencyKey: "cwd-b",
          prompt: "cwd lock b", workingDir: cwd
        }) })
      ]);
      expectConcurrentStarts(await waitForLedger(
        ledger,
        value => value.filter(record => record.phase === "start").length === 2
      ), ["cwd lock a", "cwd lock b"]);
      await writeFile(rendezvous, "release", "utf8");
      await terminalPair(first, second, jobId(left), jobId(right));
    } finally {
      await Promise.all(transports.splice(0).map(transport => transport.close().catch(() => undefined)));
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("serializes gateway aliases for one native conversation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-two-client-conversation-"));
    const cwd = join(directory, "workspace");
    const ledger = join(directory, "ledger.jsonl");
    const rendezvous = join(directory, "release");
    await Promise.all([mkdir(cwd), writeFile(ledger, "", "utf8")]);
    try {
      const first = await connectClient("task18-conversation-a", directory, ledger, cwd, rendezvous);
      const second = await connectClient("task18-conversation-b", directory, ledger, cwd, rendezvous);
      const [left, right] = await Promise.all([
        first.callTool({ name: "agent_continue", arguments: {
          prompt: "conversation lock agy", routingMode: "manual", provider: "agy",
          operationId: "agy.resume_session", sessionId: "task18-smoke-agy-session",
          responseMode: "async", idempotencyKey: "conversation-agy",
          cwd,
          policy: { riskAcknowledgement: "host_privileged_native_memory" }
        } }),
        second.callTool({ name: "agent_continue", arguments: {
          prompt: "conversation lock agy alias", routingMode: "manual", provider: "agy",
          operationId: "agy.resume_session", sessionId: "task18-smoke-agy-alias-session",
          responseMode: "async", idempotencyKey: "conversation-agy-alias",
          cwd,
          policy: { riskAcknowledgement: "host_privileged_native_memory" }
        } })
      ]);
      await waitForLedger(ledger, value => value.filter(record => record.phase === "start").length === 1);
      // Each server scans independently. Let both scanner intervals run while
      // the first turn is held at the provider boundary: the alias must stay
      // queued rather than fail or begin a second native turn.
      await delay(1_250);
      const held = await records(ledger);
      expect(held.filter(record => record.phase === "start")).toHaveLength(1);
      expect(held.filter(record => record.phase === "end")).toHaveLength(0);
      await writeFile(rendezvous, "release", "utf8");
      await terminalPair(first, second, jobId(left), jobId(right));
      expectSerialized(await records(ledger), ["conversation lock agy", "conversation lock agy alias"]);
    } finally {
      await Promise.all(transports.splice(0).map(transport => transport.close().catch(() => undefined)));
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
