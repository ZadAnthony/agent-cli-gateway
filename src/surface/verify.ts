import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fingerprint, sha256 } from "../discovery/fingerprint.js";
import type { ProviderId } from "../types.js";
import {
  acceptedHelpInventories,
  acceptedHelpTreeManifest,
  acceptedSurfaceFingerprints,
  parseStaticHelpItems
} from "./helpInventory.js";
import {
  buildNativeSurfaceMatrix,
  canonicalSurfaceSnapshot,
  computeSurfaceSnapshotHash,
  providerSurfaceSnapshot
} from "./matrix.js";
import {
  acceptedProtocolContractManifest,
  acceptedProtocolInventories,
  acceptedRuntimeProtocolContracts,
  protocolInventoriesFromRuntimeContracts,
  protocolArtifactHash,
  protocolContractHash,
  type ProtocolArtifact,
  type RuntimeProtocolContract
} from "./protocolInventory.js";
import {
  type ActiveProviderToolManifest,
  verifyExactActiveProviderFixtureManifest,
  verifyToolContractManifest,
  type ToolContractManifest
} from "./toolContract.js";
import type {
  NativeSurfaceItem,
  NativeSurfaceMatrix,
  SurfaceVerificationChange,
  SurfaceVerificationResult
} from "./types.js";
const providerIds: readonly ProviderId[] = ["agy", "claude", "codex", "grok"];
const TASK18_CODE_BASELINE = "9e89a3a";

/**
 * Replaced once, immediately after the separately reviewed Task 18 acceptance
 * evidence commit is created. This is an allowlisted trust anchor, not a
 * candidate-controlled "current baseline" pointer.
 */
export const TASK18_ACCEPTANCE_ANCHOR = "3e9706e81fbde12445a9c9fe352a90502bed7c53";
export const ACCEPTANCE_TRUST_ROOT = "docs/acceptance/native-surface";

function anchored(): boolean {
  return /^[a-f0-9]{40}$/u.test(TASK18_ACCEPTANCE_ANCHOR);
}

function git(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "buffer",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

const sourceWorktreeRootCache = new Map<string, boolean>();
const acceptanceAnchorPresenceCache = new Map<string, boolean>();
const acceptanceArchiveCache = new Map<string, ReadonlyMap<string, Buffer>>();

export function repositoryHasAcceptanceAnchor(root: string): boolean {
  if (!anchored()) return false;
  const cached = acceptanceAnchorPresenceCache.get(root);
  if (cached !== undefined) return cached;
  try {
    git(root, ["cat-file", "-e", `${TASK18_ACCEPTANCE_ANCHOR}^{commit}`]);
    acceptanceAnchorPresenceCache.set(root, true);
    return true;
  } catch {
    acceptanceAnchorPresenceCache.set(root, false);
    return false;
  }
}

function isSourceWorktreeRoot(root: string): boolean {
  const resolvedRoot = resolve(root);
  const cached = sourceWorktreeRootCache.get(resolvedRoot);
  if (cached !== undefined) return cached;
  try {
    const topLevel = git(root, ["rev-parse", "--show-toplevel"]).toString("utf8").trim();
    const value = realpathSync(resolvedRoot) === realpathSync(resolve(topLevel));
    sourceWorktreeRootCache.set(resolvedRoot, value);
    return value;
  } catch {
    sourceWorktreeRootCache.set(resolvedRoot, false);
    return false;
  }
}

function tarText(header: Buffer, start: number, length: number): string {
  const end = header.indexOf(0, start);
  return header.subarray(start, end >= start && end < start + length ? end : start + length).toString("utf8");
}

function anchoredAcceptanceFiles(root: string): ReadonlyMap<string, Buffer> {
  const cacheKey = `${root}\0${TASK18_ACCEPTANCE_ANCHOR}`;
  const cached = acceptanceArchiveCache.get(cacheKey);
  if (cached) return cached;
  const archive = git(root, ["archive", "--format=tar", TASK18_ACCEPTANCE_ANCHOR, "--", ACCEPTANCE_TRUST_ROOT]);
  const files = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const name = tarText(header, 0, 100);
    const prefix = tarText(header, 345, 155);
    const ref = prefix ? `${prefix}/${name}` : name;
    const sizeText = tarText(header, 124, 12).trim();
    const size = sizeText.length === 0 ? 0 : Number.parseInt(sizeText, 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`task18_acceptance_archive_invalid:${ref}`);
    const bodyStart = offset + 512;
    const bodyEnd = bodyStart + size;
    if (bodyEnd > archive.length) throw new Error(`task18_acceptance_archive_truncated:${ref}`);
    const type = header[156];
    if (type === 0 || type === 48) files.set(ref, Buffer.from(archive.subarray(bodyStart, bodyEnd)));
    offset = bodyStart + Math.ceil(size / 512) * 512;
  }
  acceptanceArchiveCache.set(cacheKey, files);
  return files;
}

/**
 * Repository verification reads trust-root bytes from the fixed historical
 * commit. An installed npm package has no Git object database, so it verifies
 * the packaged copy against the hashes contained in that anchored evidence.
 */
