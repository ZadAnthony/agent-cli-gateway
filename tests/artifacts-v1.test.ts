import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { NormalizedArtifactManifest } from "../src/artifacts/store.js";
import { callRequestTool } from "../src/tools/requestTools.js";
import type { CompletedProcess, PreparedCommand } from "../src/types.js";

const roots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gateway-artifacts-v1-"));
  roots.push(root);
  return root;
}

function manifest(manifestId = "manifest-1"): NormalizedArtifactManifest {
  return {
    version: 1,
    manifestId,
    invocation: {
      provider: "grok",
      operation: "grok.request",
      driverRevision: "driver-r1",
      cwdIdentity: "sha256:cwd",
      policyRevisions: { catalog: "catalog-r1", router: "router-r1", policy: "policy-r1" },
      argumentHashes: { prompt: "sha256:prompt" }
    },
    result: { ok: true, text: "public" }
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("ArtifactStore v1", () => {
  it("atomically writes only normalized manifests with 0700 directories and 0600 files", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const baseDir = join(await tempRoot(), "artifacts");
    const store = new ArtifactStore({ baseDir });
    const run = await store.createRun("manifest-1");
    await store.writeManifest(run, manifest());

    expect((await lstat(baseDir)).mode & 0o777).toBe(0o700);
    expect((await lstat(run.runDir)).mode & 0o777).toBe(0o700);
    expect((await lstat(run.manifestPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(run.manifestPath, "utf8"))).toEqual(manifest());
    expect((await readdir(run.runDir)).some(name => name.includes(".tmp-"))).toBe(false);
  });

  it("rejects unknown, private, nested, renamed, raw command, and raw stream fields", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const store = new ArtifactStore({ baseDir: join(await tempRoot(), "artifacts") });
    const run = await store.createRun("manifest-unknown");
    for (const extra of [
      { argv: ["--secret"] },
      { stdout: "STDOUT_CANARY" },
      { stderr: "STDERR_CANARY" },
      { providerEnvelope: { thought: "THOUGHT_CANARY" } },
      { command: { executable: "grok" } },
      { futureField: "UNKNOWN_CANARY" }
    ]) {
      await expect(store.writeManifest(run, { ...manifest("manifest-unknown"), ...extra } as NormalizedArtifactManifest))
        .rejects.toMatchObject({ code: "invalid_manifest" });
    }
  });

  it("redacts known secrets before the manifest is serialized", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const store = new ArtifactStore({
      baseDir: join(await tempRoot(), "artifacts"),
      knownSecrets: ["TOKEN_CANARY"]
    });
    const run = await store.createRun("manifest-secret");
    await store.writeManifest(run, {
      ...manifest("manifest-secret"),
      result: { ok: true, text: "prefix-TOKEN_CANARY-suffix" }
    });
    expect(await readFile(run.manifestPath, "utf8")).not.toContain("TOKEN_CANARY");
  });

  it("rejects symlinked roots and run directories", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const root = await tempRoot();
    const target = join(root, "target");
    const linked = join(root, "linked");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, linked);
    await expect(new ArtifactStore({ baseDir: linked }).createRun("manifest-symlink"))
      .rejects.toMatchObject({ code: "symlink_rejected" });

    const realBase = join(root, "real-base");
    const store = new ArtifactStore({ baseDir: realBase });
    const run = await store.createRun("manifest-run-symlink");
    await rm(run.stagingDir, { recursive: true });
    await symlink(target, run.stagingDir);
    await expect(store.writeManifest(run, manifest("manifest-run-symlink")))
      .rejects.toMatchObject({ code: "symlink_rejected" });
  });

  it("cleans a temporary file when interrupted before rename and leaves no final file", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const baseDir = join(await tempRoot(), "artifacts");
    const store = new ArtifactStore({
      baseDir,
      hooks: { beforeRename: () => { throw new Error("simulated crash"); } }
    });
    const run = await store.createRun("manifest-crash");
    await expect(store.writeManifest(run, manifest("manifest-crash"))).rejects.toThrow("simulated crash");
    await expect(lstat(run.runDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("returns a typed cleanup failure when temporary cleanup cannot complete", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const baseDir = join(await tempRoot(), "artifacts");
    const store = new ArtifactStore({
      baseDir,
      hooks: {
        beforeRename: async context => {
          await chmod(context.directory, 0o500);
          throw new Error("simulated crash");
        },
        beforeCleanup: () => { throw new Error("simulated cleanup failure"); }
      }
    });
    const run = await store.createRun("manifest-cleanup");
    await expect(store.writeManifest(run, manifest("manifest-cleanup")))
      .rejects.toEqual(expect.objectContaining({ code: "cleanup_failed", name: "ArtifactStoreError" }));
    await chmod(run.stagingDir, 0o700);
  });

  it("validates media names, size, declared type, and magic bytes", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const store = new ArtifactStore({ baseDir: join(await tempRoot(), "artifacts"), maxMediaBytes: 16 });
    const run = await store.createRun("manifest-media");
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const metadata = {
      originOperation: "grok.generate_image",
      createdAt: "2026-07-11T00:00:00.000Z",
      retentionClass: "internal" as const
    };
    await expect(store.writeMedia(run, { fileName: "../escape.png", mediaType: "image/png", bytes: png, ...metadata }))
      .rejects.toMatchObject({ code: "invalid_path" });
    await expect(store.writeMedia(run, {
      fileName: "wrong.png", mediaType: "image/png", bytes: Uint8Array.from([1, 2, 3]), ...metadata
    }))
      .rejects.toMatchObject({ code: "invalid_media" });
    await expect(store.writeMedia(run, {
      fileName: "large.png", mediaType: "image/png", bytes: new Uint8Array(17), ...metadata
    }))
      .rejects.toMatchObject({ code: "media_too_large" });
    const media = await store.writeMedia(run, { fileName: "image.png", mediaType: "image/png", bytes: png, ...metadata });
    await store.writeManifest(run, { ...manifest("manifest-media"), media: [media] });
    expect((await lstat(join(run.runDir, media.path))).mode & 0o777).toBe(0o600);
  });

  it("publishes media body and complete provenance manifest with one atomic run commit", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const store = new ArtifactStore({ baseDir: join(await tempRoot(), "atomic-media") });
    const run = await store.createRun("manifest-atomic-media");
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const media = await store.writeMedia(run, {
      fileName: "image.png",
      mediaType: "image/png",
      bytes: png,
      originOperation: "grok.generate_image",
      createdAt: "2026-07-11T00:00:00.000Z",
      retentionClass: "sensitive"
    });

    await expect(lstat(join(run.runDir, "media", "image.png"))).rejects.toMatchObject({ code: "ENOENT" });
    await store.writeManifest(run, { ...manifest("manifest-atomic-media"), media: [media] });

    expect(media).toEqual({
      path: "media/image.png",
      declaredMime: "image/png",
      verifiedMime: "image/png",
      size: png.byteLength,
      sha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      originOperation: "grok.generate_image",
      createdAt: "2026-07-11T00:00:00.000Z",
      retentionClass: "sensitive"
    });
    expect(JSON.parse(await readFile(run.manifestPath, "utf8"))).toMatchObject({ media: [media] });
    expect(await readFile(join(run.runDir, media.path))).toEqual(Buffer.from(png));
  });

  it("rejects publication when a staged media body is absent from the manifest", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const store = new ArtifactStore({ baseDir: join(await tempRoot(), "orphan-media") });
    const run = await store.createRun("manifest-orphan-media");
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await store.writeMedia(run, {
      fileName: "orphan.png",
      mediaType: "image/png",
      bytes: png,
      originOperation: "grok.generate_image",
      createdAt: "2026-07-11T00:00:00.000Z",
      retentionClass: "sensitive"
    });

    await expect(store.writeManifest(run, manifest("manifest-orphan-media")))
      .rejects.toMatchObject({ code: "invalid_manifest" });
    await expect(lstat(run.runDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an exact known secret embedded in validated media bytes", async () => {
    const { ArtifactStore } = await import("../src/artifacts/store.js");
    const store = new ArtifactStore({
      baseDir: join(await tempRoot(), "secret-media"),
      knownSecrets: ["TOKEN_CANARY"]
    });
    const run = await store.createRun("manifest-secret-media");
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("TOKEN_CANARY")
    ]);
    await expect(store.writeMedia(run, {
      fileName: "secret.png",
      mediaType: "image/png",
      bytes,
      originOperation: "grok.generate_image",
      createdAt: "2026-07-11T00:00:00.000Z",
      retentionClass: "sensitive"
    }))
      .rejects.toMatchObject({ code: "invalid_media" });
  });

  it("does not persist request args, argv, stdout, stderr, or raw Grok envelopes", async () => {
    const baseDir = join(await tempRoot(), "request-tool");
    const command: PreparedCommand = {
      executable: "grok", argv: ["-p", "PROMPT_CANARY"], cwd: "/tmp",
      timeoutMs: 100, expectedOutputFormat: "json"
    };
    const completed: CompletedProcess = {
      command, exitCode: 0, signal: null,
      stdout: JSON.stringify({
        structuredOutput: {
          answer: "public",
          thought: "STRUCTURED_THOUGHT_CANARY",
          futurePrivateField: "STRUCTURED_UNKNOWN_CANARY"
        },
        thought: "THOUGHT_CANARY"
      }),
      stderr: "STDERR_CANARY", stdoutTruncated: false, stderrTruncated: false,
      durationMs: 1, timedOut: false
    };

    const result = await callRequestTool("grok_request", { prompt: "PROMPT_CANARY" }, {
      artifactBaseDir: baseDir,
      knownSecrets: ["TOKEN_CANARY"],
      runner: async () => completed
    });

    const persisted = await readTree(baseDir);
    const response = result.structuredContent as {
      metadata: { artifacts: { manifestPath: string } };
    };
    const manifest = JSON.parse(await readFile(response.metadata.artifacts.manifestPath, "utf8"));
    expect(result.isError).toBeUndefined();
    expect(manifest.result).toEqual({ ok: true, structured: { answer: "public" } });
    expect(persisted).toContain("\"manifestId\"");
    expect(persisted).not.toMatch(
      /PROMPT_CANARY|THOUGHT_CANARY|STRUCTURED_THOUGHT_CANARY|STRUCTURED_UNKNOWN_CANARY|STDERR_CANARY|structuredOutput|"argv"|"stdout"|"stderr"/
    );
  });

  it("redacts exact known secrets from runner errors before response serialization", async () => {
    const baseDir = join(await tempRoot(), "runner-error");
    const result = await callRequestTool("claude_request", { prompt: "public" }, {
      artifactBaseDir: baseDir,
      knownSecrets: ["TOKEN_CANARY"],
      runner: async () => { throw new Error("provider failed with TOKEN_CANARY"); }
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.type === "text" ? result.content[0].text : "").not.toContain("TOKEN_CANARY");
  });
});

async function readTree(root: string): Promise<string> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter(entry => entry.isFile());
  return (await Promise.all(files.map(entry => readFile(join(entry.parentPath, entry.name), "utf8")))).join("\n");
}
