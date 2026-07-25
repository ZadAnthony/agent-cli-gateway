import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RoutePlan } from "../contracts/index.js";

import type { StoredRoutePlan } from "../routing/planStore.js";
import { createGatewayRouterAuthority } from "../routing/planStore.js";
import { candidateFactsHash } from "../routing/scoring.js";
import type { RoutePlanConsumptionInput } from "../routing/types.js";
import type { RouterCandidateInput, RouterPlanInput } from "../routing/types.js";
import { normalizeExecutionPolicy } from "../policy/normalize.js";
import type { CreateJobInput } from "./store.js";
import { StateStore } from "./store.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const NOW = "2026-07-11T00:00:00.000Z";

export function createFixtureDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "agent-cli-gateway-state-"));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function openFixtureStateStore(options: {
  gatewayOwnedRootKinds?: readonly ("debug" | "residual")[];
} = {}) {
  const directory = createFixtureDirectory();
  const databasePath = join(directory, "state", "state.sqlite");
  const backupDirectory = join(directory, "backups");
  const gatewayOwnedRoots = (options.gatewayOwnedRootKinds ?? []).map(kind => ({
    kind,
    path: join(directory, kind)
  }));
  let now = NOW;
  const store = StateStore.open({
    path: databasePath,
    backupDirectory,
    gatewayOwnedRoots,
    clock: () => new Date(now)
  });
  return {
    directory: join(directory, "state"), databasePath, backupDirectory,
    gatewayOwnedRoots: [{ kind: "backup" as const, path: backupDirectory }, ...gatewayOwnedRoots],
    store,
    setNow: (value: string) => { now = value; },
    close: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

const STATE_TABLES = new Set([
  "route_plans", "route_plan_consumptions", "route_decisions", "jobs", "job_payloads",
  "idempotency_keys", "job_events", "job_event_receipts", "resource_locks", "sessions", "artifacts",
  "purge_audit", "leases", "policy_denial_daily"
]);

function stateDatabase(databasePath: string): InstanceType<typeof DatabaseSync> {
  return new DatabaseSync(databasePath);
}

export function inspectStateRows(databasePath: string, table: string): Array<Record<string, unknown>> {
  if (!STATE_TABLES.has(table)) throw new TypeError("unknown state table");
  const database = stateDatabase(databasePath);
  try {
    return database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Array<Record<string, unknown>>;
  } finally {
    database.close();
  }
}

export function corruptRoutePlanPayload(databasePath: string, routePlanId: string, payload: string): void {
  const database = stateDatabase(databasePath);
  try {
    database.prepare("UPDATE route_plans SET payload_json = ? WHERE route_plan_id = ?").run(payload, routePlanId);
  } finally {
    database.close();
  }
}

export function corruptJobOperationSpec(databasePath: string, jobId: string, payload: string): void {
  const database = stateDatabase(databasePath);
  try {
    database.prepare("UPDATE jobs SET operation_spec_json = ? WHERE job_id = ?").run(payload, jobId);
  } finally {
    database.close();
  }
}

export function dropStateTable(databasePath: string, table: string): void {
  if (!STATE_TABLES.has(table)) throw new TypeError("unknown state table");
  const database = stateDatabase(databasePath);
  try {
    database.exec(`DROP TABLE ${table}`);
  } finally {
    database.close();
  }
}

export function fixtureJob(
  suffix: string,
  requestHash: string,
  overrides: Partial<CreateJobInput> = {}
): CreateJobInput {
  return {
    jobId: `job-${suffix}`,
    operationSpec: { version: 1, payloadRef: `payload-${suffix}` },
    requestHash,
    createdAt: NOW,
    ...overrides
  };
}

export function seedBackupCanaries(databasePath: string): void {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare(
      "INSERT INTO job_events(job_id, sequence, event_json) VALUES (?, 1, ?)"
    ).run("job-backup", JSON.stringify({ output: "CANARY_PROVIDER_OUTPUT" }));
    database.prepare(
      "INSERT INTO artifacts(manifest_id, job_id, manifest_json, retention_class, purge_state) VALUES (?, ?, ?, ?, ?)"
    ).run("artifact-1", "job-backup", JSON.stringify({ body: "CANARY_ARTIFACT_BODY" }), "default", "not_required");
  } finally {
    database.close();
  }
}

export function seedBindingDependents(databasePath: string, jobId: string): void {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA foreign_keys = ON");
    database.prepare("INSERT INTO job_events(job_id, sequence, event_json) VALUES (?, 1, '{}')").run(jobId);
    database.prepare(`
      INSERT INTO artifacts(manifest_id, job_id, manifest_json, retention_class, purge_state)
      VALUES ('binding-artifact', ?, '{}', 'default', 'complete')
    `).run(jobId);
    database.prepare(`
      INSERT INTO purge_audit(job_id, state, details_json, updated_at)
      VALUES (?, 'complete', '{}', ?)
    `).run(jobId, NOW);
  } finally {
    database.close();
  }
}

