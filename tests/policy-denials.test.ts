import { describe, expect, it } from "vitest";

import { PolicyDenialRepository } from "../src/policy/denials.js";
import { inspectStateRows, openFixtureStateStore } from "../src/state/testing.js";

const INPUT = {
  publicOperation: "grok_x_search",
  operationId: "grok.x_search",
  provider: "grok" as const,
  phase: "routing",
  code: "policy_denied",
  reason: "experimental_opt_in_required",
  routeMode: "manual" as const,
  responseMode: "sync" as const
};

describe("policy denial observability", () => {
  it("aggregates by bounded dimensions and preserves a recent diagnostic window", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new PolicyDenialRepository(fixture.store);
      repository.record(INPUT);
      repository.record(INPUT);
      fixture.setNow("2026-07-12T00:00:00.000Z");
      repository.record(INPUT);

      expect(inspectStateRows(fixture.databasePath, "policy_denial_daily")).toEqual([
        expect.objectContaining({ day: "2026-07-11", count: 2 }),
        expect.objectContaining({ day: "2026-07-12", count: 1 })
      ]);
      expect(repository.summary()).toEqual({
        windowDays: 7,
        total: 3,
        top: [{
          ...INPUT,
          count: 3,
          firstSeenAt: "2026-07-11T00:00:00.000Z",
          lastSeenAt: "2026-07-12T00:00:00.000Z"
        }]
      });
    } finally {
      fixture.close();
    }
  });

  it("prunes expired daily aggregates on the next observation", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new PolicyDenialRepository(fixture.store, 30);
      repository.record(INPUT);
      fixture.setNow("2026-08-11T00:00:00.000Z");
      repository.record({ ...INPUT, reason: "current_denial" });

      expect(inspectStateRows(fixture.databasePath, "policy_denial_daily")).toEqual([
        expect.objectContaining({ day: "2026-08-11", reason: "current_denial", count: 1 })
      ]);
    } finally {
      fixture.close();
    }
  });

  it("retains at most thirty inclusive date buckets at the boundary", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new PolicyDenialRepository(fixture.store, 30);
      repository.record(INPUT);
      fixture.setNow("2026-08-09T00:00:00.000Z");
      repository.record({ ...INPUT, reason: "bucket_30" });
      expect(inspectStateRows(fixture.databasePath, "policy_denial_daily").map(row => row.day))
        .toEqual(["2026-07-11", "2026-08-09"]);

      fixture.setNow("2026-08-10T00:00:00.000Z");
      repository.record({ ...INPUT, reason: "bucket_31" });
      expect(inspectStateRows(fixture.databasePath, "policy_denial_daily")).toEqual([
        expect.objectContaining({ day: "2026-08-09", reason: "bucket_30" }),
        expect.objectContaining({ day: "2026-08-10", reason: "bucket_31" })
      ]);
    } finally {
      fixture.close();
    }
  });

  it("rejects unbounded diagnostic dimensions before persistence", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new PolicyDenialRepository(fixture.store);
      expect(() => repository.record({
        ...INPUT,
        reason: "contains private text with spaces"
      })).toThrow("invalid policy denial reason");
      expect(inspectStateRows(fixture.databasePath, "policy_denial_daily")).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("collapses arbitrary private-looking operation dimensions to one unknown bucket", () => {
    const fixture = openFixtureStateStore();
    try {
      const repository = new PolicyDenialRepository(fixture.store);
      repository.record({
        ...INPUT,
        publicOperation: "private_canary_operation_one",
        operationId: "private.canary.operation.one",
        provider: "arbitrary-provider" as never
      });
      repository.record({
        ...INPUT,
        publicOperation: "private_canary_operation_two",
        operationId: "private.canary.operation.two",
        provider: "another-provider" as never
      });

      expect(inspectStateRows(fixture.databasePath, "policy_denial_daily")).toEqual([
        expect.objectContaining({
          public_operation: "unknown",
          operation_id: "unknown",
          provider: "unknown",
          count: 2
        })
      ]);
      expect(JSON.stringify(repository.summary())).not.toContain("private_canary");
    } finally {
      fixture.close();
    }
  });
});
