import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, readdir, rename, rm, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { knownSecrets, redactKnownSecrets, type KnownSecretSet } from "../security/redact.js";

export type ArtifactStoreErrorCode =
  | "cleanup_failed"
  | "invalid_manifest"
  | "invalid_media"
  | "invalid_path"
  | "media_too_large"
  | "symlink_rejected";

export class ArtifactStoreError extends Error {
  constructor(readonly code: ArtifactStoreErrorCode, message: string = code, options?: ErrorOptions) {
    super(message, options);
    this.name = "ArtifactStoreError";
  }
}

export interface NormalizedInvocationDescriptor {
  provider: "claude" | "codex" | "grok" | "agy";
  operation: string;
  driverRevision: string;
  cwdIdentity: string;
  policyRevisions: { catalog: string; router: string; policy: string };
  argumentHashes: Record<string, string>;
}

export interface NormalizedArtifactManifest {
  version: 1;
  manifestId: string;
  invocation: NormalizedInvocationDescriptor;
  result: { ok: boolean; text?: string; structured?: unknown };
  events?: Array<{ type: "status" | "output"; text?: string }>;
  debug?: { text?: string };
  media?: NormalizedMediaManifestEntry[];
}

export interface NormalizedMediaManifestEntry {
  path: string;
  declaredMime: "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "video/mp4";
  verifiedMime: "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "video/mp4";
  size: number;
  sha256: string;
  originOperation: string;
  createdAt: string;
  retentionClass: "public" | "internal" | "sensitive" | "restricted";
}

export interface ArtifactRun {
  manifestId: string;
  runDir: string;
  mediaDir: string;
  manifestPath: string;
  stagingDir: string;
}

export interface ArtifactStoreHooks {
  beforeRename?: (context: { directory: string; temporaryPath: string; finalPath: string }) => void | Promise<void>;
  beforeCleanup?: (context: { temporaryPath: string }) => void | Promise<void>;
}

export interface ArtifactStoreOptions {
  baseDir?: string;
  knownSecrets?: readonly string[];
  maxMediaBytes?: number;
  hooks?: ArtifactStoreHooks;
}

const TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;
const EXACT_MANIFEST_FIELDS = new Set(["version", "manifestId", "invocation", "result", "events", "debug", "media"]);
const EXACT_INVOCATION_FIELDS = new Set([
  "provider", "operation", "driverRevision", "cwdIdentity", "policyRevisions", "argumentHashes"
]);
const EXACT_REVISIONS = new Set(["catalog", "router", "policy"]);
const EXACT_RESULT_FIELDS = new Set(["ok", "text", "structured"]);
const EXACT_EVENT_FIELDS = new Set(["type", "text"]);
const EXACT_DEBUG_FIELDS = new Set(["text"]);
const EXACT_MEDIA_FIELDS = new Set([
  "path", "declaredMime", "verifiedMime", "size", "sha256", "originOperation", "createdAt", "retentionClass"
]);
const MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "video/mp4"]);
const RETENTION_CLASSES = new Set(["public", "internal", "sensitive", "restricted"]);
const SHA256 = /^sha256:[a-f0-9]{64}$/u;
const PRIVATE_STRUCTURED_FIELDS = new Set([
  "analysis", "auth", "authToken", "chainOfThought", "credentials", "environment",
  "privateReasoning", "rawStructuredEnvelope", "reasoning", "stderr", "stdout", "thought", "token"
]);
const MAX_STRUCTURED_DEPTH = 32;
const MAX_STRUCTURED_NODES = 10_000;

export function defaultArtifactBaseDir(): string {
  return join(homedir(), ".local", "share", "agent-cli-gateway", "runs");
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnly(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.getOwnPropertySymbols(value).length === 0 && Object.keys(value).every(key => allowed.has(key));
}

function validStrings(value: unknown): value is Record<string, string> {
  return plainObject(value) && Object.keys(value).length <= 128 &&
    Object.entries(value).every(([key, item]) => TOKEN.test(key) && typeof item === "string" && TOKEN.test(item));
}

function validatePublicStructured(value: unknown, depth = 0, budget = { nodes: 0 }): void {
  budget.nodes += 1;
  if (depth > MAX_STRUCTURED_DEPTH || budget.nodes > MAX_STRUCTURED_NODES) {
    throw new ArtifactStoreError("invalid_manifest", "structured result exceeds bounds");
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ArtifactStoreError("invalid_manifest");
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) validatePublicStructured(item, depth + 1, budget);
    return;
  }
  if (!plainObject(value) || Object.getOwnPropertySymbols(value).length > 0) {
    throw new ArtifactStoreError("invalid_manifest");
  }
  for (const [key, item] of Object.entries(value)) {
    if (PRIVATE_STRUCTURED_FIELDS.has(key)) throw new ArtifactStoreError("invalid_manifest");
    validatePublicStructured(item, depth + 1, budget);
  }
}

