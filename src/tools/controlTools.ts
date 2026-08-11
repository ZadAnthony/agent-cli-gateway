import { randomUUID } from "node:crypto";

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { CapabilityRegistry } from "../capabilities/registry.js";
import type { Availability, OperationDescriptor, ProviderId } from "../contracts/index.js";
import type { DiscoveryManager } from "../discovery/manager.js";
import type { DiscoverySnapshot, ProviderDiscovery } from "../discovery/types.js";
import { driverEnforcementMatrix, type MatrixDriverId } from "../policy/enforcementMatrix.js";
import { NormalizedExecutionPolicySchema } from "../policy/normalize.js";
import type { DriverPolicyDescriptor } from "../policy/types.js";
import type { Router } from "../routing/router.js";
import type { RouterCandidateInput, RouterPlanInput } from "../routing/types.js";
import type { DiscoveryDriverGeneration } from "../execution/freshnessGeneration.js";
import { controlError, controlSuccess } from "./result.js";

const PROVIDERS = ["claude", "codex", "grok", "agy"] as const satisfies readonly ProviderId[];
const CONTROL_TOOL_NAMES = [
  "gateway_status",
  "provider_catalog",
  "model_catalog",
  "capability_catalog",
  "route_plan",
  "discovery_refresh"
] as const;

type ControlToolName = typeof CONTROL_TOOL_NAMES[number];

export interface GatewayStatus {
  version: string;
  transport: string;
  stateStore: string;
  revisions: {
    discovery: string;
    capability: string;
    router: string;
    policy: string;
  };
  diagnostics?: Record<string, unknown>;
}

export interface ControlToolServices {
  discovery: DiscoveryManager;
  capabilities: CapabilityRegistry;
  router: Router;
  /** Optional resident-Gateway owner for one atomic discovery/catalog generation. */
  freshness?: {
    acquire(providers: readonly ProviderId[]): Promise<DiscoveryDriverGeneration>;
    refresh(): Promise<DiscoveryDriverGeneration>;
  };
  /** Keeps a route plan on the generation acquired for that exact request. */
  planRoute?(input: RouterPlanInput, generation?: DiscoveryDriverGeneration): ReturnType<Router["plan"]>;
  status(): GatewayStatus;
  requestId?(): string;
}

const EmptyInputSchema = z.object({}).strict();
const ProviderIdInputSchema = z.enum(PROVIDERS);
const RoutePlanInputSchema = z.object({
  requestHash: z.string().min(1),
  taskHash: z.string().min(1).optional(),
  contextHash: z.string().min(1).optional(),
  requestedPlanStorage: z.literal("process_local"),
  policy: NormalizedExecutionPolicySchema,
  requiredInputModalities: z.array(z.enum(["text", "image", "audio", "video"])),
  modelPolicy: z.enum(["exact", "provider_default"]),
  requestedModel: z.string().min(1).optional(),
  preference: z.enum(["economy", "balanced", "quality", "speed"]),
  originProvider: ProviderIdInputSchema.optional(),
  offloadPolicy: z.enum(["prefer_other", "only_other", "allow_primary"]),
  allowedProviders: z.array(ProviderIdInputSchema),
  deniedProviders: z.array(ProviderIdInputSchema),
  experimentalOperationOptIns: z.array(z.string().min(1))
}).strict();

const emptyInputJsonSchema = {
  type: "object" as const,
  properties: {},
  additionalProperties: false
};

