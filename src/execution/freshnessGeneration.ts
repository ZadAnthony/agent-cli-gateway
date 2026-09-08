import type { NormalizedGatewayConfig } from "../config/schema.js";
import { sameBinaryIdentity } from "../discovery/fingerprint.js";
import { DiscoveryManager } from "../discovery/manager.js";
import type { DiscoverySnapshot } from "../discovery/types.js";
import type { ProviderId } from "../types.js";
import type { ProviderDriver } from "../providers/drivers/types.js";
import { VerifiedDriverCatalog } from "./verifiedDriverCatalog.js";

/**
 * One immutable request-facing view of discovery and its matching verified
 * driver catalog. Consumers must carry this object through route, bind, and
 * durable preflight rather than independently reading two mutable stores.
 */
export interface DiscoveryDriverGeneration {
  readonly snapshot: DiscoverySnapshot;
  readonly catalog: VerifiedDriverCatalog;
}

export interface DiscoveryGenerationOwnerOptions {
  readonly discovery: DiscoveryManager;
  readonly config: NormalizedGatewayConfig;
  readonly resolveDrivers: () => readonly ProviderDriver[];
}

/**
 * Resident-Gateway freshness owner.
 *
 * Every request first makes a cheap local identity observation. Only a changed
 * provider receives its full command/native-control discovery. A replacement
 * snapshot is verified into a new catalog before publication, so a caller can
 * see either the old complete generation or the new complete generation, never
 * a new snapshot with an old catalog. Same-provider refreshes are singleflight;
 * the short publication queue preserves independent provider updates.
 */
export class DiscoveryGenerationOwner {
  private generation: DiscoveryDriverGeneration | undefined;
  private startupPromise: Promise<DiscoveryDriverGeneration> | undefined;
  private publicationTail: Promise<void> = Promise.resolve();
  private fullRefreshPromise: Promise<DiscoveryDriverGeneration> | undefined;
  private readonly providerRefreshes = new Map<ProviderId, Promise<DiscoveryDriverGeneration>>();

  constructor(private readonly options: DiscoveryGenerationOwnerOptions) {}

  current(): DiscoverySnapshot | undefined {
    return this.generation?.snapshot;
  }

  currentGeneration(): DiscoveryDriverGeneration | undefined {
    return this.generation;
  }

  async startup(): Promise<DiscoveryDriverGeneration> {
    return await this.ensureStartup(this.refreshDeadlineAtMs());
  }

  private async ensureStartup(deadlineAtMs: number): Promise<DiscoveryDriverGeneration> {
    this.startupPromise ??= (async () => {
      const snapshot = await this.options.discovery.startup({
        deadlineMs: this.remainingDeadlineMs(deadlineAtMs)
      });
      const generation = await this.buildGeneration(snapshot);
      this.assertWithinDeadline(deadlineAtMs);
      this.generation = generation;
      return generation;
    })().catch(error => {
      this.startupPromise = undefined;
      throw error;
    });
    return await this.startupPromise;
  }

  /** Explicit operator refresh: refresh all providers as one new generation. */
  async refresh(): Promise<DiscoveryDriverGeneration> {
    const deadlineAtMs = this.refreshDeadlineAtMs();
    await this.ensureStartup(deadlineAtMs);
    if (!this.fullRefreshPromise) {
      const promise = this.enqueue(async () => await this.publishCandidate(undefined, deadlineAtMs));
      this.fullRefreshPromise = promise;
      void promise.finally(() => {
        if (this.fullRefreshPromise === promise) this.fullRefreshPromise = undefined;
      }).catch(() => undefined);
    }
    return await this.fullRefreshPromise;
  }

  /**
   * Acquire one immutable generation for a new request. Identity observation is
   * local only; full probes are limited to providers whose executable facts
   * changed since the currently published generation.
   */
  async acquire(providers: readonly ProviderId[]): Promise<DiscoveryDriverGeneration> {
    const deadlineAtMs = this.refreshDeadlineAtMs();
    const requested = [...new Set(providers)];
    if (!this.generation) {
      // The first request probes only the CLI it names. A discovery seam
      // without provider-scoped preview (isolated tests) still starts whole.
      const scoped = this.options.discovery as unknown as Partial<Pick<DiscoveryManager, "previewRefresh" | "publish">>;
      if (requested.length > 0 && typeof scoped.previewRefresh === "function" && typeof scoped.publish === "function") {
        await this.awaitCallerDeadline(
          Promise.all(requested.map(provider => this.refreshProvider(provider))),
          deadlineAtMs
        );
        return this.requireGeneration();
      }
      await this.ensureStartup(deadlineAtMs);
    }
    if (requested.length === 0) return this.requireGeneration();
    // A few isolated legacy test seams inject only startup/current discovery.
    // They cannot support a local filesystem observation, so retain their one
    // already immutable fixture generation rather than manufacturing a probe.
    const observer = this.options.discovery as unknown as Partial<Pick<DiscoveryManager, "observeBinaryIdentity">>;
    if (typeof observer.observeBinaryIdentity !== "function") return this.requireGeneration();
    const observed = await this.awaitCallerDeadline(
      Promise.all(requested.map(async provider => ({
        provider,
        identity: await observer.observeBinaryIdentity!(provider)
      }))),
      deadlineAtMs
    );
    const current = this.requireGeneration();
    const drifted = observed
      .filter(({ provider, identity }) => !sameBinaryIdentity(current.snapshot.providers[provider].binaryIdentity, identity))
      .map(({ provider }) => provider);
    if (drifted.length === 0) return current;
    await this.awaitCallerDeadline(
      Promise.all(drifted.map(provider => this.refreshProvider(provider))),
      deadlineAtMs
    );
    return this.requireGeneration();
  }