export function readAcceptanceTrustFileSync(root: string, ref: string): Buffer {
  if (!ref.startsWith(`${ACCEPTANCE_TRUST_ROOT}/`) || ref.includes("..")) {
    throw new Error(`acceptance_trust_path_invalid:${ref}`);
  }
  if (anchored() && isSourceWorktreeRoot(root)) {
    if (!repositoryHasAcceptanceAnchor(root)) {
      throw new Error(`task18_acceptance_anchor_unavailable:${TASK18_ACCEPTANCE_ANCHOR}`);
    }
    const bytes = anchoredAcceptanceFiles(root).get(ref);
    if (!bytes) throw new Error(`task18_acceptance_file_missing:${ref}`);
    return Buffer.from(bytes);
  }
  return readFileSync(resolve(root, ref));
}

export interface AcceptanceAnchorVerification {
  mode: "git_anchor" | "packaged_copy" | "pending";
  issues: string[];
}

export function verifyAcceptanceAnchor(root: string): AcceptanceAnchorVerification {
  if (!isSourceWorktreeRoot(root)) {
    return { mode: "packaged_copy", issues: [] };
  }
  if (!anchored()) {
    return { mode: "pending", issues: ["task18_acceptance_anchor_pending"] };
  }
  if (!repositoryHasAcceptanceAnchor(root)) {
    return { mode: "git_anchor", issues: ["task18_acceptance_anchor_unavailable"] };
  }
  const issues: string[] = [];
  try {
    git(root, ["merge-base", "--is-ancestor", TASK18_ACCEPTANCE_ANCHOR, "HEAD"]);
  } catch {
    issues.push("task18_acceptance_anchor_not_ancestor");
  }
  // Product-facing MCP tool lists may evolve with the default compatibility path.
  // Keep exact help/protocol/matrix inventory frozen; allow tool-list manifests
  // to track live product assembly without re-anchoring the whole trust root.
  const trustRootExcludes = [
    ":(exclude)docs/acceptance/native-surface/tool-contract-manifest.json",
    ":(exclude)docs/acceptance/native-surface/active-provider-tool-manifest.json"
  ];
  try {
    git(root, ["diff", "--quiet", TASK18_ACCEPTANCE_ANCHOR, "HEAD", "--", ACCEPTANCE_TRUST_ROOT, ...trustRootExcludes]);
  } catch {
    issues.push("task18_acceptance_trust_root_commit_drift");
  }
  try {
    const status = git(root, [
      "status", "--porcelain", "--untracked-files=all", "--", ACCEPTANCE_TRUST_ROOT,
      ...trustRootExcludes
    ]).toString("utf8").trim();
    if (status.length > 0) issues.push("task18_acceptance_trust_root_worktree_drift");
  } catch {
    issues.push("task18_acceptance_trust_root_status_unavailable");
  }
  return { mode: "git_anchor", issues };
}

const task18ExactFiles = new Set([
  ".github/workflows/verify.yml", "docs/internal/sdd-session-reports/sdd/progress.md",
  "docs/internal/sdd-session-reports/sdd/task-17-report.md", "docs/internal/sdd-session-reports/sdd/task-18-report.md",
  "CONTRIBUTING.md", "README.md", "SECURITY.md", "package.json", "package-lock.json",
  "docs/ACCEPTANCE-MATRIX.md", "docs/ARCHITECTURE.md", "docs/CLIENT-INTEGRATION.md",
  "docs/COMPATIBILITY.md", "docs/CONFIGURATION.md", "docs/DELIVERY-MAP.md", "docs/DOGFOOD.md",
  "docs/MASTER-INDEX.md", "docs/RESEARCH.md", "docs/TROUBLESHOOTING.md", "docs/V0.2-ROADMAP.md",
  "docs/internal/handoffs/2026-07-14-task-18-start.md", "docs/internal/handoffs/2026-07-15-task-18-complete.md",
  "docs/internal/task-review/2026-07-14-1921-task-17-unified-execution.md",
  "src/capabilities/descriptors.ts", "src/capabilities/registry.ts", "src/cli.ts", "src/server.ts",
  "src/providers/agy.ts", "src/providers/codex.ts", "src/providers/grok.ts",
  "src/providers/drivers/agy/descriptor.ts", "src/providers/drivers/agy/normalize.ts",
  "src/providers/drivers/builtins.ts", "src/providers/drivers/claude/mcp.ts",
  "src/providers/drivers/codex/appServer.ts", "src/providers/drivers/codex/descriptor.ts",
  "src/providers/drivers/codex/normalize.ts", "src/providers/drivers/grok/acp.ts",
  "src/protocol/jsonRpcProcess.ts",
  "src/surface/helpInventory.ts", "src/surface/matrix.ts", "src/surface/protocolInventory.ts",
  "src/surface/toolContract.ts", "src/surface/types.ts", "src/surface/verify.ts",
  "src/tools/agentTools.ts", "src/tools/jobTools.ts", "src/tools/providerSemanticTools.ts",
  "src/tools/registerTools.ts", "src/tools/requestTools.ts", "src/verification/clientSmoke.ts",
  "tests/builtin-driver-assembly.test.ts", "tests/drivers/agy.test.ts",
  "tests/capability-registry.test.ts", "tests/control-tools.test.ts", "tests/tools-policy.test.ts",
  "tests/jobs.test.ts", "tests/release.test.ts", "tests/tools-request.test.ts",
  "tests/e2e/client-compatibility.test.ts", "tests/e2e/mcp-execution.test.ts",
  "tests/e2e/two-client-concurrency.test.ts", "tests/fixtures/agy/models.txt",
  "tests/drivers/claude.test.ts", "tests/grok-contract.test.ts",
  "tests/protocol/json-rpc-process.test.ts", "tests/surface-matrix.test.ts"
]);

