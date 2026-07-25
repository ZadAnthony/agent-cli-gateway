import { createHash, randomUUID } from "node:crypto";

import { CONTRACT_VERSION, type RouteCandidate, type RoutePlan, type RouteRevisions } from "../contracts/index.js";
import { Router } from "./router.js";
import type {
  CostClass,
  PlanStorage,
  RouteDecisionSecurityFacts,
  RoutePlanConsumptionInput,
  RoutePlanDraft
} from "./types.js";
import type { ProviderId } from "../contracts/index.js";

const PLAN_LIFETIME_MS = 5 * 60 * 1000;
const RESERVATION_LIFETIME_MS = 30 * 1000;
const BUILTIN_ROUTE_PLAN_STORES = new WeakSet<object>();
const AUTHORITATIVE_ROUTE_PLAN_STORES = new WeakSet<object>();
const AUTHORITATIVE_ROUTE_PLAN_IDS = new WeakMap<object, Set<string>>();
const PLAN_AUTHORITY_CAPABILITY = Symbol("plan-authority-capability");
const AUTHORITATIVE_CREATE = Symbol("authoritative-create");
const canonicalRouterRank = Router.prototype.rank;
const canonicalRouterPlan = Router.prototype.plan;
const STATE_BINDING_RESERVATION = Symbol("state-binding-reservation");

export interface RouteBindingClaim {
  routePlanId: string;
  candidateId: string;
  bindingHash: string;
  requestHash: string;
  expiresAt: string;
}

export interface RoutePlanReservation extends RouteBindingClaim {
  transactionId: string;
  expiresAt: string;
}

export interface StoredRoutePlan {
  plan: RoutePlan;
  requestHash: string;
  taskHash?: string;
  contextHash?: string;
  candidateFactsHashes: Record<string, string>;
  candidateSecurityFacts?: Record<string, RouteDecisionSecurityFacts>;
  consumedCandidateId?: string;
  reservation?: RoutePlanReservation;
}

export interface DurableRoutePlanConsumeInput extends RoutePlanConsumptionInput {
  bindingHash: string;
  notExpiredAt: string;
}

export interface DurableRoutePlanConsumeResult {
  record: StoredRoutePlan;
  candidate: RouteCandidate;
}

export interface TrustedRouteBindingReservation {
  candidate: RouteCandidate;
  securityFacts: RouteDecisionSecurityFacts;
}

export interface RouteBindingTransaction {
  readonly transactionId: string;
  readonly now: string;
  claimProcessLocalRoutePlan(claim: RouteBindingClaim): void;
  consumeDurableRoutePlan(input: DurableRoutePlanConsumeInput): DurableRoutePlanConsumeResult;
  onCommit(hook: () => void): void;
  onRollback(hook: () => void): void;
}

interface RoutePlanRepositoryBase {
  readonly storageKind: PlanStorage;
  create(record: StoredRoutePlan): void;
  deleteExpired(now: string, limit: number): number;
  releaseExpiredReservations(now: string, limit: number): number;
  size(): number;
}

export interface ProcessLocalRoutePlanRepository extends RoutePlanRepositoryBase {
  readonly storageKind: "process_local";
  reserveProcessLocal(input: RoutePlanConsumptionInput, transaction: RouteBindingTransaction): RouteCandidate;
}

export interface DurableRoutePlanRepository extends RoutePlanRepositoryBase {
  readonly storageKind: "durable";
}

export type RoutePlanRepository = ProcessLocalRoutePlanRepository | DurableRoutePlanRepository;

function frozenCopy<T>(value: T): T {
  const copy = structuredClone(value);
  function freeze(target: unknown): void {
    if (!target || typeof target !== "object" || Object.isFrozen(target)) return;
    for (const nested of Object.values(target)) freeze(nested);
    Object.freeze(target);
  }
  freeze(copy);
  return copy;
}

function validRevisions(revisions: RouteRevisions | undefined): revisions is RouteRevisions {
  return Boolean(revisions?.catalog && revisions.router && revisions.policy);
}

function revisionsMatch(left: RouteRevisions, right: RouteRevisions): boolean {
  return left.catalog === right.catalog && left.router === right.router && left.policy === right.policy;
}

