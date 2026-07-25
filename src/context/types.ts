import { z } from "zod";

import { normalizeExecutionPolicy } from "../policy/normalize.js";
import type { ContextTransferMode, NormalizedExecutionPolicy } from "../policy/types.js";

export type ContextSensitivity = "public" | "internal" | "sensitive" | "restricted";
export type ContextMode = ContextTransferMode;

export interface TextContextItemInput {
  content: string;
  optional?: boolean;
  reference?: string;
}

export interface FileRange {
  startLine: number;
  endLine: number;
}

export interface FileContextItemInput {
  path: string;
  range?: FileRange;
  optional?: boolean;
}

export interface ContextInput {
  task: string;
  constraints?: string[];
  sensitivity?: ContextSensitivity;
  continuationIntent?: boolean;
  mode?: ContextMode;
  budgetBytes?: number;
  acknowledgeSensitiveTransfer?: boolean;
  accessProfile?: NormalizedExecutionPolicy;
  roots?: string[];
  summaries?: Array<string | TextContextItemInput>;
  files?: FileContextItemInput[];
  diffs?: Array<string | TextContextItemInput>;
  priorResults?: Array<string | TextContextItemInput>;
  messages?: Array<string | TextContextItemInput>;
  artifacts?: Array<string | TextContextItemInput>;
}

export interface NormalizedTextContextItem {
  content: string;
  optional: boolean;
  reference?: string;
}

export interface NormalizedContextInput {
  task: string;
  constraints: string[];
  sensitivity: ContextSensitivity;
  continuationIntent: boolean;
  mode: ContextMode;
  budgetBytes: number;
  acknowledgeSensitiveTransfer: boolean;
  accessProfile: NormalizedExecutionPolicy;
  roots: string[];
  summaries: NormalizedTextContextItem[];
  files: FileContextItemInput[];
  diffs: NormalizedTextContextItem[];
  priorResults: NormalizedTextContextItem[];
  messages: NormalizedTextContextItem[];
  artifacts: NormalizedTextContextItem[];
}

export type ContextPayload = string;

export interface ContextManifestFile {
  path: string;
  range?: FileRange;
  digest: string;
  byteCount: number;
}

export interface ContextManifestTextItem {
  index: number;
  digest: string;
  byteCount: number;
  reference?: string;
}

export interface ContextPersistenceDecision {
  gatewayPersistence: "ephemeral" | "durable";
  providerLocalPersistencePolicy: "native" | "suppress_if_supported" | "require_suppressed";
  providerServiceRetentionPolicy: "accept_provider_terms" | "require_no_retention";
}

export interface ContextOmission {
  kind: "summary" | "file" | "diff" | "prior_result" | "message" | "artifact";
  index: number;
  reason: "budget" | "mode_downshift";
}

export interface ContextManifest {
  selectedMode: Exclude<ContextMode, "auto">;
  canonicalRoots: string[];
  files: ContextManifestFile[];
  summaries: ContextManifestTextItem[];
  diffs: ContextManifestTextItem[];
  priorResults: ContextManifestTextItem[];
  messages: ContextManifestTextItem[];
  artifacts: ContextManifestTextItem[];
  inputMaterialization: "snapshot" | "reference";
  persistence: ContextPersistenceDecision;
  byteCount: number;
  omitted: ContextOmission[];
  downshifts: Exclude<ContextMode, "auto">[];
  sensitivity: ContextSensitivity;
  accessProfile: NormalizedExecutionPolicy;
}

