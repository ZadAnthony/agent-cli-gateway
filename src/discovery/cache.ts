import { rmSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { ProviderId } from "../contracts/index.js";
import type { DiscoverySnapshot } from "./types.js";

export interface DiscoveryCache {
  current(): Readonly<DiscoverySnapshot> | undefined;
  load(): Promise<Readonly<DiscoverySnapshot> | undefined>;
  replace(snapshot: DiscoverySnapshot): Promise<void>;
  invalidate(provider: ProviderId): void;
}

export function immutableSnapshot(snapshot: DiscoverySnapshot): Readonly<DiscoverySnapshot> {
  const clone = structuredClone(snapshot);
  const freeze = (value: unknown): void => {
    if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  };
  freeze(clone);
  return clone;
}

export class MemoryDiscoveryCache implements DiscoveryCache {
  protected snapshot: Readonly<DiscoverySnapshot> | undefined;

  current(): Readonly<DiscoverySnapshot> | undefined {
    return this.snapshot;
  }

  async load(): Promise<Readonly<DiscoverySnapshot> | undefined> {
    return this.snapshot;
  }

  async replace(snapshot: DiscoverySnapshot): Promise<void> {
    this.snapshot = immutableSnapshot(snapshot);
  }

  invalidate(_provider: ProviderId): void {
    this.snapshot = undefined;
  }
}

export function defaultDiscoveryCachePath(env: NodeJS.ProcessEnv = process.env): string {
  const cacheHome = env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(cacheHome, "agent-cli-gateway", "discovery.json");
}

export interface FileDiscoveryCacheFileSystem {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  writeFile(path: string, data: string, options: { mode: number }): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<unknown>;
  rm(path: string, options: { force: true }): Promise<unknown>;
}

const defaultFileSystem: FileDiscoveryCacheFileSystem = { mkdir, writeFile, rename, rm };

export class FileDiscoveryCache extends MemoryDiscoveryCache {
  constructor(
    readonly path: string = defaultDiscoveryCachePath(),
    private readonly fileSystem: FileDiscoveryCacheFileSystem = defaultFileSystem
  ) {
    super();
  }

  override async load(): Promise<Readonly<DiscoverySnapshot> | undefined> {
    if (this.snapshot) return this.snapshot;
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as DiscoverySnapshot;
      this.snapshot = immutableSnapshot(parsed);
      return this.snapshot;
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error &&
        (error as { code?: unknown }).code === "ENOENT") return undefined;
      return undefined;
    }
  }

  override async replace(snapshot: DiscoverySnapshot): Promise<void> {
    const next = immutableSnapshot(snapshot);
    const temporaryPath = `${this.path}.${process.pid}.tmp`;
    try {
      await this.fileSystem.mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await this.fileSystem.writeFile(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await this.fileSystem.rename(temporaryPath, this.path);
      this.snapshot = next;
    } catch (error) {
      try {
        await this.fileSystem.rm(temporaryPath, { force: true });
      } catch {
        // Best effort only; the last-good cache file and memory snapshot remain authoritative.
      }
      throw error;
    }
  }

  override invalidate(provider: ProviderId): void {
    super.invalidate(provider);
    try {
      rmSync(this.path, { force: true });
    } catch {
      // The in-memory snapshot is still invalidated; a later replace repairs disk state.
    }
  }
}