function validTransaction(transaction: RouteBindingTransaction | undefined): transaction is RouteBindingTransaction {
  return Boolean(
    transaction?.transactionId &&
    transaction.now && Number.isFinite(Date.parse(transaction.now)) &&
    typeof transaction.claimProcessLocalRoutePlan === "function" &&
    typeof transaction.consumeDurableRoutePlan === "function" &&
    typeof transaction.onCommit === "function" &&
    typeof transaction.onRollback === "function"
  );
}

export function routeBindingHash(input: RoutePlanConsumptionInput): string {
  return createHash("sha256").update(JSON.stringify([
    input.routePlanId,
    input.candidateId,
    input.requestHash,
    input.expectedRevisions.catalog,
    input.expectedRevisions.router,
    input.expectedRevisions.policy,
    input.currentCandidateFactsHash
  ])).digest("hex");
}

function validateConsumptionInput(input: RoutePlanConsumptionInput): void {
  if (
    !input?.routePlanId || !input.candidateId || !input.requestHash ||
    !input.currentCandidateFactsHash || !validRevisions(input.expectedRevisions)
  ) {
    throw new Error("route_stale");
  }
}

export class InMemoryRoutePlanRepository implements ProcessLocalRoutePlanRepository {
  readonly storageKind = "process_local" as const;
  readonly #records = new Map<string, StoredRoutePlan>();

  create(record: StoredRoutePlan): void {
    if (this.#records.has(record.plan.routePlanId)) throw new Error("route_stale");
    this.#records.set(record.plan.routePlanId, frozenCopy(record));
  }

  reserveProcessLocal(input: RoutePlanConsumptionInput, transaction: RouteBindingTransaction): RouteCandidate {
    validateConsumptionInput(input);
    if (!validTransaction(transaction)) throw new Error("route_stale");

    const record = this.#records.get(input.routePlanId);
    if (!record) throw new Error("route_stale");
    const nowMs = Date.parse(transaction.now);
    if (nowMs >= Date.parse(record.plan.expiresAt)) {
      this.#records.delete(input.routePlanId);
      throw new Error("route_plan_expired");
    }
    if (record.consumedCandidateId) throw new Error("route_plan_consumed");

    const candidate = record.plan.candidates.find(item => item.candidateId === input.candidateId);
    if (
      !candidate ||
      record.requestHash !== input.requestHash ||
      !revisionsMatch(record.plan.revisions, input.expectedRevisions) ||
      record.candidateFactsHashes[input.candidateId] !== input.currentCandidateFactsHash
    ) {
      throw new Error("route_stale");
    }

    const bindingHash = routeBindingHash(input);
    const activeReservation = record.reservation && Date.parse(record.reservation.expiresAt) > nowMs
      ? record.reservation
      : undefined;
    if (activeReservation) {
      if (activeReservation.transactionId !== transaction.transactionId) throw new Error("route_plan_consumed");
      if (activeReservation.candidateId !== input.candidateId || activeReservation.bindingHash !== bindingHash) {
        throw new Error("route_stale");
      }
      return frozenCopy(candidate);
    }

    const claim: RouteBindingClaim = {
      routePlanId: input.routePlanId,
      candidateId: input.candidateId,
      bindingHash,
      requestHash: input.requestHash,
      expiresAt: record.plan.expiresAt
    };
    transaction.claimProcessLocalRoutePlan(claim);
    const reservation: RoutePlanReservation = {
      ...claim,
      transactionId: transaction.transactionId,
      expiresAt: new Date(Math.min(
        nowMs + RESERVATION_LIFETIME_MS,
        Date.parse(record.plan.expiresAt)
      )).toISOString()
    };
    this.#records.set(input.routePlanId, frozenCopy({ ...record, reservation }));

    transaction.onCommit(() => {
      const current = this.#records.get(input.routePlanId);
      const currentReservation = current?.reservation;
      if (
        !current ||
        currentReservation?.transactionId !== transaction.transactionId ||
        currentReservation.candidateId !== input.candidateId ||
        currentReservation.bindingHash !== bindingHash
      ) return;
      this.#records.set(input.routePlanId, frozenCopy({
        ...current,
        consumedCandidateId: currentReservation.candidateId,
        reservation: undefined
      }));
    });
    transaction.onRollback(() => {
      const current = this.#records.get(input.routePlanId);
      const currentReservation = current?.reservation;
      if (
        !current ||
        currentReservation?.transactionId !== transaction.transactionId ||
        currentReservation.candidateId !== input.candidateId ||
        currentReservation.bindingHash !== bindingHash
      ) return;
      this.#records.set(input.routePlanId, frozenCopy({ ...current, reservation: undefined }));
    });
    return frozenCopy(candidate);
  }

  deleteExpired(now: string, limit: number): number {
    if (!Number.isInteger(limit) || limit <= 0) return 0;
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) return 0;
    let deleted = 0;
    for (const [routePlanId, record] of this.#records) {
      if (deleted >= limit) break;
      if (nowMs >= Date.parse(record.plan.expiresAt)) {
        this.#records.delete(routePlanId);
        deleted += 1;
      }
    }
    return deleted;
  }

  releaseExpiredReservations(now: string, limit: number): number {
    if (!Number.isInteger(limit) || limit <= 0) return 0;
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) return 0;
    let released = 0;
    for (const [routePlanId, record] of this.#records) {
      if (released >= limit) break;
      if (record.reservation && nowMs >= Date.parse(record.reservation.expiresAt)) {
        this.#records.set(routePlanId, frozenCopy({ ...record, reservation: undefined }));
        released += 1;
      }
    }
    return released;
  }

  size(): number {
    return this.#records.size;
  }

  securityFactsFor(routePlanId: string, candidateId: string): RouteDecisionSecurityFacts {
    const facts = this.#records.get(routePlanId)?.candidateSecurityFacts?.[candidateId];
    if (!facts) throw new Error("route_stale");
    return frozenCopy(facts);
  }
}