const ContextModeSchema = z.enum(["task_only", "scoped", "handoff", "auto"]);
const SensitivitySchema = z.enum(["public", "internal", "sensitive", "restricted"]);
const FileRangeSchema = z.object({
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive()
}).strict().refine(range => range.endLine >= range.startLine, "Context file range is invalid.");
const TextContextItemSchema = z.union([
  z.string(),
  z.object({ content: z.string(), optional: z.boolean().optional(), reference: z.string().min(1).optional() }).strict()
]);
const FileContextItemSchema = z.object({
  path: z.string().min(1),
  range: FileRangeSchema.optional(),
  optional: z.boolean().optional()
}).strict();
const NetworkPolicySchema = z.object({
  gatewayDiscoveryEgress: z.enum(["deny", "allow", "require", "local_only"]),
  providerControlEgress: z.enum(["deny", "allow", "require"]),
  modelEgress: z.enum(["deny", "allow", "require"]),
  agentToolEgress: z.enum(["deny", "allow", "require"])
}).strict();
const NormalizedAccessProfileSchema = z.object({
  sensitivity: SensitivitySchema,
  continuationIntent: z.boolean(),
  context: z.object({ mode: ContextModeSchema, budgetBytes: z.number().int().positive() }).strict(),
  workspaceScope: z.enum(["none", "explicit_paths", "workspace", "workspace_plus"]),
  ambientConfig: z.enum(["isolated", "minimal", "native"]),
  memory: z.enum(["disabled", "session_only", "native"]),
  toolAllowlist: z.array(z.string().min(1)),
  toolDenylist: z.array(z.string().min(1)),
  requiredSandboxStrength: z.enum(["none", "provider_policy", "os_enforced"]),
  writableRoots: z.array(z.string().min(1)),
  sideEffect: z.enum(["read_only", "workspace_write", "external_write"]),
  sideEffectPolicy: z.enum(["read_only", "allow_workspace", "allow_external"]),
  gatewayPersistenceMode: z.enum(["auto", "ephemeral", "durable"]),
  gatewayPersistence: z.enum(["ephemeral", "durable"]),
  inputMaterialization: z.enum(["snapshot", "reference"]),
  providerLocalPersistencePolicy: z.enum(["native", "suppress_if_supported", "require_suppressed"]),
  providerServiceRetentionPolicy: z.enum(["accept_provider_terms", "require_no_retention"]),
  acknowledgeSensitiveStorage: z.boolean(),
  acknowledgeProviderServiceRetention: z.boolean(),
  riskAcknowledgement: z.literal("host_privileged_native_memory").optional(),
  requiresDurablePersistence: z.boolean(),
  network: NetworkPolicySchema
}).strict();
const ContextInputSchema = z.object({
  task: z.string().min(1),
  constraints: z.array(z.string()).optional(),
  sensitivity: SensitivitySchema.optional(),
  continuationIntent: z.boolean().optional(),
  mode: ContextModeSchema.optional(),
  budgetBytes: z.number().int().positive().optional(),
  acknowledgeSensitiveTransfer: z.boolean().optional(),
  accessProfile: NormalizedAccessProfileSchema.optional(),
  roots: z.array(z.string().min(1)).optional(),
  summaries: z.array(TextContextItemSchema).optional(),
  files: z.array(FileContextItemSchema).optional(),
  diffs: z.array(TextContextItemSchema).optional(),
  priorResults: z.array(TextContextItemSchema).optional(),
  messages: z.array(TextContextItemSchema).optional(),
  artifacts: z.array(TextContextItemSchema).optional()
}).strict();

function normalizeTextItems(items: Array<string | TextContextItemInput> | undefined): NormalizedTextContextItem[] {
  return (items ?? []).map(item => typeof item === "string"
    ? { content: item, optional: false }
    : { content: item.content, optional: item.optional === true, ...(item.reference ? { reference: item.reference } : {}) });
}

export function normalizeContextInput(input: ContextInput): NormalizedContextInput {
  const parsed = ContextInputSchema.parse(input);
  const sensitivity = parsed.sensitivity ?? "internal";
  const mode = parsed.mode ?? "auto";
  const budgetBytes = parsed.budgetBytes ?? 262_144;
  const continuationIntent = parsed.continuationIntent ?? false;
  if (parsed.accessProfile && (
    parsed.accessProfile.sensitivity !== sensitivity ||
    parsed.accessProfile.continuationIntent !== continuationIntent ||
    parsed.accessProfile.context.mode !== mode ||
    parsed.accessProfile.context.budgetBytes !== budgetBytes
  )) {
    throw new Error("Context top-level policy must match the normalized access profile.");
  }
  const accessProfile = (parsed.accessProfile ?? normalizeExecutionPolicy({
    sensitivity,
    continuationIntent,
    context: { mode, budgetBytes }
  })) as NormalizedExecutionPolicy;
  const normalized: NormalizedContextInput = {
    task: parsed.task,
    constraints: [...(parsed.constraints ?? [])],
    sensitivity,
    continuationIntent,
    mode,
    budgetBytes,
    acknowledgeSensitiveTransfer: parsed.acknowledgeSensitiveTransfer ?? false,
    accessProfile,
    roots: [...(parsed.roots ?? [])],
    summaries: normalizeTextItems(parsed.summaries),
    files: [...(parsed.files ?? [])],
    diffs: normalizeTextItems(parsed.diffs),
    priorResults: normalizeTextItems(parsed.priorResults),
    messages: normalizeTextItems(parsed.messages),
    artifacts: normalizeTextItems(parsed.artifacts)
  };
  const hasSelectedContext = normalized.summaries.length > 0 || normalized.files.length > 0 || normalized.diffs.length > 0 ||
    normalized.priorResults.length > 0 || normalized.messages.length > 0 || normalized.artifacts.length > 0;
  if ((sensitivity === "sensitive" || sensitivity === "restricted") && mode !== "auto" && mode !== "task_only" && hasSelectedContext && !normalized.acknowledgeSensitiveTransfer) {
    throw new Error("acknowledgeSensitiveTransfer is required for sensitive scoped or handoff transfer.");
  }
  return normalized;
}
