import { spawn } from "node:child_process";
import { dirname, extname } from "node:path";

import { defaultGatewayConfig, type NormalizedGatewayConfig } from "../config/schema.js";
import {
  computeJobPolicyRevision,
  createInternalWorkerBootstrapEnv
} from "./bootstrap.js";
import { JobRepository } from "./repository.js";
import type { DurableJobRecord, JobCrashInjector, JobLeaseClaim, WorkerSpawner, WorkerSpawnRequest } from "./types.js";
import { buildChildEnv } from "../process/env.js";

function isDispatchSpawnFailure(job: DurableJobRecord | undefined): boolean {
  const result = job?.result;
  return job?.state === "failed" && result !== null && typeof result === "object" && !Array.isArray(result) &&
    (result as Record<string, unknown>).code === "spawn_failed";
}

export interface JobDispatcherOptions {
  ownerId: string;
  intervalMs?: number;
  maxPerScan?: number;
  crashInjector?: JobCrashInjector;
  config?: NormalizedGatewayConfig;
  onError?: (error: unknown) => void;
}

export class JobDispatcher {
  private interval: NodeJS.Timeout | undefined;
  private readonly intervalMs: number;
  private readonly maxPerScan: number;
  private readonly config: NormalizedGatewayConfig;
  private readonly policyRevision: string;
  private inFlightScan: Promise<void> | undefined;
  private tail: Promise<void> = Promise.resolve();
  private stopVersion = 0;
  lastError: unknown;

  constructor(
    private readonly repository: JobRepository,
    private readonly spawnWorker: WorkerSpawner,
    private readonly options: JobDispatcherOptions
  ) {
    this.intervalMs = options.intervalMs ?? 1_000;
    this.maxPerScan = options.maxPerScan ?? 32;
    this.config = options.config ?? defaultGatewayConfig();
    this.policyRevision = computeJobPolicyRevision(this.config);
    if (!Number.isInteger(this.intervalMs) || this.intervalMs <= 0 ||
        !Number.isInteger(this.maxPerScan) || this.maxPerScan <= 0 || this.maxPerScan > 1_000) {
      throw new RangeError("invalid dispatcher bounds");
    }
  }

  async startupScan(): Promise<void> {
    await this.scanOnce();
  }

  start(): void {
    if (this.interval) return;
    this.interval = setInterval(() => { this.startIntervalScan(); }, this.intervalMs);
    this.interval.unref?.();
  }

  async stop(): Promise<void> {
    this.stopVersion += 1;
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
    await this.inFlightScan?.catch(() => undefined);
    await this.tail;
  }

  private startIntervalScan(): void {
    if (this.inFlightScan) return;
    const scan = this.scanOnce();
    this.inFlightScan = scan;
    void scan.catch(error => {
      this.lastError = error;
      try { this.options.onError?.(error); } catch { /* error reporting must not reject the interval task */ }
    }).finally(() => {
      if (this.inFlightScan === scan) this.inFlightScan = undefined;
    });
  }

  async scanOnce(): Promise<void> {
    const scanVersion = this.stopVersion;
    await this.serialize(async () => {
      if (scanVersion !== this.stopVersion) return;
      await this.scanQueued(scanVersion);
    });
  }

  /**
   * Dispatch one accepted durable job immediately. A bound continuation may
   * atomically claim its older queued peer to preserve session FIFO order.
   */
  async handoffJob(jobId: string): Promise<void> {
    await this.serialize(async () => {
      const claim = this.repository.claimForHandoff(jobId, this.options.ownerId);
      if (!claim) {
        // A prior same-session spawn failure may have terminalized this exact
        // accepted target. Surface it to the request path; ordinary active or
        // terminal races remain successful handoffs.
        if (isDispatchSpawnFailure(this.repository.get(jobId))) throw new Error("spawn_failed");
        return;
      }
      this.options.crashInjector?.("after_dispatch_claim", claim.jobId);
      try {
        await this.spawnClaim(claim);
      } catch (error) {
        const target = this.repository.get(jobId);
        if (isDispatchSpawnFailure(target)) throw error;
        if (target && target.state !== "queued") return;
        throw error;
      }
    });
  }

  /** Spawn an already-claimed session successor from a detached worker. */
  async handoffClaim(claim: JobLeaseClaim): Promise<void> {
    await this.serialize(async () => {
      await this.spawnClaim(claim);
    });
  }

  private async scanQueued(scanVersion: number): Promise<void> {
    const scanner = this.repository.acquireScannerLease(this.options.ownerId);
    if (!scanner) return;
    try {
      this.repository.reconcileExpired(this.maxPerScan);
      for (let count = 0; count < this.maxPerScan && scanVersion === this.stopVersion; count += 1) {
        const claim = this.repository.claimNextQueued(this.options.ownerId);
        if (!claim) break;
        this.options.crashInjector?.("after_dispatch_claim", claim.jobId);
        await this.spawnClaim(claim);
      }
    } finally {
      this.repository.releaseScannerLease(scanner);
    }
  }

  private async spawnClaim(claim: JobLeaseClaim): Promise<void> {
    const request: WorkerSpawnRequest = {
      jobId: claim.jobId,
      fence: claim.fence,
      detached: true,
      argv: ["internal-job-worker", "--job-id", claim.jobId, "--fence", String(claim.fence)],
      env: createInternalWorkerBootstrapEnv(
        this.config,
        this.policyRevision,
        this.repository.store.databasePath
      )
    };
    try {
      await this.spawnWorker(request);
    } catch (error) {
      this.repository.failDispatchSpawn(claim.jobId, claim.fence, this.options.ownerId);
      throw error;
    }
  }

  private async serialize(operation: () => Promise<void>): Promise<void> {
    const next = this.tail.then(operation, operation);
    this.tail = next.then(() => undefined, () => undefined);
    await next;
  }
}

export function detachedWorkerSpawner(cliPath: string, spawnProcess: typeof spawn = spawn): WorkerSpawner {
  return async request => {
    await new Promise<void>((resolve, reject) => {
      // Development runs the TypeScript entrypoint directly; the published
      // package has the compiled JavaScript one.  Keep the child invocation
      // explicit instead of inheriting arbitrary parent process flags.
      const loader = extname(cliPath) === ".ts" ? ["--import", "tsx"] : [];
      const child = spawnProcess(process.execPath, [...loader, cliPath, ...request.argv], {
        // Resolve the development `tsx` loader from the Gateway package, not
        // from the caller's workspace. The durable operation still carries
        // and enforces its own execution cwd before provider spawn.
        cwd: dirname(cliPath),
        detached: true,
        stdio: "ignore",
        shell: false,
        env: buildChildEnv(request.env)
      });
      const onError = (error: Error) => reject(error);
      child.once("error", onError);
      child.once("spawn", () => {
        child.off("error", onError);
        child.on("error", () => undefined);
        child.unref();
        resolve();
      });
    });
  };
}