const canonicalProcessLocalReservation = InMemoryRoutePlanRepository.prototype.reserveProcessLocal;
const canonicalProcessLocalSecurityFacts = InMemoryRoutePlanRepository.prototype.securityFactsFor;

function reserveBuiltInProcessLocal(
  repository: InMemoryRoutePlanRepository,
  input: RoutePlanConsumptionInput,
  transaction: RouteBindingTransaction
): RouteCandidate {
  return canonicalProcessLocalReservation.call(repository, input, transaction);
}

function builtInProcessLocalSecurityFacts(
  repository: InMemoryRoutePlanRepository,
  routePlanId: string,
  candidateId: string
): RouteDecisionSecurityFacts {
  return canonicalProcessLocalSecurityFacts.call(repository, routePlanId, candidateId);
}

export interface InMemoryRoutePlanStoreOptions {
  clock?: () => Date;
  idFactory?: () => string;
  repository?: RoutePlanRepository;
}

export interface GatewayRouterAuthorityOptions {
  routerRevision: string;
  providerOrder: readonly ProviderId[];
  costClasses: Record<ProviderId, CostClass>;
  clock?: () => Date;
  idFactory?: () => string;
}

export interface GatewayRouterAuthority {
  router: Router;
  routePlanStore: InMemoryRoutePlanStore;
}

export function frozenRouterFacade(router: Router): Router {
  return Object.freeze(Object.assign(Object.create(null), {
    routerRevision: router.routerRevision,
    rank: (input: Parameters<Router["rank"]>[0]) => canonicalRouterRank.call(router, input),
    plan: (input: Parameters<Router["plan"]>[0]) => canonicalRouterPlan.call(router, input)
  })) as unknown as Router;
}

