import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { CapabilityRegistry, unknownDiscoverySnapshot } from "../capabilities/registry.js";
import { defaultGatewayConfig, type NormalizedGatewayConfig } from "../config/schema.js";
import { fingerprint } from "../discovery/fingerprint.js";
import { isExecutableOperation } from "../execution/service.js";
import { agentTools } from "../tools/agentTools.js";
import { controlToolDefinitions } from "../tools/controlTools.js";
import {
  buildUnifiedToolDefinitions,
  stableAgentToolNames,
  stableJobToolNames
} from "../tools/registerTools.js";
import {
  requestToolDefinitionForOperation,
  requestToolDefinitions
} from "../tools/requestTools.js";

export const TOOL_CONTRACT_MANIFEST_REF =
  "docs/acceptance/native-surface/tool-contract-manifest.json";

export interface ToolContractEntry {
  name: string;
  contractClass: "stable" | "compatibility";
  maturity: "stable" | "legacy";
  canonicalResult: boolean;
  operationId?: string;
  operationMaturity?: "stable" | "experimental" | "gated";
  inputSchemaHash: string;
  outputSchemaHash: string | null;
}

export interface AbsentToolContractEntry {
  name: string;
  operationId: string;
  maturity: "stable" | "experimental" | "gated";
  disposition: "exposed" | "catalog_only" | "out_of_scope" | "unavailable";
}

export interface NonExposedOperationContractEntry {
  operationId: string;
  maturity: "stable" | "experimental" | "gated";
  disposition: "catalog_only" | "out_of_scope" | "unavailable";
}

export interface ToolContractManifest {
  contractVersion: 1;
  fixture: "default_config_missing_providers";
  tools: ToolContractEntry[];
  stableTools: string[];
  compatibilityTools: string[];
  absentTools: AbsentToolContractEntry[];
  nonExposedOperations: NonExposedOperationContractEntry[];
  contractHash: string;
}

const stableControlNames = new Set(controlToolDefinitions().map(tool => tool.name));

function requestDefinition(name: string) {
  return requestToolDefinitions.find(definition => definition.name === name);
}

function isStableTool(name: string): boolean {
  return stableControlNames.has(name) || stableAgentToolNames.has(name) ||
    stableJobToolNames.has(name) || name === "provider_native_invoke";
}

export function toolSchemaHash(schema: Tool["inputSchema"] | Tool["outputSchema"] | undefined): string | null {
  return schema === undefined ? null : fingerprint(schema);
}

export function buildDefaultToolContractManifest(): ToolContractManifest {
  const config = defaultGatewayConfig();
  const registry = CapabilityRegistry.catalog(unknownDiscoverySnapshot(config), config);
  const definitions = buildUnifiedToolDefinitions(registry, config, {
    includeControl: true,
    operationAvailable: () => false
  }).sort((left, right) => left.name.localeCompare(right.name));
  if (new Set(definitions.map(tool => tool.name)).size !== definitions.length) {
    throw new Error("Default unified tool contract contains duplicate names.");
  }

  const tools = definitions.map(tool => {
    const request = requestDefinition(tool.name);
    const operation = request ? registry.get(request.operationId) : undefined;
    const stable = isStableTool(tool.name);
    return {
      name: tool.name,
      contractClass: stable ? "stable" as const : "compatibility" as const,
      maturity: stable ? "stable" as const : "legacy" as const,
      canonicalResult: stable || Boolean(request) || tool.name === "job_start",
      ...(request ? { operationId: request.operationId } : {}),
      ...(operation ? { operationMaturity: operation.maturity } : {}),
      inputSchemaHash: toolSchemaHash(tool.inputSchema)!,
      outputSchemaHash: toolSchemaHash(tool.outputSchema)
    } satisfies ToolContractEntry;
  });
  const listed = new Set(tools.map(tool => tool.name));
  const absentTools = requestToolDefinitions
    .filter(definition => !listed.has(definition.name))
    .map(definition => {
      const descriptor = registry.get(definition.operationId);
      if (!descriptor) throw new Error(`Missing capability descriptor for ${definition.operationId}`);
      return {
        name: definition.name,
        operationId: definition.operationId,
        maturity: descriptor.maturity,
        disposition: descriptor.disposition
      } satisfies AbsentToolContractEntry;
    })
    .sort((left, right) => left.name.localeCompare(right.name));
  const nonExposedOperations = registry.list()
    .filter(descriptor => descriptor.disposition !== "exposed")
    .map(descriptor => ({
      operationId: descriptor.operationId,
      maturity: descriptor.maturity,
      disposition: descriptor.disposition as NonExposedOperationContractEntry["disposition"]
    }))
    .sort((left, right) => left.operationId.localeCompare(right.operationId));
  const body = {
    contractVersion: 1 as const,
    fixture: "default_config_missing_providers" as const,
    tools,
    stableTools: tools.filter(tool => tool.contractClass === "stable").map(tool => tool.name),
    compatibilityTools: tools.filter(tool => tool.contractClass === "compatibility").map(tool => tool.name),
    absentTools,
    nonExposedOperations
  };
  return { ...body, contractHash: fingerprint(body) };
}

export function verifyToolContractManifest(manifest: ToolContractManifest): string[] {
  const expected = buildDefaultToolContractManifest();
  const { contractHash: _hash, ...body } = manifest;
  const issues: string[] = [];
  if (manifest.contractHash !== fingerprint(body)) issues.push("tool_contract_hash_mismatch");
  if (JSON.stringify(manifest) !== JSON.stringify(expected)) issues.push("tool_contract_manifest_drift");
  return issues;
}