export function updateJobSafetyState(
  databasePath: string,
  jobId: string,
  values: {
    state?: string;
    leaseOwner?: string | null;
    leaseExpiresAt?: string | null;
    spawnIntentAt?: string | null;
  }
): void {
  const database = new DatabaseSync(databasePath);
  try {
    database.prepare(`
      UPDATE jobs SET state = COALESCE(?, state), lease_owner = ?, lease_expires_at = ?, spawn_intent_at = ?
      WHERE job_id = ?
    `).run(
      values.state ?? null,
      values.leaseOwner ?? null,
      values.leaseExpiresAt ?? null,
      values.spawnIntentAt ?? null,
      jobId
    );
  } finally {
    database.close();
  }
}

export function seedPruneSafetyEvidence(
  databasePath: string,
  jobId: string,
  suffix: string,
  values: {
    lockQuarantined?: 0 | 1;
    artifactState?: string;
    auditState?: string;
  }
): void {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA foreign_keys = ON");
    if (values.lockQuarantined !== undefined) {
      database.prepare(`
        INSERT INTO resource_locks(resource_type, resource_key, job_id, fence, quarantined)
        VALUES ('workspace', ?, ?, 1, ?)
      `).run(`lock-${suffix}`, jobId, values.lockQuarantined);
    }
    if (values.artifactState !== undefined) {
      database.prepare(`
        INSERT INTO artifacts(manifest_id, job_id, manifest_json, retention_class, purge_state)
        VALUES (?, ?, '{}', 'default', ?)
      `).run(`artifact-${suffix}`, jobId, values.artifactState);
    }
    if (values.auditState !== undefined) {
      database.prepare(`
        INSERT INTO purge_audit(job_id, state, details_json, updated_at)
        VALUES (?, ?, '{}', ?)
      `).run(jobId, values.auditState, NOW);
    }
  } finally {
    database.close();
  }
}

