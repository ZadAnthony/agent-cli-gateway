import type { ProcessControlStage, ProcessIdentity } from "../jobs/types.js";
import type { RunProcessOptions } from "./runner.js";
import type { ProcessDisposition } from "../execution/invocationTypes.js";
import type { ExpectedExecutableIdentity } from "./runner.js";

export interface InvocationProcessAuthority {
  authorizeSpawn(): Promise<boolean> | boolean;
  authorizeControlStage(stage: ProcessControlStage): Promise<boolean> | boolean;
  onSpawn(identity: ProcessIdentity): void;
}

/**
 * One invocation owns one serial sequence of provider process groups.  The
 * durable schema has a single recoverable process identity, so a later group
 * is forbidden until the prior group is proven closed.  Any missing proof is
 * terminally ambiguous rather than being treated as a successful leader exit.
 */
export class InvocationProcessHost {
  private started = false;
  private closureUnknown = false;
  private activeIdentity: ProcessIdentity | undefined;

  constructor(
    private readonly authority: InvocationProcessAuthority,
    readonly expectedExecutableIdentity?: ExpectedExecutableIdentity
  ) {}

  processOptions(signal: AbortSignal): Pick<
    RunProcessOptions,
    "signal" | "authorizeSpawn" | "authorizeControlStage" | "onSpawn" | "onProcessClose" | "expectedExecutableIdentity"
  > {
    return {
      signal,
      authorizeSpawn: async () => await this.authorizeSpawn(),
      authorizeControlStage: async stage => await this.authorizeControlStage(stage),
      onSpawn: identity => this.recordSpawn(identity),
      onProcessClose: (identity, allClosed) => this.recordProcessClose(identity, allClosed),
      ...(this.expectedExecutableIdentity ? { expectedExecutableIdentity: this.expectedExecutableIdentity } : {})
    };
  }

  async authorizeSpawn(): Promise<boolean> {
    if (this.closureUnknown || this.activeIdentity) return false;
    try {
      return await this.authority.authorizeSpawn();
    } catch {
      return false;
    }
  }

  async authorizeControlStage(stage: ProcessControlStage): Promise<boolean> {
    if (this.closureUnknown) return false;
    try {
      return await this.authority.authorizeControlStage(stage);
    } catch {
      return false;
    }
  }

  recordSpawn(identity: ProcessIdentity): void {
    if (this.closureUnknown || this.activeIdentity) {
      this.closureUnknown = true;
      throw new InvocationProcessHostError(
        "orphan_process_unknown",
        "a provider process was started before the prior process group was proven closed"
      );
    }
    this.started = true;
    this.activeIdentity = identity;
    try {
      this.authority.onSpawn(identity);
    } catch (error) {
      // The runner must clean up this already-created process. Until it reports
      // a complete group close the durable worker must keep its locks quarantined.
      this.closureUnknown = true;
      throw error;
    }
  }

  recordProcessClose(identity: ProcessIdentity, allClosed: boolean): void {
    if (!this.activeIdentity || !sameIdentity(this.activeIdentity, identity)) {
      this.closureUnknown = true;
      return;
    }
    this.activeIdentity = undefined;
    if (!allClosed) this.closureUnknown = true;
  }

  disposition(): ProcessDisposition {
    if (!this.started) return "never_started";
    if (this.closureUnknown || this.activeIdentity) return "closure_unknown";
    return "all_closed";
  }
}

export class InvocationProcessHostError extends Error {
  constructor(
    readonly code: "orphan_process_unknown",
    message: string
  ) {
    super(`${code}: ${message}`);
    this.name = "InvocationProcessHostError";
  }
}

function sameIdentity(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return left.pid === right.pid && left.pgid === right.pgid &&
    left.startIdentity === right.startIdentity && left.workerNonce === right.workerNonce;
}
