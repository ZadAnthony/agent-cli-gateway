import type {
  Availability,
  Disposition,
  GatewayPersistence,
  GatewayPersistenceMode,
  Maturity,
  ModelPolicy,
  ProviderId,
  RouteCandidate,
  RoutePlan,
  RouteRejection,
  RouteRevisions,
  SideEffect
} from "../contracts/index.js";
import type { AuthenticationReadiness, RequestedModelReadiness } from "../discovery/types.js";
import type {
  DriverPolicyDescriptor,
  NetworkDomain,
  NormalizedExecutionPolicy,
  WorkspaceScope
} from "../policy/types.js";

export type InputModality = "text" | "image" | "audio" | "video";
export type RoutingPreference = "economy" | "balanced" | "quality" | "speed";
export type RoutingOffloadPolicy = "prefer_other" | "only_other" | "allow_primary";
export type CostClass = "economy" | "standard" | "premium";
export type NativeFallbackControl = "suppressed" | "verified_absent" | "unknown";
export type PlanStorage = "process_local" | "durable";

export interface OperationRoutingRequirements {
  sideEffect: SideEffect;
  workspaceScope: WorkspaceScope;
  networkDomains: readonly NetworkDomain[];
  tools: readonly string[];
}

export interface RouterCandidateInput {
  provider: ProviderId;
  operationId: string;
  driverId: string;
  availability: Availability;
  maturity: Maturity;
  driverMaturity: Maturity;
  disposition: Disposition;
  registered: boolean;
  authentication: AuthenticationReadiness;
  requestedModelEligibility: RequestedModelReadiness;
  inputModalities: readonly InputModality[];
  operationRequirements: OperationRoutingRequirements;
  policyDescriptor: DriverPolicyDescriptor;
  nativeFallbackControl: NativeFallbackControl;
  actualModelVerification: boolean;
  uniqueCapabilityFit: number;
  taskAffinity: number;
  quality: number;
  speed: number;
}

export interface RouterPlanInput {
  requestHash: string;
  taskHash?: string;
  contextHash?: string;
  catalogRevision: string;
  policyRevision: string;
  requestedPlanStorage: PlanStorage;
  candidates: readonly RouterCandidateInput[];
  policy: NormalizedExecutionPolicy;
  requiredInputModalities: readonly InputModality[];
  modelPolicy: ModelPolicy;
  requestedModel?: string;
  preference: RoutingPreference;
  originProvider?: ProviderId;
  offloadPolicy: RoutingOffloadPolicy;
  allowedProviders: readonly ProviderId[];
  deniedProviders: readonly ProviderId[];
  experimentalOperationOptIns: readonly string[];
}

export interface RouterOptions {
  routerRevision: string;
  providerOrder: readonly ProviderId[];
  costClasses: Record<ProviderId, CostClass>;
  store: RoutePlanStore;
}

export interface RoutePlanStore {
  create(input: RoutePlanDraft): RoutePlan;
}

export interface RoutePlanDraft {
  gatewayPersistenceMode: GatewayPersistenceMode;
  requestedPlanStorage: PlanStorage;
  revisions: RouteRevisions;
  candidates: RouteCandidate[];
  rejected: RouteRejection[];
  requestHash: string;
  taskHash?: string;
  contextHash?: string;
  candidateFactsHashes: Record<string, string>;
  candidateSecurityFacts: Record<string, RouteDecisionSecurityFacts>;
}

export interface RankedRoutes {
  candidates: RouteCandidate[];
  rejected: RankedRouteRejection[];
  candidateFactsHashes: Record<string, string>;
  candidateSecurityFacts: Record<string, RouteDecisionSecurityFacts>;
}

export type RoutingDenialReason =
  | "availability_unavailable"
  | "maturity_gated"
  | "operation_unexposed"
  | "experimental_opt_in_required"
  | "authentication_required"
  | "model_unavailable"
  | "exact_model_policy_required"
  | "exact_model_binding_unverifiable"
  | "input_modality_unsupported"
  | "provider_denied"
  | "origin_provider_excluded"
  | "candidate_policy_mismatch"
  | "operation_requirements_exceed_policy"
  | "driver_policy_denied"
  | "host_privilege_acknowledgement_required"
  | "persistence_required";

export interface RankedRouteRejection extends RouteRejection {
  reason: RoutingDenialReason;
}

export interface RouteDecisionSecurityFacts {
  gatewayPersistence: GatewayPersistence;
  sideEffect: SideEffect;
  nativeFallbackControl: NativeFallbackControl;
  maturity: Maturity;
}

export interface RoutePlanConsumptionInput {
  routePlanId: string;
  candidateId: string;
  requestHash: string;
  expectedRevisions: RouteRevisions;
  currentCandidateFactsHash: string;
}

export interface AgentBindRouteCommand extends RoutePlanConsumptionInput {
  idempotencyKey?: string;
}

export interface DirectBindRouteCommand {
  manualCandidate: RouteCandidate;
  requestHash: string;
  idempotencyKey?: string;
  expectedRevisions: RouteRevisions;
  currentCandidateFactsHash: string;
}

export type BindRouteCommand = AgentBindRouteCommand | DirectBindRouteCommand;

export interface AgentBindingInput {
  mode: "agent";
  routePlanId: string;
  candidateId: string;
  idempotencyKey?: string;
}

export interface ManualBindingInput {
  mode: "manual";
  routing: RouterPlanInput;
  provider: ProviderId;
  operationId: string;
  idempotencyKey?: string;
}

export interface AutoBindingInput {
  mode: "auto";
  routing: RouterPlanInput;
  idempotencyKey?: string;
}

export type DirectBindingInput = ManualBindingInput | AutoBindingInput;
export type RouteBindingInput = AgentBindingInput | DirectBindingInput;

export interface DirectTrustedBindingState {
  requestHash: string;
  currentRevisions: RouteRevisions;
  currentCandidateFactsHashes: Readonly<Record<string, string>>;
}

export interface AgentTrustedBindingState {
  requestHash: string;
  currentRevisions: RouteRevisions;
  currentCandidateFactsHash: string;
}
