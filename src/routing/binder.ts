import type { RouteCandidate, RouteRevisions } from "../contracts/index.js";
import type { Router } from "./router.js";
import { candidateBindingIdentity, candidateFactsHash } from "./scoring.js";
import type {
  AgentBindingInput,
  AgentBindRouteCommand,
  AgentTrustedBindingState,
  DirectBindingInput,
  DirectBindRouteCommand,
  DirectTrustedBindingState,
  RouterPlanInput
} from "./types.js";

function validRevisions(revisions: RouteRevisions | undefined): revisions is RouteRevisions {
  return Boolean(revisions?.catalog && revisions.router && revisions.policy);
}

function revisionsMatch(left: RouteRevisions, right: RouteRevisions): boolean {
  return left.catalog === right.catalog && left.router === right.router && left.policy === right.policy;
}

function routingRevisions(router: Router, input: RouterPlanInput): RouteRevisions {
  return { catalog: input.catalogRevision, router: router.routerRevision, policy: input.policyRevision };
}

function validateTrustedCandidateSet(input: RouterPlanInput, trusted: DirectTrustedBindingState): void {
  const actual = new Map<string, string>();
  for (const candidate of input.candidates) {
    const identity = candidateBindingIdentity(candidate);
    if (actual.has(identity)) throw new Error("route_stale");
    actual.set(identity, candidateFactsHash(candidate));
  }
  const expectedEntries = Object.entries(trusted.currentCandidateFactsHashes ?? {});
  if (actual.size !== expectedEntries.length) throw new Error("route_stale");
  for (const [identity, hash] of expectedEntries) {
    if (actual.get(identity) !== hash) throw new Error("route_stale");
  }
}

function frozenCommand<T extends AgentBindRouteCommand | DirectBindRouteCommand>(command: T): T {
  if ("manualCandidate" in command) {
    Object.freeze(command.manualCandidate.explanation);
    Object.freeze(command.manualCandidate);
  }
  Object.freeze(command.expectedRevisions);
  return Object.freeze(command);
}

export class RouteBinder {
  constructor(private readonly router: Router) {}

  prepare(input: AgentBindingInput, trusted: AgentTrustedBindingState): AgentBindRouteCommand;
  prepare(input: DirectBindingInput, trusted: DirectTrustedBindingState): DirectBindRouteCommand;
  prepare(
    input: AgentBindingInput | DirectBindingInput,
    trusted: AgentTrustedBindingState | DirectTrustedBindingState
  ): AgentBindRouteCommand | DirectBindRouteCommand {
    if (!trusted?.requestHash || !validRevisions(trusted.currentRevisions)) throw new Error("route_stale");

    if (input.mode === "agent") {
      const currentCandidateFactsHash = (trusted as AgentTrustedBindingState).currentCandidateFactsHash;
      if (!input.routePlanId || !input.candidateId || !currentCandidateFactsHash) throw new Error("route_stale");
      return frozenCommand({
        routePlanId: input.routePlanId,
        candidateId: input.candidateId,
        requestHash: trusted.requestHash,
        expectedRevisions: { ...trusted.currentRevisions },
        currentCandidateFactsHash,
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey })
      });
    }

    const directTrusted = trusted as DirectTrustedBindingState;
    const currentRevisions = routingRevisions(this.router, input.routing);
    if (directTrusted.requestHash !== input.routing.requestHash || !revisionsMatch(currentRevisions, directTrusted.currentRevisions)) {
      throw new Error("route_stale");
    }
    validateTrustedCandidateSet(input.routing, directTrusted);
    const ranked = this.router.rank(input.routing);
    let selected: RouteCandidate | undefined;
    if (input.mode === "manual") {
      selected = ranked.candidates.find(candidate =>
        candidate.provider === input.provider && candidate.operationId === input.operationId
      );
      if (!selected) {
        const rejection = ranked.rejected.find(item =>
          item.provider === input.provider && item.operationId === input.operationId
        );
        throw new Error(rejection?.code ?? "route_stale");
      }
    } else {
      selected = ranked.candidates[0];
      if (!selected) throw new Error(ranked.rejected[0]?.code ?? "route_stale");
    }

    const selectedInput = input.routing.candidates.find(candidate =>
      candidate.provider === selected.provider &&
      candidate.operationId === selected.operationId &&
      candidate.driverId === selected.driverId
    );
    if (!selectedInput) throw new Error("route_stale");
    const currentCandidateFactsHash = candidateFactsHash(selectedInput);
    if (directTrusted.currentCandidateFactsHashes?.[candidateBindingIdentity(selectedInput)] !== currentCandidateFactsHash) {
      throw new Error("route_stale");
    }

    return frozenCommand({
      manualCandidate: { ...selected, explanation: [...selected.explanation] },
      requestHash: directTrusted.requestHash,
      expectedRevisions: { ...directTrusted.currentRevisions },
      currentCandidateFactsHash,
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey })
    });
  }
}
