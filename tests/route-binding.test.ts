import { describe, expect, it } from "vitest";

import { normalizeExecutionPolicy } from "../src/policy/normalize.js";
import type { DriverPolicyDescriptor, ExecutionPolicyInput } from "../src/policy/types.js";
import { RouteBinder } from "../src/routing/binder.js";
import {
  type DurableRoutePlanConsumeInput,
  type DurableRoutePlanConsumeResult,
  InMemoryRoutePlanRepository,
  InMemoryRoutePlanStore,
  type RouteBindingClaim,
  type RouteBindingTransaction,
  type RoutePlanRepository,
  type StoredRoutePlan
} from "../src/routing/planStore.js";
import { Router } from "../src/routing/router.js";
import { candidateBindingIdentity, candidateFactsHash } from "../src/routing/scoring.js";
import type { RouteCandidate } from "../src/contracts/index.js";
import type {
  AgentBindRouteCommand,
  DirectTrustedBindingState,
  RoutePlanConsumptionInput,
  RouterCandidateInput,
  RouterPlanInput
} from "../src/routing/types.js";

const initial = Date.parse("2026-07-11T00:00:00.000Z");
const revisions = { catalog: "catalog-1", router: "router-1", policy: "policy-1" };

function descriptor(provider: "claude" | "codex"): DriverPolicyDescriptor {
  return {
    provider,
    driverId: `${provider}.fixture`,
    supports: {
      workspaceScope: ["workspace", "workspace_plus"], ambientConfig: ["native"], memory: ["disabled"], sandboxStrength: ["none"],
      providerLocalPersistence: "supported", providerServiceNoRetention: true,
      networkDenial: [], networkEnforcement: {}, toolPolicy: "provider_policy", knownTools: ["request"], writableRoots: "provider_policy"
    }
  };
}

function routeCandidate(provider: "claude" | "codex", overrides: Partial<RouterCandidateInput> = {}): RouterCandidateInput {
  return {
    provider, operationId: `${provider}.request`, driverId: `${provider}.fixture`, availability: "available",
    maturity: "stable", driverMaturity: "stable", disposition: "exposed", registered: true,
    authentication: "ready", requestedModelEligibility: "eligible", inputModalities: ["text"],
    operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace", networkDomains: [], tools: ["request"] },
    policyDescriptor: descriptor(provider), nativeFallbackControl: "suppressed", actualModelVerification: true,
    uniqueCapabilityFit: 1, taskAffinity: 1, quality: 1, speed: 1,
    ...overrides
  };
}

function input(policyInput: ExecutionPolicyInput = {}, candidates: readonly RouterCandidateInput[] = [routeCandidate("codex"), routeCandidate("claude")]): RouterPlanInput {
  return {
    requestHash: "request-1", taskHash: "task-1", contextHash: "context-1",
    catalogRevision: "catalog-1", policyRevision: "policy-1", requestedPlanStorage: "process_local",
    candidates, policy: normalizeExecutionPolicy(policyInput, { provider: "codex" }), requiredInputModalities: ["text"],
    modelPolicy: "provider_default", preference: "balanced", originProvider: "codex", offloadPolicy: "allow_primary",
    allowedProviders: ["codex", "claude"], deniedProviders: [], experimentalOperationOptIns: []
  };
}

function fixture(
  idFactory: () => string = () => "plan-1",
  repository: RoutePlanRepository = new InMemoryRoutePlanRepository()
) {
  let now = initial;
  const store = new InMemoryRoutePlanStore({ clock: () => new Date(now), idFactory, repository });
  const router = new Router({
    routerRevision: "router-1", providerOrder: ["codex", "claude", "grok", "agy"],
    costClasses: { codex: "standard", claude: "standard", grok: "standard", agy: "standard" }, store
  });
  const binder = new RouteBinder(router);
  return { store, router, binder, advance: (milliseconds: number) => { now += milliseconds; } };
}

