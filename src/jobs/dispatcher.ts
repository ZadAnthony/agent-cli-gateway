import { spawn } from "node:child_process";

import { defaultGatewayConfig, type NormalizedGatewayConfig } from "../config/schema.js";
import {
  computeJobPolicyRevision,
  createInternalWorkerBootstrapEnv
} from "./bootstrap.js";
import { JobRepository } from "./repository.js";
import type { JobCrashInjector, WorkerSpawner, WorkerSpawnRequest } from "./types.js";
import { buildChildEnv } from "../process/env.js";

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
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
    await this.inFlightScan?.catch(() => undefined);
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
    const scanner = this.repository.acquireScannerLease(this.options.ownerId);
    if (!scanner) return;
    try {
      this.repository.reconcileExpired(this.maxPerScan);
      for (let count = 0; count < this.maxPerScan; count += 1) {
        const claim = this.repository.claimNextQueued(this.options.ownerId);
        if (!claim) break;
        this.options.crashInjector?.("after_dispatch_claim", claim.jobId);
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
        await this.spawnWorker(request);
      }
    } finally {
      this.repository.releaseScannerLease(scanner);
    }
  }
}

export function detachedWorkerSpawner(cliPath: string, spawnProcess: typeof spawn = spawn): WorkerSpawner {
  return async request => {
    await new Promise<void>((resolve, reject) => {
      const child = spawnProcess(process.execPath, [cliPath, ...request.argv], {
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
