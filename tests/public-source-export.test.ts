import { execFileSync } from "node:child_process";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  exportPublicSource,
  loadPublicSourceContract,
  publicPathAllowed
} from "../scripts/export-public-source.mjs";
import { generatePublicRootManifest } from "../scripts/generate-public-root-manifest.mjs";
import { scanPublicText, verifyPublicSource } from "../scripts/verify-public-source.mjs";

const contractPath = new URL("../scripts/public-source-manifest.json", import.meta.url);

async function createGitFixture(files: Record<string, string>) {
  const temp = await mkdtemp(join(tmpdir(), "gateway-public-export-"));
  const root = join(temp, "private");
  await mkdir(root, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Public Export Fixture"], { cwd: root });
  execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: root });
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "fixture"], { cwd: root });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  return { temp, root, commit };
}

async function exportFixture() {
  const fixture = await createGitFixture({
    "README.md": "public fixture\n",
    "src/cli.ts": "export const fixture = true;\n",
    "docs/internal/private.md": "private fixture\n"
  });
  const output = join(fixture.temp, "public");
  const sourceManifestPath = join(fixture.temp, "source-manifest.json");
  await exportPublicSource({
    repoRoot: resolve(fixture.root),
    commit: fixture.commit,
    output: resolve(output),
    manifestPath: resolve(sourceManifestPath)
  });
  const publicManifestPath = join(output, "docs/acceptance/public-source-root.json");
  await generatePublicRootManifest({
    root: resolve(output),
    sourceManifestPath: resolve(sourceManifestPath),
    manifestPath: resolve(publicManifestPath)
  });
  return { ...fixture, output, sourceManifestPath, publicManifestPath };
}

function initializePublicRepository(root: string) {
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Public Export Fixture"], { cwd: root });
  execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "Initial open-source release"], { cwd: root });
}

describe("public source contract", () => {
  it("allows only explicit public source paths", async () => {
    const contract = await loadPublicSourceContract(contractPath);
    expect(publicPathAllowed("src/cli.ts", contract)).toBe(true);
    expect(publicPathAllowed("tests/release.test.ts", contract)).toBe(true);
    expect(publicPathAllowed("docs/COMPATIBILITY.md", contract)).toBe(true);
    expect(publicPathAllowed(".github/workflows/ci.yml", contract)).toBe(true);
    expect(publicPathAllowed("docs/internal/private.md", contract)).toBe(false);
    expect(publicPathAllowed("docs/acceptance/native-surface/matrix.json", contract)).toBe(false);
    expect(publicPathAllowed("tests/surface-matrix.test.ts", contract)).toBe(false);
    expect(publicPathAllowed("dist/cli.js", contract)).toBe(false);
    expect(publicPathAllowed("agent-cli-gateway-0.1.0.tgz", contract)).toBe(false);
    expect(publicPathAllowed("new-unreviewed-root-file.txt", contract)).toBe(false);
  });

  it("pins Gitleaks without a broad allowlist", async () => {
    const contract = await loadPublicSourceContract(contractPath);
    expect(contract.scanner.gitleaksVersion).toBe("8.30.1");
    const config = await readFile(new URL("../.gitleaks.toml", import.meta.url), "utf8");
    expect(config).toContain("useDefault = true");
    expect(config).not.toMatch(/\[\[allowlists\]\]/u);
    const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    expect(workflow).toContain("GITLEAKS_VERSION: 8.30.1");
    expect(workflow).toContain(
      "GITLEAKS_LINUX_X64_SHA256: 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"
    );
    expect(workflow).toContain("npm run scan:secrets:git");
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.["scan:secrets:git"]).toContain("gitleaks git");
    expect(pkg.scripts?.["scan:secrets:dir"]).toContain("gitleaks dir");
    expect(pkg.scripts?.test).not.toContain("gitleaks");
  });

  it("keeps the public release regression independent of private surface evidence", async () => {
    const releaseTest = await readFile(new URL("./release.test.ts", import.meta.url), "utf8");
    expect(releaseTest).not.toContain("../src/surface/verify.js");
    expect(releaseTest).not.toContain("../src/surface/toolContract.js");
  });
});

