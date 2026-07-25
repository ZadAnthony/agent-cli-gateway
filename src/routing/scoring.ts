import { createHash } from "node:crypto";

import type { ProviderId, RouteCandidate } from "../contracts/index.js";
import type { CostClass, RouterCandidateInput, RouterPlanInput } from "./types.js";

export const SCORE_WEIGHTS = Object.freeze({
  uniqueCapabilityFit: 40,
  taskAffinity: 30,
  qualitativeCost: 10,
  callerPreference: 20,
  originProvider: 5,
  offloadPolicy: 10,
  providerOrder: 0
});

function bounded(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function costValue(costClass: CostClass): number {
  return costClass === "economy" ? 1 : costClass === "standard" ? 0.5 : 0;
}

function preferenceValue(candidate: RouterCandidateInput, input: RouterPlanInput, cost: number): number {
  if (input.preference === "economy") return cost;
  if (input.preference === "quality") return bounded(candidate.quality);
  if (input.preference === "speed") return bounded(candidate.speed);
  return (bounded(candidate.quality) + bounded(candidate.speed) + cost) / 3;
}

function providerRank(provider: ProviderId, providerOrder: readonly ProviderId[]): number {
  const index = providerOrder.indexOf(provider);
  return index === -1 ? providerOrder.length : index;
}

function trace(routerRevision: string, feature: string, value: number, weight: number): string {
  const contribution = value * weight;
  return `routerRevision=${routerRevision};feature=${feature};value=${value};weight=${weight};contribution=${contribution}`;
}

export function candidateBindingIdentity(candidate: Pick<RouterCandidateInput, "provider" | "operationId" | "driverId">): string {
  return `${candidate.provider}\u0000${candidate.operationId}\u0000${candidate.driverId}`;
}

function stableCandidateId(candidate: RouterCandidateInput, routerRevision: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([routerRevision, candidate.provider, candidate.operationId, candidate.driverId, candidateFactsHash(candidate)]))
    .digest("hex")
    .slice(0, 20);
  return `candidate-${digest}`;
}

function canonicalJson(value: unknown): string {
  function normalize(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, nested]) => nested !== undefined)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, nested]) => [key, normalize(nested)])
      );
    }
    return item;
  }
  return JSON.stringify(normalize(value));
}

export function candidateFactsHash(candidate: RouterCandidateInput): string {
  const normalized = {
    provider: candidate.provider,
    operationId: candidate.operationId,
    driverId: candidate.driverId,
    availability: candidate.availability,
    maturity: candidate.maturity,
    driverMaturity: candidate.driverMaturity,
    disposition: candidate.disposition,
    registered: candidate.registered,
    authentication: candidate.authentication,
    requestedModelEligibility: candidate.requestedModelEligibility,
    inputModalities: [...candidate.inputModalities].sort(),
    operationRequirements: {
      sideEffect: candidate.operationRequirements.sideEffect,
      workspaceScope: candidate.operationRequirements.workspaceScope,
      networkDomains: [...candidate.operationRequirements.networkDomains].sort(),
      tools: [...candidate.operationRequirements.tools].sort()
    },
    nativeFallbackControl: candidate.nativeFallbackControl,
    actualModelVerification: candidate.actualModelVerification,
    uniqueCapabilityFit: candidate.uniqueCapabilityFit,
    taskAffinity: candidate.taskAffinity,
    quality: candidate.quality,
    speed: candidate.speed,
    policyDescriptor: candidate.policyDescriptor
  };
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}

export function scoreCandidate(
  candidate: RouterCandidateInput,
  input: RouterPlanInput,
  routerRevision: string,
  costClasses: Record<ProviderId, CostClass>,
  providerOrder: readonly ProviderId[]
): RouteCandidate {
  const cost = costValue(costClasses[candidate.provider]);
  const values = {
    uniqueCapabilityFit: bounded(candidate.uniqueCapabilityFit),
    taskAffinity: bounded(candidate.taskAffinity),
    qualitativeCost: cost,
    callerPreference: preferenceValue(candidate, input, cost),
    originProvider: candidate.provider === input.originProvider ? 1 : 0,
    offloadPolicy: input.offloadPolicy === "prefer_other" && candidate.provider !== input.originProvider ? 1 : 0,
    providerOrder: providerRank(candidate.provider, providerOrder)
  };
  const explanation = Object.entries(values).map(([feature, value]) =>
    trace(routerRevision, feature, value, SCORE_WEIGHTS[feature as keyof typeof SCORE_WEIGHTS])
  );
  const score = Object.entries(values).reduce((total, [feature, value]) =>
    total + value * SCORE_WEIGHTS[feature as keyof typeof SCORE_WEIGHTS], 0
  );

  return {
    candidateId: stableCandidateId(candidate, routerRevision),
    provider: candidate.provider,
    operationId: candidate.operationId,
    driverId: candidate.driverId,
    score,
    explanation
  };
}

export function compareCandidates(providerOrder: readonly ProviderId[]) {
  return (left: RouteCandidate, right: RouteCandidate): number => {
    if (left.score !== right.score) return right.score - left.score;
    const providerDifference = providerRank(left.provider, providerOrder) - providerRank(right.provider, providerOrder);
    if (providerDifference !== 0) return providerDifference;
    const providerNameDifference = left.provider.localeCompare(right.provider);
    if (providerNameDifference !== 0) return providerNameDifference;
    const operationDifference = left.operationId.localeCompare(right.operationId);
    return operationDifference !== 0 ? operationDifference : left.driverId.localeCompare(right.driverId);
  };
}