const normalizedPolicyJsonSchema = {
  type: "object" as const,
  properties: {
    sensitivity: { type: "string", enum: ["public", "internal", "sensitive", "restricted"] },
    continuationIntent: { type: "boolean" },
    context: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["task_only", "scoped", "handoff", "auto"] },
        budgetBytes: { type: "integer", minimum: 1 }
      },
      required: ["mode", "budgetBytes"],
      additionalProperties: false
    },
    workspaceScope: { type: "string", enum: ["none", "explicit_paths", "workspace", "workspace_plus"] },
    ambientConfig: { type: "string", enum: ["isolated", "minimal", "native"] },
    memory: { type: "string", enum: ["disabled", "session_only", "native"] },
    toolAllowlist: { type: "array", items: { type: "string", minLength: 1 } },
    toolDenylist: { type: "array", items: { type: "string", minLength: 1 } },
    requiredSandboxStrength: { type: "string", enum: ["none", "provider_policy", "os_enforced"] },
    writableRoots: { type: "array", items: { type: "string", minLength: 1 } },
    sideEffect: { type: "string", enum: ["read_only", "workspace_write", "external_write"] },
    sideEffectPolicy: { type: "string", enum: ["read_only", "allow_workspace", "allow_external"] },
    gatewayPersistenceMode: { type: "string", enum: ["auto", "ephemeral", "durable"] },
    gatewayPersistence: { type: "string", enum: ["ephemeral", "durable"] },
    inputMaterialization: { type: "string", enum: ["snapshot", "reference"] },
    providerLocalPersistencePolicy: { type: "string", enum: ["native", "suppress_if_supported", "require_suppressed"] },
    providerServiceRetentionPolicy: { type: "string", enum: ["accept_provider_terms", "require_no_retention"] },
    acknowledgeSensitiveStorage: { type: "boolean" },
    acknowledgeProviderServiceRetention: { type: "boolean" },
    riskAcknowledgement: { type: "string", const: "host_privileged_native_memory" },
    requiresDurablePersistence: { type: "boolean" },
    network: {
      type: "object",
      properties: {
        gatewayDiscoveryEgress: { type: "string", enum: ["deny", "allow", "require", "local_only"] },
        providerControlEgress: { type: "string", enum: ["deny", "allow", "require"] },
        modelEgress: { type: "string", enum: ["deny", "allow", "require"] },
        agentToolEgress: { type: "string", enum: ["deny", "allow", "require"] }
      },
      required: ["gatewayDiscoveryEgress", "providerControlEgress", "modelEgress", "agentToolEgress"],
      additionalProperties: false
    }
  },
  required: [
    "sensitivity", "continuationIntent", "context", "workspaceScope", "ambientConfig", "memory",
    "toolAllowlist", "toolDenylist", "requiredSandboxStrength", "writableRoots", "sideEffect",
    "sideEffectPolicy", "gatewayPersistenceMode", "gatewayPersistence", "inputMaterialization",
    "providerLocalPersistencePolicy", "providerServiceRetentionPolicy", "acknowledgeSensitiveStorage",
    "acknowledgeProviderServiceRetention", "requiresDurablePersistence", "network"
  ],
  additionalProperties: false
};

const routePlanInputJsonSchema = {
  type: "object" as const,
  properties: {
    requestHash: { type: "string", minLength: 1 },
    taskHash: { type: "string", minLength: 1 },
    contextHash: { type: "string", minLength: 1 },
    requestedPlanStorage: { type: "string", const: "process_local" },
    policy: normalizedPolicyJsonSchema,
    requiredInputModalities: { type: "array", items: { type: "string", enum: ["text", "image", "audio", "video"] } },
    modelPolicy: { type: "string", enum: ["exact", "provider_default"] },
    requestedModel: { type: "string", minLength: 1 },
    preference: { type: "string", enum: ["economy", "balanced", "quality", "speed"] },
    originProvider: { type: "string", enum: PROVIDERS },
    offloadPolicy: { type: "string", enum: ["prefer_other", "only_other", "allow_primary"] },
    allowedProviders: { type: "array", items: { type: "string", enum: PROVIDERS } },
    deniedProviders: { type: "array", items: { type: "string", enum: PROVIDERS } },
    experimentalOperationOptIns: { type: "array", items: { type: "string", minLength: 1 } }
  },
  required: [
    "requestHash", "requestedPlanStorage", "policy", "requiredInputModalities", "modelPolicy",
    "preference", "offloadPolicy", "allowedProviders", "deniedProviders", "experimentalOperationOptIns"
  ],
  additionalProperties: false
};

function strictObject(
  properties: Record<string, unknown>,
  required: string[] = []
): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}