describe("commit-only public export", () => {
  it("exports committed allowlisted blobs and ignores private or working-tree content", async () => {
    const fixture = await createGitFixture({
      "README.md": "committed\n",
      "src/cli.ts": "export const value = 1;\n",
      "docs/internal/private.md": "private\n"
    });
    await writeFile(join(fixture.root, "src/cli.ts"), "uncommitted\n");
    await writeFile(join(fixture.root, "untracked.txt"), "untracked\n");
    const output = join(fixture.temp, "public");
    const manifestPath = join(fixture.temp, "manifest.json");

    const manifest = await exportPublicSource({
      repoRoot: resolve(fixture.root),
      commit: fixture.commit,
      output: resolve(output),
      manifestPath: resolve(manifestPath)
    });

    expect(await readFile(join(output, "src/cli.ts"), "utf8")).toBe("export const value = 1;\n");
    expect(manifest.files.map(file => file.path)).toEqual(["README.md", "src/cli.ts"]);
    expect(JSON.parse(await readFile(manifestPath, "utf8")).sourceCommit).toBe(fixture.commit);
  });

  it("rejects non-empty output directories and tracked symlinks", async () => {
    const fixture = await createGitFixture({ "README.md": "fixture\n" });
    const nonEmpty = join(fixture.temp, "non-empty");
    await mkdir(nonEmpty);
    await writeFile(join(nonEmpty, "keep"), "keep\n");
    await expect(exportPublicSource({
      repoRoot: resolve(fixture.root),
      commit: fixture.commit,
      output: resolve(nonEmpty),
      manifestPath: resolve(join(fixture.temp, "non-empty.json"))
    })).rejects.toThrow(/empty/u);

    await mkdir(join(fixture.root, "src"), { recursive: true });
    await symlink("../README.md", join(fixture.root, "src/README-link.ts"));
    execFileSync("git", ["add", "src/README-link.ts"], { cwd: fixture.root });
    execFileSync("git", ["commit", "-m", "symlink"], { cwd: fixture.root });
    const symlinkCommit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: fixture.root,
      encoding: "utf8"
    }).trim();
    await expect(exportPublicSource({
      repoRoot: resolve(fixture.root),
      commit: symlinkCommit,
      output: resolve(join(fixture.temp, "symlink-output")),
      manifestPath: resolve(join(fixture.temp, "symlink.json"))
    })).rejects.toThrow(/symlink/u);
  });
});