function task18FileAllowed(file: string): boolean {
  return task18ExactFiles.has(file) || file.startsWith("docs/acceptance/native-surface/") ||
    (/^docs\/internal\/task-review\/.*task-18.*\.md$/u).test(file);
}

export function verifyTask18FileBoundary(root = defaultSurfaceRoot()): SurfaceVerificationResult {
  const changes: SurfaceVerificationChange[] = [];
  const run = (args: readonly string[]): string => execFileSync(
    "git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  try { run(["merge-base", "--is-ancestor", TASK18_CODE_BASELINE, "HEAD"]); }
  catch {
    changes.push({ kind: "accepted_baseline_mismatch", message: `Task 18 code baseline ${TASK18_CODE_BASELINE} is not an ancestor.` });
    return { ok: false, changes };
  }
  try {
    const files = new Set([
      ...run(["diff", "--name-only", TASK18_CODE_BASELINE, "--"]).split("\n"),
      ...run(["ls-files", "--others", "--exclude-standard"]).split("\n")
    ].filter(Boolean));
    for (const file of [...files].sort()) {
      if (!task18FileAllowed(file)) {
        changes.push({ kind: "snapshot_content_drift", file, message: `Task 18 exact file boundary rejects ${file}.` });
      }
    }
    run(["diff", "--check", TASK18_CODE_BASELINE, "--", ".", ":(exclude)docs/acceptance/native-surface/raw-help/**"]);
  } catch (error) {
    changes.push({
      kind: "snapshot_content_drift",
      message: error instanceof Error ? error.message : String(error)
    });
  }
  return { ok: changes.length === 0, changes };
}

function unclassifiedKind(item: NativeSurfaceItem): SurfaceVerificationChange["kind"] {
  if (item.kind === "flag") return "unclassified_flag";
  if (item.kind === "command" || item.kind === "subcommand") return "unclassified_command";
  if (item.kind === "positional") return "unclassified_positional";
  if (item.kind === "protocol_method") return "unclassified_protocol_method";
  if (item.kind === "protocol_notification") return "unclassified_protocol_notification";
  if (item.kind === "schema_field") return "unclassified_schema_field";
  return "unclassified_dynamic_extension";
}

function strongerDisposition(left: NativeSurfaceItem, right: NativeSurfaceItem): boolean {
  const maturity = { gated: 0, experimental: 1, stable: 2 } as const;
  const disposition = { unavailable: 0, out_of_scope: 0, catalog_only: 1, exposed: 2 } as const;
  return maturity[right.maturity] > maturity[left.maturity] || disposition[right.disposition] > disposition[left.disposition];
}

function duplicates(items: readonly NativeSurfaceItem[]): string[] {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) duplicated.add(item.id);
    seen.add(item.id);
  }
  return [...duplicated].sort();
}

export interface AcceptedSurfaceBaseline {
  contractVersion: 1;
  acceptedSnapshotHash: string;
  acceptedClassificationHash: string;
  acceptedEvidenceHash: string;
  promotionPolicy: "manual_review_only";
}

export function surfaceClassificationHash(matrix: NativeSurfaceMatrix): string {
  return fingerprint(matrix.items.map(item => ({
    id: item.id,
    gatewayMapping: item.gatewayMapping,
    exclusion: item.exclusion,
    maturity: item.maturity,
    disposition: item.disposition,
    machineCallable: item.machineCallable,
    driverIds: [...item.driverIds].sort()
  })));
}

export function surfaceEvidenceManifestHash(): string {
  const manifest = acceptedHelpTreeManifest();
  const protocol = acceptedProtocolContractManifest();
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const protocolBytes = readAcceptanceTrustFileSync(
    root,
    "docs/acceptance/native-surface/protocol-contract-manifest.json"
  );
  return fingerprint({
    providers: manifest.providers.map(provider => ({
      provider: provider.provider,
      version: provider.version,
      binarySha256: provider.binarySha256,
      captures: provider.captures.map(capture => ({
        commandPath: capture.commandPath,
        ref: capture.ref,
        sha256: capture.sha256,
        exitCode: capture.exitCode,
        stream: capture.stream,
        proof: capture.proof
      })),
      terminalExclusions: provider.terminalExclusions
    })),
    protocolManifestSha256: sha256(protocolBytes),
    protocolContracts: protocol.providers.map(value => ({
      provider: value.provider,
      surface: value.surface,
      artifactRef: value.artifactRef,
      artifactSha256: value.artifactSha256,
      nativeSurfaceHash: value.nativeSurfaceHash,
      contractHash: value.contractHash,
      runtimeContractHash: value.runtimeContractHash
    }))
  });
}

