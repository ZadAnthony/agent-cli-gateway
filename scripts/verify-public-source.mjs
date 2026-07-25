#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, readFile, readdir } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function git(root, args) {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
  for (const name of [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_REPLACE_REF_BASE",
    "GIT_WORK_TREE"
  ]) {
    delete env[name];
  }
  return execFileSync("git", args, {
    cwd: root,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

async function filesUnder(root, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (directory === root && entry.name === ".git") continue;
    const absolute = resolve(directory, entry.name);
    const info = await lstat(absolute);
    const path = relative(root, absolute).split(sep).join("/");
    if (info.isSymbolicLink()) throw new Error(`Public source rejects symlink: ${path}`);
    if (info.isDirectory()) files.push(...await filesUnder(root, absolute));
    else if (info.isFile()) files.push(path);
    else throw new Error(`Unsupported public filesystem entry: ${path}`);
  }
  return files.sort();
}

function parseManifest(value) {
  const expectedKeys = ["contractVersion", "files", "selfExcludedPath"];
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expectedKeys) ||
      value.contractVersion !== 1 ||
      value.selfExcludedPath !== "docs/acceptance/public-source-root.json" ||
      !Array.isArray(value.files)) {
    throw new Error("Public root manifest is malformed.");
  }
  let previous = "";
  for (const file of value.files) {
    if (!file || typeof file !== "object" || Array.isArray(file) ||
        JSON.stringify(Object.keys(file).sort()) !== JSON.stringify(["path", "sha256"]) ||
        typeof file.path !== "string" || file.path <= previous ||
        !/^[0-9a-f]{64}$/u.test(file.sha256)) {
      throw new Error("Public root manifest file list is malformed.");
    }
    previous = file.path;
  }
  return value;
}

const TEXT_GATES = Object.freeze([
  { name: "macOS user home path", pattern: /\/Users\/[A-Za-z0-9._-]+\//u },
  { name: "Linux user home path", pattern: /\/home\/(?!tester(?:\/|$))[A-Za-z0-9._-]+\//u },
  { name: "Windows user home path", pattern: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/u },
  { name: "private key material", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u },
  {
    name: "high-signal access token",
    pattern: /(?:^|[^A-Za-z0-9])(?:github_pat_|ghp_|xox[baprs]-|sk-)[A-Za-z0-9_-]{16,}/u
  }
]);

export async function scanPublicText(rootPath) {
  const root = resolve(rootPath);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const path of await filesUnder(root)) {
    const bytes = await readFile(resolve(root, ...path.split("/")));
    if (bytes.includes(0)) throw new Error(`NUL byte found in public source: ${path}`);
    let text;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw new Error(`Invalid UTF-8 found in public source: ${path}`);
    }
    for (const gate of TEXT_GATES) {
      if (gate.pattern.test(text)) throw new Error(`${gate.name} found in ${path}`);
    }
  }
}

async function requireGitPathAbsent(root, path, label) {
  const resolved = resolve(root, git(root, ["rev-parse", "--git-path", path]));
  try {
    await access(resolved);
    throw new Error(`Public repository has unexpected ${label}.`);
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "ENOENT") throw error;
  }
}

async function verifyRootHistory(root) {
  if (git(root, ["rev-parse", "--is-shallow-repository"]) !== "false") {
    throw new Error("Public repository must not be shallow.");
  }
  await requireGitPathAbsent(root, "shallow", "shallow history metadata");
  await requireGitPathAbsent(root, "info/grafts", "grafts");
  await requireGitPathAbsent(root, "objects/info/alternates", "alternate object storage");

  const commitObject = git(root, ["cat-file", "commit", "HEAD"]);
  const headers = (commitObject.split(/\r?\n\r?\n/u, 1)[0] ?? "").split(/\r?\n/u);
  if (headers.some(header => header.startsWith("parent "))) {
    throw new Error("Public root commit must have no parent.");
  }
  if (git(root, ["rev-list", "--count", "HEAD"]) !== "1") {
    throw new Error("Public repository must contain exactly one commit.");
  }
  if (git(root, ["symbolic-ref", "-q", "HEAD"]) !== "refs/heads/main") {
    throw new Error("Public repository branch must be main.");
  }
  const refs = git(root, ["for-each-ref", "--format=%(refname)"]);
  if (refs !== "refs/heads/main") throw new Error("Public repository has unexpected refs.");
  if (git(root, ["remote"]) !== "") throw new Error("Public repository has unexpected remotes.");
  const unreachable = git(root, ["fsck", "--full", "--unreachable", "--no-reflogs", "--no-progress"]);
  if (unreachable !== "") throw new Error("Public repository has unreachable Git objects.");
  if (git(root, ["status", "--porcelain"]) !== "") throw new Error("Public repository working tree is not clean.");
}

export async function verifyPublicSource(options) {
  const root = resolve(options.root);
  const manifestPath = resolve(options.manifestPath);
  if (!isAbsolute(options.root) || !isAbsolute(options.manifestPath)) {
    throw new Error("root and manifest paths must be absolute.");
  }
  const manifest = parseManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  const actual = await filesUnder(root);
  const expected = [...manifest.files.map(file => file.path), manifest.selfExcludedPath].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("Public source contains missing or extra files.");
  }
  for (const file of manifest.files) {
    const bytes = await readFile(resolve(root, ...file.path.split("/")));
    const actualHash = createHash("sha256").update(bytes).digest("hex");
    if (actualHash !== file.sha256) throw new Error(`Public source sha256 mismatch: ${file.path}`);
  }
  await scanPublicText(root);
  if (options.requireGitRoot) await verifyRootHistory(root);
}

function parseArguments(argv) {
  const values = { requireGitRoot: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--require-git-root") {
      if (values.requireGitRoot) throw new Error("Duplicate --require-git-root.");
      values.requireGitRoot = true;
      continue;
    }
    const value = argv[index + 1];
    if ((flag !== "--root" && flag !== "--manifest") || value === undefined) {
      throw new Error("Expected --root, --manifest, and optional --require-git-root.");
    }
    if (values[flag] !== undefined) throw new Error(`Duplicate argument: ${flag}`);
    values[flag] = value;
    index += 1;
  }
  if (!values["--root"] || !values["--manifest"]) throw new Error("Missing verifier arguments.");
  return values;
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  await verifyPublicSource({
    root: args["--root"],
    manifestPath: args["--manifest"],
    requireGitRoot: args.requireGitRoot
  });
  process.stdout.write(`${JSON.stringify({ ok: true, gitRoot: args.requireGitRoot })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
    import.meta.url === pathToFileURL(fileURLToPath(import.meta.url)).href) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