const providerIdJsonSchema = { type: "string", enum: PROVIDERS };
const warningJsonSchema = strictObject({
  code: { type: "string", minLength: 1 },
  message: { type: "string", minLength: 1 },
  details: { type: "object" }
}, ["code", "message"]);
const evidenceJsonSchema = strictObject({
  provider: providerIdJsonSchema,
  probeId: { type: "string", minLength: 1 },
  outcome: { type: "string", enum: ["success", "failure", "unknown"] },
  networkDomain: { type: "string", enum: ["local", "provider_control"] },
  observedAt: { type: "string", minLength: 1 },
  executable: { type: "string" },
  argv: { type: "array", items: { type: "string" } },
  exitCode: { type: ["integer", "null"] },
  timedOut: { type: "boolean" },
  fingerprint: { type: "string" },
  summary: { type: "string" },
  errorCode: { type: "string", enum: ["binary_not_found", "probe_failed"] },
  metadata: { type: "object" }
}, ["provider", "probeId", "outcome", "networkDomain", "observedAt"]);
const modelJsonSchema = strictObject({
  provider: providerIdJsonSchema,
  id: { type: "string", minLength: 1 },
  displayName: { type: "string" },
  isDefault: { type: "boolean" }
}, ["provider", "id"]);
const fingerprintsJsonSchema = strictObject({
  help: { type: "string" },
  protocol: { type: "string" },
  schema: { type: "string" },
  config: { type: "string" },
  platform: { type: "string" },
  adapter: { type: "string" }
});
const providerDiscoveryJsonSchema = strictObject({
  provider: providerIdJsonSchema,
  binary: { type: "string", enum: ["present", "missing", "unknown"] },
  authentication: { type: "string", enum: ["ready", "missing", "unknown", "not_required"] },
  catalog: { type: "string", enum: ["ready", "degraded", "unavailable", "unknown"] },
  requestedModel: { type: "string", enum: ["eligible", "invalid", "unknown"] },
  policy: { type: "string", enum: ["eligible", "blocked"] },
  requestEligibility: { type: "string", enum: ["eligible", "blocked", "unknown"] },
  binaryIdentity: strictObject({
    realpath: { type: "string" },
    version: { type: "string" },
    size: { type: "number" },
    mtimeMs: { type: "number" },
    sha256: { type: "string" }
  }, ["realpath", "version", "size", "mtimeMs", "sha256"]),
  fingerprints: fingerprintsJsonSchema,
  models: { type: "array", items: modelJsonSchema },
  evidence: { type: "array", items: evidenceJsonSchema },
  warnings: { type: "array", items: warningJsonSchema },
  source: { type: "string", const: "discovery" }
}, [
  "provider", "binary", "authentication", "catalog", "requestedModel", "policy",
  "requestEligibility", "fingerprints", "models", "evidence", "warnings", "source"
]);
const evidenceReferenceJsonSchema = strictObject({
  evidenceId: { type: "string", minLength: 1 },
  observedAt: { type: "string", minLength: 1 },
  summary: { type: "string", minLength: 1 }
}, ["evidenceId"]);
const capabilityJsonSchema = strictObject({
  contractVersion: { type: "string", const: "1.0" },
  provider: providerIdJsonSchema,
  operationId: { type: "string", minLength: 1 },
  maturity: { type: "string", enum: ["stable", "experimental", "gated"] },
  driverMaturity: { type: "string", enum: ["stable", "experimental", "gated"] },
  disposition: { type: "string", enum: ["exposed", "catalog_only", "out_of_scope", "unavailable"] },
  availability: { type: "string", enum: ["available", "unavailable", "unknown"] },
  inputSchemaVersion: { type: "string", minLength: 1 },
  outputSchemaVersion: { type: "string", minLength: 1 },
  sideEffect: { type: "string", enum: ["read_only", "workspace_write", "external_write"] },
  driverIds: { type: "array", items: { type: "string", minLength: 1 } },
  evidence: { type: "array", items: evidenceReferenceJsonSchema },
  gateReason: { type: "string", minLength: 1 },
  unavailabilityReason: { type: "string", minLength: 1 },
  source: { type: "string", const: "capability_registry" },
  observedAt: { type: "string", minLength: 1 },
  registered: { type: "boolean" },
  callable: { type: "boolean" }
}, [
  "contractVersion", "provider", "operationId", "maturity", "disposition", "availability",
  "sideEffect", "driverIds", "evidence", "source", "observedAt", "registered", "callable"
]);
const routeCandidateJsonSchema = strictObject({
  candidateId: { type: "string", minLength: 1 },
  provider: providerIdJsonSchema,
  operationId: { type: "string", minLength: 1 },
  driverId: { type: "string", minLength: 1 },
  score: { type: "number" },
  explanation: { type: "array", items: { type: "string", minLength: 1 } }
}, ["candidateId", "provider", "operationId", "driverId", "score", "explanation"]);
const routeRejectionJsonSchema = strictObject({
  provider: providerIdJsonSchema,
  operationId: { type: "string", minLength: 1 },
  code: { type: "string", minLength: 1 },
  reason: {
    type: "string",
    enum: [
      "availability_unavailable",
      "maturity_gated",
      "operation_unexposed",
      "experimental_opt_in_required",
      "authentication_required",
      "model_unavailable",
      "exact_model_policy_required",
      "exact_model_binding_unverifiable",
      "input_modality_unsupported",
      "provider_denied",
      "origin_provider_excluded",
      "candidate_policy_mismatch",
      "operation_requirements_exceed_policy",
      "driver_policy_denied",
      "host_privilege_acknowledgement_required",
      "persistence_required"
    ]
  },
  message: { type: "string", minLength: 1 }
}, ["code", "reason", "message"]);