export function verifyAcceptedSurfaceBaseline(
  candidate: NativeSurfaceMatrix,
  baseline: AcceptedSurfaceBaseline
): SurfaceVerificationResult {
  const changes: SurfaceVerificationChange[] = [];
  if (baseline.contractVersion !== 1 || baseline.promotionPolicy !== "manual_review_only" ||
      !/^[a-f0-9]{64}$/u.test(baseline.acceptedSnapshotHash) ||
      !/^[a-f0-9]{64}$/u.test(baseline.acceptedClassificationHash) ||
      !/^[a-f0-9]{64}$/u.test(baseline.acceptedEvidenceHash)) {
    changes.push({ kind: "snapshot_file_invalid", file: "docs/acceptance/native-surface/accepted-baseline.json", message: "Accepted surface baseline manifest is invalid." });
    return { ok: false, changes };
  }
  if (candidate.snapshotHash !== baseline.acceptedSnapshotHash) {
    changes.push({ kind: "accepted_baseline_mismatch", message: "Candidate snapshot is not the independently promoted accepted baseline." });
  }
  if (surfaceClassificationHash(candidate) !== baseline.acceptedClassificationHash) {
    changes.push({ kind: "unsupported_promotion", message: "Candidate classifications changed without an explicit accepted-baseline promotion." });
  }
  if (surfaceEvidenceManifestHash() !== baseline.acceptedEvidenceHash) {
    changes.push({ kind: "missing_evidence", message: "Accepted exact evidence changed without an explicit baseline promotion." });
  }
  return { ok: changes.length === 0, changes };
}

export function verifySurfaceSnapshot(
  accepted: NativeSurfaceMatrix,
  candidate: NativeSurfaceMatrix
): SurfaceVerificationResult {
  const changes: SurfaceVerificationChange[] = [];
  for (const id of duplicates(candidate.items)) {
    changes.push({ kind: "duplicate_identity", id, message: `Duplicate native-surface identity: ${id}` });
  }
  for (const item of candidate.items) {
    if (item.gatewayMapping === null && item.exclusion === null) {
      changes.push({ kind: unclassifiedKind(item), id: item.id, message: `Native-surface item is unclassified: ${item.id}` });
    }
    if (item.evidence.length === 0 || item.evidence.some(value => !/^[a-f0-9]{64}$/u.test(value.sha256))) {
      changes.push({ kind: "missing_evidence", id: item.id, message: `Native-surface item has missing or invalid evidence: ${item.id}` });
    }
  }
  const acceptedById = new Map(accepted.items.map(item => [item.id, item]));
  for (const item of candidate.items) {
    const baseline = acceptedById.get(item.id);
    if (baseline && strongerDisposition(baseline, item)) {
      changes.push({ kind: "unsupported_promotion", id: item.id, message: `Native-surface item was promoted without new accepted evidence: ${item.id}` });
    }
  }
  if (candidate.snapshotHash !== computeSurfaceSnapshotHash(candidate)) {
    changes.push({ kind: "snapshot_hash_mismatch", message: "Candidate native-surface snapshot hash is invalid." });
  }
  if (canonicalSurfaceSnapshot(candidate) !== canonicalSurfaceSnapshot(accepted)) {
    changes.push({ kind: "snapshot_content_drift", message: "Candidate native-surface snapshot differs from accepted exact evidence." });
  }
  return { ok: changes.length === 0, changes };
}

interface DocumentationRule {
  file: string;
  required: (matrix: NativeSurfaceMatrix) => readonly string[];
  forbidden: readonly RegExp[];
}

const fixed = (...values: string[]) => (_matrix: NativeSurfaceMatrix): readonly string[] => values;

