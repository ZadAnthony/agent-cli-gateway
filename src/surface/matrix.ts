import { fingerprint } from "../discovery/fingerprint.js";
import type { ProviderId } from "../types.js";
import { acceptedHelpInventories, type NativeHelpInventory } from "./helpInventory.js";
import { acceptedProtocolInventories, type NativeProtocolInventory } from "./protocolInventory.js";
import {
  NATIVE_SURFACE_CONTRACT_VERSION,
  NATIVE_SURFACE_SNAPSHOT_REVISION,
  type NativeHelpItem,
  type NativeProtocolItem,
  type NativeSurfaceItem,
  type NativeSurfaceMatrix,
  type NativeSurfaceProviderFile,
  type NativeSurfaceProviderSnapshot,
  type SurfaceClassification,
  type SurfaceEvidenceReference,
  type SurfaceItemKind
} from "./types.js";

export interface BuildNativeSurfaceMatrixOptions {
  helpInventories?: readonly NativeHelpInventory[];
  protocolInventories?: readonly NativeProtocolInventory[];
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, canonicalValue(child)]));
}

function itemId(input: {
  provider: ProviderId;
  surface: string;
  kind: SurfaceItemKind;
  path: readonly string[];
  direction: string;
  name: string;
}): string {
  return [input.provider, input.surface, input.kind, input.path.join("/"), input.direction, input.name]
    .map(value => encodeURIComponent(value))
    .join(":");
}

function placeholder(provider: ProviderId): SurfaceClassification {
  return {
    gatewayMapping: null,
    exclusion: null,
    maturity: "gated",
    disposition: "unavailable",
    driverIds: [`${provider}.unclassified`],
    sideEffect: "read_only",
    safety: "unenforced",
    machineCallable: false,
    rationale: "Unclassified drift must be resolved before this snapshot can be accepted.",
    verification: []
  };
}

function evidence(
  kind: SurfaceEvidenceReference["kind"],
  source: { ref: string; sha256: string; observedAt: string }
): SurfaceEvidenceReference[] {
  return [{ kind, ...source }];
}

function helpItem(inventory: NativeHelpInventory, item: NativeHelpItem): NativeSurfaceItem {
  const classification = item.classification ?? placeholder(inventory.provider);
  const path = [...item.commandPath];
  return {
    id: itemId({
      provider: inventory.provider,
      surface: inventory.surface,
      kind: item.kind,
      path,
      direction: "none",
      name: item.name
    }),
    provider: inventory.provider,
    fingerprint: inventory.fingerprint,
    surface: inventory.surface,
    kind: item.kind,
    path,
    name: item.name,
    direction: "none",
    gatewayMapping: classification.gatewayMapping,
    exclusion: classification.exclusion,
    maturity: classification.maturity,
    disposition: classification.disposition,
    driverIds: [...classification.driverIds].sort(),
    sideEffect: classification.sideEffect,
    safety: classification.safety,
    machineCallable: classification.machineCallable,
    rationale: classification.rationale,
    evidence: evidence("captured_help", inventory.source),
    verification: [...classification.verification].sort()
  };
}

function protocolItem(inventory: NativeProtocolInventory, item: NativeProtocolItem): NativeSurfaceItem {
  const classification = item.classification ?? placeholder(inventory.provider);
  const path = [inventory.surface, item.method];
  return {
    id: itemId({
      provider: inventory.provider,
      surface: inventory.surface,
      kind: item.kind,
      path,
      direction: item.direction,
      name: item.name
    }),
    provider: inventory.provider,
    fingerprint: inventory.fingerprint,
    surface: inventory.surface,
    kind: item.kind,
    path,
    name: item.name,
    direction: item.direction,
    gatewayMapping: classification.gatewayMapping,
    exclusion: classification.exclusion,
    maturity: classification.maturity,
    disposition: classification.disposition,
    driverIds: [...classification.driverIds].sort(),
    sideEffect: classification.sideEffect,
    safety: classification.safety,
    machineCallable: classification.machineCallable,
    rationale: classification.rationale,
    evidence: evidence("accepted_protocol", inventory.source),
    verification: [...classification.verification].sort()
  };
}