const valueSchemas: Record<ControlToolName, Record<string, unknown>> = {
  gateway_status: strictObject({
    version: { type: "string", minLength: 1 },
    transport: { type: "string", minLength: 1 },
    stateStore: { type: "string", minLength: 1 },
    revisions: strictObject({
      discovery: { type: "string", minLength: 1 },
      capability: { type: "string", minLength: 1 },
      router: { type: "string", minLength: 1 },
      policy: { type: "string", minLength: 1 }
    }, ["discovery", "capability", "router", "policy"]),
    diagnostics: strictObject({
      ready: { type: "boolean" },
      eligibleProviders: { type: "array", items: providerIdJsonSchema },
      verifiedExecutionDriverCount: { type: "integer", minimum: 0 },
      verifiedExecutionProviders: { type: "array", items: providerIdJsonSchema },
      availability: { type: "string", enum: ["available", "unavailable"] },
      unavailabilityReason: {
        type: "string",
        enum: ["execution_generation_unavailable", "no_verified_execution_driver"]
      },
      lastRefreshFailure: strictObject({
        code: { type: "string", const: "catalog_unavailable" },
        reason: {
          type: "string",
          enum: ["refresh_deadline_exceeded", "catalog_publication_failed", "discovery_probe_failed"]
        }
      }, ["code", "reason"]),
      matrixRevision: { type: "string", minLength: 1 }
    }, [
      "ready", "eligibleProviders", "verifiedExecutionDriverCount", "verifiedExecutionProviders",
      "availability", "matrixRevision"
    ])
  }, ["version", "transport", "stateStore", "revisions"]),
  provider_catalog: strictObject({
    revision: { type: "string", minLength: 1 },
    observedAt: { type: "string", minLength: 1 },
    source: { type: "string", const: "discovery" },
    providers: { type: "array", items: providerDiscoveryJsonSchema }
  }, ["revision", "observedAt", "source", "providers"]),
  model_catalog: strictObject({
    revision: { type: "string", minLength: 1 },
    observedAt: { type: "string", minLength: 1 },
    providers: {
      type: "array",
      items: strictObject({
        provider: providerIdJsonSchema,
        availability: { type: "string", enum: ["ready", "degraded", "unavailable", "unknown"] },
        source: { type: "string", const: "discovery" },
        observedAt: { type: "string", minLength: 1 },
        evidence: { type: "array", items: evidenceJsonSchema },
        models: { type: "array", items: modelJsonSchema }
      }, ["provider", "availability", "source", "observedAt", "evidence", "models"])
    }
  }, ["revision", "observedAt", "providers"]),
  capability_catalog: strictObject({
    revision: { type: "string", minLength: 1 },
    discoveryRevision: { type: "string", minLength: 1 },
    observedAt: { type: "string", minLength: 1 },
    source: { type: "string", const: "capability_registry" },
    capabilities: { type: "array", items: capabilityJsonSchema }
  }, ["revision", "discoveryRevision", "observedAt", "source", "capabilities"]),
  route_plan: strictObject({
    contractVersion: { type: "string", const: "1.0" },
    routePlanId: { type: "string", minLength: 1 },
    gatewayPersistenceMode: { type: "string", enum: ["auto", "ephemeral", "durable"] },
    planStorage: { type: "string", const: "process_local" },
    createdAt: { type: "string", minLength: 1 },
    expiresAt: { type: "string", minLength: 1 },
    revisions: strictObject({
      catalog: { type: "string", minLength: 1 },
      router: { type: "string", minLength: 1 },
      policy: { type: "string", minLength: 1 }
    }, ["catalog", "router", "policy"]),
    candidates: { type: "array", items: routeCandidateJsonSchema },
    rejected: { type: "array", items: routeRejectionJsonSchema }
  }, [
    "contractVersion", "routePlanId", "gatewayPersistenceMode", "planStorage", "createdAt",
    "expiresAt", "revisions", "candidates", "rejected"
  ]),
  discovery_refresh: strictObject({
    revision: { type: "string", minLength: 1 },
    observedAt: { type: "string", minLength: 1 }
  }, ["revision", "observedAt"])
};