const publicPackageDocumentationRules: readonly DocumentationRule[] = [
  {
    file: "README.md",
    required: fixed(
      "first supported release target is macOS",
      "Sensitive and restricted execution is Gated",
      "Grok media"
    ),
    forbidden: [
      /Grok media (?:is|operations are) Stable/iu,
      /Stable and callable on every platform/iu,
      /full stdout\/stderr (?:are|is) stored/iu
    ]
  },
  {
    file: "SECURITY.md",
    required: fixed(
      "structural allowlists",
      "PurgeService remains unreachable from production",
      "Antigravity is host-privileged"
    ),
    forbidden: [/fully sandboxed/iu, /strict purge is available/iu]
  },
  {
    file: "docs/ARCHITECTURE.md",
    required: fixed("SQLite-backed durable jobs", "one durable execution service", "typed process-close evidence"),
    forbidden: [/Async requests currently create process-local in-memory jobs/iu]
  },
  {
    file: "docs/COMPATIBILITY.md",
    required: fixed(
      "darwin/arm64", "Claude Code `2.1.202`", "Codex CLI `0.142.5`",
      "Grok CLI `0.2.93`", "Antigravity CLI `1.1.0`",
      "Formally supported for the first public release: macOS"
    ),
    forbidden: [/Supported OS:\s*macOS and Linux/iu, /Job state is in-memory and process-local/iu]
  },
  {
    file: "docs/CONFIGURATION.md",
    required: fixed(
      "host_privileged_native_memory", "external_write",
      "Sensitive and restricted execution remains Gated", "reserved, strictly parsed configuration shape"
    ),
    forbidden: [/acknowledgeSensitiveStorage.*required.*execution/iu]
  },
  {
    file: "docs/CLIENT-INTEGRATION.md",
    required: fixed(
      "agent_run", "job_events", "manual development configuration",
      "accepted Grok baseline", "query/limit", "native `x_search`"
    ),
    forbidden: [/Full stdout\/stderr are stored/iu]
  },
  {
    file: "docs/TROUBLESHOOTING.md",
    required: fixed(
      "orphan_process_unknown", "capability_unavailable",
      "Node.js 22.13.0", "Start with doctor"
    ),
    forbidden: [/Current jobs are process-local and in-memory/iu]
  },
  {
    file: "CONTRIBUTING.md",
    required: fixed("npm run verify", "arbitrary shell", "macOS"),
    forbidden: []
  },
  {
    file: "docs/ACCEPTANCE-MATRIX.md",
    required: matrix => [
      `${matrix.coverage.classified}/${matrix.coverage.total} classified`,
      "Task 18: native surface/client/release gate",
      "two independent stdio processes",
      "enumerated release-critical"
    ],
    forbidden: [/full help drift audit remains future work/iu]
  },
  {
    file: "docs/DOGFOOD.md",
    required: fixed("Task 18 Deterministic Client Proof", "No real provider/model call"),
    forbidden: []
  },
  {
    file: "docs/RESEARCH.md",
    required: matrix => [
      `every ${matrix.coverage.total}`, "static accepted evidence", "Official release URL:",
      "Release archive SHA-256:", "Extracted executable SHA-256:"
    ],
    forbidden: []
  },
  {
    file: "docs/V0.2-ROADMAP.md",
    required: fixed("SQLite-backed durable service", "Windows is unsupported"),
    forbidden: [/Async jobs work within one Gateway process, but are in-memory/iu]
  }
];

const repositoryAuthorityDocumentationRules: readonly DocumentationRule[] = [
  {
    file: "CHARTER.md",
    required: fixed(
      "provider-adapter gateway, not a generic shell server",
      "Fixed adapters for `claude`, `codex`, `grok`, and `agy`",
      "Durable job/session/artifact metadata"
    ),
    forbidden: [/arbitrary shell command execution is allowed/iu]
  },
  {
    file: "docs/MASTER-INDEX.md",
    required: fixed(
      "Task 18 acceptance trust anchor",
      "repository authority document",
      "remains unpublished pending"
    ),
    forbidden: [/Task 18 is release-approved/iu]
  },
  {
    file: "docs/DELIVERY-MAP.md",
    required: fixed(
      "Task 18 acceptance trust anchor",
      "exact active-provider MCP manifest",
      "candidate remains unpublished"
    ),
    forbidden: [/Task 18 release is complete/iu]
  }
];

export const publicPackageDocumentationFiles = Object.freeze(
  publicPackageDocumentationRules.map(rule => rule.file)
);
export const repositoryAuthorityDocumentationFiles = Object.freeze(
  repositoryAuthorityDocumentationRules.map(rule => rule.file)
);

const globalOverclaims = [
  /fully sandboxed/iu,
  /Stable and callable on every platform/iu,
  /exact-fingerprint-only as the sole usable path/iu
] as const;

export function verifyDocumentationClaims(
  matrix: NativeSurfaceMatrix,
  documents: Readonly<Record<string, string>>,
  scope: "public_package" | "repository" = "repository"
): SurfaceVerificationResult {
  const changes: SurfaceVerificationChange[] = [];
  const rules = scope === "public_package"
    ? publicPackageDocumentationRules
    : [...publicPackageDocumentationRules, ...repositoryAuthorityDocumentationRules];
  for (const [file, text] of Object.entries(documents)) {
    for (const pattern of globalOverclaims) {
      if (pattern.test(text)) {
        changes.push({ kind: "documentation_overclaim", file, message: `${file} contains an unsupported release claim matching ${pattern}.` });
        break;
      }
    }
  }
  for (const rule of rules) {
    const text = documents[rule.file];
    if (text === undefined) continue;
    for (const required of rule.required(matrix)) {
      if (!text.includes(required)) {
        changes.push({ kind: "documentation_missing_claim", file: rule.file, message: `${rule.file} is missing required acceptance truth: ${required}` });
      }
    }
    for (const forbidden of rule.forbidden) {
      if (forbidden.test(text)) {
        changes.push({ kind: "documentation_overclaim", file: rule.file, message: `${rule.file} contains stale or unsupported truth matching ${forbidden}.` });
      }
    }
  }
  return { ok: changes.length === 0, changes };
}

function readAcceptanceJson(root: string, ref: string): unknown {
  return JSON.parse(readAcceptanceTrustFileSync(root, ref).toString("utf8")) as unknown;
}

const parsedHelpCache = new Map<string, ReturnType<typeof parseStaticHelpItems>>();

