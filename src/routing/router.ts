import type { RoutePlan } from "../contracts/index.js";
import { applyHardFilters } from "./filters.js";
import { candidateBindingIdentity, candidateFactsHash, compareCandidates, scoreCandidate } from "./scoring.js";
import type { RankedRoutes, RouterOptions, RouterPlanInput } from "./types.js";

export class Router {
  readonly routerRevision: string;
  private readonly options: RouterOptions;

  constructor(options: RouterOptions) {
    this.options = options;
    this.routerRevision = options.routerRevision;
  }

  rank(input: RouterPlanInput): RankedRoutes {
    if ("gatewayPersistenceMode" in input) throw new Error("unsupported_field");
    const identities = new Set<string>();
    for (const candidate of input.candidates) {
      const identity = candidateBindingIdentity(candidate);
      if (identities.has(identity)) throw new Error("duplicate_route_candidate");
      identities.add(identity);
    }

    const candidates = [];
    const rejected = [];
    const candidateFactsHashes: Record<string, string> = {};
    const candidateSecurityFacts = {} as RankedRoutes["candidateSecurityFacts"];
    for (const candidateInput of input.candidates) {
      const result = applyHardFilters(candidateInput, input);
      if (!result.eligible) {
        rejected.push(result.rejection!);
        continue;
      }
      const candidate = scoreCandidate(
        candidateInput,
        input,
        this.options.routerRevision,
        this.options.costClasses,
        this.options.providerOrder
      );
      if (candidateFactsHashes[candidate.candidateId] !== undefined) throw new Error("duplicate_route_candidate");
      candidates.push(candidate);
      candidateFactsHashes[candidate.candidateId] = candidateFactsHash(candidateInput);
      candidateSecurityFacts[candidate.candidateId] = {
        gatewayPersistence: input.policy.gatewayPersistence,
        // Requirements are only a minimum. Persist the caller-authorized
        // scope that the bound provider invocation will actually receive.
        sideEffect: input.policy.sideEffect,
        nativeFallbackControl: candidateInput.nativeFallbackControl,
        maturity: candidateInput.maturity
      };
    }

    candidates.sort(compareCandidates(this.options.providerOrder));
    return { candidates, rejected, candidateFactsHashes, candidateSecurityFacts };
  }

  plan(input: RouterPlanInput): RoutePlan {
    const ranked = this.rank(input);
    return this.options.store.create({
      gatewayPersistenceMode: input.policy.gatewayPersistenceMode,
      requestedPlanStorage: input.requestedPlanStorage,
      revisions: {
        catalog: input.catalogRevision,
        router: this.options.routerRevision,
        policy: input.policyRevision
      },
      ...ranked,
      requestHash: input.requestHash,
      ...(input.taskHash === undefined ? {} : { taskHash: input.taskHash }),
      ...(input.contextHash === undefined ? {} : { contextHash: input.contextHash })
    });
  }
}