function validateManifest(input: unknown, expectedId: string): NormalizedArtifactManifest {
  if (!plainObject(input) || !hasOnly(input, EXACT_MANIFEST_FIELDS) || input.version !== 1 || input.manifestId !== expectedId) {
    throw new ArtifactStoreError("invalid_manifest");
  }
  const invocation = input.invocation;
  const revisions = plainObject(invocation) && plainObject(invocation.policyRevisions)
    ? invocation.policyRevisions
    : undefined;
  if (!plainObject(invocation) || !hasOnly(invocation, EXACT_INVOCATION_FIELDS) ||
      !["claude", "codex", "grok", "agy"].includes(String(invocation.provider)) ||
      ![invocation.operation, invocation.driverRevision, invocation.cwdIdentity].every(value => typeof value === "string" && TOKEN.test(value)) ||
      !revisions || !hasOnly(revisions, EXACT_REVISIONS) ||
      !["catalog", "router", "policy"].every(key => typeof revisions[key] === "string" && TOKEN.test(revisions[key])) ||
      !validStrings(invocation.argumentHashes)) {
    throw new ArtifactStoreError("invalid_manifest");
  }
  const result = input.result;
  if (!plainObject(result) || !hasOnly(result, EXACT_RESULT_FIELDS) || typeof result.ok !== "boolean" ||
      (result.text !== undefined && typeof result.text !== "string")) {
    throw new ArtifactStoreError("invalid_manifest");
  }
  if (result.structured !== undefined) validatePublicStructured(result.structured);
  if (input.events !== undefined && (!Array.isArray(input.events) || input.events.some(event =>
    !plainObject(event) || !hasOnly(event, EXACT_EVENT_FIELDS) || !["status", "output"].includes(String(event.type)) ||
    (event.text !== undefined && typeof event.text !== "string")
  ))) throw new ArtifactStoreError("invalid_manifest");
  if (input.debug !== undefined && (!plainObject(input.debug) || !hasOnly(input.debug, EXACT_DEBUG_FIELDS) ||
      (input.debug.text !== undefined && typeof input.debug.text !== "string"))) {
    throw new ArtifactStoreError("invalid_manifest");
  }
  if (input.media !== undefined && (!Array.isArray(input.media) || input.media.some(item => {
    if (!plainObject(item) || !hasOnly(item, EXACT_MEDIA_FIELDS) ||
        typeof item.path !== "string" || !/^media\/[A-Za-z0-9._:-]{1,256}$/u.test(item.path) ||
        typeof item.declaredMime !== "string" || !MEDIA_TYPES.has(item.declaredMime) ||
        item.verifiedMime !== item.declaredMime || !Number.isSafeInteger(item.size) || Number(item.size) <= 0 ||
        typeof item.sha256 !== "string" || !SHA256.test(item.sha256) ||
        typeof item.originOperation !== "string" || !TOKEN.test(item.originOperation) ||
        typeof item.createdAt !== "string" || !canonicalTimestamp(item.createdAt) ||
        typeof item.retentionClass !== "string" || !RETENTION_CLASSES.has(item.retentionClass)) return true;
    return false;
  }))) throw new ArtifactStoreError("invalid_manifest");
  if (input.media && new Set(input.media.map(item => item.path)).size !== input.media.length) {
    throw new ArtifactStoreError("invalid_manifest");
  }
  return input as unknown as NormalizedArtifactManifest;
}

function canonicalTimestamp(value: string): boolean {
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) && new Date(epoch).toISOString() === value;
}