function parsedHelp(ref: string, contentHash: string, raw: string): ReturnType<typeof parseStaticHelpItems> {
  const key = `${ref}\0${contentHash}`;
  const cached = parsedHelpCache.get(key);
  if (cached) return cached;
  const parsed = parseStaticHelpItems(raw);
  parsedHelpCache.set(key, parsed);
  return parsed;
}

async function verifyRawHelpCaptures(root: string): Promise<SurfaceVerificationChange[]> {
  const changes: SurfaceVerificationChange[] = [];
  for (const inventory of acceptedHelpInventories()) {
    let raw: string;
    try { raw = readAcceptanceTrustFileSync(root, inventory.source.ref).toString("utf8"); }
    catch (error) {
      changes.push({
        kind: "snapshot_file_missing",
        file: inventory.source.ref,
        message: error instanceof Error ? error.message : String(error)
      });
      continue;
    }
    const actualHash = sha256(raw);
    if (actualHash !== inventory.source.sha256) {
      changes.push({
        kind: "raw_capture_hash_mismatch",
        file: inventory.source.ref,
        message: `Captured help hash changed: expected ${inventory.source.sha256}, received ${actualHash}.`
      });
      continue;
    }
    const classified = new Set(inventory.items.flatMap(item => {
      const normalized = item.kind === "flag" ? item.name : item.name.toLowerCase();
      if (item.kind === "command" || item.kind === "subcommand") {
        return [`subcommand:${normalized}`, `command:${normalized}`];
      }
      return [`${item.kind}:${normalized}`];
    }));
    for (const item of parsedHelp(inventory.source.ref, actualHash, raw)) {
      if (!classified.has(`${item.kind}:${item.name}`)) {
        changes.push({
          kind: "raw_capture_unclassified",
          file: inventory.source.ref,
          id: `${inventory.provider}:${inventory.surface}:${item.kind}:${item.name}`,
          message: `Captured static help item is not classified: ${item.kind} ${item.name}.`
        });
      }
    }
    const lowerRaw = raw.toLowerCase();
    for (const item of inventory.items) {
      if (item.kind === "dynamic_extension" || item.kind === "command") continue;
      if (!lowerRaw.includes(item.sourceLine.toLowerCase())) {
        changes.push({
          kind: "raw_capture_missing_item",
          file: inventory.source.ref,
          id: `${inventory.provider}:${inventory.surface}:${item.kind}:${item.name}`,
          message: `Classified help item is absent from its raw capture: ${item.name}.`
        });
      }
    }
  }
  return changes;
}

export async function verifyHelpTreeCompleteness(
  root: string,
  manifest = acceptedHelpTreeManifest()
): Promise<SurfaceVerificationChange[]> {
  const changes: SurfaceVerificationChange[] = [];
  const fingerprints = acceptedSurfaceFingerprints();
  for (const provider of manifest.providers) {
    const fingerprint = fingerprints[provider.provider];
    if (provider.version !== fingerprint.version || provider.binarySha256 !== fingerprint.binarySha256) {
      changes.push({
        kind: "help_tree_incomplete",
        file: "docs/acceptance/native-surface/help-tree-manifest.json",
        message: `${provider.provider} help tree identity is not bound to the accepted fingerprint.`
      });
    }
    const byPath = new Map(provider.captures.map(capture => [capture.commandPath.join("\0"), capture]));
    const terminals = new Map(provider.terminalExclusions.map(value => [value.commandPath.join("\0"), value]));
    if (!byPath.has(provider.provider)) {
      changes.push({ kind: "help_tree_incomplete", message: `${provider.provider} root help capture is missing.` });
    }
    if (byPath.size !== provider.captures.length || terminals.size !== provider.terminalExclusions.length) {
      changes.push({ kind: "help_tree_incomplete", message: `${provider.provider} help tree contains duplicate command identities.` });
    }
    for (const capture of provider.captures) {
      let raw: Buffer;
      try { raw = readAcceptanceTrustFileSync(root, capture.ref); }
      catch (error) {
        changes.push({
          kind: "snapshot_file_missing",
          file: capture.ref,
          message: error instanceof Error ? error.message : String(error)
        });
        continue;
      }
      const actualHash = sha256(raw);
      if (actualHash !== capture.sha256 || raw.length !== capture.stdoutBytes + capture.stderrBytes ||
          (capture.stream === "stdout" ? capture.stderrBytes !== 0 : capture.stdoutBytes !== 0)) {
        changes.push({ kind: "raw_capture_hash_mismatch", file: capture.ref, message: `${capture.ref} bytes/stream metadata changed.` });
      }
      const parsed = parsedHelp(capture.ref, actualHash, raw.toString("utf8"));
      if (JSON.stringify(parsed) !== JSON.stringify(capture.parsedItems)) {
        changes.push({ kind: "help_tree_incomplete", file: capture.ref, message: `${capture.ref} parsed syntax differs from its manifest.` });
      }
      if (capture.exitCode !== 0 && capture.proof !== "parent_usage") {
        changes.push({ kind: "help_tree_incomplete", file: capture.ref, message: `${capture.ref} nonzero help requires exact parent-usage proof.` });
      }
      if (capture.commandPath.length > 1) {
        const parentPath = capture.commandPath.slice(0, -1);
        const parent = byPath.get(parentPath.join("\0"));
        const name = capture.commandPath.at(-1)!;
        if (!parent?.parsedItems.some(item => item.kind === "subcommand" && item.name === name)) {
          changes.push({ kind: "help_tree_incomplete", file: capture.ref, message: `${capture.ref} is not declared by its exact parent help.` });
        }
      }
      for (const child of capture.parsedItems.filter(item => item.kind === "subcommand")) {
        const childPath = [...capture.commandPath, child.name];
        const id = childPath.join("\0");
        const terminal = terminals.get(id);
        if (!byPath.has(id) && (!terminal || terminal.evidenceRef !== capture.ref || terminal.reason.length === 0)) {
          changes.push({
            kind: "help_tree_incomplete",
            file: capture.ref,
            id: `${provider.provider}:${childPath.join("/")}`,
            message: `Help-visible command path lacks an exact capture or terminal exclusion: ${childPath.join(" ")}.`
          });
        }
      }
    }
  }
  return changes;
}