describe("public root verification", () => {
  it("accepts exact bytes and rejects tampering or extra files", async () => {
    const fixture = await exportFixture();
    await expect(verifyPublicSource({
      root: resolve(fixture.output),
      manifestPath: resolve(fixture.publicManifestPath),
      requireGitRoot: false
    })).resolves.toBeUndefined();

    await writeFile(join(fixture.output, "src/cli.ts"), "tampered\n");
    await expect(verifyPublicSource({
      root: resolve(fixture.output),
      manifestPath: resolve(fixture.publicManifestPath),
      requireGitRoot: false
    })).rejects.toThrow(/sha256/u);

    const extra = await exportFixture();
    await writeFile(join(extra.output, "extra.txt"), "extra\n");
    await expect(verifyPublicSource({
      root: resolve(extra.output),
      manifestPath: resolve(extra.publicManifestPath),
      requireGitRoot: false
    })).rejects.toThrow(/missing or extra/u);
  });

  it("rejects personal host paths without embedding one in public test source", async () => {
    const fixture = await exportFixture();
    const macPath = ["", "Users", "private-user", "secret"].join("/");
    await appendFile(join(fixture.output, "README.md"), macPath);
    await expect(scanPublicText(fixture.output)).rejects.toThrow(/user home path/u);
  });

  it("rejects high-signal tokens without flagging ordinary task identifiers", async () => {
    const fixture = await exportFixture();
    await appendFile(join(fixture.output, "README.md"), "task-17-report\n");
    await expect(scanPublicText(fixture.output)).resolves.toBeUndefined();
    const token = ["sk", "A".repeat(24)].join("-");
    await appendFile(join(fixture.output, "README.md"), token);
    await expect(scanPublicText(fixture.output)).rejects.toThrow(/access token/u);
  });

  it("rejects NUL, UTF-16, and invalid UTF-8 public files", async () => {
    const nul = await exportFixture();
    await writeFile(join(nul.output, "README.md"), Buffer.from([0x70, 0x00, 0x71]));
    await expect(scanPublicText(nul.output)).rejects.toThrow(/NUL byte/u);

    const utf16 = await exportFixture();
    await writeFile(join(utf16.output, "README.md"), Buffer.from("private text", "utf16le"));
    await expect(scanPublicText(utf16.output)).rejects.toThrow(/NUL byte/u);

    const invalid = await exportFixture();
    await writeFile(join(invalid.output, "README.md"), Buffer.from([0xc3, 0x28]));
    await expect(scanPublicText(invalid.output)).rejects.toThrow(/Invalid UTF-8/u);
  });

  it("requires a clean main repository with one parentless commit", async () => {
    const fixture = await exportFixture();
    initializePublicRepository(fixture.output);

    await expect(verifyPublicSource({
      root: resolve(fixture.output),
      manifestPath: resolve(fixture.publicManifestPath),
      requireGitRoot: true
    })).resolves.toBeUndefined();

    execFileSync("git", ["commit", "--allow-empty", "-m", "second"], { cwd: fixture.output });
    await expect(verifyPublicSource({
      root: resolve(fixture.output),
      manifestPath: resolve(fixture.publicManifestPath),
      requireGitRoot: true
    })).rejects.toThrow(/no parent|exactly one commit/u);
  });

  it("rejects shallow history even when rev-list exposes only one commit", async () => {
    const fixture = await exportFixture();
    initializePublicRepository(fixture.output);
    execFileSync("git", ["commit", "--allow-empty", "-m", "hidden parent"], { cwd: fixture.output });
    const shallow = join(fixture.temp, "shallow");
    execFileSync("git", ["clone", "--depth", "1", `file://${fixture.output}`, shallow]);

    await expect(verifyPublicSource({
      root: resolve(shallow),
      manifestPath: resolve(join(shallow, "docs/acceptance/public-source-root.json")),
      requireGitRoot: true
    })).rejects.toThrow(/must not be shallow/u);
  });

  it("rejects hidden refs and unreachable Git objects", async () => {
    const hiddenRef = await exportFixture();
    initializePublicRepository(hiddenRef.output);
    execFileSync("git", ["update-ref", "refs/notes/review", "HEAD"], { cwd: hiddenRef.output });
    await expect(verifyPublicSource({
      root: resolve(hiddenRef.output),
      manifestPath: resolve(hiddenRef.publicManifestPath),
      requireGitRoot: true
    })).rejects.toThrow(/unexpected refs/u);

    const unreachable = await exportFixture();
    initializePublicRepository(unreachable.output);
    execFileSync("git", ["commit", "--allow-empty", "-m", "unreachable"], { cwd: unreachable.output });
    execFileSync("git", ["reset", "--hard", "HEAD^"], { cwd: unreachable.output });
    await expect(verifyPublicSource({
      root: resolve(unreachable.output),
      manifestPath: resolve(unreachable.publicManifestPath),
      requireGitRoot: true
    })).rejects.toThrow(/unreachable Git objects/u);
  });

  it("does not disclose private source Git identifiers in the public manifest", async () => {
    const fixture = await exportFixture();
    const manifest = JSON.parse(await readFile(fixture.publicManifestPath, "utf8")) as Record<string, unknown>;
    expect(manifest).not.toHaveProperty("sourceCommit");
    expect(manifest).not.toHaveProperty("sourceTree");
    expect(JSON.parse(await readFile(fixture.sourceManifestPath, "utf8"))).toMatchObject({
      sourceCommit: fixture.commit
    });
  });
});