class FakeJobDatabase {
  readonly jobs: string[] = [];
  readonly committedClaims = new Map<string, RouteBindingClaim>();
  private readonly pendingClaims = new Map<string, RouteBindingClaim & { transactionId: string }>();
  private readonly durablePlans = new Map<string, StoredRoutePlan>();
  private nextId = 0;

  begin(now = new Date(initial).toISOString()): FakeJobTransaction {
    return new FakeJobTransaction(`tx-${++this.nextId}`, now, this);
  }

  storeDurablePlan(record: StoredRoutePlan): void {
    this.durablePlans.set(record.plan.routePlanId, structuredClone(record));
  }

  durablePlanCount(): number {
    return this.durablePlans.size;
  }

  isDurablePlanConsumed(routePlanId: string): boolean {
    return Boolean(this.durablePlans.get(routePlanId)?.consumedCandidateId);
  }

  claim(transactionId: string, claim: RouteBindingClaim): void {
    if (this.committedClaims.has(claim.routePlanId)) throw new Error("route_plan_consumed");
    const pending = this.pendingClaims.get(claim.routePlanId);
    if (pending) {
      if (pending.transactionId !== transactionId) throw new Error("route_plan_consumed");
      if (pending.candidateId !== claim.candidateId || pending.bindingHash !== claim.bindingHash ||
          pending.requestHash !== claim.requestHash || pending.expiresAt !== claim.expiresAt) throw new Error("route_stale");
      return;
    }
    this.pendingClaims.set(claim.routePlanId, { ...claim, transactionId });
  }

  stageDurableConsume(
    transaction: FakeJobTransaction,
    input: DurableRoutePlanConsumeInput
  ): DurableRoutePlanConsumeResult {
    if (input.notExpiredAt !== transaction.now) throw new Error("route_stale");
    const existing = transaction.stagedDurableConsumes.get(input.routePlanId);
    if (existing) {
      if (existing.input.bindingHash !== input.bindingHash || existing.input.candidateId !== input.candidateId) {
        throw new Error("route_stale");
      }
      return existing.result;
    }
    const record = this.durablePlans.get(input.routePlanId);
    if (!record) throw new Error("route_stale");
    if (Date.parse(transaction.now) >= Date.parse(record.plan.expiresAt)) throw new Error("route_plan_expired");
    if (record.consumedCandidateId) throw new Error("route_plan_consumed");
    if (
      record.requestHash !== input.requestHash ||
      record.plan.revisions.catalog !== input.expectedRevisions.catalog ||
      record.plan.revisions.router !== input.expectedRevisions.router ||
      record.plan.revisions.policy !== input.expectedRevisions.policy ||
      record.candidateFactsHashes[input.candidateId] !== input.currentCandidateFactsHash
    ) {
      throw new Error("route_stale");
    }
    const candidate = record.plan.candidates.find(item => item.candidateId === input.candidateId);
    if (!candidate) throw new Error("route_stale");
    const claim: RouteBindingClaim = {
      routePlanId: input.routePlanId,
      candidateId: input.candidateId,
      bindingHash: input.bindingHash,
      requestHash: input.requestHash,
      expiresAt: record.plan.expiresAt
    };
    this.claim(transaction.transactionId, claim);
    transaction.claimedRoutePlans.add(input.routePlanId);
    const result = immutable({
      record: { ...structuredClone(record), consumedCandidateId: input.candidateId },
      candidate: structuredClone(candidate)
    });
    transaction.stagedDurableConsumes.set(input.routePlanId, { input, result });
    return result;
  }

