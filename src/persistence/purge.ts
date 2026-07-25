import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { ArtifactStore } from "../artifacts/store.js";
import type { Lease } from "../state/leases.js";
import {
  StateStoreError,
  type GatewayOwnedRoot,
  type SensitiveInspectionProofSet,
  type SensitivePurgeState,
  type StateStore
} from "../state/store.js";

export type PurgeErrorCode = "purge_incomplete" | "purge_residual";

export class PurgeError extends Error {
  constructor(
    readonly code: PurgeErrorCode,
    readonly purgeState: SensitivePurgeState,
    message: string = code,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "PurgeError";
  }
}

export interface PurgeServiceOptions {
  store: StateStore;
  artifactStore: ArtifactStore;
  inspectionRoots: readonly GatewayOwnedRoot[];
  timeoutMs?: number;
  retryDelayMs?: number;
  owner?: string;
}

export interface PurgeResult {
  jobId: string;
  purgeState: "complete";
}

export class PurgeService {
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly owner: string;
  private readonly inspectionRoots: readonly GatewayOwnedRoot[];

  constructor(private readonly options: PurgeServiceOptions) {
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.retryDelayMs = options.retryDelayMs ?? 25;
    this.owner = options.owner ?? randomUUID();
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0 ||
        !Number.isInteger(this.retryDelayMs) || this.retryDelayMs <= 0 || this.retryDelayMs > this.timeoutMs) {
      throw new RangeError("invalid purge timing");
    }
    this.inspectionRoots = options.store.assertAuthoritativePurgeInspectionRoots(options.inspectionRoots);
  }

  async purge(jobId: string): Promise<PurgeResult> {
    const deadline = Date.now() + this.timeoutMs;
    const lease = await this.acquireLease(jobId, deadline);
    if (!lease) throw new PurgeError("purge_incomplete", "pending");
    let released = false;
    try {
      const record = this.options.store.beginSensitivePurge(jobId, lease);
      if (record.purgeState === "complete") {
        return { jobId, purgeState: "complete" };
      }

      const proof = record.inspectionProof;
      if (!proof) throw new PurgeError("purge_incomplete", "pending", "inspection proof unavailable");

      if (record.phase === "purging") {
        try {
          for (const manifestId of record.manifestIds) await this.options.artifactStore.removeManifest(manifestId);
        } catch (error) {
          this.options.store.setSensitivePurgeState(jobId, "pending", lease);
          throw new PurgeError("purge_incomplete", "pending", "artifact removal is retryable", { cause: error });
        }

        try {
          if (await this.findExternalResidual(proof)) {
            this.options.store.setSensitivePurgeState(jobId, "residual", lease);
            throw new PurgeError("purge_residual", "residual");
          }
        } catch (error) {
          if (error instanceof PurgeError) throw error;
          this.options.store.setSensitivePurgeState(jobId, "pending", lease);
          throw new PurgeError("purge_incomplete", "pending", "residual inspection is retryable", { cause: error });
        }

        this.options.store.deleteSensitivePurgeData(jobId, lease);
      }
      if (!await this.checkpointUntil(deadline)) throw new PurgeError("purge_incomplete", "pending");

      if (await this.findResidual(proof)) {
        this.options.store.setSensitivePurgeState(jobId, "residual", lease);
        this.checkpointOnce();
        throw new PurgeError("purge_residual", "residual");
      }

      this.options.store.completeSensitivePurge(jobId, lease);
      released = true;
      if (!await this.checkpointUntil(deadline)) {
        const recovery = this.options.store.leases.acquire(`purge:${jobId}`, this.owner, this.timeoutMs + 1_000);
        if (recovery) {
          this.options.store.setSensitivePurgeState(jobId, "pending", recovery);
          this.options.store.leases.release(recovery);
        }
        throw new PurgeError("purge_incomplete", "pending");
      }
      if (await this.findResidual(proof)) {
        const recovery = this.options.store.leases.acquire(`purge:${jobId}`, this.owner, this.timeoutMs + 1_000);
        if (recovery) {
          this.options.store.setSensitivePurgeState(jobId, "residual", recovery);
          this.options.store.leases.release(recovery);
          this.checkpointOnce();
        }
        throw new PurgeError("purge_residual", "residual");
      }
      return { jobId, purgeState: "complete" };
    } finally {
      if (!released) {
        try { this.options.store.leases.release(lease); } catch { /* expiry is equivalent to release */ }
      }
    }
  }

  private async acquireLease(jobId: string, deadline: number): Promise<Lease | undefined> {
    const name = `purge:${jobId}`;
    do {
      const lease = this.options.store.leases.acquire(name, this.owner, this.timeoutMs + 1_000);
      if (lease) return lease;
      if (Date.now() >= deadline) return undefined;
      await sleep(this.retryDelayMs);
    } while (Date.now() <= deadline);
    return undefined;
  }

  private async checkpointUntil(deadline: number): Promise<boolean> {
    do {
      if (this.checkpointOnce()) return true;
      if (Date.now() >= deadline) return false;
      await sleep(this.retryDelayMs);
    } while (Date.now() <= deadline);
    return false;
  }

  private checkpointOnce(): boolean {
    try {
      return this.options.store.checkpointTruncate().busy === 0;
    } catch (error) {
      if (error instanceof StateStoreError && error.code === "database_busy") return false;
      if (error instanceof Error) return false;
      throw error;
    }
  }

  private async findExternalResidual(proof: SensitiveInspectionProofSet): Promise<boolean> {
    const paths = new Set([
      this.options.artifactStore.baseDir,
      ...this.options.store.assertAuthoritativePurgeInspectionRoots(this.inspectionRoots).map(root => root.path)
    ]);
    const budget = inspectionBudget();
    for (const path of paths) {
      if (await pathMatchesProof(path, proof, this.options.store, budget)) return true;
    }
    return false;
  }

  private async findResidual(proof: SensitiveInspectionProofSet): Promise<boolean> {
    const paths = new Set([
      this.options.store.databasePath,
      `${this.options.store.databasePath}-wal`,
      `${this.options.store.databasePath}-shm`,
      this.options.artifactStore.baseDir,
      ...this.options.store.assertAuthoritativePurgeInspectionRoots(this.inspectionRoots).map(root => root.path)
    ]);
    const budget = inspectionBudget();
    for (const path of paths) {
      if (await pathMatchesProof(path, proof, this.options.store, budget)) return true;
    }
    return false;
  }
}