function controlOutputJsonSchema(name: ControlToolName): Record<string, unknown> {
  const base = {
    contractVersion: { type: "string", const: "1.0" },
    requestId: { type: "string", minLength: 1 },
    operation: { type: "string", const: name },
    warnings: { type: "array", items: warningJsonSchema }
  };
  return {
    type: "object",
    oneOf: [
      strictObject({
        ...base,
        ok: { type: "boolean", const: true },
        value: valueSchemas[name]
      }, ["contractVersion", "requestId", "operation", "ok", "value", "warnings"]),
      strictObject({
        ...base,
        ok: { type: "boolean", const: false },
        provider: providerIdJsonSchema,
        code: { type: "string", minLength: 1 },
        phase: { type: "string", minLength: 1 },
        message: { type: "string", minLength: 1 },
        retryable: { type: "boolean" },
        userAction: { type: "string", minLength: 1 },
        details: { type: "object" },
        artifact: {
          anyOf: [
            { type: "null" },
            strictObject({ manifestId: { type: "string", minLength: 1 } }, ["manifestId"])
          ]
        }
      }, [
        "contractVersion", "requestId", "operation", "ok", "code", "phase", "message",
        "retryable", "warnings"
      ])
    ]
  };
}

const definitions: Tool[] = CONTROL_TOOL_NAMES.map(name => ({
  name,
  title: name.split("_").map(word => word[0]!.toUpperCase() + word.slice(1)).join(" "),
  description: name === "route_plan"
    ? "Create a deterministic sanitized route plan without binding or provider execution."
    : name === "discovery_refresh"
      ? "Refresh cached non-model discovery truth atomically."
      : `Read the cached Gateway ${name.replaceAll("_", " ")}.`,
  inputSchema: name === "route_plan" ? routePlanInputJsonSchema : emptyInputJsonSchema,
  outputSchema: controlOutputJsonSchema(name) as Tool["outputSchema"],
  annotations: {
    readOnlyHint: name !== "discovery_refresh",
    destructiveHint: false,
    idempotentHint: name !== "route_plan",
    openWorldHint: name === "discovery_refresh"
  }
}));

function requestId(services: ControlToolServices): string {
  return services.requestId?.() ?? randomUUID();
}

function isControlToolName(name: string): name is ControlToolName {
  return (CONTROL_TOOL_NAMES as readonly string[]).includes(name);
}

function currentSnapshot(services: ControlToolServices): DiscoverySnapshot {
  const snapshot = services.discovery.current();
  if (!snapshot) throw new Error("Discovery snapshot is unavailable. Start the Gateway before calling control tools.");
  return snapshot as DiscoverySnapshot;
}

function providerCatalog(snapshot: DiscoverySnapshot): Record<string, unknown> {
  return {
    revision: snapshot.revision,
    observedAt: snapshot.observedAt,
    source: "discovery",
    providers: PROVIDERS.map(provider => ({ ...snapshot.providers[provider], source: "discovery" }))
  };
}

function catalogEvidence(discovery: ProviderDiscovery): ProviderDiscovery["evidence"] {
  return discovery.evidence.filter(item => item.probeId === "models" || item.probeId === "model/list");
}

