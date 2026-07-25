import { createHash } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildContext, ContextBuildError } from "../src/context/builder.js";
import { normalizeContextInput } from "../src/context/types.js";
import { selectContextMode } from "../src/context/selectMode.js";
import { normalizeExecutionPolicy } from "../src/policy/normalize.js";

const tempDirectories: string[] = [];

async function fixtureRoot(): Promise<{ base: string; root: string; source: string; outside: string }> {
  const base = await mkdtemp(join(tmpdir(), "agent-cli-gateway-context-"));
  tempDirectories.push(base);
  const root = join(base, "root");
  const outside = join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  const source = join(root, "source.ts");
  await writeFile(source, "first line\nsecond line\nthird line\n", "utf8");
  await writeFile(join(outside, "secret.ts"), "outside secret\n", "utf8");
  return { base, root, source, outside };
}

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe("deterministic context selection", () => {
  it.each([
    [{ sensitivity: "restricted" }, "task_only"],
    [{ sensitivity: "sensitive", continuationIntent: true, messages: ["m"] }, "task_only"],
    [{ sensitivity: "internal", continuationIntent: true, messages: ["m"] }, "handoff"],
    [{ sensitivity: "public", files: [{ path: "a.ts" }] }, "scoped"],
    [{ sensitivity: "internal" }, "task_only"]
  ] as const)("selects context deterministically for %o", (input, expected) => {
    expect(selectContextMode(normalizeContextInput({ task: "task", ...input }))).toBe(expected);
  });

  it("requires acknowledgement before sensitive explicit scoped transfer", () => {
    expect(() => normalizeContextInput({
      task: "task",
      sensitivity: "sensitive",
      mode: "scoped",
      summaries: ["caller supplied"]
    })).toThrow(/acknowledgeSensitiveTransfer/);
  });

  it.each([
    { task: "task", mode: "invalid" },
    { task: "task", sensitivity: "invalid" },
    { task: "task", constraints: "not-an-array" },
    { task: "task", roots: [1] },
    { task: "task", continuationIntent: "true" },
    { task: "task", summaries: [{ content: "summary", unknown: true }] },
    { task: "task", files: [{ path: "a.ts", range: { startLine: 1, endLine: 1, unknown: true } }] },
    { task: "task", unknown: true }
  ])("rejects invalid context input before mode selection: %o", input => {
    expect(() => normalizeContextInput(input as never)).toThrow();
  });
});