export const ACTIVE_PROVIDER_TOOL_MANIFEST_REF =
  "docs/acceptance/native-surface/active-provider-tool-manifest.json";

export interface ActiveProviderListedTool {
  name: string;
  inputSchemaHash: string;
  outputSchemaHash: string | null;
}

export interface ActiveProviderFacadeContract extends ActiveProviderListedTool {
  operationId: string;
  provider: string;
  driverIds: string[];
  sideEffect: "read_only" | "workspace_write" | "external_write";
  maturity: "stable";
  disposition: "exposed";
  route: "manual_exact_operation";
  gatewayPersistenceMode: "durable";
  canonicalResult: true;
}

export interface ActiveProviderToolManifest {
  contractVersion: 1;
  fixture: "exact_built_in_active_providers";
  listedTools: ActiveProviderListedTool[];
  stableProviderFacades: ActiveProviderFacadeContract[];
  contractHash: string;
}

export function buildActiveProviderToolManifest(
  registry: CapabilityRegistry,
  config: NormalizedGatewayConfig,
  operationAvailable: (operationId: string) => boolean
): ActiveProviderToolManifest {
  const tools = buildUnifiedToolDefinitions(registry, config, {
    includeControl: true,
    operationAvailable
  }).sort((left, right) => left.name.localeCompare(right.name));
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  if (byName.size !== tools.length) throw new Error("active_provider_tool_duplicate");
  const listedTools = tools.map(tool => ({
    name: tool.name,
    inputSchemaHash: toolSchemaHash(tool.inputSchema)!,
    outputSchemaHash: toolSchemaHash(tool.outputSchema)
  }));
  const stableProviderFacades = registry.list()
    .filter(descriptor => descriptor.maturity === "stable" && descriptor.disposition === "exposed")
    .filter(descriptor => isExecutableOperation(descriptor.operationId) && operationAvailable(descriptor.operationId))
    .map(descriptor => {
      const definition = requestToolDefinitionForOperation(descriptor.operationId);
      if (!definition) return null;
      const tool = byName.get(definition.name);
      // Default product surface may hide advanced facades (structured/review/native).
      if (!tool) return null;
      return {
        name: definition.name,
        operationId: descriptor.operationId,
        provider: descriptor.provider,
        driverIds: [...descriptor.driverIds].sort(),
        sideEffect: descriptor.sideEffect,
        maturity: "stable" as const,
        disposition: "exposed" as const,
        route: "manual_exact_operation" as const,
        gatewayPersistenceMode: "durable" as const,
        canonicalResult: true as const,
        inputSchemaHash: toolSchemaHash(tool.inputSchema)!,
        outputSchemaHash: toolSchemaHash(tool.outputSchema)
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((left, right) => left.name.localeCompare(right.name));
  const body = {
    contractVersion: 1 as const,
    fixture: "exact_built_in_active_providers" as const,
    listedTools,
    stableProviderFacades
  };
  return { ...body, contractHash: fingerprint(body) };
}

export function verifyActiveProviderToolManifest(
  manifest: ActiveProviderToolManifest,
  registry: CapabilityRegistry,
  config: NormalizedGatewayConfig,
  operationAvailable: (operationId: string) => boolean
): string[] {
  const { contractHash: _hash, ...body } = manifest;
  const issues: string[] = [];
  if (manifest.contractHash !== fingerprint(body)) issues.push("active_provider_tool_hash_mismatch");
  const expected = buildActiveProviderToolManifest(registry, config, operationAvailable);
  if (JSON.stringify(manifest) !== JSON.stringify(expected)) issues.push("active_provider_tool_manifest_drift");
  return issues;
}

export function buildExactActiveProviderFixtureManifest(): ActiveProviderToolManifest {
  const config = defaultGatewayConfig();
  const snapshot = unknownDiscoverySnapshot(config);
  for (const provider of Object.values(snapshot.providers)) {
    provider.binary = "present";
    provider.authentication = provider.provider === "agy" ? "unknown" : "ready";
    provider.catalog = provider.provider === "claude" ? "unavailable" : "ready";
    provider.requestedModel = provider.provider === "agy" ? "unknown" : "eligible";
    provider.requestEligibility = provider.provider === "agy" ? "unknown" : "eligible";
  }
  const registry = CapabilityRegistry.catalog(snapshot, config);
  const active = new Set(registry.list()
    .filter(descriptor => descriptor.maturity === "stable" && descriptor.disposition === "exposed")
    .filter(descriptor => isExecutableOperation(descriptor.operationId))
    .map(descriptor => descriptor.operationId));
  return buildActiveProviderToolManifest(registry, config, operationId => active.has(operationId));
}

export function verifyExactActiveProviderFixtureManifest(
  manifest: ActiveProviderToolManifest
): string[] {
  const { contractHash: _hash, ...body } = manifest;
  const issues: string[] = [];
  if (manifest.contractHash !== fingerprint(body)) issues.push("active_provider_tool_hash_mismatch");
  if (JSON.stringify(manifest) !== JSON.stringify(buildExactActiveProviderFixtureManifest())) {
    issues.push("active_provider_tool_manifest_drift");
  }
  return issues;
}