  /**
   * Invalidation remains an explicit control-plane operation. It clears the
   * resident generation so the next request performs a fresh startup before it
   * can route or bind.
   */
  invalidate(provider: ProviderId): void {
    const invalidator = this.options.discovery as unknown as Partial<Pick<DiscoveryManager, "invalidate">>;
    invalidator.invalidate?.(provider);
    this.generation = undefined;
    this.startupPromise = undefined;
  }

  private async refreshProvider(provider: ProviderId): Promise<DiscoveryDriverGeneration> {
    const existing = this.providerRefreshes.get(provider);
    if (existing) return await existing;
    // A refresh is shared provider work, not an extension of whichever caller
    // first observed drift. Each caller races its own deadline while waiting,
    // so an already-expiring caller cannot shorten or cancel the shared work.
    //
    // 探测并发进行：一个 provider 的慢 CLI 不能让另一个 provider 的首个请求排队。
    // 只有"把新鲜条目合并进当前已发布快照并发布"这一步串行，避免并发发布互相覆盖。
    const deadlineAtMs = this.refreshDeadlineAtMs();
    const promise = (async () => {
      this.assertWithinDeadline(deadlineAtMs);
      const candidate = await this.options.discovery.previewRefresh({
        providers: [provider],
        deadlineMs: this.remainingDeadlineMs(deadlineAtMs)
      });
      return await this.enqueue(async () => await this.publishScoped(provider, candidate, deadlineAtMs));
    })();
    this.providerRefreshes.set(provider, promise);
    void promise.finally(() => {
      if (this.providerRefreshes.get(provider) === promise) this.providerRefreshes.delete(provider);
    }).catch(() => undefined);
    return await promise;
  }

  /**
   * Merge one provider's fresh discovery into the generation published right
   * now, then verify and publish. The published generation, not the cache
   * snapshot the probe started from, is the authority for every other
   * provider, so two providers refreshed concurrently keep each other's facts.
   */
  private async publishScoped(
    provider: ProviderId,
    candidate: DiscoverySnapshot,
    deadlineAtMs: number
  ): Promise<DiscoveryDriverGeneration> {
    this.assertWithinDeadline(deadlineAtMs);
    const base = this.generation?.snapshot;
    const assembler = this.options.discovery as unknown as Partial<Pick<DiscoveryManager, "assemble">>;
    const merged = base && typeof assembler.assemble === "function"
      ? assembler.assemble({ ...base.providers, [provider]: candidate.providers[provider] })
      : candidate;
    const verified = await this.buildGeneration(merged);
    this.assertWithinDeadline(deadlineAtMs);
    const snapshot = await this.options.discovery.publish(merged);
    const generation = Object.freeze({ snapshot, catalog: verified.catalog });
    this.generation = generation;
    return generation;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.publicationTail.then(operation, operation);
    this.publicationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  private refreshDeadlineAtMs(): number {
    return Date.now() + this.options.config.timeouts.requestMs;
  }

  private remainingDeadlineMs(deadlineAtMs: number): number {
    return Math.max(0, deadlineAtMs - Date.now());
  }

  private awaitCallerDeadline<T>(operation: Promise<T>, deadlineAtMs: number): Promise<T> {
    const remainingMs = this.remainingDeadlineMs(deadlineAtMs);
    if (remainingMs === 0) {
      // The operation may already have been started by the caller expression.
      // Consume its eventual settlement even though this caller has expired.
      void operation.then(() => undefined, () => undefined);
      return Promise.reject(this.deadlineExceededError());
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const settle = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        complete();
      };
      timer = setTimeout(() => settle(() => reject(this.deadlineExceededError())), remainingMs);
      void operation.then(
        value => settle(() => resolve(value)),
        error => settle(() => reject(error))
      );
    });
  }

  private assertWithinDeadline(deadlineAtMs: number): void {
    if (this.remainingDeadlineMs(deadlineAtMs) === 0) {
      throw this.deadlineExceededError();
    }
  }

  private deadlineExceededError(): Error {
    return new Error("capability_unavailable: discovery refresh deadline exceeded");
  }

  private async publishCandidate(
    providers: readonly ProviderId[] | undefined,
    deadlineAtMs: number
  ): Promise<DiscoveryDriverGeneration> {
    this.assertWithinDeadline(deadlineAtMs);
    const candidate = await this.options.discovery.previewRefresh({
      ...(providers === undefined ? {} : { providers }),
      deadlineMs: this.remainingDeadlineMs(deadlineAtMs)
    });
    this.assertWithinDeadline(deadlineAtMs);
    const verified = await this.buildGeneration(candidate);
    this.assertWithinDeadline(deadlineAtMs);
    // Cache publication happens only after the catalog has been completely
    // rebuilt. A failed refresh therefore leaves the prior generation intact.
    const snapshot = await this.options.discovery.publish(candidate);
    const generation = Object.freeze({ snapshot, catalog: verified.catalog });
    this.generation = generation;
    // A scoped first generation is a real generation; a later explicit
    // startup() still performs the whole-catalog refresh.
    return generation;
  }

  private async buildGeneration(snapshot: DiscoverySnapshot): Promise<DiscoveryDriverGeneration> {
    const catalog = new VerifiedDriverCatalog({
      config: this.options.config,
      resolveDrivers: this.options.resolveDrivers
    });
    await catalog.verify(snapshot);
    return Object.freeze({ snapshot, catalog });
  }

  private requireGeneration(): DiscoveryDriverGeneration {
    if (!this.generation) throw new Error("capability_unavailable: discovery generation is unavailable");
    return this.generation;
  }
}