describe("deterministic context budget and manifest", () => {
  it("omits optional inputs whole in caller order without truncation", async () => {
    const result = await buildContext(normalizeContextInput({
      task: "task",
      mode: "scoped",
      budgetBytes: 72,
      summaries: [
        { content: "first optional input", optional: true },
        { content: "second optional input is intentionally much longer", optional: true }
      ]
    }));

    expect(result.payload).toContain("first optional input");
    expect(result.payload).not.toContain("second optional input");
    expect(result.payload).not.toContain("...");
    expect(result.manifest.omitted).toEqual([{ kind: "summary", index: 1, reason: "budget" }]);
  });

  it("fails when required task and constraints exceed the canonical UTF-8 budget", async () => {
    await expect(buildContext(normalizeContextInput({
      task: "required task",
      constraints: ["required constraint"],
      budgetBytes: 1
    }))).rejects.toMatchObject<Partial<ContextBuildError>>({ code: "context_budget_exceeded" });
  });

  it("fails explicit modes when a non-optional selected input exceeds the budget", async () => {
    await expect(buildContext(normalizeContextInput({
      task: "task",
      mode: "scoped",
      budgetBytes: 16,
      summaries: ["non optional selected input"]
    }))).rejects.toMatchObject<Partial<ContextBuildError>>({ code: "context_budget_exceeded" });
  });

  it("downshifts auto handoff through scoped to task-only rather than truncating", async () => {
    const result = await buildContext(normalizeContextInput({
      task: "task",
      mode: "auto",
      budgetBytes: 48,
      continuationIntent: true,
      summaries: ["summary that cannot fit in the selected auto budget"],
      messages: ["message that also cannot fit in the selected auto budget"]
    }));

    expect(result.manifest.selectedMode).toBe("task_only");
    expect(result.manifest.downshifts).toEqual(["scoped", "task_only"]);
    expect(result.payload).not.toContain("summary that cannot fit");
    expect(result.payload).not.toContain("message that also cannot fit");
  });

  it("accounts for UTF-8 bytes after validation", async () => {
    const result = await buildContext(normalizeContextInput({ task: "é", budgetBytes: 64 }));

    expect(result.manifest.byteCount).toBe(Buffer.byteLength(result.payload, "utf8"));
    expect(result.manifest.byteCount).toBeGreaterThan("é".length);
  });

  it("records canonical file metadata without persisting file content in the manifest", async () => {
    const { root, source } = await fixtureRoot();
    const result = await buildContext(normalizeContextInput({
      task: "inspect",
      mode: "scoped",
      roots: [root],
      files: [{ path: source, range: { startLine: 2, endLine: 2 } }]
    }));

    expect(result.payload).toContain("second line");
    expect(result.payload).not.toContain("first line");
    expect(result.manifest.canonicalRoots).toEqual([await realpath(root)]);
    const selectedContent = "second line";
    expect(result.manifest.files).toEqual([expect.objectContaining({
      path: await realpath(source),
      range: { startLine: 2, endLine: 2 },
      digest: createHash("sha256").update(selectedContent, "utf8").digest("hex"),
      byteCount: Buffer.byteLength(selectedContent, "utf8")
    })]);
    expect(JSON.stringify(result.manifest)).not.toContain("second line");
  });

  it("records only the caller-supplied normalized access profile", async () => {
    const accessProfile = normalizeExecutionPolicy({ workspaceScope: "none" });
    const result = await buildContext(normalizeContextInput({ task: "task", accessProfile }));

    expect(result.manifest.accessProfile).toEqual(accessProfile);
  });

  it("records mandatory access, persistence, and metadata-only handoff inputs", async () => {
    const accessProfile = normalizeExecutionPolicy({
      inputMaterialization: "reference",
      gatewayPersistenceMode: "ephemeral",
      context: { mode: "handoff", budgetBytes: 262_144 }
    });
    const result = await buildContext(normalizeContextInput({
      task: "handoff",
      mode: "handoff",
      accessProfile,
      messages: [{ content: "private message body", reference: "message:caller-1" }],
      artifacts: [{ content: "private artifact body", reference: "artifact:caller-1" }]
    }));

    expect(result.manifest).toMatchObject({
      accessProfile,
      inputMaterialization: "reference",
      persistence: {
        gatewayPersistence: "ephemeral",
        providerLocalPersistencePolicy: "native",
        providerServiceRetentionPolicy: "accept_provider_terms"
      },
      messages: [{
        reference: "message:caller-1",
        digest: createHash("sha256").update("private message body", "utf8").digest("hex"),
        byteCount: Buffer.byteLength("private message body", "utf8")
      }],
      artifacts: [{
        reference: "artifact:caller-1",
        digest: createHash("sha256").update("private artifact body", "utf8").digest("hex"),
        byteCount: Buffer.byteLength("private artifact body", "utf8")
      }]
    });
    expect(JSON.stringify(result.manifest)).not.toContain("private message body");
    expect(JSON.stringify(result.manifest)).not.toContain("private artifact body");
  });

  it("normalizes a required default access profile and persistence decision", async () => {
    const result = await buildContext(normalizeContextInput({ task: "task" }));

    expect(result.manifest.accessProfile).toBeDefined();
    expect(result.manifest.persistence).toBeDefined();
    expect(result.manifest.inputMaterialization).toBe("snapshot");
  });

  it("derives the default access profile from an auto handoff's top-level policy", async () => {
    const result = await buildContext(normalizeContextInput({
      task: "handoff",
      continuationIntent: true,
      messages: ["caller supplied message"],
      budgetBytes: 512
    }));

    expect(result.manifest).toMatchObject({
      selectedMode: "handoff",
      accessProfile: {
        sensitivity: "internal",
        continuationIntent: true,
        context: { mode: "auto", budgetBytes: 512 }
      }
    });
  });

  it.each([
    [{ sensitivity: "sensitive" }, normalizeExecutionPolicy({ sensitivity: "internal" })],
    [{ continuationIntent: true }, normalizeExecutionPolicy({ continuationIntent: false })],
    [{ mode: "scoped" }, normalizeExecutionPolicy({ context: { mode: "auto" } })],
    [{ budgetBytes: 512 }, normalizeExecutionPolicy({ context: { budgetBytes: 256 } })]
  ] as const)("rejects a caller profile that conflicts with top-level %o", (input, accessProfile) => {
    expect(() => normalizeContextInput({ task: "task", ...input, accessProfile })).toThrow();
  });
});

describe("canonical context paths", () => {
  it("rejects a symlink that resolves outside every canonical root", async () => {
    const { root, outside } = await fixtureRoot();
    const linked = join(root, "escape.ts");
    await symlink(join(outside, "secret.ts"), linked);

    await expect(buildContext(normalizeContextInput({
      task: "inspect",
      mode: "scoped",
      roots: [root],
      files: [{ path: linked }]
    }))).rejects.toMatchObject<Partial<ContextBuildError>>({ code: "context_path_outside_root" });
  });

  it("rejects selected files outside every canonical root", async () => {
    const { root, outside } = await fixtureRoot();

    await expect(buildContext(normalizeContextInput({
      task: "inspect",
      mode: "scoped",
      roots: [root],
      files: [{ path: join(outside, "secret.ts") }]
    }))).rejects.toMatchObject<Partial<ContextBuildError>>({ code: "context_path_outside_root" });
  });

  it("rejects root-prefix collisions after canonical path resolution", async () => {
    const { base, root } = await fixtureRoot();
    const prefixCollision = join(base, "root-other");
    await mkdir(prefixCollision);
    const source = join(prefixCollision, "source.ts");
    await writeFile(source, "prefix collision\n", "utf8");

    await expect(buildContext(normalizeContextInput({
      task: "inspect",
      mode: "scoped",
      roots: [root],
      files: [{ path: source }]
    }))).rejects.toMatchObject<Partial<ContextBuildError>>({ code: "context_path_outside_root" });
  });

  it("rejects nonexistent selected files with a context error", async () => {
    const { root } = await fixtureRoot();

    await expect(buildContext(normalizeContextInput({
      task: "inspect",
      mode: "scoped",
      roots: [root],
      files: [{ path: join(root, "missing.ts") }]
    }))).rejects.toMatchObject<Partial<ContextBuildError>>({ code: "context_path_not_found" });
  });

  it("rejects invalid file ranges during normalization", async () => {
    const { source } = await fixtureRoot();

    expect(() => normalizeContextInput({
      task: "inspect",
      mode: "scoped",
      files: [{ path: source, range: { startLine: 3, endLine: 2 } }]
    })).toThrow();
  });
});