function modelCatalog(snapshot: DiscoverySnapshot): Record<string, unknown> {
  return {
    revision: snapshot.revision,
    observedAt: snapshot.observedAt,
    providers: PROVIDERS.map(provider => {
      const discovery = snapshot.providers[provider];
      return {
        provider,
        availability: discovery.catalog,
        source: "discovery",
        observedAt: snapshot.observedAt,
        evidence: catalogEvidence(discovery),
        models: discovery.models
      };
    })
  };
}

function matrixDriverId(provider: ProviderId, driverId: string): MatrixDriverId | undefined {
  if (driverId === "codex.exec") return "codex.exec_review";
  if (driverId in driverEnforcementMatrix) return driverId as MatrixDriverId;
  const fallback: Partial<Record<ProviderId, MatrixDriverId>> = {
    claude: "claude.headless",
    grok: "grok.headless",
    agy: "agy.headless"
  };
  return fallback[provider];
}

function policyDescriptor(descriptor: OperationDescriptor, driverId: string): DriverPolicyDescriptor | undefined {
  const matrixId = matrixDriverId(descriptor.provider, driverId);
  const policy = matrixId ? driverEnforcementMatrix[matrixId]?.descriptor : undefined;
  return policy ? { ...policy, driverId } : undefined;
}

function requestAvailabilityForPlan(
  descriptor: OperationDescriptor,
  discovery: ProviderDiscovery,
  requirements: Pick<RouterPlanInput, "modelPolicy" | "requestedModel">
): Availability {
  if (requirements.modelPolicy !== "provider_default" || requirements.requestedModel !== undefined) {
    return descriptor.availability;
  }
  if (descriptor.disposition !== "exposed" || discovery.policy === "blocked") return "unavailable";
  if (discovery.binary === "missing" || discovery.authentication === "missing") return "unavailable";
  if (discovery.binary === "unknown" || discovery.authentication === "unknown") return "unknown";
  return "available";
}

function routeCandidates(
  snapshot: DiscoverySnapshot,
  capabilities: CapabilityRegistry,
  requirements: Pick<RouterPlanInput, "modelPolicy" | "requestedModel">
): RouterCandidateInput[] {
  const registered = new Set(capabilities.registeredOperations());
  return capabilities.list()
    .filter(descriptor => descriptor.operationId.endsWith(".request"))
    .flatMap(descriptor => descriptor.driverIds.flatMap(driverId => {
      const driverPolicy = policyDescriptor(descriptor, driverId);
      if (!driverPolicy) return [];
      const discovery = snapshot.providers[descriptor.provider];
      return [{
        provider: descriptor.provider,
        operationId: descriptor.operationId,
        driverId,
        availability: requestAvailabilityForPlan(descriptor, discovery, requirements),
        maturity: descriptor.maturity,
        driverMaturity: descriptor.driverMaturity ?? "stable",
        disposition: descriptor.disposition,
        registered: registered.has(descriptor.operationId),
        authentication: discovery.authentication,
        requestedModelEligibility: discovery.requestedModel,
        inputModalities: descriptor.provider === "codex" ? ["text", "image"] : ["text"],
        operationRequirements: {
          sideEffect: descriptor.sideEffect,
          workspaceScope: descriptor.sideEffect === "read_only" ? "none" : "workspace",
          networkDomains: ["modelEgress", "agentToolEgress"],
          tools: ["request"]
        },
        policyDescriptor: driverPolicy,
        nativeFallbackControl: "unknown",
        actualModelVerification: false,
        uniqueCapabilityFit: 1,
        taskAffinity: 1,
        quality: 0.5,
        speed: 0.5
      } satisfies RouterCandidateInput];
    }));
}

function routeInput(
  parsed: z.infer<typeof RoutePlanInputSchema>,
  services: ControlToolServices,
  snapshot: DiscoverySnapshot
): RouterPlanInput {
  const status = services.status();
  return {
    ...parsed,
    catalogRevision: snapshot.revision,
    policyRevision: status.revisions.policy,
    candidates: routeCandidates(snapshot, services.capabilities, parsed)
  };
}

function invalidInputResult(name: string, id: string, error: z.ZodError): CallToolResult {
  return controlError({
    operation: name,
    requestId: id,
    code: "unsupported_field",
    phase: "validation",
    message: "Control tool input does not match the strict schema.",
    details: { issues: error.issues.map(issue => ({ path: issue.path.join("."), code: issue.code })) }
  });
}