function verifyDurableResult(
  result: DurableRoutePlanConsumeResult,
  input: DurableRoutePlanConsumeInput
): RouteCandidate {
  const record = result?.record;
  const candidate = result?.candidate;
  const transactionTime = Date.parse(input.notExpiredAt);
  const expiresAt = Date.parse(record?.plan.expiresAt ?? "");
  if (
    !record || !candidate ||
    !Number.isFinite(transactionTime) || !Number.isFinite(expiresAt) ||
    !deeplyFrozen(record) || !deeplyFrozen(candidate) ||
    input.bindingHash !== routeBindingHash(input) ||
    record.plan.planStorage !== "durable" ||
    record.plan.routePlanId !== input.routePlanId ||
    record.requestHash !== input.requestHash ||
    !revisionsMatch(record.plan.revisions, input.expectedRevisions) ||
    record.candidateFactsHashes[input.candidateId] !== input.currentCandidateFactsHash ||
    record.consumedCandidateId !== input.candidateId ||
    transactionTime >= expiresAt
  ) {
    throw new Error("route_stale");
  }
  const storedCandidate = record.plan.candidates.find(item => item.candidateId === input.candidateId);
  if (!storedCandidate || JSON.stringify(storedCandidate) !== JSON.stringify(candidate)) throw new Error("route_stale");
  return frozenCopy(candidate);
}

function deeplyFrozen(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== "object") return true;
  if (seen.has(value)) return true;
  seen.add(value);
  return Object.isFrozen(value) && Object.values(value).every(nested => deeplyFrozen(nested, seen));
}

export class InMemoryRoutePlanStore {
  readonly #clock: () => Date;
  readonly #idFactory: () => string;
  readonly #repository: RoutePlanRepository;

  constructor(optionsOrClock: InMemoryRoutePlanStoreOptions | (() => Date) = {}) {
    const options = typeof optionsOrClock === "function" ? { clock: optionsOrClock } : optionsOrClock;
    this.#clock = options.clock ?? (() => new Date());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#repository = options.repository ?? new InMemoryRoutePlanRepository();
    if (options.repository === undefined) BUILTIN_ROUTE_PLAN_STORES.add(this);
  }

  create(input: RoutePlanDraft): RoutePlan {
    return this.#create(input, false);
  }

  #create(input: RoutePlanDraft, authoritative: boolean): RoutePlan {
    if (input.requestedPlanStorage !== this.#repository.storageKind) throw new Error("persistence_required");
    const createdAt = this.#clock();
    const plan: RoutePlan = {
      contractVersion: CONTRACT_VERSION,
      routePlanId: this.#idFactory(),
      gatewayPersistenceMode: input.gatewayPersistenceMode,
      planStorage: this.#repository.storageKind,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + PLAN_LIFETIME_MS).toISOString(),
      revisions: { ...input.revisions },
      candidates: input.candidates.map(candidate => ({ ...candidate, explanation: [...candidate.explanation] })),
      rejected: input.rejected.map(rejection => ({ ...rejection }))
    };
    const record: StoredRoutePlan = {
      plan,
      requestHash: input.requestHash,
      ...(input.taskHash === undefined ? {} : { taskHash: input.taskHash }),
      ...(input.contextHash === undefined ? {} : { contextHash: input.contextHash }),
      candidateFactsHashes: { ...input.candidateFactsHashes },
      candidateSecurityFacts: structuredClone(input.candidateSecurityFacts)
    };
    this.#repository.create(record);
    if (authoritative) {
      const ids = AUTHORITATIVE_ROUTE_PLAN_IDS.get(this) ?? new Set<string>();
      ids.add(plan.routePlanId);
      AUTHORITATIVE_ROUTE_PLAN_IDS.set(this, ids);
    }
    return frozenCopy(plan);
  }

  [AUTHORITATIVE_CREATE](capability: symbol, input: RoutePlanDraft): RoutePlan {
    if (capability !== PLAN_AUTHORITY_CAPABILITY || !BUILTIN_ROUTE_PLAN_STORES.has(this)) {
      throw new Error("route_stale");
    }
    return this.#create(input, true);
  }

  reserveForBinding(input: RoutePlanConsumptionInput, transaction: RouteBindingTransaction): RouteCandidate {
    validateConsumptionInput(input);
    if (!validTransaction(transaction)) throw new Error("route_stale");
    if (this.#repository.storageKind === "process_local") {
      return this.#repository.reserveProcessLocal(input, transaction);
    }
    const durableInput: DurableRoutePlanConsumeInput = {
      ...input,
      bindingHash: routeBindingHash(input),
      notExpiredAt: transaction.now
    };
    return verifyDurableResult(transaction.consumeDurableRoutePlan(durableInput), durableInput);
  }