const MAX_INSPECTION_FILES = 4_096;
const MAX_INSPECTION_FILE_BYTES = 16 * 1024 * 1024;
const MAX_INSPECTION_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_INSPECTION_WINDOWS = 1_000_000;

interface InspectionBudget {
  files: number;
  bytes: number;
  windows: number;
}

function inspectionBudget(): InspectionBudget {
  return { files: 0, bytes: 0, windows: 0 };
}

async function pathMatchesProof(
  path: string,
  proof: SensitiveInspectionProofSet,
  store: StateStore,
  budget: InspectionBudget
): Promise<boolean> {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (metadata.isSymbolicLink()) return true;
  if (metadata.isDirectory()) {
    for (const entry of await readdir(path)) {
      if (await pathMatchesProof(join(path, entry), proof, store, budget)) return true;
    }
    return false;
  }
  if (!metadata.isFile()) return true;
  budget.files += 1;
  budget.bytes += metadata.size;
  const lengths = new Set(proof.proofs.map(item => item.byteLength));
  budget.windows += [...lengths].reduce((total, length) => total + Math.max(0, metadata.size - length + 1), 0);
  if (budget.files > MAX_INSPECTION_FILES || metadata.size > MAX_INSPECTION_FILE_BYTES ||
      budget.bytes > MAX_INSPECTION_TOTAL_BYTES || budget.windows > MAX_INSPECTION_WINDOWS) {
    throw new PurgeError("purge_incomplete", "pending", "inspection performance bound exceeded");
  }
  const contents = await readFile(path);
  return store.matchesSensitiveInspectionProof(contents, proof);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