async function rejectSymlinks(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new ArtifactStoreError("symlink_rejected", path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function secureDirectory(path: string): Promise<string> {
  await rejectSymlinks(path);
  await mkdir(path, { recursive: true, mode: 0o700 });
  await rejectSymlinks(path);
  const resolved = await realpath(path);
  await chmod(path, 0o700);
  return resolved;
}

function contained(root: string, target: string): boolean {
  const child = relative(root, target);
  return child !== "" && !child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child);
}

function validateFileName(fileName: string): void {
  if (!TOKEN.test(fileName) || basename(fileName) !== fileName || fileName === "." || fileName === "..") {
    throw new ArtifactStoreError("invalid_path");
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

export class ArtifactStore {
  readonly baseDir: string;
  readonly maxMediaBytes: number;
  private readonly secrets: KnownSecretSet;
  private readonly hooks: ArtifactStoreHooks;

  constructor(options: ArtifactStoreOptions = {}) {
    this.baseDir = resolve(options.baseDir ?? defaultArtifactBaseDir());
    this.maxMediaBytes = options.maxMediaBytes ?? 25 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxMediaBytes) || this.maxMediaBytes <= 0) throw new RangeError("invalid maxMediaBytes");
    this.secrets = knownSecrets(options.knownSecrets ?? []);
    this.hooks = options.hooks ?? {};
  }

  async createRun(manifestId: string = randomUUID()): Promise<ArtifactRun> {
    if (!TOKEN.test(manifestId)) throw new ArtifactStoreError("invalid_path");
    const base = await secureDirectory(this.baseDir);
    const runDir = join(base, manifestId);
    if (!contained(base, runDir)) throw new ArtifactStoreError("invalid_path");
    try {
      await lstat(runDir);
      throw new ArtifactStoreError("invalid_path", "artifact run already exists");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const stagingDir = join(base, `.${manifestId}.tmp-${randomUUID()}`);
    await secureDirectory(stagingDir);
    const mediaDir = join(runDir, "media");
    return { manifestId, runDir, mediaDir, manifestPath: join(runDir, "manifest.json"), stagingDir };
  }

  async writeManifest(run: ArtifactRun, input: NormalizedArtifactManifest): Promise<void> {
    let validated: NormalizedArtifactManifest;
    try {
      validated = validateManifest(redactKnownSecrets(input, this.secrets), run.manifestId);
    } catch (error) {
      if (error instanceof ArtifactStoreError) throw error;
      throw new ArtifactStoreError("invalid_manifest", "manifest could not be normalized", { cause: error });
    }
    await this.assertStagingRun(run);
    try {
      await this.validateStagedMedia(run, validated.media ?? []);
      const stagingManifest = join(run.stagingDir, "manifest.json");
      await this.atomicWrite(stagingManifest, Buffer.from(`${JSON.stringify(validated, null, 2)}\n`, "utf8"));
      await syncDirectory(run.stagingDir);
      await rename(run.stagingDir, run.runDir);
      await syncDirectory(dirname(run.runDir));
    } catch (error) {
      try {
        await rm(run.stagingDir, { recursive: true, force: true });
      } catch (cleanupError) {
        if (!(error instanceof ArtifactStoreError && error.code === "cleanup_failed")) {
          throw new ArtifactStoreError("cleanup_failed", "artifact staging cleanup failed", { cause: cleanupError });
        }
      }
      throw error;
    }
  }

  async writeMedia(
    run: ArtifactRun,
    input: {
      fileName: string;
      mediaType: NormalizedMediaManifestEntry["declaredMime"];
      bytes: Uint8Array;
      originOperation: string;
      createdAt: string;
      retentionClass: NormalizedMediaManifestEntry["retentionClass"];
    }
  ): Promise<NormalizedMediaManifestEntry> {
    await this.assertStagingRun(run);
    validateFileName(input.fileName);
    if (!(input.bytes instanceof Uint8Array)) throw new ArtifactStoreError("invalid_media");
    if (input.bytes.byteLength > this.maxMediaBytes) throw new ArtifactStoreError("media_too_large");
    if (this.secrets.values.some(secret => Buffer.from(input.bytes).includes(Buffer.from(secret, "utf8")))) {
      throw new ArtifactStoreError("invalid_media", "media contains a known secret");
    }
    if (!validMedia(input.fileName, input.mediaType, input.bytes)) throw new ArtifactStoreError("invalid_media");
    if (!TOKEN.test(input.originOperation) || !canonicalTimestamp(input.createdAt) ||
        !RETENTION_CLASSES.has(input.retentionClass)) throw new ArtifactStoreError("invalid_media");
    const stagingMediaDir = join(run.stagingDir, "media");
    await secureDirectory(stagingMediaDir);
    const target = join(stagingMediaDir, input.fileName);
    if (!contained(stagingMediaDir, target)) throw new ArtifactStoreError("invalid_path");
    await this.atomicWrite(target, Buffer.from(input.bytes));
    return {
      path: `media/${input.fileName}`,
      declaredMime: input.mediaType,
      verifiedMime: input.mediaType,
      size: input.bytes.byteLength,
      sha256: `sha256:${createHash("sha256").update(input.bytes).digest("hex")}`,
      originOperation: input.originOperation,
      createdAt: input.createdAt,
      retentionClass: input.retentionClass
    };
  }

  async removeRun(run: ArtifactRun): Promise<void> {
    await this.assertPublishedRun(run);
    await rm(run.runDir, { recursive: true, force: true });
    await syncDirectory(dirname(run.runDir));
  }

  async removeManifest(manifestId: string): Promise<void> {
    if (!TOKEN.test(manifestId)) throw new ArtifactStoreError("invalid_path");
    const base = await secureDirectory(this.baseDir);
    const runDir = join(base, manifestId);
    if (!contained(base, runDir)) throw new ArtifactStoreError("invalid_path");
    try {
      await rejectTreeSymlinks(runDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!(await lstat(runDir)).isDirectory()) throw new ArtifactStoreError("invalid_path");
    await rm(runDir, { recursive: true, force: false });
    await syncDirectory(base);
  }

  private validateRunPaths(run: ArtifactRun, base: string): void {
    const stagingPrefix = join(base, `.${run.manifestId}.tmp-`);
    if (!TOKEN.test(run.manifestId) || resolve(run.runDir) !== join(base, run.manifestId) ||
        resolve(run.mediaDir) !== join(run.runDir, "media") || resolve(run.manifestPath) !== join(run.runDir, "manifest.json") ||
        !resolve(run.stagingDir).startsWith(stagingPrefix) || !contained(base, run.runDir) || !contained(base, run.stagingDir)) {
      throw new ArtifactStoreError("invalid_path");
    }
  }

  private async assertStagingRun(run: ArtifactRun): Promise<void> {
    const base = await secureDirectory(this.baseDir);
    this.validateRunPaths(run, base);
    await rejectSymlinks(run.stagingDir);
    const stat = await lstat(run.stagingDir);
    if (!stat.isDirectory()) throw new ArtifactStoreError("invalid_path");
  }

  private async assertPublishedRun(run: ArtifactRun): Promise<void> {
    const base = await secureDirectory(this.baseDir);
    this.validateRunPaths(run, base);
    await rejectSymlinks(run.runDir);
    if (!(await lstat(run.runDir)).isDirectory()) throw new ArtifactStoreError("invalid_path");
  }

  private async validateStagedMedia(
    run: ArtifactRun,
    entries: readonly NormalizedMediaManifestEntry[]
  ): Promise<void> {
    const stagingMediaDir = join(run.stagingDir, "media");
    let files: string[] = [];
    try {
      files = await readdir(stagingMediaDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (files.length !== entries.length || files.some(file => !entries.some(entry => entry.path === `media/${file}`))) {
      throw new ArtifactStoreError("invalid_manifest", "media inventory does not match staged bodies");
    }
    for (const entry of entries) {
      const bytes = await readFile(join(run.stagingDir, entry.path));
      const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      if (bytes.byteLength !== entry.size || sha256 !== entry.sha256 ||
          !validMedia(basename(entry.path), entry.verifiedMime, bytes)) {
        throw new ArtifactStoreError("invalid_manifest", "media body does not match manifest");
      }
    }
  }

  private async atomicWrite(finalPath: string, contents: Buffer): Promise<void> {
    const directory = dirname(finalPath);
    await secureDirectory(directory);
    const temporaryPath = join(directory, `.${basename(finalPath)}.tmp-${randomUUID()}`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temporaryPath, "wx", 0o600);
      await handle.writeFile(contents);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.hooks.beforeRename?.({ directory, temporaryPath, finalPath });
      await rename(temporaryPath, finalPath);
      await chmod(finalPath, 0o600);
      await syncDirectory(directory);
    } catch (error) {
      try {
        if (handle) await handle.close();
        await this.hooks.beforeCleanup?.({ temporaryPath });
        await unlink(temporaryPath);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new ArtifactStoreError("cleanup_failed", "artifact temporary cleanup failed", { cause: cleanupError });
        }
      }
      throw error;
    }
  }
}

async function rejectTreeSymlinks(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) throw new ArtifactStoreError("symlink_rejected", path);
  if (!metadata.isDirectory()) return;
  for (const entry of await readdir(path)) await rejectTreeSymlinks(join(path, entry));
}

function validMedia(fileName: string, mediaType: string, bytes: Uint8Array): boolean {
  const extension = extname(fileName).toLowerCase();
  if (mediaType === "image/png") return extension === ".png" && prefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mediaType === "image/jpeg") return [".jpg", ".jpeg"].includes(extension) && prefix(bytes, [0xff, 0xd8, 0xff]);
  if (mediaType === "image/gif") return extension === ".gif" && (prefix(bytes, [...Buffer.from("GIF87a")]) || prefix(bytes, [...Buffer.from("GIF89a")]));
  if (mediaType === "image/webp") return extension === ".webp" && prefix(bytes, [...Buffer.from("RIFF")]) &&
    Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP";
  return extension === ".mp4" && bytes.length >= 12 && Buffer.from(bytes.subarray(4, 8)).toString("ascii") === "ftyp";
}

function prefix(bytes: Uint8Array, expected: readonly number[]): boolean {
  return bytes.length >= expected.length && expected.every((value, index) => bytes[index] === value);
}