function refreshFailureReason(error: unknown): "refresh_deadline_exceeded" | "catalog_publication_failed" | "discovery_probe_failed" {
  const details = error && typeof error === "object" && !Array.isArray(error)
    ? (error as { details?: unknown }).details
    : undefined;
  const reason = details && typeof details === "object" && !Array.isArray(details)
    ? (details as { reason?: unknown }).reason
    : undefined;
  if (reason === "refresh_deadline_exceeded" || reason === "catalog_publication_failed" ||
      reason === "discovery_probe_failed") return reason;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (message.includes("deadline") || message.includes("timeout") || message.includes("timed out")) {
    return "refresh_deadline_exceeded";
  }
  if (
    message.includes("publish") ||
    message.includes("publication") ||
    message.includes("cache write") ||
    message.includes("cache replace") ||
    message.includes("cache did not retain")
  ) {
    return "catalog_publication_failed";
  }
  return "discovery_probe_failed";
}

export function controlToolDefinitions(): Tool[] {
  return definitions.map(definition => structuredClone(definition));
}

export async function callControlTool(
  name: string,
  args: unknown,
  services: ControlToolServices
): Promise<CallToolResult> {
  const id = requestId(services);
  if (!isControlToolName(name)) {
    return controlError({
      operation: name,
      requestId: id,
      code: "unsupported_field",
      phase: "validation",
      message: `Unknown control tool: ${name}`
    });
  }

  let routeArguments: z.infer<typeof RoutePlanInputSchema> | undefined;
  if (name === "route_plan") {
    const parsed = RoutePlanInputSchema.safeParse(args);
    if (!parsed.success) return invalidInputResult(name, id, parsed.error);
    routeArguments = parsed.data;
  } else {
    const parsed = EmptyInputSchema.safeParse(args);
    if (!parsed.success) return invalidInputResult(name, id, parsed.error);
  }

  try {
    if (name === "gateway_status") return controlSuccess(name, id, services.status());
    if (name === "discovery_refresh" && services.freshness) {
      const refreshed = await services.freshness.refresh();
      return controlSuccess(name, id, {
        revision: refreshed.snapshot.revision,
        observedAt: refreshed.snapshot.observedAt
      });
    }
    const generation = name === "route_plan" && routeArguments && services.freshness
      ? await services.freshness.acquire(routeArguments.allowedProviders)
      : undefined;
    const snapshot = generation?.snapshot ?? currentSnapshot(services);
    if (name === "provider_catalog") return controlSuccess(name, id, providerCatalog(snapshot));
    if (name === "model_catalog") return controlSuccess(name, id, modelCatalog(snapshot));
    if (name === "capability_catalog") {
      const registered = new Set(services.capabilities.registeredOperations());
      return controlSuccess(name, id, {
        revision: services.status().revisions.capability,
        discoveryRevision: snapshot.revision,
        observedAt: snapshot.observedAt,
        source: "capability_registry",
        capabilities: services.capabilities.list().map(capability => ({
          ...capability,
          source: "capability_registry",
          observedAt: snapshot.observedAt,
          registered: registered.has(capability.operationId),
          callable: registered.has(capability.operationId) && capability.availability === "available"
        }))
      });
    }
    if (name === "route_plan") {
      if (!routeArguments) throw new Error("validated route arguments are unavailable");
      const input = routeInput(routeArguments, services, snapshot);
      return controlSuccess(name, id, services.planRoute
        ? services.planRoute(input, generation)
        : services.router.plan(input));
    }
    const refreshed = await services.discovery.refresh();
    return controlSuccess(name, id, { revision: refreshed.revision, observedAt: refreshed.observedAt });
  } catch (error) {
    const refreshing = name === "discovery_refresh";
    return controlError({
      operation: name,
      requestId: id,
      code: refreshing ? "catalog_unavailable" : "capability_unavailable",
      phase: refreshing ? "discovery" : name === "route_plan" ? "routing" : "control",
      message: refreshing
        ? "The verified execution catalog could not be refreshed. The last published generation remains active."
        : error instanceof Error ? error.message : String(error),
      retryable: refreshing,
      ...(refreshing ? { details: { reason: refreshFailureReason(error) } } : {})
    });
  }
}

export function isControlTool(name: string): boolean {
  return isControlToolName(name);
}