function compareItems(left: NativeSurfaceItem, right: NativeSurfaceItem): number {
  return left.id.localeCompare(right.id);
}

function providerSnapshots(items: readonly NativeSurfaceItem[]): NativeSurfaceProviderSnapshot[] {
  const providers = [...new Set(items.map(item => item.provider))].sort() as ProviderId[];
  return providers.map(provider => {
    const providerItems = items.filter(item => item.provider === provider);
    const fingerprintValue = providerItems[0]?.fingerprint;
    if (!fingerprintValue || providerItems.some(item =>
      JSON.stringify(item.fingerprint) !== JSON.stringify(fingerprintValue)
    )) {
      throw new Error(`native_surface_fingerprint_mismatch:${provider}`);
    }
    return {
      provider,
      fingerprint: fingerprintValue,
      itemCount: providerItems.length,
      classifiedCount: providerItems.filter(item => item.gatewayMapping !== null || item.exclusion !== null).length
    };
  });
}

function withSnapshotHash(value: Omit<NativeSurfaceMatrix, "snapshotHash">): NativeSurfaceMatrix {
  return { ...value, snapshotHash: fingerprint(value) };
}

export function buildNativeSurfaceMatrix(options: BuildNativeSurfaceMatrixOptions = {}): NativeSurfaceMatrix {
  const help = options.helpInventories ?? acceptedHelpInventories();
  const protocols = options.protocolInventories ?? acceptedProtocolInventories();
  const items = [
    ...help.flatMap(inventory => inventory.items.map(item => helpItem(inventory, item))),
    ...protocols.flatMap(inventory => inventory.items.map(item => protocolItem(inventory, item)))
  ].sort(compareItems);
  const unclassified = items
    .filter(item => item.gatewayMapping === null && item.exclusion === null)
    .map(item => item.id);
  const classified = items.length - unclassified.length;
  return withSnapshotHash({
    contractVersion: NATIVE_SURFACE_CONTRACT_VERSION,
    revision: NATIVE_SURFACE_SNAPSHOT_REVISION,
    generatedFrom: "accepted_exact_evidence",
    providers: providerSnapshots(items),
    items,
    unclassified,
    coverage: {
      classified,
      total: items.length,
      percent: items.length === 0 ? 0 : Number(((classified / items.length) * 100).toFixed(6))
    }
  });
}

export function canonicalSurfaceSnapshot(matrix: NativeSurfaceMatrix): string {
  return `${JSON.stringify(canonicalValue(matrix), null, 2)}\n`;
}

export function computeSurfaceSnapshotHash(matrix: NativeSurfaceMatrix): string {
  const { snapshotHash: _snapshotHash, ...content } = matrix;
  return fingerprint(content);
}

export function providerSurfaceSnapshot(
  matrix: NativeSurfaceMatrix,
  provider: ProviderId
): NativeSurfaceProviderFile {
  const summary = matrix.providers.find(item => item.provider === provider);
  if (!summary) throw new Error(`native_surface_provider_missing:${provider}`);
  const items = matrix.items.filter(item => item.provider === provider);
  const content = {
    contractVersion: NATIVE_SURFACE_CONTRACT_VERSION,
    revision: NATIVE_SURFACE_SNAPSHOT_REVISION,
    generatedFrom: "accepted_exact_evidence" as const,
    provider,
    fingerprint: summary.fingerprint,
    coverage: {
      classified: summary.classifiedCount,
      total: summary.itemCount,
      percent: summary.itemCount === 0 ? 0 : Number(((summary.classifiedCount / summary.itemCount) * 100).toFixed(6))
    },
    items
  };
  return { ...content, snapshotHash: fingerprint(content) };
}