export function seedNullPurgeState(
  databasePath: string,
  jobId: string,
  target: "artifact" | "audit"
): void {
  const database = new DatabaseSync(databasePath);
  try {
    if (target === "artifact") {
      database.exec(`
        DROP TABLE artifacts;
        CREATE TABLE artifacts(
          manifest_id TEXT PRIMARY KEY,
          job_id TEXT,
          manifest_json TEXT NOT NULL,
          retention_class TEXT NOT NULL,
          purge_state TEXT
        );
      `);
      database.prepare(`
        INSERT INTO artifacts(manifest_id, job_id, manifest_json, retention_class, purge_state)
        VALUES ('artifact-null', ?, '{}', 'default', NULL)
      `).run(jobId);
    } else {
      database.exec(`
        DROP TABLE purge_audit;
        CREATE TABLE purge_audit(
          job_id TEXT PRIMARY KEY,
          state TEXT,
          details_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      database.prepare(`
        INSERT INTO purge_audit(job_id, state, details_json, updated_at)
        VALUES (?, NULL, '{}', ?)
      `).run(jobId, NOW);
    }
  } finally {
    database.close();
  }
}

function routingCandidate(): RouterCandidateInput {
  return {
    provider: "codex",
    operationId: "codex.request",
    driverId: "codex.fixture",
    availability: "available",
    maturity: "stable",
    driverMaturity: "stable",
    disposition: "exposed",
    registered: true,
    authentication: "ready",
    requestedModelEligibility: "eligible",
    inputModalities: ["text"],
    operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace", networkDomains: [], tools: ["request"] },
    policyDescriptor: {
      provider: "codex",
      driverId: "codex.fixture",
      supports: {
        workspaceScope: ["workspace"], ambientConfig: ["native"], memory: ["disabled"], sandboxStrength: ["none"],
        providerLocalPersistence: "supported", providerServiceNoRetention: true, networkDenial: [],
        networkEnforcement: {}, toolPolicy: "provider_policy", knownTools: ["request"], writableRoots: "provider_policy"
      }
    },
    nativeFallbackControl: "suppressed",
    actualModelVerification: true,
    uniqueCapabilityFit: 1,
    taskAffinity: 1,
    quality: 1,
    speed: 1
  };
}

function routingInput(suffix: string, storage: "process_local" | "durable"): RouterPlanInput {
  return {
    requestHash: `request-${suffix}`,
    catalogRevision: "catalog-1",
    policyRevision: "policy-1",
    requestedPlanStorage: storage,
    candidates: [routingCandidate()],
    policy: normalizeExecutionPolicy({ gatewayPersistenceMode: "durable" }, { provider: "codex" }),
    requiredInputModalities: ["text"],
    modelPolicy: "provider_default",
    preference: "balanced",
    originProvider: "codex",
    offloadPolicy: "allow_primary",
    allowedProviders: ["codex"],
    deniedProviders: [],
    experimentalOperationOptIns: []
  };
}

function commandFor(plan: RoutePlan, suffix: string): RoutePlanConsumptionInput {
  const candidate = routingCandidate();
  return {
    routePlanId: plan.routePlanId,
    candidateId: plan.candidates[0]!.candidateId,
    requestHash: `request-${suffix}`,
    expectedRevisions: plan.revisions,
    currentCandidateFactsHash: candidateFactsHash(candidate)
  };
}

export function durableRouteFixture(store: StateStore, suffix = "1") {
  const authority = store.createRoutePlanAuthority({
    routerRevision: "router-1",
    providerOrder: ["codex", "claude", "grok", "agy"],
    costClasses: { codex: "standard", claude: "standard", grok: "standard", agy: "standard" },
    clock: () => new Date(NOW),
    idFactory: () => `route-plan-${suffix}`
  });
  const plan = authority.router.plan(routingInput(suffix, "durable"));
  return { router: authority.router, planStore: authority.routePlanStore, command: commandFor(plan, suffix) };
}

export function processRouteFixture(suffix = "process") {
  const authority = createGatewayRouterAuthority({
    routerRevision: "router-1",
    providerOrder: ["codex", "claude", "grok", "agy"],
    costClasses: { codex: "standard", claude: "standard", grok: "standard", agy: "standard" },
    clock: () => new Date(NOW),
    idFactory: () => `route-plan-${suffix}`
  });
  const plan = authority.router.plan(routingInput(suffix, "process_local"));
  return { router: authority.router, planStore: authority.routePlanStore, command: commandFor(plan, suffix) };
}

export function untrustedDurableRouteFixture(store: StateStore, suffix = "untrusted") {
  const candidate = {
    candidateId: `candidate-${suffix}`, provider: "codex" as const, operationId: "codex.request",
    driverId: "codex.fixture", score: 1, explanation: ["fixture"]
  };
  const record: StoredRoutePlan = {
    plan: {
      contractVersion: "1.0",
      routePlanId: `route-plan-${suffix}`,
      gatewayPersistenceMode: "durable",
      planStorage: "durable",
      createdAt: NOW,
      expiresAt: "2026-07-11T00:05:00.000Z",
      revisions: { catalog: "catalog-1", router: "router-1", policy: "policy-1" },
      candidates: [candidate],
      rejected: []
    },
    requestHash: `request-${suffix}`,
    candidateFactsHashes: { [`candidate-${suffix}`]: `facts-${suffix}` },
    candidateSecurityFacts: {
      [`candidate-${suffix}`]: {
        gatewayPersistence: "durable",
        sideEffect: "read_only",
        nativeFallbackControl: "suppressed",
        maturity: "stable"
      }
    }
  };
  store.create(record);
  const planStore = store.createRoutePlanAuthority({
    routerRevision: "router-1",
    providerOrder: ["codex", "claude", "grok", "agy"],
    costClasses: { codex: "standard", claude: "standard", grok: "standard", agy: "standard" },
    clock: () => new Date(NOW),
    idFactory: () => `unused-authority-${suffix}`
  }).routePlanStore;
  const command: RoutePlanConsumptionInput = {
    routePlanId: record.plan.routePlanId,
    candidateId: candidate.candidateId,
    requestHash: record.requestHash,
    expectedRevisions: record.plan.revisions,
    currentCandidateFactsHash: `facts-${suffix}`
  };
  return { planStore, command };
}