  commit(transaction: FakeJobTransaction): void {
    for (const routePlanId of transaction.claimedRoutePlans) {
      const pending = this.pendingClaims.get(routePlanId);
      if (pending?.transactionId !== transaction.transactionId) throw new Error("route_stale");
      this.pendingClaims.delete(routePlanId);
      this.committedClaims.set(routePlanId, pending);
    }
    for (const [routePlanId, staged] of transaction.stagedDurableConsumes) {
      const record = this.durablePlans.get(routePlanId);
      if (!record) throw new Error("route_stale");
      this.durablePlans.set(routePlanId, { ...record, consumedCandidateId: staged.input.candidateId });
    }
    this.jobs.push(...transaction.pendingJobs);
    transaction.runCommitHooks();
  }

  rollback(transaction: FakeJobTransaction): void {
    this.releaseClaims(transaction);
    transaction.runRollbackHooks();
  }

  abandon(transaction: FakeJobTransaction): void {
    this.releaseClaims(transaction);
  }

  private releaseClaims(transaction: FakeJobTransaction): void {
    for (const routePlanId of transaction.claimedRoutePlans) {
      if (this.pendingClaims.get(routePlanId)?.transactionId === transaction.transactionId) this.pendingClaims.delete(routePlanId);
    }
  }
}

class FakeJobTransaction implements RouteBindingTransaction {
  readonly claimedRoutePlans = new Set<string>();
  readonly pendingJobs: string[] = [];
  readonly stagedDurableConsumes = new Map<string, {
    input: DurableRoutePlanConsumeInput;
    result: DurableRoutePlanConsumeResult;
  }>();
  private readonly commitHooks: Array<() => void> = [];
  private readonly rollbackHooks: Array<() => void> = [];

  constructor(
    readonly transactionId: string,
    readonly now: string,
    private readonly database: FakeJobDatabase
  ) {}

  claimProcessLocalRoutePlan(claim: RouteBindingClaim): void {
    this.database.claim(this.transactionId, claim);
    this.claimedRoutePlans.add(claim.routePlanId);
  }

  consumeDurableRoutePlan(input: DurableRoutePlanConsumeInput): DurableRoutePlanConsumeResult {
    return this.database.stageDurableConsume(this, input);
  }

  onCommit(hook: () => void): void {
    this.commitHooks.push(hook);
  }

  onRollback(hook: () => void): void {
    this.rollbackHooks.push(hook);
  }

  insertJob(jobId: string): void {
    this.pendingJobs.push(jobId);
  }

  commit(): void {
    this.database.commit(this);
  }

  rollback(): void {
    this.database.rollback(this);
  }

  runCommitHooks(): void {
    for (const hook of this.commitHooks) hook();
  }

  runRollbackHooks(): void {
    for (const hook of this.rollbackHooks) hook();
  }
}

class MalformedExpiryTransaction implements RouteBindingTransaction {
  constructor(private readonly delegate: FakeJobTransaction) {}

  get transactionId(): string { return this.delegate.transactionId; }
  get now(): string { return this.delegate.now; }

  claimProcessLocalRoutePlan(claim: RouteBindingClaim): void {
    this.delegate.claimProcessLocalRoutePlan(claim);
  }

  consumeDurableRoutePlan(input: DurableRoutePlanConsumeInput): DurableRoutePlanConsumeResult {
    const result = this.delegate.consumeDurableRoutePlan(input);
    return immutable({
      ...result,
      record: {
        ...result.record,
        plan: { ...result.record.plan, expiresAt: "not-a-date" }
      }
    });
  }

  onCommit(hook: () => void): void { this.delegate.onCommit(hook); }
  onRollback(hook: () => void): void { this.delegate.onRollback(hook); }
}

class FakeDurableRoutePlanRepository implements RoutePlanRepository {
  readonly storageKind = "durable" as const;

  constructor(private readonly database: FakeJobDatabase) {}

  create(record: StoredRoutePlan): void {
    this.database.storeDurablePlan(record);
  }

  deleteExpired(now: string, limit: number): number {
    void now;
    void limit;
    return 0;
  }

  releaseExpiredReservations(_now: string, _limit: number): number {
    return 0;
  }

  size(): number {
    return this.database.durablePlanCount();
  }

