import { mkdtemp, mkdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  GROK_COMPAT_X_SEARCH_BINARY_SHA256,
  GROK_COMPAT_X_SEARCH_VERSION,
  assertGrokCompatXSearchHasSources,
  assertGrokCompatXSearchResultWithinTrace,
  assertGrokCompatXSearchRuntime,
  argvForGrokCompatXSearch,
  bindGrokCompatXSearch,
  ensureGrokCompatXSearchExecutionCwd,
  parseGrokCompatXSearchOutput,
  verifyGrokCompatXSearchTrace
} from "../../src/providers/drivers/grok/compatXSearch.js";
import { GROK_X_SEARCH_SCHEMA } from "../../src/providers/drivers/grok/xSearch.js";

const sessionId = "019f8d52-7964-79f3-9902-d837ce69a738";
const roots: string[] = [];

async function traceRoot(frames: unknown[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gateway-grok-x-trace-"));
  roots.push(root);
  const session = join(root, encodeURIComponent(process.cwd()), sessionId);
  await mkdir(session, { recursive: true });
  await writeFile(
    join(session, "chat_history.jsonl"),
    `${frames.map(frame => JSON.stringify(frame)).join("\n")}\n`,
    "utf8"
  );
  return root;
}

function backendCall(
  query = "bitcoin",
  limit: string | number = "3",
  mode: "Latest" | undefined = "Latest"
): unknown {
  return {
    type: "backend_tool_call",
    kind: {
      tool_type: "x_search",
      name: "x_keyword_search",
      input: JSON.stringify({ query, limit, ...(mode ? { mode } : {}) })
    }
  };
}

function output(url = "https://x.com/xai/status/123"): string {
  return [
    JSON.stringify({ type: "thought", data: "private reasoning stays private" }),
    JSON.stringify({ type: "text", data: "{\"query\":" }),
    JSON.stringify({
      type: "end",
      sessionId,
      structuredOutput: {
        query: "bitcoin",
        results: [{
          author: "@xai",
          text: "A current X result",
          url,
          timestamp: "2026-07-23T04:00:00Z"
        }]
      }
    })
  ].join("\n");
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("compatibility Grok native X search", () => {
  function snapshot(version: string, sha256: string) {
    return {
      providers: {
        grok: { binaryIdentity: { version, sha256 } }
      }
    } as Parameters<typeof assertGrokCompatXSearchRuntime>[0];
  }

  it("prepares a private Gateway-owned context outside the caller workspace", async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), "gateway-grok-x-state-"));
    const callerWorkspace = await mkdtemp(join(tmpdir(), "gateway-grok-x-workspace-"));
    roots.push(stateRoot, callerWorkspace);

    const executionCwd = ensureGrokCompatXSearchExecutionCwd(stateRoot, callerWorkspace);

    expect(executionCwd).toBe(await realpath(join(stateRoot, "grok-x-search-context")));
    expect((await stat(executionCwd)).mode & 0o777).toBe(0o700);
    expect(executionCwd).not.toBe(callerWorkspace);
  });

  it("rejects a relative state root nested within the canonical caller workspace", async () => {
    const callerWorkspace = await mkdtemp(join(process.cwd(), "gateway-grok-x-workspace-"));
    roots.push(callerWorkspace);
    const relativeStateRoot = join(relative(process.cwd(), callerWorkspace), "state");

    expect(() => ensureGrokCompatXSearchExecutionCwd(relativeStateRoot, callerWorkspace))
      .toThrowError(expect.objectContaining({
        code: "capability_unavailable",
        details: { reason: "isolation_context_invalid" }
      }));
  });

  it("rejects a symlinked isolated context", async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), "gateway-grok-x-state-"));
    const outside = await mkdtemp(join(tmpdir(), "gateway-grok-x-outside-"));
    roots.push(stateRoot, outside);
    await symlink(outside, join(stateRoot, "grok-x-search-context"));

    expect(() => ensureGrokCompatXSearchExecutionCwd(stateRoot, process.cwd()))
      .toThrow("isolated context is not a regular directory");
  });

  it("treats runtime identity drift as observable degradation in compatibility mode", () => {
    const check = assertGrokCompatXSearchRuntime(
      snapshot("grok 0.2.118", "a".repeat(64)),
      "compatibility"
    );

    expect(check.warnings).toEqual([
      expect.objectContaining({
        code: "grok_x_search_runtime_identity_drift",
        details: {
          mode: "compatibility",
          expectedVersion: GROK_COMPAT_X_SEARCH_VERSION,
          expectedSha256: GROK_COMPAT_X_SEARCH_BINARY_SHA256,
          actualVersion: "grok 0.2.118",
          actualSha256: "a".repeat(64)
        }
      })
    ]);
  });

  it("keeps exact runtime identity binding fail-closed in strict mode", () => {
    expect(() => assertGrokCompatXSearchRuntime(
      snapshot("grok 0.2.111 (future)", "b".repeat(64)),
      "strict"
    )).toThrow(
      `expected version=${GROK_COMPAT_X_SEARCH_VERSION} sha256=${GROK_COMPAT_X_SEARCH_BINARY_SHA256}`
    );
  });

  it("keeps an unavailable runtime identity diagnostic-only in compatibility mode", () => {
    const check = assertGrokCompatXSearchRuntime(undefined, "compatibility");

    expect(check.warnings).toEqual([
      expect.objectContaining({
        code: "grok_x_search_runtime_identity_unavailable",
        details: {
          mode: "compatibility",
          expectedVersion: GROK_COMPAT_X_SEARCH_VERSION,
          expectedSha256: GROK_COMPAT_X_SEARCH_BINARY_SHA256
        }
      })
    ]);
  });

  it("requires a discovered runtime identity in strict mode", () => {
    expect(() => assertGrokCompatXSearchRuntime(undefined, "strict"))
      .toThrow("requires a discovered CLI runtime identity");
  });

  it("bounds untrusted discovery identity text before public diagnostics", () => {
    const check = assertGrokCompatXSearchRuntime(
      snapshot(`grok future\n${"x".repeat(300)}`, "not-a-sha"),
      "compatibility"
    );

    expect(check.warnings[0]).toMatchObject({
      details: {
        actualVersion: "[invalid runtime version]",
        actualSha256: "[invalid runtime sha256]"
      }
    });
    expect(check.warnings[0]?.message).not.toContain("x".repeat(100));
    expect(check.warnings[0]?.message).not.toContain("\n");
    expect(check.warnings[0]?.message).not.toContain(GROK_COMPAT_X_SEARCH_VERSION);
    expect(check.warnings[0]?.message).not.toContain(GROK_COMPAT_X_SEARCH_BINARY_SHA256);
    expect(check.warnings[0]?.message).not.toContain("actual version");
  });

  it("permits Grok's native X wrappers while retaining X-only isolation", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const argv = argvForGrokCompatXSearch(binding);
    const prompt = argv[argv.indexOf("-p") + 1];
    const disallowed = argv[argv.indexOf("--disallowed-tools") + 1];

    expect(argv).toContain("--verbatim");
    expect(argv).not.toContain("--model");
    expect(argv).not.toContain("--json-schema");
    expect(prompt).not.toContain("fan-out");
    expect(prompt).toContain(JSON.stringify(GROK_X_SEARCH_SCHEMA));
    expect(prompt.endsWith(
      "After the native X tool result, return exactly one JSON object matching that schema with no Markdown."
    )).toBe(true);
    expect(argv).toEqual(expect.arrayContaining([
      "--output-format", "json", "--tools", "x_search", "--no-memory", "--no-subagents",
      "--deny", "MCPTool(*)", "--session-id", sessionId
    ]));
    expect(disallowed).toBe("Agent,run_terminal_cmd,search_replace");
    expect(disallowed).not.toContain("search_tool");
    expect(disallowed).not.toContain("use_tool");
  });

  it("accepts only a query-bound native x_search trace and X status sources", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const root = await traceRoot([{ type: "user", content: "fixture" }, backendCall()]);
    const parsed = parseGrokCompatXSearchOutput(output(), binding);

    expect(verifyGrokCompatXSearchTrace(binding, process.cwd(), parsed.terminalSessionId, root))
      .toMatchObject({ toolType: "x_search", query: "bitcoin", limit: 3, mode: "Latest" });
    expect(parsed.result).toMatchObject({
      query: "bitcoin",
      canSearchX: true,
      results: [{ url: "https://x.com/xai/status/123" }]
    });
  });

  it("treats the requested limit as an upper bound for one native call", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 20 }, sessionId);
    const root = await traceRoot([backendCall("bitcoin", "10")]);

    expect(verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root))
      .toMatchObject({ toolType: "x_search", query: "bitcoin", limit: 10, mode: "Latest" });
  });

  it("accepts the current Grok bounded same-parameter native fan-out", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 20 }, sessionId);
    const root = await traceRoot([
      backendCall("bitcoin", "2", undefined),
      backendCall("bitcoin", "2", undefined),
      backendCall("bitcoin", "2", undefined)
    ]);

    expect(verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root))
      .toMatchObject({
        toolType: "x_search",
        query: "bitcoin",
        limit: 2,
        mode: "Latest",
        nativeCallCount: 3
      });
  });

  it("rejects model output beyond the verified native-call capacity", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 20 }, sessionId);
    const root = await traceRoot([backendCall("bitcoin", "1")]);
    const trace = verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root);
    const parsed = parseGrokCompatXSearchOutput(JSON.stringify({
      query: "bitcoin",
      results: [
        { text: "first", url: "https://x.com/xai/status/123" },
        { text: "second", url: "https://x.com/xai/status/124" }
      ]
    }), binding);

    expect(() => assertGrokCompatXSearchResultWithinTrace(parsed.result, binding, trace))
      .toThrowError(expect.objectContaining({
        code: "protocol_incompatible",
        details: { reason: "result_count_exceeds_verified_native_capacity" }
      }));
  });

  it("rejects a fan-out when any native call changes parameters", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 20 }, sessionId);
    const root = await traceRoot([
      backendCall("bitcoin", "2", undefined),
      backendCall("bitcoin", "3", undefined)
    ]);

    let failure: unknown;
    try {
      verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "capability_unavailable",
      details: { reason: "native_fanout_parameter_mismatch" }
    });
  });

  it("rejects native fan-out above the bounded current-runtime allowance", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 20 }, sessionId);
    const root = await traceRoot([
      backendCall("bitcoin", "2", undefined),
      backendCall("bitcoin", "2", undefined),
      backendCall("bitcoin", "2", undefined),
      backendCall("bitcoin", "2", undefined)
    ]);

    expect(() => verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root))
      .toThrowError(expect.objectContaining({
        code: "capability_unavailable",
        details: { reason: "native_call_count_exceeded" }
      }));
  });

  it("rejects a native limit above the requested upper bound with a stable reason", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const root = await traceRoot([backendCall("bitcoin", "4")]);

    let failure: unknown;
    try {
      verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "capability_unavailable",
      details: { reason: "native_limit_out_of_bounds" }
    });
  });

  it("accepts direct closed business JSON", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const parsed = parseGrokCompatXSearchOutput(JSON.stringify({
      query: "bitcoin",
      results: [{
        author: "@xai",
        text: "A current X result",
        url: "https://x.com/xai/status/123",
        timestamp: "2026-07-24T04:00:00Z"
      }]
    }), binding);

    expect(parsed).toMatchObject({
      result: {
        query: "bitcoin",
        results: [{ url: "https://x.com/xai/status/123" }]
      }
    });
    expect(parsed.terminalSessionId).toBeUndefined();
  });

  it.each([
    {
      label: "changes the requested query",
      binding: bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId),
      source: {
        query: "ethereum",
        results: [{ text: "market", url: "https://x.com/a/status/123" }]
      },
      message: "did not preserve the bound query"
    },
    {
      label: "exceeds the requested result limit",
      binding: bindGrokCompatXSearch({ query: "bitcoin", limit: 1 }, sessionId),
      source: {
        query: "bitcoin",
        results: [
          { text: "first", url: "https://x.com/a/status/123" },
          { text: "second", url: "https://x.com/b/status/124" }
        ]
      },
      message: "result count exceeded the bound limit"
    }
  ])("rejects structured output that $label", ({ binding, source, message }) => {
    expect(() => parseGrokCompatXSearchOutput(JSON.stringify(source), binding)).toThrow(message);
  });

  it("uses authoritative structuredOutput over concatenated misleading envelope text", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const parsed = parseGrokCompatXSearchOutput(JSON.stringify({
      text: [
        JSON.stringify({ query: "wrong query", results: [] }),
        JSON.stringify({ query: "bitcoin", results: [{ text: "misleading", url: "https://x.com/a/status/124" }] })
      ].join(""),
      stopReason: "EndTurn",
      sessionId,
      requestId: "request-current-json",
      usage: { inputTokens: 10, outputTokens: 20 },
      futureBenignMetadata: { ignored: true },
      structuredOutput: {
        query: "bitcoin",
        results: [{ text: "authoritative", url: "https://x.com/a/status/123" }]
      }
    }), binding);

    expect(parsed.terminalSessionId).toBe(sessionId);
    expect(parsed.result.results).toEqual([
      { text: "authoritative", url: "https://x.com/a/status/123" }
    ]);
  });

  it("fails a present invalid structuredOutput instead of falling back to valid envelope text", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);

    expect(() => parseGrokCompatXSearchOutput(JSON.stringify({
      text: JSON.stringify({
        query: "bitcoin",
        results: [{ text: "legacy-looking valid text", url: "https://x.com/a/status/123" }]
      }),
      stopReason: "EndTurn",
      sessionId,
      structuredOutput: {
        query: "bitcoin",
        results: [{ text: "invalid authoritative URL", url: "https://example.com/not-x" }]
      }
    }), binding)).toThrow("not a unique X status URL");
  });

  it("accepts the current prose-prefixed envelope text when structuredOutput is absent", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const source = {
      query: "bitcoin",
      results: [{ text: "legacy text", url: "https://x.com/a/status/123" }]
    };
    const parsed = parseGrokCompatXSearchOutput(JSON.stringify({
      text: `The native X search completed successfully. ${JSON.stringify(source)}`,
      stopReason: "EndTurn",
      sessionId,
      requestId: "request-legacy-text"
    }), binding);

    expect(parsed.terminalSessionId).toBe(sessionId);
    expect(parsed.result.results).toEqual([
      { text: "legacy text", url: "https://x.com/a/status/123" }
    ]);
  });

  it("rejects multiple business JSON objects after a prose-prefixed envelope response", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const source = JSON.stringify({
      query: "bitcoin",
      results: [{ text: "duplicate candidate", url: "https://x.com/a/status/123" }]
    });

    expect(() => parseGrokCompatXSearchOutput(JSON.stringify({
      text: `The native X search completed successfully. ${source}${source}`,
      stopReason: "EndTurn",
      sessionId
    }), binding)).toThrow("envelope text is not valid business JSON");
  });

  it("accepts the legacy Grok end_turn stop reason", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const parsed = parseGrokCompatXSearchOutput(JSON.stringify({
      text: JSON.stringify({
        query: "bitcoin",
        results: [{ text: "market", url: "https://x.com/a/status/123" }]
      }),
      stopReason: "end_turn",
      sessionId
    }), binding);

    expect(parsed.terminalSessionId).toBe(sessionId);
  });

  it("accepts normal line breaks in X post text while retaining the closed result contract", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const parsed = parseGrokCompatXSearchOutput(JSON.stringify({
      text: JSON.stringify({
        query: "bitcoin",
        results: [{
          text: "first line\nsecond line",
          url: "https://x.com/a/status/123"
        }]
      }),
      stopReason: "EndTurn",
      sessionId
    }), binding);

    expect(parsed.result.results[0]?.text).toBe("first line\nsecond line");
  });

  it("still rejects NUL bytes in X post text", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);

    expect(() => parseGrokCompatXSearchOutput(JSON.stringify({
      text: JSON.stringify({
        query: "bitcoin",
        results: [{
          text: "unsafe\u0000text",
          url: "https://x.com/a/status/123"
        }]
      }),
      stopReason: "EndTurn",
      sessionId
    }), binding)).toThrow("result 0 text is invalid");
  });

  it("rejects a current Grok JSON envelope whose session is not the bound session", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);

    expect(() => parseGrokCompatXSearchOutput(JSON.stringify({
      text: "misleading text is never accepted before native session binding",
      stopReason: "EndTurn",
      sessionId: "11111111-1111-4111-8111-111111111111",
      requestId: "request-current-json",
      structuredOutput: {
        query: "bitcoin",
        results: [{ text: "valid but unbound", url: "https://x.com/a/status/123" }]
      }
    }), binding)).toThrow("terminal session id");
  });

  it("rejects legacy streaming output whose terminal session is not the bound session", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const output = [
      JSON.stringify({ type: "thought", data: "searching" }),
      JSON.stringify({
        type: "end",
        sessionId: "11111111-1111-4111-8111-111111111111",
        structuredOutput: {
          query: "bitcoin",
          results: [{ text: "market", url: "https://x.com/a/status/123" }]
        }
      })
    ].join("\n");

    expect(() => parseGrokCompatXSearchOutput(output, binding)).toThrow("terminal session id");
  });

  it.each([
    { label: "contains no JSON object", text: "not-json" },
    { label: "contains malformed JSON after prose", text: "Native X result: {\"query\":\"bitcoin\"" },
    {
      label: "contains trailing junk after one object",
      text: `${JSON.stringify({ query: "bitcoin", results: [] })} trailing junk`
    }
  ])("rejects a current Grok JSON envelope whose text $label", ({ text }) => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);

    expect(() => parseGrokCompatXSearchOutput(JSON.stringify({
      text,
      stopReason: "EndTurn",
      sessionId,
      requestId: "request-current-json"
    }), binding)).toThrow("envelope text");
  });

  it.each([
    { label: "missing", envelope: {} },
    { label: "non-terminal", envelope: { stopReason: "error" } }
  ])("rejects a current Grok JSON envelope with $label stopReason", ({ envelope }) => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);

    expect(() => parseGrokCompatXSearchOutput(JSON.stringify({
      text: JSON.stringify({
        query: "bitcoin",
        results: [{ text: "market", url: "https://x.com/a/status/123" }]
      }),
      sessionId,
      ...envelope
    }), binding)).toThrow("supported end-turn reason");
  });

  it("defers no-source failure until after native trace verification", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const parsed = parseGrokCompatXSearchOutput(
      JSON.stringify({ query: "bitcoin", results: [] }),
      binding
    );
    const root = await traceRoot([{ type: "assistant", content: "unsupported evidence" }]);

    expect(() => verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root))
      .toThrowError(expect.objectContaining({
        code: "capability_unavailable",
        details: { reason: "native_call_count_mismatch" }
      }));
    expect(() => assertGrokCompatXSearchHasSources(parsed.result))
      .toThrow("returned no X sources");
  });

  it("deduplicates X host aliases and query variants by status id", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);

    expect(() => parseGrokCompatXSearchOutput(JSON.stringify({
      query: "bitcoin",
      results: [
        {
          text: "first rendering",
          url: "https://x.com/xai/status/123?s=20"
        },
        {
          text: "same post through an alias",
          url: "https://www.twitter.com/xai/status/123?ref=duplicate"
        }
      ]
    }), binding)).toThrow("not a unique X status URL");
  });

  it("rejects a bounded fan-out containing a non-X backend tool call", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const root = await traceRoot([
      backendCall(),
      { type: "backend_tool_call", kind: { tool_type: "web_search", name: "web_search", input: "{}" } }
    ]);

    expect(() => verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root))
      .toThrow("solely native X search");
  });

  it("reports a stable reason when no native backend call was observed", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const root = await traceRoot([{ type: "assistant", content: "unsupported evidence" }]);

    let failure: unknown;
    try {
      verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "capability_unavailable",
      details: { reason: "native_call_count_mismatch" }
    });
  });

  it("rejects native calls that change the bound query", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const root = await traceRoot([backendCall("ethereum")]);

    expect(() => verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root))
      .toThrow("did not preserve the bound query");
  });

  it("rejects a trace reached through an ancestor symlink", async () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);
    const root = await mkdtemp(join(tmpdir(), "gateway-grok-x-root-"));
    const outside = await mkdtemp(join(tmpdir(), "gateway-grok-x-outside-"));
    roots.push(root, outside);
    const encodedCwd = encodeURIComponent(process.cwd());
    const outsideSession = join(outside, encodedCwd, sessionId);
    await mkdir(outsideSession, { recursive: true });
    await writeFile(
      join(outsideSession, "chat_history.jsonl"),
      `${JSON.stringify(backendCall())}\n`,
      "utf8"
    );
    await symlink(join(outside, encodedCwd), join(root, encodedCwd));

    expect(() => verifyGrokCompatXSearchTrace(binding, process.cwd(), sessionId, root))
      .toThrow("trace path contains a symbolic link");
  });

  it("rejects structured sources outside X status URLs", () => {
    const binding = bindGrokCompatXSearch({ query: "bitcoin", limit: 3 }, sessionId);

    expect(() => parseGrokCompatXSearchOutput(output("https://example.com/story"), binding))
      .toThrow("not a unique X status URL");
  });
});