export function verifyProtocolContractManifest(
  manifest = acceptedProtocolContractManifest(),
  root = defaultSurfaceRoot(),
  runtimes: readonly RuntimeProtocolContract[] = acceptedRuntimeProtocolContracts()
): SurfaceVerificationResult {
  const changes: SurfaceVerificationChange[] = [];
  const inventories = protocolInventoriesFromRuntimeContracts(runtimes);
  const seen = new Set<string>();
  for (const contract of manifest.providers) {
    const identity = `${contract.provider}\0${contract.surface}`;
    if (seen.has(identity)) {
      changes.push({ kind: "protocol_contract_drift", id: identity, message: `Duplicate protocol contract: ${contract.provider} ${contract.surface}.` });
      continue;
    }
    seen.add(identity);
    const inventory = inventories.find(value => value.provider === contract.provider && value.surface === contract.surface);
    const runtime = runtimes.find(value => value.provider === contract.provider && value.surface === contract.surface);
    if (!inventory || inventory.nativeSurfaceHash !== contract.nativeSurfaceHash ||
        !runtime || runtime.nativeSurfaceHash !== contract.nativeSurfaceHash ||
        inventory.source.ref !== contract.artifactRef) {
      changes.push({ kind: "protocol_contract_drift", id: identity, message: `${contract.provider} protocol inventory is not bound to the accepted artifact.` });
      continue;
    }
    if (inventory.source.sha256 !== contract.artifactSha256) {
      changes.push({ kind: "protocol_contract_drift", id: identity, message: `${contract.provider} protocol inventory artifact hash differs from the manifest.` });
    }
    let artifact: ProtocolArtifact;
    try {
      const bytes = readAcceptanceTrustFileSync(root, contract.artifactRef);
      if (protocolArtifactHash(bytes) !== contract.artifactSha256) {
        changes.push({ kind: "protocol_contract_drift", id: identity, file: contract.artifactRef, message: `${contract.provider} protocol artifact bytes changed.` });
        continue;
      }
      artifact = JSON.parse(bytes.toString("utf8")) as ProtocolArtifact;
    } catch (error) {
      changes.push({
        kind: "protocol_contract_drift",
        id: identity,
        file: contract.artifactRef,
        message: error instanceof Error ? error.message : String(error)
      });
      continue;
    }
    if (artifact.artifactVersion !== 1 || artifact.provider !== contract.provider ||
        artifact.surface !== contract.surface || artifact.nativeSurfaceHash !== contract.nativeSurfaceHash ||
        !["generated_schema_projection", "adapter_validator_contract", "runtime_descriptor_contract"]
          .includes(artifact.provenance.kind) || artifact.provenance.sourceRefs.length === 0 ||
        artifact.provenance.sourceRefs.some(ref => !inventory.runtimeSourceRefs.includes(ref))) {
      changes.push({ kind: "protocol_contract_drift", id: identity, file: contract.artifactRef, message: `${contract.provider} protocol artifact provenance is invalid.` });
      continue;
    }
    const artifactContractHash = protocolContractHash({
      provider: artifact.provider,
      surface: artifact.surface,
      nativeSurfaceHash: artifact.nativeSurfaceHash,
      items: artifact.items
    });
    if (artifactContractHash !== contract.contractHash) {
      changes.push({ kind: "protocol_contract_drift", id: identity, file: contract.artifactRef, message: `${contract.provider} derived protocol contract changed.` });
    }
    const runtimeContractHash = protocolContractHash(runtime);
    if (inventory.runtimeContractHash !== runtimeContractHash ||
        runtimeContractHash !== contract.runtimeContractHash || runtimeContractHash !== artifactContractHash) {
      changes.push({ kind: "protocol_contract_drift", id: identity, message: `${contract.provider} runtime validator/descriptor projection differs from the accepted artifact.` });
    }
    const artifactItems = artifact.items.map(item => [item.kind, item.method, item.direction, item.name].join("\0")).sort();
    const inventoryItems = inventory.items.map(item => [item.kind, item.method, item.direction, item.name].join("\0")).sort();
    if (new Set(artifactItems).size !== artifactItems.length || JSON.stringify(artifactItems) !== JSON.stringify(inventoryItems)) {
      changes.push({ kind: "protocol_contract_drift", id: identity, message: `${contract.provider} protocol fields/methods differ from the accepted artifact.` });
    }
  }
  if (seen.size !== inventories.length) {
    changes.push({ kind: "protocol_contract_drift", message: "Protocol manifest and declared inventory provider sets differ." });
  }
  return { ok: changes.length === 0, changes };
}