  [STATE_BINDING_RESERVATION](
    input: RoutePlanConsumptionInput,
    transaction: RouteBindingTransaction
  ): TrustedRouteBindingReservation {
    let candidate: RouteCandidate;
    let securityFacts: RouteDecisionSecurityFacts | undefined;
    if (this.#repository.storageKind === "process_local") {
      if (!(this.#repository instanceof InMemoryRoutePlanRepository)) throw new Error("route_stale");
      candidate = reserveBuiltInProcessLocal(this.#repository, input, transaction);
      securityFacts = builtInProcessLocalSecurityFacts(this.#repository, input.routePlanId, input.candidateId);
    } else {
      candidate = reserveCandidateUsingCanonicalMethod(this, input, transaction);
      const result = transaction.consumeDurableRoutePlan({
        ...input,
        bindingHash: routeBindingHash(input),
        notExpiredAt: transaction.now
      });
      securityFacts = result.record.candidateSecurityFacts?.[input.candidateId];
    }
    if (!securityFacts) throw new Error("route_stale");
    return frozenCopy({ candidate, securityFacts });
  }

  sweepExpired(limit = 100): number {
    return this.#repository.deleteExpired(this.#clock().toISOString(), limit);
  }

  sweepReservations(limit = 100): number {
    return this.#repository.releaseExpiredReservations(this.#clock().toISOString(), limit);
  }

  size(): number {
    return this.#repository.size();
  }
}

const canonicalStateBindingReservation = InMemoryRoutePlanStore.prototype[STATE_BINDING_RESERVATION];
const canonicalCandidateReservation = InMemoryRoutePlanStore.prototype.reserveForBinding;
const canonicalAuthoritativeCreate = InMemoryRoutePlanStore.prototype[AUTHORITATIVE_CREATE];

function reserveCandidateUsingCanonicalMethod(
  store: InMemoryRoutePlanStore,
  input: RoutePlanConsumptionInput,
  transaction: RouteBindingTransaction
): RouteCandidate {
  return canonicalCandidateReservation.call(store, input, transaction);
}

export function reserveCanonicalRoutePlanForBinding(
  store: InMemoryRoutePlanStore,
  input: RoutePlanConsumptionInput,
  transaction: RouteBindingTransaction
): TrustedRouteBindingReservation {
  return canonicalStateBindingReservation.call(store, input, transaction);
}

export function reserveTrustedRoutePlanForBinding(
  store: unknown,
  input: RoutePlanConsumptionInput,
  transaction: RouteBindingTransaction
): TrustedRouteBindingReservation {
  if (!store || typeof store !== "object" || !AUTHORITATIVE_ROUTE_PLAN_STORES.has(store) ||
      !AUTHORITATIVE_ROUTE_PLAN_IDS.get(store)?.has(input.routePlanId)) {
    throw new Error("route_stale");
  }
  return reserveCanonicalRoutePlanForBinding(store as InMemoryRoutePlanStore, input, transaction);
}

export function hasAuthoritativeRoutePlan(store: unknown, routePlanId: string): boolean {
  return Boolean(store && typeof store === "object" && AUTHORITATIVE_ROUTE_PLAN_STORES.has(store) &&
    AUTHORITATIVE_ROUTE_PLAN_IDS.get(store)?.has(routePlanId));
}

export function createGatewayRouterAuthority(options: GatewayRouterAuthorityOptions): GatewayRouterAuthority {
  const { routerRevision, providerOrder, costClasses, clock, idFactory } = options;
  const routePlanStore = new InMemoryRoutePlanStore({ clock, idFactory });
  AUTHORITATIVE_ROUTE_PLAN_STORES.add(routePlanStore);
  const routerStore = Object.freeze({
    create: (input: RoutePlanDraft) => canonicalAuthoritativeCreate.call(
      routePlanStore,
      PLAN_AUTHORITY_CAPABILITY,
      input
    )
  });
  const router = frozenRouterFacade(new Router({ routerRevision, providerOrder, costClasses, store: routerStore }));
  return Object.freeze({ router, routePlanStore });
}
