import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { main as indexMain } from "../src/index.js";
import {
  canonicalPayloadFromToolResult,
  main,
  oneShotRequestInvocation,
  providerScopedConfig,
  readStandardInput,
  startMcpRuntime,
  type CliDependencies
} from "../src/cli.js";
import { normalizeGatewayConfig } from "../src/config/schema.js";
import { JobRepository } from "../src/jobs/repository.js";
import { createGatewayServer, type GatewayServer } from "../src/server.js";
import { openFixtureStateStore } from "../src/state/testing.js";

describe("cli", () => {
  it("preserves UTF-8 characters split across delayed stdin chunks", async () => {
    const input = new PassThrough();
    const encoded = Buffer.from("处理输入\n", "utf8");
    setTimeout(() => {
      input.write(encoded.subarray(0, 1));
      input.end(encoded.subarray(1));
    }, 5);

    await expect(readStandardInput(input)).resolves.toBe("处理输入\n");
  });

  it("awaits discovery startup once before the CLI stdio transport connects", async () => {
    const events: string[] = [];
    const runtime = {
      startup: async () => {
        events.push("startup");
        return {};
      },
      server: {
        connect: async () => {
          events.push("connect");
        }
      }
    };

    await startMcpRuntime(normalizeGatewayConfig({}), {
      createRuntime: () => runtime as never,
      createTransport: () => ({}) as never
    });

    expect(events).toEqual(["startup", "connect"]);
  });

  it("awaits discovery startup once before the index stdio transport connects", async () => {
    const events: string[] = [];
    const runtime = {
      startup: async () => {
        events.push("startup");
        return {};
      },
      server: {
        connect: async () => {
          events.push("connect");
        }
      }
    };

    await indexMain({
      loadConfig: async () => ({
        path: "/tmp/config.json",
        loaded: false,
        valid: true,
        config: normalizeGatewayConfig({})
      }),
      createRuntime: () => runtime as never,
      createTransport: () => ({}) as never
    });

    expect(events).toEqual(["startup", "connect"]);
  });

  it("closes both CLI and index runtimes on connect failure without masking the connect error", async () => {
    const connectError = new Error("synthetic connect failure");
    for (const surface of ["cli", "index"] as const) {
      const events: string[] = [];
      const runtime = {
        startup: async () => { events.push("startup"); return {}; },
        server: {
          connect: async () => { events.push("connect"); throw connectError; }
        },
        close: async () => { events.push("close"); throw new Error("synthetic close failure"); }
      };

      const operation = surface === "cli"
        ? startMcpRuntime(normalizeGatewayConfig({}), {
          createRuntime: () => runtime as never,
          createTransport: () => ({}) as never
        })
        : indexMain({
          loadConfig: async () => ({
            path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
          }),
          createRuntime: () => runtime as never,
          createTransport: () => ({}) as never
        });

      await expect(operation).rejects.toBe(connectError);
      expect(events).toEqual(["startup", "connect", "close"]);
    }
  });

  it("releases the owned dispatcher and StateStore when CLI transport connection fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-connect-cleanup-"));
    const connectError = new Error("synthetic real-runtime connect failure");
    let runtime: GatewayServer | undefined;
    try {
      const config = normalizeGatewayConfig({
        version: 1,
        stateBaseDir: join(directory, "state"),
        artifactBaseDir: join(directory, "artifacts")
      });
      await expect(startMcpRuntime(config, {
        createRuntime: options => {
          runtime = createGatewayServer({
            ...options,
            discoveryRunner: async command => ({
              command,
              exitCode: 0,
              signal: null,
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
              durationMs: 1,
              timedOut: false
            })
          });
          vi.spyOn(runtime.server, "connect").mockRejectedValue(connectError);
          return runtime;
        },
        createTransport: () => ({}) as never
      })).rejects.toBe(connectError);

      expect(runtime?.stateStore).toBeUndefined();
      expect(runtime?.jobRepository).toBeUndefined();
      expect(runtime?.jobDispatcher).toBeUndefined();
      await expect(runtime?.startup()).rejects.toThrow("closed");
    } finally {
      await runtime?.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prints doctor json without extra prose", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await main(["doctor", "--json"], {
      stdout: text => stdout.push(text),
      stderr: text => stderr.push(text),
      env: { AGENT_CLI_GATEWAY_CONFIG: "/tmp/missing-agent-cli-gateway.json" } as NodeJS.ProcessEnv
    });

    expect([0, 1, 2]).toContain(code);
    expect(stderr).toEqual([]);
    expect(() => JSON.parse(stdout.join(""))).not.toThrow();
  });

  it("passes configured exact models through the default CLI doctor live refresh", { timeout: 30_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-doctor-model-"));
    const binary = join(directory, "grok-fixture");
    const configPath = join(directory, "config.json");
    const previousCacheHome = process.env.XDG_CACHE_HOME;
    try {
      process.env.XDG_CACHE_HOME = join(directory, "cache");
      await writeFile(binary, [
        "#!/bin/sh",
        "case \"$1\" in",
        "  --version) printf '%s\\n' 'grok 1.0.0' ;;",
        "  inspect) printf '%s\\n' '{\"authenticated\":true}' ;;",
        "  models) printf '%s\\n' 'grok-real (default)' ;;",
        "  --help) printf '%s\\n' 'grok fixture help' ;;",
        "  *) exit 2 ;;",
        "esac",
        ""
      ].join("\n"), { mode: 0o755 });

      const writeConfig = async (model?: string): Promise<void> => writeFile(configPath, JSON.stringify({
        version: 1,
        stateBaseDir: join(directory, "state"),
        artifactBaseDir: join(directory, "artifacts"),
        providers: {
          claude: { enabled: false },
          codex: { enabled: false },
          grok: { enabled: true, binary, ...(model ? { model } : {}) },
          agy: { enabled: false }
        },
        timeouts: { healthMs: 1_000 }
      }), "utf8");

      await writeConfig("grok-missing");
      const invalidOutput: string[] = [];
      const invalidCode = await main(["doctor", "--json", "--config", configPath], {
        stdout: text => invalidOutput.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      });
      const invalid = JSON.parse(invalidOutput.join(""));
      expect(invalidCode).toBe(1);
      expect(invalid.catalogs).toMatchObject({ source: "live", ready: false });
      expect(invalid.providers).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: "grok",
          requestedModel: "invalid",
          requestEligibility: "blocked",
          summary: "blocked (invalid requested model)",
          nextStep: expect.stringContaining("providers.grok.model")
        })
      ]));

      await writeConfig();
      const defaultOutput: string[] = [];
      const defaultCode = await main(["doctor", "--json", "--config", configPath], {
        stdout: text => defaultOutput.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      });
      const providerDefault = JSON.parse(defaultOutput.join(""));
      expect(defaultCode).toBe(0);
      expect(providerDefault.catalogs).toMatchObject({ source: "live", ready: true });
      expect(providerDefault.providers).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: "grok",
          requestedModel: "unknown",
          requestEligibility: "eligible",
          summary: "ready"
        })
      ]));
    } finally {
      if (previousCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previousCacheHome;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("runs one prompt from stdin through the canonical one-shot dependency", async () => {
    const stdout: string[] = [];
    const requests: unknown[] = [];
    const code = await main([
      "run", "--provider", "codex", "--model", "gpt-test", "--effort", "high", "--cwd", process.cwd()
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "digest this input\n"
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot: async request => {
        requests.push(request);
        return {
          contractVersion: "1.0", requestId: "request-1", operation: "agent_run",
          provider: "codex", ok: true, warnings: [], job: { jobId: "job-1", state: "succeeded" },
          value: { text: "processed" }
        };
      }
    });

    expect(code).toBe(0);
    expect(requests).toEqual([expect.objectContaining({
      prompt: "digest this input", provider: "codex", model: "gpt-test", effort: "high", cwd: process.cwd()
    })]);
    expect(JSON.parse(stdout.join(""))).toMatchObject({ ok: true, value: { text: "processed" } });
  });

  it("passes an exact Grok X-search operation and bounded limit to one-shot execution", async () => {
    const stdout: string[] = [];
    const requests: unknown[] = [];
    const code = await main([
      "run",
      "--provider", "grok",
      "--operation", "grok.x_search",
      "--limit", "5",
      "--cwd", process.cwd()
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "from:xai Grok"
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot: async request => {
        requests.push(request);
        return {
          contractVersion: "1.0", requestId: "request-x-1", operation: "grok_x_search",
          provider: "grok", ok: true, warnings: [], job: { jobId: "job-x-1", state: "succeeded" },
          value: {
            structured: {
              query: "from:xai Grok",
              canSearchX: true,
              results: [{ text: "Grok update", url: "https://x.com/xai/status/1" }]
            }
          }
        };
      }
    });

    expect(code).toBe(0);
    expect(requests).toEqual([expect.objectContaining({
      prompt: "from:xai Grok",
      provider: "grok",
      operation: "grok.x_search",
      limit: 5,
      cwd: process.cwd()
    })]);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      ok: true,
      operation: "grok_x_search",
      value: { structured: { canSearchX: true } }
    });
  });

  it("maps Codex and Grok media operations to explicit one-shot requests", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-media-"));
    const sourceImage = join(directory, "source.png");
    await writeFile(sourceImage, "fixture image");
    try {
      const canonicalDirectory = await realpath(directory);
      const canonicalSourceImage = await realpath(sourceImage);
      const cases = [
        {
          argv: [
            "run", "--provider", "codex", "--operation", "codex.generate_image",
            "--aspect-ratio", "1:1", "--cwd", directory
          ],
          expected: {
            provider: "codex",
            operation: "codex.generate_image",
            aspectRatio: "1:1",
            cwd: canonicalDirectory
          },
          publicOperation: "codex_generate_image"
        },
        {
          argv: [
            "run", "--provider", "grok", "--operation", "grok.generate_image",
            "--aspect-ratio", "16:9", "--cwd", directory
          ],
          expected: {
            provider: "grok",
            operation: "grok.generate_image",
            aspectRatio: "16:9",
            cwd: canonicalDirectory
          },
          publicOperation: "grok_generate_image"
        },
        {
          argv: [
            "run", "--provider", "grok", "--operation", "grok.edit_image",
            "--image", sourceImage, "--cwd", directory
          ],
          expected: {
            provider: "grok",
            operation: "grok.edit_image",
            image: canonicalSourceImage,
            cwd: canonicalDirectory
          },
          publicOperation: "grok_edit_image"
        },
        {
          argv: [
            "run", "--provider", "grok", "--operation", "grok.generate_video",
            "--image", sourceImage, "--duration", "6", "--cwd", directory
          ],
          expected: {
            provider: "grok",
            operation: "grok.generate_video",
            image: canonicalSourceImage,
            duration: 6,
            cwd: canonicalDirectory
          },
          publicOperation: "grok_generate_video"
        }
      ] as const;

      for (const testCase of cases) {
        const stdout: string[] = [];
        const requests: unknown[] = [];
        const code = await main([...testCase.argv], {
          stdout: text => stdout.push(text),
          stderr: () => undefined,
          env: {} as NodeJS.ProcessEnv,
          stdin: async () => "minimal media canary"
        }, {
          loadConfig: async () => ({
            path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
          }),
          startMcp: async () => undefined,
          runOneShot: async request => {
            requests.push(request);
            return {
              contractVersion: "1.0",
              requestId: `request-${testCase.publicOperation}`,
              operation: testCase.publicOperation,
              provider: testCase.expected.provider,
              ok: true,
              warnings: [],
              value: { structured: { path: join(directory, "result"), kind: "media" } }
            };
          }
        });

        expect(code).toBe(0);
        expect(requests).toEqual([expect.objectContaining({
          prompt: "minimal media canary",
          ...testCase.expected
        })]);
        expect(JSON.parse(stdout.join(""))).toMatchObject({
          ok: true,
          operation: testCase.publicOperation
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prints a typed canonical ZDR video prerequisite without provider or prompt leakage", async () => {
    const stdout: string[] = [];
    const code = await main([
      "run",
      "--provider", "grok",
      "--operation", "grok.generate_video",
      "--duration", "6",
      "--cwd", process.cwd()
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "PRIVATE_USER_PROMPT"
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot: async () => ({
        contractVersion: "1.0",
        requestId: "request-video-zdr",
        operation: "grok_generate_video",
        provider: "grok",
        ok: false,
        code: "provider_failure",
        phase: "execution",
        message: "Grok video generation requires output.upload_url for the current Zero Data Retention team.",
        retryable: false,
        warnings: [],
        details: {
          jobId: "job-video-zdr",
          state: "failed",
          reason: "zdr_upload_url_required",
          alternatives: []
        },
        artifact: null
      })
    });

    expect(code).toBe(1);
    const payload = JSON.parse(stdout.join(""));
    expect(payload).toMatchObject({
      ok: false,
      code: "provider_failure",
      message: expect.stringContaining("output.upload_url"),
      details: {
        state: "failed",
        reason: "zdr_upload_url_required"
      }
    });
    expect(JSON.stringify(payload)).not.toContain("PRIVATE_USER_PROMPT");
    expect(JSON.stringify(payload)).not.toContain("PRIVATE_PROVIDER_STDOUT");
  });

  it("maps every public one-shot operation to its request tool and typed arguments", () => {
    const config = normalizeGatewayConfig({});
    const base = {
      config,
      prompt: "fixture prompt",
      provider: "grok" as const,
      cwd: "/canonical/workspace"
    };
    const idempotencyKey = "cli:test:fixed";

    expect(oneShotRequestInvocation({
      ...base,
      operation: "grok.x_search",
      limit: 5
    }, idempotencyKey)).toEqual({
      toolName: "grok_x_search",
      arguments: { query: "fixture prompt", limit: 5, idempotencyKey }
    });
    expect(oneShotRequestInvocation({
      ...base,
      provider: "codex",
      operation: "codex.generate_image",
      aspectRatio: "1:1"
    }, idempotencyKey)).toEqual({
      toolName: "codex_generate_image",
      arguments: {
        prompt: "fixture prompt",
        aspectRatio: "1:1",
        workingDir: "/canonical/workspace",
        idempotencyKey
      }
    });
    expect(oneShotRequestInvocation({
      ...base,
      operation: "grok.generate_image",
      aspectRatio: "16:9"
    }, idempotencyKey)).toEqual({
      toolName: "grok_generate_image",
      arguments: { prompt: "fixture prompt", aspectRatio: "16:9", idempotencyKey }
    });
    expect(oneShotRequestInvocation({
      ...base,
      operation: "grok.edit_image",
      image: "/canonical/workspace/source.png"
    }, idempotencyKey)).toEqual({
      toolName: "grok_edit_image",
      arguments: {
        prompt: "fixture prompt",
        image: "/canonical/workspace/source.png",
        idempotencyKey
      }
    });
    expect(oneShotRequestInvocation({
      ...base,
      operation: "grok.generate_video",
      image: "/canonical/workspace/source.png",
      duration: 10
    }, idempotencyKey)).toEqual({
      toolName: "grok_generate_video",
      arguments: {
        prompt: "fixture prompt",
        image: "/canonical/workspace/source.png",
        duration: 10,
        idempotencyKey
      }
    });
  });

  it("rejects media-only option mismatches with the media operation in canonical output", async () => {
    const stdout: string[] = [];
    const code = await main([
      "run",
      "--provider", "codex",
      "--operation", "codex.generate_image",
      "--model", "gpt-test"
    ], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "image"
    });

    expect(code).toBe(2);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      operation: "codex_generate_image",
      provider: "codex",
      ok: false,
      code: "unsupported_field",
      message: expect.stringContaining("do not accept --model")
    });
  });

  it("returns canonical json and a nonzero exit for invalid run input", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await main(["run", "--provider", "codex"], {
      stdout: text => stdout.push(text),
      stderr: text => stderr.push(text),
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "  "
    });

    expect(code).toBe(2);
    expect(stderr).toEqual([]);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      contractVersion: "1.0", operation: "agent_run", provider: "codex", ok: false,
      code: "unsupported_field"
    });
  });

  it("reports a residual stdin transport failure as retryable", async () => {
    const stdout: string[] = [];
    const runOneShot = vi.fn();
    const code = await main(["run", "--provider", "codex"], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => {
        throw Object.assign(new Error("resource temporarily unavailable"), { code: "EAGAIN" });
      }
    }, {
      loadConfig: async () => ({
        path: "/tmp/config.json", loaded: false, valid: true, config: normalizeGatewayConfig({})
      }),
      startMcp: async () => undefined,
      runOneShot
    });

    expect(code).toBe(2);
    expect(runOneShot).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      operation: "agent_run",
      provider: "codex",
      ok: false,
      code: "provider_failure",
      retryable: true,
      message: expect.stringContaining("stdin transport failed")
    });
  });

  it("scopes one-shot discovery to the explicitly selected provider", () => {
    const config = normalizeGatewayConfig({
      version: 1,
      providers: {
        codex: { enabled: true, model: "gpt-test" },
        claude: { enabled: true },
        grok: { enabled: true },
        agy: { enabled: true }
      }
    });

    const scoped = providerScopedConfig(config, "codex", "gpt-5.6-sol", "high");

    expect(scoped.providers.codex).toMatchObject({
      enabled: true, model: "gpt-5.6-sol", effort: "high"
    });
    expect(scoped.providers.claude.enabled).toBe(false);
    expect(scoped.providers.grok.enabled).toBe(false);
    expect(scoped.providers.agy.enabled).toBe(false);
    expect(config.providers.claude.enabled).toBe(true);
  });

  it("adds the exact Grok X opt-in only to the scoped one-shot config", () => {
    const config = normalizeGatewayConfig({ tools: { enabled: [], disabled: [] } });

    const scoped = providerScopedConfig(config, "grok", undefined, undefined, "grok.x_search");

    expect(scoped.tools.enabled).toContain("grok.x_search");
    expect(config.tools.enabled).not.toContain("grok.x_search");
  });

  it("does not turn stable media operations into config opt-ins", () => {
    const config = normalizeGatewayConfig({ tools: { enabled: [], disabled: [] } });

    const scoped = providerScopedConfig(config, "grok", undefined, undefined, "grok.generate_video");

    expect(scoped.tools.enabled).toEqual([]);
  });

  it("unwraps canonical compact tool text when structuredContent is absent", () => {
    expect(canonicalPayloadFromToolResult({
      content: [{
        type: "text",
        text: JSON.stringify({
          contractVersion: "1.0",
          operation: "grok_x_search",
          provider: "grok",
          ok: false,
          code: "capability_unavailable"
        })
      }]
    })).toMatchObject({
      operation: "grok_x_search",
      provider: "grok",
      ok: false,
      code: "capability_unavailable"
    });
  });

  it("returns canonical json when a run option is missing its value", async () => {
    const stdout: string[] = [];
    const code = await main(["run", "--provider"], {
      stdout: text => stdout.push(text),
      stderr: () => undefined,
      env: {} as NodeJS.ProcessEnv,
      stdin: async () => "prompt"
    });

    expect(code).toBe(2);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      contractVersion: "1.0", operation: "agent_run", ok: false
    });
  });

  it("loads durable orphan recovery through the default doctor CLI path", { timeout: 30_000 }, async () => {
    const fixture = openFixtureStateStore();
    const directory = await mkdtemp(join(tmpdir(), "agent-cli-gateway-doctor-jobs-"));
    try {
      const repository = new JobRepository(fixture.store, { workerLeaseMs: 100 });
      const job = repository.create({
        operationSpec: {
          version: 1, operationId: "codex.request", provider: "codex", driverId: "codex.exec_review",
          routeDecisionId: "decision-doctor-cli", contextManifestId: "context-doctor-cli",
          policyRevision: "policy-doctor-cli", payloadId: "payload-doctor-cli", argumentDigest: "sha256:doctor-cli"
        },
        requestHash: "sha256:doctor-cli",
        sensitivity: "internal",
        payload: { prompt: "x" },
        locks: [{ type: "provider", key: "codex" }]
      });
      const claim = repository.claimQueued(job.jobId, "dispatcher-doctor");
      repository.exchangeForWorkerLease(job.jobId, claim.fence, "worker-doctor");
      repository.acquireLocks(job.jobId, claim.fence, "worker-doctor", [{ type: "provider", key: "codex" }]);
      repository.recordSpawnIntent(job.jobId, claim.fence, "worker-doctor");
      fixture.setNow("2026-07-11T00:00:00.101Z");
      repository.reconcile(job.jobId);

      const configPath = join(directory, "config.json");
      await writeFile(configPath, JSON.stringify({
        version: 1,
        stateBaseDir: fixture.directory,
        artifactBaseDir: join(directory, "artifacts")
      }), "utf8");
      const jsonOutput: string[] = [];
      await main(["doctor", "--json", "--config", configPath], {
        stdout: text => jsonOutput.push(text), stderr: () => undefined, env: {} as NodeJS.ProcessEnv
      });
      expect(JSON.parse(jsonOutput.join(""))).toMatchObject({
        jobRecovery: {
          operatorActionRequired: true,
          orphaned: [expect.objectContaining({
            jobId: job.jobId,
            quarantinedLocks: [expect.objectContaining({ type: "provider", key: "codex", quarantined: true })],
            guidance: expect.stringContaining("Inspect")
          })]
        }
      });

      const humanOutput: string[] = [];
      await main(["doctor", "--config", configPath], {
        stdout: text => humanOutput.push(text), stderr: () => undefined, env: {} as NodeJS.ProcessEnv
      });
      expect(humanOutput.join("\n")).toContain(job.jobId);
      expect(humanOutput.join("\n")).toContain("Inspect");
    } finally {
      fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("creates config through init without overwriting by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const path = join(dir, "config.json");
      const stdout: string[] = [];
      const first = await main(["init", "--config", path], {
        stdout: text => stdout.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      });
      const second = await main(["init", "--config", path], {
        stdout: text => stdout.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      });

      expect(first).toBe(0);
      expect(second).toBe(0);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1 });
      expect(stdout.join("")).toContain("already exists");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns structured json for malformed config with no stderr prose", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const path = join(dir, "config.json");
      await writeFile(path, "{", "utf8");
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await main(["doctor", "--json", "--config", path], {
        stdout: text => stdout.push(text),
        stderr: text => stderr.push(text),
        env: {} as NodeJS.ProcessEnv
      });

      expect(code).toBe(2);
      expect(stderr).toEqual([]);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        status: "runtime_error",
        config: {
          path,
          valid: false
        }
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns structured json for missing explicit config with no stderr prose", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const path = join(dir, "missing.json");
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await main(["doctor", "--json", "--config", path], {
        stdout: text => stdout.push(text),
        stderr: text => stderr.push(text),
        env: {} as NodeJS.ProcessEnv
      });

      expect(code).toBe(2);
      expect(stderr).toEqual([]);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        status: "runtime_error",
        config: {
          path,
          valid: false
        }
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing option values when the next token is another flag", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const path = join(dir, "config.json");
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await main(["init", "--config", "--force"], {
        stdout: text => stdout.push(text),
        stderr: text => stderr.push(text),
        env: {} as NodeJS.ProcessEnv
      });

      expect(code).toBe(2);
      expect(stdout).toEqual([]);
      expect(stderr.join("")).toContain("Missing value for --config");
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not write to stdout before or during zero-arg MCP startup", async () => {
    const events: string[] = [];
    const stdout: string[] = [];
    const deps: CliDependencies = {
      loadConfig: async () => ({
        path: "/tmp/config.json",
        loaded: false,
        valid: true,
        config: normalizeGatewayConfig({})
      }),
      startMcp: async ({ io }) => {
        events.push(`stdout:${stdout.length}`);
      }
    };
    const code = await main(
      [],
      {
        stdout: text => stdout.push(text),
        stderr: () => undefined,
        env: {} as NodeJS.ProcessEnv
      },
      deps
    );

    expect(code).toBe(0);
    expect(stdout).toEqual([]);
    expect(events).toEqual(["stdout:0"]);
  });

  it("treats a symlinked argv path as the CLI entrypoint", async () => {
    const cliModule = (await import("../src/cli.js")) as {
      isCliEntrypoint?: (moduleUrl: string, argvPath?: string) => boolean;
    };

    expect(cliModule.isCliEntrypoint).toEqual(expect.any(Function));

    const dir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-cli-"));
    try {
      const realCliPath = join(dir, "node_modules", "agent-cli-gateway", "dist", "cli.js");
      const binPath = join(dir, "node_modules", ".bin", "agent-cli-gateway");
      await mkdir(join(dir, "node_modules", "agent-cli-gateway", "dist"), { recursive: true });
      await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
      await writeFile(realCliPath, "#!/usr/bin/env node\n", "utf8");
      await symlink("../agent-cli-gateway/dist/cli.js", binPath);

      expect(cliModule.isCliEntrypoint?.(pathToFileURL(realCliPath).href, binPath)).toBe(true);
      expect(cliModule.isCliEntrypoint?.(pathToFileURL(realCliPath).href, undefined)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
