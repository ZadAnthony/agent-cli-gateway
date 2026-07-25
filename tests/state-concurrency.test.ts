import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { StateStore } from "../src/state/store.js";
import { createFixtureDirectory, fixtureJob } from "../src/state/testing.js";

describe("StateStore concurrency", () => {
  it("deduplicates an idempotent job across two connections", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const a = StateStore.open({ path });
    const b = StateStore.open({ path });
    try {
      const first = a.transaction(tx => tx.createIdempotentJob(fixtureJob("first", "h1", { idempotencyKey: "k1" })));
      const second = b.transaction(tx => tx.createIdempotentJob(fixtureJob("second", "h1", { idempotencyKey: "k1" })));
      expect(second.jobId).toBe(first.jobId);
      expect(second.created).toBe(false);
    } finally {
      a.close();
      b.close();
    }
  });

  it("waits only for the configured bounded busy timeout", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const a = StateStore.open({ path, busyTimeoutMs: 80 });
    const b = StateStore.open({ path, busyTimeoutMs: 80 });
    try {
      expect(b.pragma("busy_timeout")).toBe(80);
      expect(() => a.transaction(() => {
        const started = Date.now();
        expect(() => b.transaction(tx => tx.createIdempotentJob(fixtureJob("blocked", "h"))))
          .toThrowError(expect.objectContaining({ code: "database_busy" }));
        const elapsedMs = Date.now() - started;
        expect(elapsedMs).toBeGreaterThanOrEqual(60);
        expect(elapsedMs).toBeLessThan(2_000);
      })).not.toThrow();
    } finally {
      a.close();
      b.close();
    }
  });

  it("uses only trusted transaction time and fences stale lease tokens", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    let now = Date.parse("2026-07-11T00:00:00.000Z");
    const store = StateStore.open({ path, clock: () => new Date(now) });
    try {
      expect(store.leases.acquire.length).toBe(3);
      const first = store.leases.acquire("scanner", "owner-1", 1_000);
      expect(first?.expiresAtMs).toBe(now + 1_000);
      now += 2_000;
      const second = store.leases.acquire("scanner", "owner-2", 1_000);
      expect(second?.fence).toBe((first?.fence ?? 0) + 1);
      expect(store.leases.renew(first!, 1_000)).toBeUndefined();
      expect(store.leases.release(first!)).toBe(false);
      expect(() => store.transaction(tx => {
        tx.assertLease(first!);
        tx.createIdempotentJob(fixtureJob("stale-write", "h"));
      })).toThrowError(expect.objectContaining({ code: "stale_lease" }));
      expect(store.getJob("job-stale-write")).toBeUndefined();
      const renewed = store.leases.renew(second!, 1_000);
      expect(renewed?.expiresAtMs).toBe(now + 1_000);
      expect(store.leases.release(renewed!)).toBe(true);
    } finally {
      store.close();
    }
  });

  it("rejects non-integer, non-finite, non-positive, and overflowing lease TTLs", () => {
    const path = join(createFixtureDirectory(), "state.sqlite");
    const store = StateStore.open({ path, clock: () => new Date("9999-12-31T23:59:59.999Z") });
    try {
      for (const ttl of [0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
        expect(() => store.leases.acquire("scanner", "owner", ttl))
          .toThrowError(expect.objectContaining({ code: "invalid_lease_ttl" }));
      }
    } finally {
      store.close();
    }
  });
});
