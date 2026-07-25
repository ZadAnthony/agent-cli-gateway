#!/usr/bin/env node
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function inside(parent, child) {
  const value = relative(parent, child);
  return value === "" || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
}

async function publicFiles(root, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === ".git" && directory === root) continue;
    const absolute = resolve(directory, entry.name);
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw new Error(`Public source rejects symlinks: ${relative(root, absolute)}`);
    if (info.isDirectory()) files.push(...await publicFiles(root, absolute));
    else if (info.isFile()) files.push(relative(root, absolute).split(sep).join("/"));
    else throw new Error(`Unsupported public filesystem entry: ${relative(root, absolute)}`);
  }
  return files.sort();
}

function parseSourceManifest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      value.contractVersion !== 1 ||
      !/^[0-9a-f]{40}$/u.test(value.sourceCommit) ||
      !/^[0-9a-f]{40}$/u.test(value.sourceTree) ||
      !Array.isArray(value.files)) {
    throw new Error("External source manifest is malformed.");
  }
  let previous = "";
  for (const file of value.files) {
    if (!file || typeof file.path !== "string" || !/^[0-9a-f]{64}$/u.test(file.sha256) ||
        file.path <= previous) throw new Error("External source manifest file list is malformed.");
    previous = file.path;
  }
  return value;
}

export async function generatePublicRootManifest(options) {
  const root = resolve(options.root);
  const sourceManifestPath = resolve(options.sourceManifestPath);
  const manifestPath = resolve(options.manifestPath);
  if (![options.root, options.sourceManifestPath, options.manifestPath].every(isAbsolute)) {
    throw new Error("root, source manifest, and public manifest paths must be absolute.");
  }
  if (!inside(root, manifestPath)) throw new Error("Public root manifest must be inside the public root.");
  const selfExcludedPath = relative(root, manifestPath).split(sep).join("/");
  if (selfExcludedPath !== "docs/acceptance/public-source-root.json") {
    throw new Error("Public root manifest path is not canonical.");
  }
  try {
    await lstat(manifestPath);
    throw new Error("Public root manifest already exists.");
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "ENOENT") throw error;
  }

  const source = parseSourceManifest(JSON.parse(await readFile(sourceManifestPath, "utf8")));
  const actualFiles = await publicFiles(root);
  const expectedFiles = source.files.map(file => file.path);
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error("Exported files do not match the external source manifest.");
  }
  for (const file of source.files) {
    const bytes = await readFile(resolve(root, ...file.path.split("/")));
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== file.sha256) throw new Error(`Exported sha256 mismatch: ${file.path}`);
  }

  const manifest = {
    contractVersion: 1,
    selfExcludedPath,
    files: source.files
  };
  await mkdir(dirname(manifestPath), { recursive: true });
  const temporary = `${manifestPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  await rename(temporary, manifestPath);
  return Object.freeze(manifest);
}

function argumentsFrom(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag?.startsWith("--") || value === undefined) throw new Error("Expected --flag value arguments.");
    if (values[flag] !== undefined) throw new Error(`Duplicate argument: ${flag}`);
    values[flag] = value;
  }
  return values;
}

async function main() {
  const args = argumentsFrom(process.argv.slice(2));
  const keys = Object.keys(args).sort();
  const expected = ["--manifest", "--root", "--source-manifest"];
  if (JSON.stringify(keys) !== JSON.stringify(expected)) throw new Error("Unexpected generator arguments.");
  const manifest = await generatePublicRootManifest({
    root: args["--root"],
    sourceManifestPath: args["--source-manifest"],
    manifestPath: args["--manifest"]
  });
  process.stdout.write(`${JSON.stringify({ ok: true, files: manifest.files.length })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
    import.meta.url === pathToFileURL(fileURLToPath(import.meta.url)).href) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
