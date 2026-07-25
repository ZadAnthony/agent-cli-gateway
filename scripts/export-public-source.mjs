#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CONTRACT_KEYS = Object.freeze([
  "contractVersion",
  "scanner",
  "allowRootFiles",
  "allowPrefixes",
  "allowExactScripts",
  "allowExactDocs",
  "forbiddenPrefixes",
  "forbiddenSuffixes",
  "forbiddenExact"
].sort());
const ARRAY_KEYS = Object.freeze([
  "allowRootFiles",
  "allowPrefixes",
  "allowExactScripts",
  "allowExactDocs",
  "forbiddenPrefixes",
  "forbiddenSuffixes",
  "forbiddenExact"
]);

function exactKeys(value, expected, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const actual = Object.keys(value).sort();
  if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) {
    throw new Error(`${label} has unexpected or missing keys.`);
  }
}

function sortedUniqueStrings(value, label) {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string" || entry.length === 0)) {
    throw new Error(`${label} must be an array of non-empty strings.`);
  }
  const sorted = [...value].sort();
  if (JSON.stringify(value) !== JSON.stringify(sorted) || new Set(value).size !== value.length) {
    throw new Error(`${label} must be sorted and contain no duplicates.`);
  }
  return Object.freeze([...value]);
}

function validPublicPath(path) {
  if (typeof path !== "string" || path.length === 0 || path.startsWith("/") || path.includes("\\") ||
      !/^[\x20-\x7e]+$/u.test(path)) return false;
  const segments = path.split("/");
  return segments.every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

export async function loadPublicSourceContract(contractPath = new URL("./public-source-manifest.json", import.meta.url)) {
  const source = await readFile(contractPath, "utf8");
  const value = JSON.parse(source);
  exactKeys(value, CONTRACT_KEYS, "Public source contract");
  if (value.contractVersion !== 1) throw new Error("Unsupported public source contract version.");
  exactKeys(value.scanner, ["gitleaksVersion"], "Public source scanner");
  if (!/^\d+\.\d+\.\d+$/u.test(value.scanner.gitleaksVersion)) {
    throw new Error("gitleaksVersion must be an exact semantic version.");
  }

  const contract = { contractVersion: 1, scanner: Object.freeze({ ...value.scanner }) };
  for (const key of ARRAY_KEYS) contract[key] = sortedUniqueStrings(value[key], key);
  for (const key of ["allowPrefixes", "forbiddenPrefixes"]) {
    if (contract[key].some(prefix => !prefix.endsWith("/") || !validPublicPath(prefix.slice(0, -1)))) {
      throw new Error(`${key} entries must be normalized relative prefixes ending in '/'.`);
    }
  }
  for (const key of ["allowRootFiles", "allowExactScripts", "allowExactDocs", "forbiddenExact"]) {
    if (contract[key].some(path => !validPublicPath(path))) {
      throw new Error(`${key} contains an invalid public path.`);
    }
  }
  const allowedExact = new Set([
    ...contract.allowRootFiles,
    ...contract.allowExactScripts,
    ...contract.allowExactDocs
  ]);
  for (const path of contract.forbiddenExact) {
    if (allowedExact.has(path)) throw new Error(`Path is both allowed and forbidden: ${path}`);
  }
  return Object.freeze(contract);
}

export function publicPathAllowed(path, contract) {
  if (!validPublicPath(path)) return false;
  if (contract.forbiddenExact.includes(path)) return false;
  if (contract.forbiddenPrefixes.some(prefix => path.startsWith(prefix))) return false;
  if (contract.forbiddenSuffixes.some(suffix => path.endsWith(suffix))) return false;
  return contract.allowRootFiles.includes(path) ||
    contract.allowExactScripts.includes(path) ||
    contract.allowExactDocs.includes(path) ||
    contract.allowPrefixes.some(prefix => path.startsWith(prefix));
}

function git(repoRoot, args, encoding = "utf8") {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function inside(parent, child) {
  const value = relative(parent, child);
  return value === "" || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
}

async function requireEmptyOutput(output) {
  try {
    const info = await stat(output);
    if (!info.isDirectory()) throw new Error("Public output must be a directory.");
    if ((await readdir(output)).length !== 0) throw new Error("Public output directory must be empty.");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      await mkdir(output, { recursive: true });
      return;
    }
    throw error;
  }
}

function parseTree(buffer) {
  const records = [];
  for (const raw of buffer.toString("utf8").split("\0")) {
    if (!raw) continue;
    const match = /^([0-7]{6}) ([a-z]+) ([0-9a-f]{40})\t(.+)$/u.exec(raw);
    if (!match) throw new Error("Git tree contains an unsupported record.");
    records.push({ mode: match[1], type: match[2], object: match[3], path: match[4] });
  }
  return records;
}

async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

export async function exportPublicSource(options) {
  const repoRoot = resolve(options.repoRoot);
  const output = resolve(options.output);
  const manifestPath = resolve(options.manifestPath);
  if (![options.repoRoot, options.output, options.manifestPath].every(isAbsolute)) {
    throw new Error("repo, output, and manifest paths must be absolute.");
  }
  if (inside(output, manifestPath)) throw new Error("External export manifest must be outside the public root.");
  const contract = await loadPublicSourceContract(options.contractPath);
  const commit = git(repoRoot, ["rev-parse", "--verify", `${options.commit}^{commit}`]).trim();
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error("Source commit must resolve to a full SHA-1 commit.");
  const sourceTree = git(repoRoot, ["show", "-s", "--format=%T", commit]).trim();
  if (!/^[0-9a-f]{40}$/u.test(sourceTree)) throw new Error("Source tree identity is invalid.");

  await requireEmptyOutput(output);
  const records = parseTree(git(repoRoot, ["ls-tree", "-r", "-z", "--full-tree", commit], null));
  const files = [];
  for (const record of records) {
    if (!publicPathAllowed(record.path, contract)) continue;
    if (record.type !== "blob") throw new Error(`Unsupported public tree entry: ${record.path}`);
    if (record.mode === "120000") throw new Error(`Public export rejects symlinks: ${record.path}`);
    if (record.mode !== "100644" && record.mode !== "100755") {
      throw new Error(`Unsupported public file mode ${record.mode}: ${record.path}`);
    }
    const bytes = git(repoRoot, ["show", `${commit}:${record.path}`], null);
    const target = resolve(output, ...record.path.split("/"));
    if (!inside(output, target)) throw new Error(`Public path escaped output root: ${record.path}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { mode: record.mode === "100755" ? 0o755 : 0o644 });
    await chmod(target, record.mode === "100755" ? 0o755 : 0o644);
    files.push({
      path: record.path,
      sha256: createHash("sha256").update(bytes).digest("hex")
    });
  }
  files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  if (files.length === 0) throw new Error("Public export selected no files.");
  const manifest = Object.freeze({
    contractVersion: 1,
    sourceCommit: commit,
    sourceTree,
    files
  });
  await atomicJson(manifestPath, manifest);
  return manifest;
}

function cliArguments(argv) {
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
  const args = cliArguments(process.argv.slice(2));
  exactKeys(args, ["--repo", "--commit", "--out", "--manifest"], "Export arguments");
  const manifest = await exportPublicSource({
    repoRoot: args["--repo"],
    commit: args["--commit"],
    output: args["--out"],
    manifestPath: args["--manifest"]
  });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    sourceCommit: manifest.sourceCommit,
    sourceTree: manifest.sourceTree,
    files: manifest.files.length
  })}\n`);
}

if (import.meta.url === pathToFileURL(fileURLToPath(import.meta.url)).href &&
    process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