  isConsumed(routePlanId: string): boolean {
    return this.database.isDurablePlanConsumed(routePlanId);
  }
}

function immutable<T>(value: T): T {
  const cloned = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
    for (const nested of Object.values(item)) freeze(nested);
    Object.freeze(item);
  };
  freeze(cloned);
  return cloned;
}

function directTrusted(
  requestHash = "request-1",
  candidates: readonly RouterCandidateInput[] = [routeCandidate("codex"), routeCandidate("claude")]
): DirectTrustedBindingState {
  return {
    requestHash,
    currentRevisions: revisions,
    currentCandidateFactsHashes: Object.fromEntries(candidates.map(candidate => [
      candidateBindingIdentity(candidate),
      candidateFactsHash(candidate)
    ]))
  };
}

function agentCommand(planId: string, candidateId: string, candidate = routeCandidate("codex")): AgentBindRouteCommand {
  const { binder } = fixture();
  return binder.prepare(
    { mode: "agent", routePlanId: planId, candidateId, idempotencyKey: "idem-1" },
    { requestHash: "request-1", currentRevisions: revisions, currentCandidateFactsHash: candidateFactsHash(candidate) }
  );
}

function durableFixture() {
  const database = new FakeJobDatabase();
  const repository = new FakeDurableRoutePlanRepository(database);
  const runtime = fixture(() => "durable-plan", repository);
  const plan = runtime.router.plan({ ...input(), requestedPlanStorage: "durable" });
  const command = agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId);
  return { ...runtime, database, repository, plan, command };
}

