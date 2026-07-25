import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ArtifactStore, type NormalizedArtifactManifest } from "../src/artifacts/store.js";

describe("artifact store", () => {
  it("creates a secure run directory and writes a normalized manifest", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "agent-cli-gateway-artifacts-"));
    try {
      const store = new ArtifactStore({ baseDir });
      const run = await store.createRun("request-1");
      const manifest: NormalizedArtifactManifest = {
        version: 1,
        manifestId: "request-1",
        invocation: {
          provider: "claude",
          operation: "claude.request",
          driverRevision: "driver-r1",
          cwdIdentity: "sha256:cwd",
          policyRevisions: { catalog: "catalog-r1", router: "router-r1", policy: "policy-r1" },
          argumentHashes: { prompt: "sha256:prompt" }
        },
        result: { ok: true, text: "ok" }
      };

      await store.writeManifest(run, manifest);

      expect(JSON.parse(await readFile(run.manifestPath, "utf8"))).toEqual(manifest);
      expect((await lstat(run.manifestPath)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });
});
