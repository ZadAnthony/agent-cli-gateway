import { realpathSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CONTRACT_VERSION } from "../src/contracts/index.js";
import { immutableRequestHash } from "../src/jobs/idempotency.js";
import {
  boundOperationDigest,
  canonicalExecutionCwd,
  canonicalOperationLocks,
  materializeOperationArguments
} from "../src/jobs/operationBinding.js";
import { OperationRegistry } from "../src/jobs/operationRegistry.js";
import {
  OPERATION_SPEC_VERSION,
  type JobRuntimeRevisions
} from "../src/jobs/runtimeRevisions.js";
import type { OperationSpec, StoredExecutionEnvelope } from "../src/jobs/types.js";
import { CURRENT_SCHEMA_VERSION } from "../src/state/schema.js";

const executionCwd = realpathSync.native(process.cwd());
const cwdIdentity = immutableRequestHash(executionCwd);
const argumentsForJob = { prompt: "recover historical job" };
const runtimeRevisions: JobRuntimeRevisions = {
  gatewayPackageVersion: "0.1.2",
  workerPackageVersion: "0.1.2",
  adapterId: "gateway.provider-cli",
  adapterRevision: "adapter-v1",
  driverRevisions: { "claude.headless": "claude.headless-v1" }
};

function operationSpec(overrides: Partial<OperationSpec> = {}): OperationSpec {
  return {
    contractVersion: CONTRACT_VERSION,
    stateSchemaVersion: CURRENT_SCHEMA_VERSION,
    version: OPERATION_SPEC_VERSION,
    gatewayPackageVersion: "0.1.1",
    workerPackageVersion: "0.1.1",
    adapterId: "gateway.provider-cli",
    adapterRevision: "adapter-v1",
    operationId: "claude.request",
    provider: "claude",
    driverId: "claude.headless",
    driverRevision: "claude.headless-v1",
    catalogRevision: "catalog-r1",
    routerRevision: "router-r1",
    routeDecisionId: "route-r1",
    contextManifestId: "manifest-r1",
    policyRevision: "policy-r1",
    executionConfigRevision: "config-r1",
    executionCwd,
    cwdIdentity,
    payloadId: "payload-r1",
    argumentDigest: boundOperationDigest("claude", argumentsForJob, executionCwd, cwdIdentity),
    ...overrides
  };
}

function executionEnvelope(
  spec: OperationSpec,
  revisions: { catalog: string; router: string; policy: string } = {
    catalog: spec.catalogRevision,
    router: spec.routerRevision,
    policy: spec.policyRevision
  }
): StoredExecutionEnvelope {
  return {
    jobRouteDecisionId: spec.routeDecisionId,
    payloadId: spec.payloadId,
    payload: { toolName: "claude_request", arguments: argumentsForJob },
    locks: canonicalOperationLocks(spec.provider, argumentsForJob, spec.cwdIdentity),
    routeDecision: {
      routeDecisionId: spec.routeDecisionId,
      provider: spec.provider,
      operationId: spec.operationId,
      driverId: spec.driverId,
      revisions
    }
  };
}

function registry(): OperationRegistry {
  return new OperationRegistry({ executionConfigRevision: "config-r1", runtimeRevisions });
}

describe("durable operation compatibility", () => {
  it("uses common cwd for every provider and only locks a bound session identity", () => {
    for (const provider of ["claude", "codex", "grok", "agy"] as const) {
      expect(canonicalExecutionCwd(provider, { cwd: ".", workingDir: "/ignored" }, process.cwd()))
        .toBe(executionCwd);
      expect(materializeOperationArguments(provider, { prompt: "cwd" }, executionCwd)).toMatchObject({
        cwd: executionCwd,
        ...(provider === "codex" ? { workingDir: executionCwd } : {})
      });
    }
    const native = {
      gatewaySessionId: "gateway-a",
      provider: "claude" as const,
      nativeSessionId: "native-shared"
    };
    expect(canonicalOperationLocks("claude", { prompt: "one" }, cwdIdentity, native))
      .toEqual(canonicalOperationLocks("claude", { prompt: "two" }, cwdIdentity, {
        ...native,
        gatewaySessionId: "gateway-alias"
      }));
    expect(canonicalOperationLocks("claude", { prompt: "fresh" }, cwdIdentity)).toEqual([]);
  });

  it("refuses to invent a task directory when the caller supplies none", () => {
    for (const provider of ["claude", "codex", "grok", "agy"] as const) {
      expect(() => canonicalExecutionCwd(provider, { prompt: "no cwd" }))
        .toThrow(/working directory/i);
    }
  });

  it("allows a historical product patch when every execution revision still matches", () => {
    const spec = operationSpec();

    expect(registry().resolve(spec, executionEnvelope(spec))).toMatchObject({
      requestToolName: "claude_request",
      spec: {
        gatewayPackageVersion: "0.1.1",
        workerPackageVersion: "0.1.1"
      }
    });
  });

  it.each([
    ["adapter revision", operationSpec({ adapterRevision: "adapter-v2" }), undefined],
    ["driver revision", operationSpec({ driverRevision: "claude.headless-v2" }), undefined],
    ["execution configuration revision", operationSpec({ executionConfigRevision: "config-r2" }), undefined],
    [
      "policy revision",
      operationSpec(),
      { catalog: "catalog-r1", router: "router-r1", policy: "policy-r2" }
    ]
  ] as const)("rejects %s drift before any durable execution", (_label, spec, revisions) => {
    expect(registry().resolve(spec, executionEnvelope(spec, revisions ?? undefined))).toBeUndefined();
  });
});