describe("transaction-bound route-plan consumption", () => {
  it("creates five-minute, revision-bound plans", () => {
    const { router } = fixture();
    const plan = router.plan(input());
    expect(Date.parse(plan.expiresAt) - Date.parse(plan.createdAt)).toBe(5 * 60 * 1000);
    expect(plan.revisions).toEqual(revisions);
  });

  it("requires request hash, trusted revisions, and current candidate facts", () => {
    const { router, store } = fixture();
    const plan = router.plan(input());
    const complete = agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId);

    for (const field of ["requestHash", "expectedRevisions", "currentCandidateFactsHash"] as const) {
      const incomplete = { ...complete } as Record<string, unknown>;
      delete incomplete[field];
      expect(() => store.reserveForBinding(
        incomplete as unknown as AgentBindRouteCommand,
        new FakeJobDatabase().begin()
      )).toThrow("route_stale");
    }
  });

  it("rejects expiry, revision, request, candidate, and candidate-fact mismatches without substitution", () => {
    const mutations: Array<(command: AgentBindRouteCommand) => AgentBindRouteCommand> = [
      command => ({ ...command, expectedRevisions: { ...revisions, catalog: "catalog-2" } }),
      command => ({ ...command, requestHash: "request-2" }),
      command => ({ ...command, candidateId: "candidate-missing" }),
      command => ({ ...command, currentCandidateFactsHash: "changed" })
    ];

    for (const mutate of mutations) {
      const { router, store } = fixture();
      const plan = router.plan(input());
      expect(() => store.reserveForBinding(
        mutate(agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId)),
        new FakeJobDatabase().begin()
      )).toThrow("route_stale");
    }

    const { router, store } = fixture();
    const plan = router.plan(input());
    const transaction = new FakeJobDatabase().begin(new Date(initial + 5 * 60 * 1000).toISOString());
    expect(() => store.reserveForBinding(
      agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId),
      transaction
    )).toThrow("route_plan_expired");
    expect(store.size()).toBe(0);
  });

  it("commits process-local consumption and fake job insertion together", () => {
    const { router, store } = fixture();
    const plan = router.plan(input());
    const command = agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId);
    const database = new FakeJobDatabase();
    const transaction = database.begin();

    store.reserveForBinding(command, transaction);
    transaction.insertJob("job-1");
    expect(database.jobs).toEqual([]);
    expect(database.committedClaims.has(plan.routePlanId)).toBe(false);
    transaction.commit();

    expect(database.jobs).toEqual(["job-1"]);
    expect(database.committedClaims.has(plan.routePlanId)).toBe(true);
    expect(() => store.reserveForBinding(command, database.begin())).toThrow("route_plan_consumed");
  });

  it("rollback restores process-local plan consumability", () => {
    const { router, store } = fixture();
    const plan = router.plan(input());
    const command = agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId);
    const database = new FakeJobDatabase();
    const first = database.begin();
    store.reserveForBinding(command, first);
    first.insertJob("rolled-back-job");
    first.rollback();

    const second = database.begin();
    store.reserveForBinding(command, second);
    second.insertJob("committed-job");
    second.commit();

    expect(database.jobs).toEqual(["committed-job"]);
  });

  it("two caller-owned transactions commit exactly one job", async () => {
    const { router, store } = fixture();
    const plan = router.plan(input());
    const command = agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId);
    const database = new FakeJobDatabase();
    const outcomes = await Promise.allSettled([database.begin(), database.begin()].map((transaction, index) =>
      Promise.resolve().then(() => {
        store.reserveForBinding(command, transaction);
        transaction.insertJob(`job-${index}`);
        transaction.commit();
      })
    ));

    expect(outcomes.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(item => item.status === "rejected")).toHaveLength(1);
    expect(database.jobs).toHaveLength(1);
  });

  it("durable plan CAS uses the caller transaction and commits with the job", () => {
    const { repository, store, plan, command, database } = durableFixture();
    const transaction = database.begin();

    store.reserveForBinding(command, transaction);
    transaction.insertJob("durable-job");
    expect(repository.isConsumed(plan.routePlanId)).toBe(false);
    transaction.commit();

    expect(repository.isConsumed(plan.routePlanId)).toBe(true);
    expect(database.jobs).toEqual(["durable-job"]);
  });

  it("durable transaction CAS checks every binding predicate", () => {
    const mutations: Array<(command: AgentBindRouteCommand) => AgentBindRouteCommand> = [
      command => ({ ...command, requestHash: "request-2" }),
      command => ({ ...command, expectedRevisions: { ...command.expectedRevisions, catalog: "catalog-2" } }),
      command => ({ ...command, expectedRevisions: { ...command.expectedRevisions, router: "router-2" } }),
      command => ({ ...command, expectedRevisions: { ...command.expectedRevisions, policy: "policy-2" } }),
      command => ({ ...command, currentCandidateFactsHash: "changed" }),
      command => ({ ...command, candidateId: "candidate-missing" })
    ];

    for (const mutate of mutations) {
      const { store, command, database, repository, plan } = durableFixture();
      const transaction = database.begin();
      expect(() => store.reserveForBinding(mutate(command), transaction)).toThrow("route_stale");
      transaction.rollback();
      expect(repository.isConsumed(plan.routePlanId)).toBe(false);
    }

    const { store, command, database, repository, plan } = durableFixture();
    const expired = database.begin(new Date(initial + 5 * 60 * 1000).toISOString());
    expect(() => store.reserveForBinding(command, expired)).toThrow("route_plan_expired");
    expect(repository.isConsumed(plan.routePlanId)).toBe(false);
  });

  it("rejects malformed durable expiry and transaction timestamps", () => {
    const malformedRecord = durableFixture();
    const malformedExpiry = new MalformedExpiryTransaction(malformedRecord.database.begin());
    expect(() => malformedRecord.store.reserveForBinding(malformedRecord.command, malformedExpiry)).toThrow("route_stale");

    const malformedClock = durableFixture();
    expect(() => malformedClock.store.reserveForBinding(
      malformedClock.command,
      malformedClock.database.begin("not-a-date")
    )).toThrow("route_stale");
  });

  it("durable rollback leaves the record consumable", () => {
    const { store, command, database, repository, plan } = durableFixture();
    const first = database.begin();
    store.reserveForBinding(command, first);
    first.insertJob("rolled-back-durable-job");
    first.rollback();
    expect(repository.isConsumed(plan.routePlanId)).toBe(false);

    const second = database.begin();
    store.reserveForBinding(command, second);
    second.insertJob("durable-job");
    second.commit();
    expect(repository.isConsumed(plan.routePlanId)).toBe(true);
    expect(database.jobs).toEqual(["durable-job"]);
  });

  it("competing durable transactions commit exactly one consume and job", async () => {
    const { store, command, database, repository, plan } = durableFixture();
    const outcomes = await Promise.allSettled([database.begin(), database.begin()].map((transaction, index) =>
      Promise.resolve().then(() => {
        store.reserveForBinding(command, transaction);
        transaction.insertJob(`durable-job-${index}`);
        transaction.commit();
      })
    ));

    expect(outcomes.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(item => item.status === "rejected")).toHaveLength(1);
    expect(repository.isConsumed(plan.routePlanId)).toBe(true);
    expect(database.jobs).toHaveLength(1);
  });

  it("same durable transaction is idempotent only for the exact binding", () => {
    const { store, command, database, plan } = durableFixture();
    const transaction = database.begin();
    const first = store.reserveForBinding(command, transaction);
    expect(store.reserveForBinding(command, transaction)).toEqual(first);

    expect(() => store.reserveForBinding({ ...command, requestHash: "request-2" }, transaction)).toThrow("route_stale");
    expect(() => store.reserveForBinding(
      agentCommand(plan.routePlanId, plan.candidates[1]!.candidateId, routeCandidate("claude")),
      transaction
    )).toThrow("route_stale");
  });

  it("same transaction repeats only the exact same process-local binding", () => {
    const { router, store } = fixture();
    const plan = router.plan(input());
    const command = agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId);
    const database = new FakeJobDatabase();
    const transaction = database.begin();

    const first = store.reserveForBinding(command, transaction);
    const repeated = store.reserveForBinding(command, transaction);
    expect(repeated).toEqual(first);

    expect(() => store.reserveForBinding(
      agentCommand(plan.routePlanId, plan.candidates[1]!.candidateId, routeCandidate("claude")),
      transaction
    )).toThrow("route_stale");
  });

  it("same transaction rejects changed immutable binding fields", () => {
    const mutations: Array<(command: AgentBindRouteCommand) => AgentBindRouteCommand> = [
      command => ({ ...command, requestHash: "request-2" }),
      command => ({ ...command, expectedRevisions: { ...command.expectedRevisions, catalog: "catalog-2" } }),
      command => ({ ...command, expectedRevisions: { ...command.expectedRevisions, router: "router-2" } }),
      command => ({ ...command, expectedRevisions: { ...command.expectedRevisions, policy: "policy-2" } }),
      command => ({ ...command, currentCandidateFactsHash: "changed" })
    ];

    for (const mutate of mutations) {
      const { router, store } = fixture();
      const plan = router.plan(input());
      const command = agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId);
      const transaction = new FakeJobDatabase().begin();
      store.reserveForBinding(command, transaction);
      expect(() => store.reserveForBinding(mutate(command), transaction)).toThrow("route_stale");
    }
  });

  it("does not expose an independently committing consumption method", () => {
    const repository = new InMemoryRoutePlanRepository();
    const { store } = fixture(() => "plan-1", repository);
    const durableRepository = new FakeDurableRoutePlanRepository(new FakeJobDatabase());

    expect(repository).not.toHaveProperty("consumeAtomically");
    expect(store).not.toHaveProperty("consumeAtomically");
    expect(repository.reserveProcessLocal.length).toBe(2);
    expect(durableRepository).not.toHaveProperty("reserveConsumption");
    expect(durableRepository).not.toHaveProperty("reserveProcessLocal");
  });

  it("releases an abandoned process-local reservation after its lease expires", () => {
    const { router, store } = fixture();
    const plan = router.plan(input());
    const command = agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId);
    const database = new FakeJobDatabase();
    const abandoned = database.begin();
    store.reserveForBinding(command, abandoned);
    database.abandon(abandoned);

    const retry = database.begin(new Date(initial + 31_000).toISOString());
    store.reserveForBinding(command, retry);
    retry.insertJob("retry-job");
    retry.commit();

    expect(database.jobs).toEqual(["retry-job"]);
  });

  it("never substitutes another candidate after committed consumption", () => {
    const { router, store } = fixture();
    const plan = router.plan(input());
    const database = new FakeJobDatabase();
    const first = database.begin();
    store.reserveForBinding(agentCommand(plan.routePlanId, plan.candidates[0]!.candidateId), first);
    first.insertJob("job-1");
    first.commit();

    expect(() => store.reserveForBinding(
      agentCommand(plan.routePlanId, plan.candidates[1]!.candidateId, routeCandidate("claude")),
      database.begin()
    )).toThrow("route_plan_consumed");
  });

  it("sweeps expired process-local plans with a bounded limit", () => {
    let next = 0;
    const { router, store, advance } = fixture(() => `plan-${++next}`);
    router.plan(input());
    router.plan(input());
    router.plan(input());
    advance(5 * 60 * 1000);

    expect(store.sweepExpired(2)).toBe(2);
    expect(store.size()).toBe(1);
    expect(store.sweepExpired(2)).toBe(1);
    expect(store.size()).toBe(0);
  });
});

