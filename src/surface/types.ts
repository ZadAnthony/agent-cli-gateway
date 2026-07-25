import type { ProviderId } from "../types.js";

export const NATIVE_SURFACE_CONTRACT_VERSION = "1.0" as const;
export const NATIVE_SURFACE_SNAPSHOT_REVISION = "native-surface-v1" as const;

export type SurfaceItemKind =
  | "command"
  | "subcommand"
  | "positional"
  | "flag"
  | "protocol_method"
  | "protocol_notification"
  | "schema_field"
  | "dynamic_extension";

export type SurfaceMaturity = "stable" | "experimental" | "gated";
export type SurfaceDisposition = "exposed" | "catalog_only" | "out_of_scope" | "unavailable";
export type SurfaceSideEffect = "read_only" | "workspace_write" | "external_write";
export type SurfaceSafety =
  | "control_plane"
  | "provider_policy"
  | "os_enforced"
  | "host_privileged"
  | "unenforced"
  | "unsafe_bypass";

export type SurfaceExclusion =
  | "interactive_ui_only"
  | "login_install_update"
  | "deprecated_alias"
  | "provider_internal_debug"
  | "dynamic_extension_entry"
  | "platform_unavailable"
  | "unsafe_arbitrary_execution"
  | "duplicate_syntax";

export interface SurfaceClassification {
  gatewayMapping: string | null;
  exclusion: SurfaceExclusion | null;
  maturity: SurfaceMaturity;
  disposition: SurfaceDisposition;
  driverIds: readonly string[];
  sideEffect: SurfaceSideEffect;
  safety: SurfaceSafety;
  machineCallable: boolean;
  rationale: string;
  verification: readonly string[];
}

export interface NativeSurfaceFingerprint {
  provider: ProviderId;
  version: string;
  binarySha256: string;
  platform: "darwin";
  architecture: "arm64";
  observedAt: string;
  helpTreeHash: string;
  nativeSurfaceHashes: readonly string[];
  dynamicExtensionSnapshotHash: string;
}

export interface NativeHelpItem {
  kind: "command" | "subcommand" | "positional" | "flag" | "dynamic_extension";
  commandPath: readonly string[];
  name: string;
  sourceLine: string;
  classification?: SurfaceClassification;
}

export interface NativeProtocolItem {
  kind: "protocol_method" | "protocol_notification" | "schema_field" | "dynamic_extension";
  method: string;
  direction: "input" | "output" | "inbound" | "outbound" | "none";
  name: string;
  sourceLine: string;
  classification?: SurfaceClassification;
}

export interface SurfaceEvidenceReference {
  kind: "captured_help" | "accepted_descriptor" | "accepted_protocol" | "source_contract";
  ref: string;
  sha256: string;
  observedAt: string;
}

export interface NativeSurfaceItem {
  id: string;
  provider: ProviderId;
  fingerprint: NativeSurfaceFingerprint;
  surface: string;
  kind: SurfaceItemKind;
  path: readonly string[];
  name: string;
  direction: NativeProtocolItem["direction"] | "none";
  gatewayMapping: string | null;
  exclusion: SurfaceExclusion | null;
  maturity: SurfaceMaturity;
  disposition: SurfaceDisposition;
  driverIds: readonly string[];
  sideEffect: SurfaceSideEffect;
  safety: SurfaceSafety;
  machineCallable: boolean;
  rationale: string;
  evidence: readonly SurfaceEvidenceReference[];
  verification: readonly string[];
}

export interface NativeSurfaceProviderSnapshot {
  provider: ProviderId;
  fingerprint: NativeSurfaceFingerprint;
  itemCount: number;
  classifiedCount: number;
}

export interface NativeSurfaceMatrix {
  contractVersion: typeof NATIVE_SURFACE_CONTRACT_VERSION;
  revision: typeof NATIVE_SURFACE_SNAPSHOT_REVISION;
  generatedFrom: "accepted_exact_evidence";
  providers: NativeSurfaceProviderSnapshot[];
  items: NativeSurfaceItem[];
  unclassified: string[];
  coverage: { classified: number; total: number; percent: number };
  snapshotHash: string;
}

export interface NativeSurfaceProviderFile {
  contractVersion: typeof NATIVE_SURFACE_CONTRACT_VERSION;
  revision: typeof NATIVE_SURFACE_SNAPSHOT_REVISION;
  generatedFrom: "accepted_exact_evidence";
  provider: ProviderId;
  fingerprint: NativeSurfaceFingerprint;
  coverage: { classified: number; total: number; percent: number };
  items: NativeSurfaceItem[];
  snapshotHash: string;
}

export interface SurfaceVerificationChange {
  kind:
    | "unclassified_flag"
    | "unclassified_command"
    | "unclassified_positional"
    | "unclassified_protocol_method"
    | "unclassified_protocol_notification"
    | "unclassified_schema_field"
    | "unclassified_dynamic_extension"
    | "duplicate_identity"
    | "snapshot_hash_mismatch"
    | "snapshot_content_drift"
    | "missing_evidence"
    | "unsupported_promotion"
    | "documentation_overclaim"
    | "documentation_missing_claim"
    | "snapshot_file_missing"
    | "snapshot_file_invalid"
    | "raw_capture_hash_mismatch"
    | "raw_capture_unclassified"
    | "raw_capture_missing_item"
    | "help_tree_incomplete"
    | "accepted_baseline_mismatch"
    | "protocol_contract_drift";
  id?: string;
  file?: string;
  message: string;
}

export interface SurfaceVerificationResult {
  ok: boolean;
  changes: SurfaceVerificationChange[];
}