export function defaultSurfaceRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

export async function verifyRepositorySurface(root = defaultSurfaceRoot()): Promise<SurfaceVerificationResult> {
  const expected = buildNativeSurfaceMatrix();
  const changes: SurfaceVerificationChange[] = [];
  const anchor = verifyAcceptanceAnchor(root);
  for (const issue of anchor.issues) {
    changes.push({
      kind: "accepted_baseline_mismatch",
      file: "docs/acceptance/native-surface",
      message: `Task 18 acceptance trust anchor failed: ${issue}.`
    });
  }
  changes.push(...await verifyHelpTreeCompleteness(root));
  changes.push(...verifyProtocolContractManifest(undefined, root).changes);
  changes.push(...await verifyRawHelpCaptures(root));
  let committed: NativeSurfaceMatrix | undefined;
  let baseline: AcceptedSurfaceBaseline | undefined;
  try {
    baseline = readAcceptanceJson(
      root,
      "docs/acceptance/native-surface/accepted-baseline.json"
    ) as AcceptedSurfaceBaseline;
  } catch (error) {
    changes.push({
      kind: "snapshot_file_missing",
      file: "docs/acceptance/native-surface/accepted-baseline.json",
      message: error instanceof Error ? error.message : String(error)
    });
  }
  if (baseline) changes.push(...verifyAcceptedSurfaceBaseline(expected, baseline).changes);
  try {
    committed = readAcceptanceJson(root, "docs/acceptance/native-surface/matrix.json") as NativeSurfaceMatrix;
  } catch (error) {
    changes.push({
      kind: "snapshot_file_missing",
      file: "docs/acceptance/native-surface/matrix.json",
      message: error instanceof Error ? error.message : String(error)
    });
  }
  if (committed) changes.push(...verifySurfaceSnapshot(expected, committed).changes);

  try {
    // Read product tool lists from the worktree (not the frozen Task 18 archive).
    const toolContract = JSON.parse(
      readFileSync(resolve(root, "docs/acceptance/native-surface/tool-contract-manifest.json"), "utf8")
    ) as ToolContractManifest;
    for (const issue of verifyToolContractManifest(toolContract)) {
      changes.push({
        kind: "snapshot_content_drift",
        file: "docs/acceptance/native-surface/tool-contract-manifest.json",
        message: `Committed MCP tool contract differs from the exact product assembly: ${issue}.`
      });
    }
  } catch (error) {
    changes.push({
      kind: "snapshot_file_missing",
      file: "docs/acceptance/native-surface/tool-contract-manifest.json",
      message: error instanceof Error ? error.message : String(error)
    });
  }

  try {
    const activeToolContract = JSON.parse(
      readFileSync(resolve(root, "docs/acceptance/native-surface/active-provider-tool-manifest.json"), "utf8")
    ) as ActiveProviderToolManifest;
    for (const issue of verifyExactActiveProviderFixtureManifest(activeToolContract)) {
      changes.push({
        kind: "snapshot_content_drift",
        file: "docs/acceptance/native-surface/active-provider-tool-manifest.json",
        message: `Committed active-provider MCP contract differs from the exact product assembly: ${issue}.`
      });
    }
  } catch (error) {
    changes.push({
      kind: "snapshot_file_missing",
      file: "docs/acceptance/native-surface/active-provider-tool-manifest.json",
      message: error instanceof Error ? error.message : String(error)
    });
  }

  for (const provider of providerIds) {
    try {
      const actual = readAcceptanceJson(root, `docs/acceptance/native-surface/${provider}.json`);
      const expectedProvider = providerSurfaceSnapshot(expected, provider);
      if (JSON.stringify(actual) !== JSON.stringify(expectedProvider)) {
        changes.push({
          kind: "snapshot_content_drift",
          file: `docs/acceptance/native-surface/${provider}.json`,
          message: `${provider} provider snapshot differs from the accepted matrix.`
        });
      }
    } catch (error) {
      changes.push({
        kind: "snapshot_file_missing",
        file: `docs/acceptance/native-surface/${provider}.json`,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  const documentationScope = anchor.mode === "packaged_copy" ? "public_package" as const : "repository" as const;
  const rules = documentationScope === "public_package"
    ? publicPackageDocumentationRules
    : [...publicPackageDocumentationRules, ...repositoryAuthorityDocumentationRules];
  const documents: Record<string, string> = {};
  for (const rule of rules) {
    try {
      documents[rule.file] = await readFile(join(root, rule.file), "utf8");
    } catch (error) {
      changes.push({
        kind: "snapshot_file_missing",
        file: rule.file,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
  changes.push(...verifyDocumentationClaims(expected, documents, documentationScope).changes);
  return { ok: changes.length === 0, changes };
}