describe("immutable binding commands and trusted requirements", () => {
  it("prepares an Agent command only from Gateway-trusted current state", () => {
    const { router, binder } = fixture();
    const plan = router.plan(input());
    const currentCandidateFactsHash = candidateFactsHash(routeCandidate("codex"));
    const command = binder.prepare(
      { mode: "agent", routePlanId: plan.routePlanId, candidateId: plan.candidates[0]!.candidateId, idempotencyKey: "idem-1" },
      { requestHash: "request-1", currentRevisions: revisions, currentCandidateFactsHash }
    );

    expect(command).toEqual({
      routePlanId: "plan-1", candidateId: plan.candidates[0]!.candidateId, requestHash: "request-1",
      idempotencyKey: "idem-1", expectedRevisions: revisions, currentCandidateFactsHash
    });
    expect(command).not.toHaveProperty("routeDecisionId");
    expect(command).not.toHaveProperty("jobId");
    expect(Object.isFrozen(command)).toBe(true);
    expect(Object.isFrozen(command.expectedRevisions)).toBe(true);
  });

  it("rejects an Agent plan when trusted operation requirements changed", () => {
    const { router, binder, store } = fixture();
    const plan = router.plan(input());
    const changed = routeCandidate("codex", {
      operationRequirements: { sideEffect: "workspace_write", workspaceScope: "workspace", networkDomains: [], tools: ["request"] }
    });
    const command = binder.prepare(
      { mode: "agent", routePlanId: plan.routePlanId, candidateId: plan.candidates[0]!.candidateId },
      { requestHash: "request-1", currentRevisions: revisions, currentCandidateFactsHash: candidateFactsHash(changed) }
    );

    expect(() => store.reserveForBinding(command, new FakeJobDatabase().begin())).toThrow("route_stale");
  });

  it("manual mode cannot bypass trusted write requirements", () => {
    const { store, binder } = fixture();
    const write = routeCandidate("codex", {
      operationRequirements: { sideEffect: "workspace_write", workspaceScope: "workspace", networkDomains: [], tools: ["request"] }
    });
    expect(() => binder.prepare(
      { mode: "manual", routing: input({}, [write]), provider: "codex", operationId: "codex.request" },
      directTrusted("request-1", [write])
    )).toThrow("policy_denied");
    expect(store.size()).toBe(0);
  });

  it("auto mode cannot bypass trusted required egress", () => {
    const { store, binder } = fixture();
    const networked = routeCandidate("codex", {
      operationRequirements: { sideEffect: "read_only", workspaceScope: "workspace", networkDomains: ["modelEgress"], tools: ["request"] }
    });
    expect(() => binder.prepare(
      { mode: "auto", routing: input({ network: { modelEgress: "deny" } }, [networked]) },
      directTrusted("request-1", [networked])
    )).toThrow("policy_denied");
    expect(store.size()).toBe(0);
  });

  it("manual and auto modes return direct candidates without intermediate plans", () => {
    const { store, binder } = fixture();
    const manual = binder.prepare(
      { mode: "manual", routing: input(), provider: "claude", operationId: "claude.request" },
      directTrusted()
    );
    const auto = binder.prepare({ mode: "auto", routing: input(), idempotencyKey: "idem-1" }, directTrusted());

    expect(manual.manualCandidate?.provider).toBe("claude");
    expect(auto.manualCandidate?.provider).toBe("codex");
    expect(manual.currentCandidateFactsHash).toBe(candidateFactsHash(routeCandidate("claude")));
    expect(auto.currentCandidateFactsHash).toBe(candidateFactsHash(routeCandidate("codex")));
    expect(auto.idempotencyKey).toBe("idem-1");
    expect(store.size()).toBe(0);
  });

  it("rejects normalized routing facts that do not match Gateway-trusted request state", () => {
    const { binder } = fixture();
    expect(() => binder.prepare({ mode: "auto", routing: input() }, directTrusted("different"))).toThrow("route_stale");
    expect(() => binder.prepare(
      { mode: "auto", routing: input() },
      { ...directTrusted(), currentRevisions: { ...revisions, policy: "policy-2" } }
    )).toThrow("route_stale");
  });

  it("rejects manual and auto candidate facts that differ from the trusted catalog", () => {
    const { binder } = fixture();
    const trustedWrite = routeCandidate("codex", {
      operationRequirements: { sideEffect: "workspace_write", workspaceScope: "workspace", networkDomains: [], tools: ["request"] }
    });
    const trusted = directTrusted("request-1", [trustedWrite, routeCandidate("claude")]);

    expect(() => binder.prepare(
      { mode: "manual", routing: input(), provider: "codex", operationId: "codex.request" },
      trusted
    )).toThrow("route_stale");
    expect(() => binder.prepare({ mode: "auto", routing: input() }, trusted)).toThrow("route_stale");
  });

  it("rejects auto routing when a trusted higher-ranked candidate is omitted", () => {
    const { binder } = fixture();
    const candidateA = routeCandidate("codex", { uniqueCapabilityFit: 0.5, taskAffinity: 0.5 });
    const candidateB = routeCandidate("claude", { uniqueCapabilityFit: 1, taskAffinity: 1 });
    const staleRouting = { ...input({}, [candidateA]), originProvider: undefined };

    expect(() => binder.prepare(
      { mode: "auto", routing: staleRouting },
      directTrusted("request-1", [candidateA, candidateB])
    )).toThrow("route_stale");
  });

  it("rejects auto routing when a trusted candidate is stale and lowered", () => {
    const { binder } = fixture();
    const candidateA = routeCandidate("codex", { uniqueCapabilityFit: 0.6, taskAffinity: 0.6 });
    const currentB = routeCandidate("claude", { uniqueCapabilityFit: 1, taskAffinity: 1 });
    const staleB = routeCandidate("claude", { uniqueCapabilityFit: 0.1, taskAffinity: 0.1 });
    const staleRouting = { ...input({}, [candidateA, staleB]), originProvider: undefined };

    expect(() => binder.prepare(
      { mode: "auto", routing: staleRouting },
      directTrusted("request-1", [candidateA, currentB])
    )).toThrow("route_stale");
  });
});
