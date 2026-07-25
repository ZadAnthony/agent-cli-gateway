import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fingerprint } from "../discovery/fingerprint.js";
import type { ProviderId } from "../types.js";
import { AGY_NATIVE_SURFACE_HASH, AGY_BASELINE_VERSION } from "../providers/drivers/agy/descriptor.js";
import {
  CLAUDE_BASELINE_VERSION,
  CLAUDE_HEADLESS_NATIVE_SURFACE_HASH,
  CLAUDE_MCP_NATIVE_SURFACE_HASH
} from "../providers/drivers/claude/descriptor.js";
import {
  CODEX_APP_SERVER_NATIVE_SURFACE_HASH,
  CODEX_BASELINE_VERSION,
  CODEX_EXEC_REVIEW_NATIVE_SURFACE_HASH
} from "../providers/drivers/codex/descriptor.js";
import {
  GROK_ACP_NATIVE_SURFACE_HASH,
  GROK_BASELINE_VERSION,
  GROK_HEADLESS_NATIVE_SURFACE_HASH
} from "../providers/drivers/grok/descriptor.js";
import type {
  NativeHelpItem,
  NativeSurfaceFingerprint,
  SurfaceClassification,
  SurfaceDisposition,
  SurfaceExclusion,
  SurfaceMaturity,
  SurfaceSafety,
  SurfaceSideEffect
} from "./types.js";

const OBSERVED_AT = "2026-07-09T00:00:00.000Z";
const CAPTURE_ROOT = "docs/acceptance/native-surface/raw-help";
const SURFACE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface HelpTreeCapture {
  commandPath: string[];
  ref: string;
  sha256: string;
  exitCode: number;
  stream: "stdout" | "stderr";
  stdoutBytes: number;
  stderrBytes: number;
  proof: "self_help" | "parent_usage";
  parsedItems: ParsedStaticHelpItem[];
}

interface HelpTreeProvider {
  provider: ProviderId;
  version: string;
  binarySha256: string;
  captures: HelpTreeCapture[];
  terminalExclusions: Array<{ commandPath: string[]; evidenceRef: string; reason: string }>;
}

interface HelpTreeManifest {
  contractVersion: 1;
  observedAt: string;
  providers: HelpTreeProvider[];
}

const helpTreeManifest = JSON.parse(readFileSync(resolve(
  SURFACE_ROOT,
  "docs/acceptance/native-surface/help-tree-manifest.json"
), "utf8")) as HelpTreeManifest;

function providerHelpTree(provider: ProviderId): HelpTreeProvider {
  const value = helpTreeManifest.providers.find(item => item.provider === provider);
  if (!value) throw new Error(`native_surface_help_tree_missing:${provider}`);
  return value;
}

function captureFor(provider: ProviderId, commandPath: readonly string[]): HelpTreeCapture {
  const identity = commandPath.join("\0");
  const capture = providerHelpTree(provider).captures.find(item => item.commandPath.join("\0") === identity);
  if (!capture) throw new Error(`native_surface_help_capture_missing:${provider}:${commandPath.join(" ")}`);
  return capture;
}

export interface NativeHelpInventory {
  provider: ProviderId;
  surface: string;
  fingerprint: NativeSurfaceFingerprint;
  source: { ref: string; sha256: string; observedAt: string };
  items: readonly NativeHelpItem[];
}

export interface ParsedStaticHelpItem {
  kind: "flag" | "subcommand" | "positional";
  name: string;
}

/**
 * Parse only syntax-definition lines, never prose examples. This parser is
 * intentionally small and fail-closed around the four accepted help formats.
 */
export function parseStaticHelpItems(raw: string): ParsedStaticHelpItem[] {
  const items = new Map<string, ParsedStaticHelpItem>();
  let section: "options" | "commands" | "arguments" | "none" = "none";
  const add = (kind: ParsedStaticHelpItem["kind"], name: string): void => {
    const normalized = kind === "flag" ? name : name.toLowerCase();
    items.set(`${kind}:${normalized}`, { kind, name: normalized });
  };
  for (const line of raw.replace(/\r\n/gu, "\n").split("\n")) {
    const heading = line.trim().toLowerCase();
    if (heading === "options:" || heading === "flags:") { section = "options"; continue; }
    if (heading === "commands:" || heading === "available subcommands:") { section = "commands"; continue; }
    if (heading === "arguments:") { section = "arguments"; continue; }
    if (/^[A-Za-z][A-Za-z ]+:$/u.test(line.trim()) && !/^(options|flags|commands|available subcommands|arguments):$/iu.test(line.trim())) {
      if (section !== "commands") section = "none";
      continue;
    }
    if (section === "options" || (/(?:^|\n)Usage of /u.test(raw) && section === "none")) {
      if (!/^\s{0,8}-/u.test(line)) continue;
      for (const match of line.matchAll(/(^|[\s,])(--[A-Za-z0-9][A-Za-z0-9-]*|-[A-Za-z0-9])(?=$|[\s,=<[])/gu)) {
        add("flag", match[2]);
      }
      continue;
    }
    if (section === "commands") {
      const match = /^ {2}([A-Za-z0-9][A-Za-z0-9|-]*)\b/u.exec(line);
      if (match) {
        for (const name of match[1].split("|")) add("subcommand", name);
        const aliases = /\[aliases?:\s*([^\]]+)\]/iu.exec(line)?.[1];
        if (aliases) for (const name of aliases.split(",").map(value => value.trim()).filter(Boolean)) add("subcommand", name);
      }
      continue;
    }
    if (section === "arguments") {
      const match = /^\s{1,8}[<[]?([A-Za-z][A-Za-z0-9_-]*)[>\]]?\s{2,}/u.exec(line);
      if (match) add("positional", match[1]);
    }
  }
  return [...items.values()].sort((left, right) =>
    `${left.kind}:${left.name}`.localeCompare(`${right.kind}:${right.name}`)
  );
}

interface ClassificationOptions {
  maturity?: SurfaceMaturity;
  disposition?: SurfaceDisposition;
  sideEffect?: SurfaceSideEffect;
  safety?: SurfaceSafety;
  machineCallable?: boolean;
  rationale?: string;
  verification?: readonly string[];
}

function mapping(
  gatewayMapping: string,
  driverIds: readonly string[],
  options: ClassificationOptions = {}
): SurfaceClassification {
  return {
    gatewayMapping,
    exclusion: null,
    maturity: options.maturity ?? "stable",
    disposition: options.disposition ?? "exposed",
    driverIds,
    sideEffect: options.sideEffect ?? "read_only",
    safety: options.safety ?? "provider_policy",
    machineCallable: options.machineCallable ?? true,
    rationale: options.rationale ?? "Mapped to a normalized Gateway operation or field for the accepted fingerprint.",
    verification: options.verification ?? ["tests/surface-matrix.test.ts"]
  };
}

function exclusion(
  category: SurfaceExclusion,
  driverIds: readonly string[],
  rationale: string,
  options: ClassificationOptions = {}
): SurfaceClassification {
  return {
    gatewayMapping: null,
    exclusion: category,
    maturity: options.maturity ?? "stable",
    disposition: options.disposition ?? "out_of_scope",
    driverIds,
    sideEffect: options.sideEffect ?? "read_only",
    safety: options.safety ?? "control_plane",
    machineCallable: options.machineCallable ?? false,
    rationale,
    verification: options.verification ?? ["tests/surface-matrix.test.ts"]
  };
}

function entries(
  commandPath: readonly string[],
  kind: NativeHelpItem["kind"],
  names: readonly string[],
  classification: SurfaceClassification
): NativeHelpItem[] {
  return names.map(name => ({ kind, commandPath, name, sourceLine: name, classification }));
}

function inventory(
  provider: ProviderId,
  surface: string,
  fingerprintValue: NativeSurfaceFingerprint,
  filename: string,
  _sha256: string,
  items: NativeHelpItem[]
): NativeHelpInventory {
  const commandPath = surface.split(" ");
  const capture = captureFor(provider, commandPath);
  return Object.freeze({
    provider,
    surface,
    fingerprint: fingerprintValue,
    source: Object.freeze({ ref: `${CAPTURE_ROOT}/${filename}`, sha256: capture.sha256, observedAt: OBSERVED_AT }),
    items: Object.freeze(items.map(item => Object.freeze(item)))
  });
}

const sourceHashes = {
  claude: {
    root: "e3fba9bfce4c126545eaa70c839fe2fbfe3abf02e1243aa846592d2a97dbb3bb",
    agents: "a6b848b41074c07667ca8d3ac27165286d6ff33fc085cae42dcacb75bc222652",
    mcp: "3128059f3ec6e003edb0764de7632649b60c50558d32dfb0e7f2614018b44d2a",
    mcpServe: "1aacde557816022da98747e59036d49d6a5205aaf3e6c32ce799b740c2f7406b"
  },
  codex: {
    root: "badab9630239f0a83e4cc3ced992a49234baee987e2a01b849d4e7a441a704cb",
    exec: "9f86f0115238ddde2514587e5f95b0ab0aa6b89495e5912878d49ad26038aa19",
    review: "cea76537e3c698800cad0181fcd31c87f321e3f3c3363d5b9572be50661dfeb6",
    mcp: "9e7d1a796b488470f391207bc994f268a100d85e7b2224e04b1514b8787bad09",
    mcpServer: "4f3521b8e79705153d925eb2ffa32e206888839644092b28b64c68c67bce53c2",
    debug: "543c51e93af525eafdeb308da60f15fc92062f1e5ce3aed1b2edfb4debfdddeb",
    doctor: "e871f367386c0782c71bd3d350d3093e38567ca1d2ad85e91add0c29952e6a1d"
  },
  grok: {
    root: "371d1463e8a58eb945faba09bd572d3ac35f0649cf805c5f90b34b65c997238b",
    agent: "80eca1cc827e677c5d4310fe60ccaa941627cc688189405742e69e4f4ec734d3",
    headless: "de0f77c341f746d66a6a5c5424e614c5593400b0508624352b0410ed4a98f0ba",
    serve: "fbcd3a89ad5352f50882279c70aa60ee7c1d3703bc9a990f19dcc23507643d18",
    stdio: "48125b72a191d4cb7a0cfe7a73bf32577a9990517082a6a81e30894f02f8ee70",
    mcp: "e0d30980cec79fdad4097c247f56642d23a9257d69843fe46343471951d3c6ae",
    plugin: "79f7584eb6e55f604e2e57a3f44c45c4e4d4079ef4a94c2a1f159393b7a46bae"
  },
  agy: {
    root: "a085e6086b61dc3acbd58b890e829c1fa26417aa3db9a4789bc926f5c94f9120",
    changelog: "aa31a929bbb0628cd0c040800256a16d1e202c897ed6437be384cd45f8191f6d",
    install: "a1412465b715e8ae38ec3f43663f407e39fc99b0315cc23bd2bab552cfdbd3e7",
    plugin: "08d0335e04e1b2117d3f1414fac629ecb395add02bdcb01a46d025e33e7f00c4"
  }
} as const;

function providerFingerprint(
  provider: ProviderId,
  version: string,
  hashes: Readonly<Record<string, string>>,
  nativeSurfaceHashes: readonly string[]
): NativeSurfaceFingerprint {
  const helpTree = providerHelpTree(provider);
  if (helpTree.version !== version) throw new Error(`native_surface_help_version_mismatch:${provider}`);
  return Object.freeze({
    provider,
    version,
    binarySha256: helpTree.binarySha256,
    platform: "darwin",
    architecture: "arm64",
    observedAt: OBSERVED_AT,
    helpTreeHash: fingerprint({
      version,
      binarySha256: helpTree.binarySha256,
      captures: helpTree.captures.map(capture => ({
        commandPath: capture.commandPath,
        sha256: capture.sha256,
        exitCode: capture.exitCode,
        proof: capture.proof
      }))
    }),
    nativeSurfaceHashes: Object.freeze([...nativeSurfaceHashes].sort()),
    dynamicExtensionSnapshotHash: fingerprint({
      provider,
      observedAt: OBSERVED_AT,
      surfaces: ["agents", "plugins", "skills", "mcp_extensions"]
    })
  });
}

const fingerprints = {
  claude: providerFingerprint("claude", CLAUDE_BASELINE_VERSION, sourceHashes.claude, [
    CLAUDE_HEADLESS_NATIVE_SURFACE_HASH, CLAUDE_MCP_NATIVE_SURFACE_HASH
  ]),
  codex: providerFingerprint("codex", CODEX_BASELINE_VERSION, sourceHashes.codex, [
    CODEX_EXEC_REVIEW_NATIVE_SURFACE_HASH, CODEX_APP_SERVER_NATIVE_SURFACE_HASH
  ]),
  grok: providerFingerprint("grok", GROK_BASELINE_VERSION, sourceHashes.grok, [
    GROK_HEADLESS_NATIVE_SURFACE_HASH, GROK_ACP_NATIVE_SURFACE_HASH
  ]),
  agy: providerFingerprint("agy", AGY_BASELINE_VERSION, sourceHashes.agy, [AGY_NATIVE_SURFACE_HASH])
} as const;

function helpMapping(drivers: readonly string[]): SurfaceClassification {
  return mapping("native_surface.help", drivers, { safety: "control_plane", machineCallable: true });
}

function versionMapping(provider: ProviderId, drivers: readonly string[]): SurfaceClassification {
  return mapping(`provider_catalog.${provider}.binary.version`, drivers, { safety: "control_plane" });
}

function duplicate(drivers: readonly string[], rationale = "Alias duplicates a separately classified canonical syntax."): SurfaceClassification {
  return exclusion("duplicate_syntax", drivers, rationale);
}

function dynamic(drivers: readonly string[], rationale: string): SurfaceClassification {
  return exclusion("dynamic_extension_entry", drivers, rationale, {
    maturity: "experimental",
    disposition: "catalog_only"
  });
}

function unsafe(drivers: readonly string[], rationale: string): SurfaceClassification {
  return exclusion("unsafe_arbitrary_execution", drivers, rationale, {
    maturity: "gated",
    disposition: "catalog_only",
    sideEffect: "external_write",
    safety: "unsafe_bypass"
  });
}

function interactive(drivers: readonly string[], rationale: string, sideEffect: SurfaceSideEffect = "read_only"): SurfaceClassification {
  return exclusion("interactive_ui_only", drivers, rationale, { sideEffect });
}

function lifecycle(drivers: readonly string[], rationale: string): SurfaceClassification {
  return exclusion("login_install_update", drivers, rationale, { sideEffect: "external_write" });
}

function internal(drivers: readonly string[], rationale: string): SurfaceClassification {
  return exclusion("provider_internal_debug", drivers, rationale);
}

function claudeInventories(): NativeHelpInventory[] {
  const h = ["claude.headless"];
  const m = ["claude.mcp"];
  const root: NativeHelpItem[] = [
    ...entries(["claude"], "command", ["claude"], mapping("claude.request", h, { sideEffect: "workspace_write" })),
    ...entries(["claude"], "positional", ["prompt"], mapping("claude.request.input.prompt", h)),
    ...entries(["claude"], "flag", ["--add-dir"], mapping("claude.workspace.extraDirectories", h)),
    ...entries(["claude"], "flag", ["--agent", "--agents", "--bg", "--background", "--brief"], dynamic(h, "Dynamic/background Agent instances use one dated extension snapshot and are not frozen as public tools.")),
    ...entries(["claude"], "flag", ["--allow-dangerously-skip-permissions", "--dangerously-skip-permissions"], unsafe(h, "Permission-bypass switches are never reproduced by the Gateway.")),
    ...entries(["claude"], "flag", ["--allowedTools"], mapping("executionAccessProfile.toolAllowlist", h)),
    ...entries(["claude"], "flag", ["--allowed-tools"], duplicate(h)),
    ...entries(["claude"], "flag", ["--disallowedTools"], mapping("executionAccessProfile.toolDenylist", h)),
    ...entries(["claude"], "flag", ["--disallowed-tools"], duplicate(h)),
    ...entries(["claude"], "flag", ["--append-system-prompt", "--system-prompt", "--file"], mapping("contextManifest.explicitInputs", h)),
    ...entries(["claude"], "flag", ["--ax-screen-reader", "--chrome", "--ide", "-n", "--name", "--no-chrome", "--prompt-suggestions", "--remote-control", "--remote-control-session-name-prefix", "--tmux", "-w", "--worktree"], interactive(h, "Interactive presentation, IDE, browser, remote-control, or worktree UI is outside the stdio Gateway contract.", "workspace_write")),
    ...entries(["claude"], "flag", ["--bare", "--safe-mode", "--setting-sources", "--settings"], mapping("executionAccessProfile.ambientConfig", h, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["claude"], "flag", ["--betas", "--max-budget-usd"], mapping("routeDecision.providerRequestPolicy", h, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["claude"], "flag", ["-c", "--continue"], mapping("claude.continue_session", h)),
    ...entries(["claude"], "flag", ["-d", "--debug", "--debug-file", "--include-hook-events"], internal(h, "Debug and raw hook diagnostics are provider-internal and are not returned or persisted.")),
    ...entries(["claude"], "flag", ["--disable-slash-commands"], mapping("executionAccessProfile.toolDenylist.skills", h, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["claude"], "flag", ["--effort"], mapping("routeDecision.effort", h)),
    ...entries(["claude"], "flag", ["--exclude-dynamic-system-prompt-sections"], mapping("contextManifest.ambientSections", h, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["claude"], "flag", ["--fallback-model"], unsafe(h, "Native model fallback is forbidden after exact route binding.")),
    ...entries(["claude"], "flag", ["--fork-session"], mapping("claude.fork_session", h)),
    ...entries(["claude"], "flag", ["--from-pr"], interactive(h, "Interactive PR session picking is not a normalized Gateway session identity.")),
    ...entries(["claude"], "flag", ["-h", "--help"], helpMapping(h)),
    ...entries(["claude"], "flag", ["--include-partial-messages", "--input-format", "--output-format", "--replay-user-messages"], mapping("claude.stream", h)),
    ...entries(["claude"], "flag", ["--json-schema"], mapping("claude.structured_request.inputSchema", h)),
    ...entries(["claude"], "flag", ["--mcp-config", "--strict-mcp-config"], mapping("executionAccessProfile.mcpSnapshot", h)),
    ...entries(["claude"], "flag", ["--model"], mapping("routeDecision.requestedModel", h)),
    ...entries(["claude"], "flag", ["--no-session-persistence"], mapping("providerLocalPersistencePolicy.suppress_if_supported", h)),
    ...entries(["claude"], "flag", ["--permission-mode"], mapping("executionAccessProfile.providerPermissionPolicy", h)),
    ...entries(["claude"], "flag", ["--plugin-dir", "--plugin-url"], dynamic(h, "Plugins remain a dated dynamic extension surface rather than public Gateway operations.")),
    ...entries(["claude"], "flag", ["-p", "--print"], mapping("claude.request.driverMode", h)),
    ...entries(["claude"], "flag", ["-r", "--resume"], mapping("claude.resume_session", h)),
    ...entries(["claude"], "flag", ["--session-id"], mapping("claude.capture_session", h)),
    ...entries(["claude"], "flag", ["--tools"], mapping("executionAccessProfile.toolAllowlist", h)),
    ...entries(["claude"], "flag", ["--verbose"], mapping("claude.stream.publicEvents", h)),
    ...entries(["claude"], "flag", ["-v", "--version"], versionMapping("claude", h)),
    ...entries(["claude"], "subcommand", ["agents"], mapping("claude.multi_agent", h, { maturity: "experimental", disposition: "catalog_only", sideEffect: "workspace_write" })),
    ...entries(["claude"], "subcommand", ["auth", "install", "setup-token", "update", "upgrade"], lifecycle(h, "Authentication, installation, token setup, and updates stay provider-native.")),
    ...entries(["claude", "install"], "positional", ["target"], lifecycle(h, "The native-build install target belongs to excluded provider installation.")),
    ...entries(["claude"], "subcommand", ["auto-mode", "doctor", "gateway"], internal(h, "Provider diagnostics/classifier/gateway administration is not a model execution operation.")),
    ...entries(["claude"], "subcommand", ["mcp"], mapping("claude.native_mcp_driver", m, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["claude"], "subcommand", ["plugin", "plugins"], dynamic(h, "Plugin instances are represented by a dated extension snapshot.")),
    ...entries(["claude"], "subcommand", ["project"], interactive(h, "Interactive project-state administration is outside the Gateway.")),
    ...entries(["claude"], "subcommand", ["ultrareview"], mapping("claude.ultrareview", h, { maturity: "experimental", disposition: "catalog_only", sideEffect: "workspace_write" })),
    ...entries(["claude", "ultrareview"], "positional", ["target"], mapping("claude.ultrareview.target", h, { maturity: "experimental", disposition: "catalog_only", sideEffect: "workspace_write" }))
  ];
  const agents: NativeHelpItem[] = [
    ...entries(["claude", "agents"], "command", ["agents"], mapping("claude.multi_agent", h, { maturity: "experimental", disposition: "catalog_only", sideEffect: "workspace_write" })),
    ...entries(["claude", "agents"], "flag", ["--add-dir", "--agent", "--effort", "--mcp-config", "--model", "--permission-mode", "--setting-sources", "--settings", "--strict-mcp-config"], mapping("claude.multi_agent.profile", h, { maturity: "experimental", disposition: "catalog_only", sideEffect: "workspace_write" })),
    ...entries(["claude", "agents"], "flag", ["--all", "--cwd", "--json"], mapping("claude.multi_agent.list", h, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["claude", "agents"], "flag", ["--allow-dangerously-skip-permissions", "--dangerously-skip-permissions"], unsafe(h, "Background Agent permission bypass is not reproduced.")),
    ...entries(["claude", "agents"], "flag", ["-h", "--help"], helpMapping(h)),
    ...entries(["claude", "agents"], "flag", ["--plugin-dir"], dynamic(h, "Per-agent plugins are represented generically by the extension snapshot."))
  ];
  const mcp: NativeHelpItem[] = [
    ...entries(["claude", "mcp"], "command", ["mcp"], mapping("claude.native_mcp_driver", m, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["claude", "mcp"], "flag", ["-h", "--help"], helpMapping(m)),
    ...entries(["claude", "mcp"], "subcommand", ["add", "add-from-claude-desktop", "add-json", "login", "logout", "remove", "reset-project-choices"], lifecycle(m, "MCP configuration/authentication mutation remains provider-native.")),
    ...entries(["claude", "mcp"], "subcommand", ["get", "list"], dynamic(m, "Configured MCP instances are a dated dynamic extension surface.")),
    ...entries(["claude", "mcp"], "subcommand", ["help"], helpMapping(m)),
    ...entries(["claude", "mcp"], "subcommand", ["serve"], mapping("claude.native_mcp_driver", m, { maturity: "experimental", disposition: "exposed" })),
    ...entries(["claude", "mcp", "add"], "positional", ["name", "commandOrUrl", "args"], lifecycle(m, "MCP server configuration and command arguments remain provider-native.")),
    ...entries(["claude", "mcp", "add-json"], "positional", ["name", "json"], lifecycle(m, "MCP server configuration JSON remains provider-native.")),
    ...entries(["claude", "mcp", "get"], "positional", ["name"], dynamic(m, "Configured MCP names are represented by the dated extension snapshot.")),
    ...entries(["claude", "mcp", "help"], "positional", ["command"], helpMapping(m)),
    ...entries(["claude", "mcp", "login"], "positional", ["name"], lifecycle(m, "MCP authentication remains provider-native.")),
    ...entries(["claude", "mcp", "logout"], "positional", ["name"], lifecycle(m, "MCP authentication remains provider-native.")),
    ...entries(["claude", "mcp", "remove"], "positional", ["name"], lifecycle(m, "MCP server removal remains provider-native."))
  ];
  const serve: NativeHelpItem[] = [
    ...entries(["claude", "mcp", "serve"], "command", ["serve"], mapping("claude.native_mcp_driver", m, { maturity: "experimental", disposition: "exposed" })),
    ...entries(["claude", "mcp", "serve"], "flag", ["-d", "--debug"], internal(m, "Debug frames are not part of the declared public MCP subset.")),
    ...entries(["claude", "mcp", "serve"], "flag", ["-h", "--help"], helpMapping(m)),
    ...entries(["claude", "mcp", "serve"], "flag", ["--verbose"], mapping("claude.native_mcp_driver.publicEvents", m, { maturity: "experimental", disposition: "exposed" })),
    ...entries(["claude", "mcp", "serve"], "dynamic_extension", ["tools/list:*"], dynamic(m, "Exact tools are bound by a dated tool-list hash; arbitrary future tools are not frozen into the Gateway API."))
  ];
  return [
    inventory("claude", "claude", fingerprints.claude, "claude.help.txt", sourceHashes.claude.root, root),
    inventory("claude", "claude agents", fingerprints.claude, "claude.agents.help.txt", sourceHashes.claude.agents, agents),
    inventory("claude", "claude mcp", fingerprints.claude, "claude.mcp.help.txt", sourceHashes.claude.mcp, mcp),
    inventory("claude", "claude mcp serve", fingerprints.claude, "claude.mcp-serve.help.txt", sourceHashes.claude.mcpServe, serve)
  ];
}

function codexCommonFlags(path: readonly string[], driver: readonly string[]): NativeHelpItem[] {
  return [
    ...entries(path, "flag", ["-c", "--config", "--enable", "--disable"], mapping("executionAccessProfile.ambientConfig", driver)),
    ...entries(path, "flag", ["-h", "--help"], helpMapping(driver))
  ];
}

function codexInventories(): NativeHelpInventory[] {
  const e = ["codex.exec_review"];
  const a = ["codex.app_server"];
  const root: NativeHelpItem[] = [
    ...entries(["codex"], "command", ["codex"], interactive(e, "The no-subcommand Codex TUI is outside the stdio Gateway.")),
    ...entries(["codex"], "positional", ["PROMPT"], interactive(e, "The root positional prompt belongs to the interactive TUI; headless prompts map under codex exec.")),
    ...codexCommonFlags(["codex"], e),
    ...entries(["codex"], "flag", ["--strict-config"], mapping("executionAccessProfile.ambientConfig", e)),
    ...entries(["codex"], "flag", ["--remote", "--remote-auth-token-env", "--no-alt-screen"], interactive(e, "Remote/TUI presentation is outside the local stdio Gateway.")),
    ...entries(["codex"], "flag", ["-i", "--image"], mapping("codex.request.input.images", e)),
    ...entries(["codex"], "flag", ["-m", "--model"], mapping("routeDecision.requestedModel", e)),
    ...entries(["codex"], "flag", ["--oss", "--local-provider"], exclusion("platform_unavailable", e, "The v1 exact baseline is the accepted hosted Codex fingerprint, not arbitrary local providers.", { maturity: "experimental", disposition: "unavailable" })),
    ...entries(["codex"], "flag", ["-p", "--profile"], mapping("executionAccessProfile.ambientConfig", e)),
    ...entries(["codex"], "flag", ["-s", "--sandbox"], mapping("codex.sandbox", e, {
      disposition: "catalog_only", machineCallable: false, safety: "os_enforced",
      rationale: "The native sandbox flag exists, but v1 derives sandbox strength from the normalized execution policy."
    })),
    ...entries(["codex"], "flag", ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"], unsafe(e, "Sandbox/approval/hook-trust bypass is never reproduced.")),
    ...entries(["codex"], "flag", ["-C", "--cd"], mapping("codex.request.input.workingDir", e)),
    ...entries(["codex"], "flag", ["--add-dir"], mapping("codex.workspace.extraDirectories", e, {
      disposition: "catalog_only", machineCallable: false,
      rationale: "The native extra-directory flag exists, but the v1 product request schema does not accept caller-selected extra roots."
    })),
    ...entries(["codex"], "flag", ["-a", "--ask-for-approval"], mapping("codex.approval_relay", e, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["codex"], "flag", ["--search"], mapping("codex.web_search", e, {
      disposition: "catalog_only", machineCallable: false,
      rationale: "The accepted CLI exposes native web search, but v1 has no independent public Codex web-search operation."
    })),
    ...entries(["codex"], "flag", ["-V", "--version"], versionMapping("codex", e)),
    ...entries(["codex"], "subcommand", ["exec", "e"], mapping("codex.request", e, { sideEffect: "workspace_write" })),
    ...entries(["codex"], "subcommand", ["review"], mapping("codex.review", e, { sideEffect: "workspace_write" })),
    ...entries(["codex"], "subcommand", ["login", "logout", "update"], lifecycle(e, "Provider authentication and update operations stay provider-native.")),
    ...entries(["codex"], "subcommand", ["mcp", "plugin"], dynamic(e, "MCP/plugin instances are represented by a dated extension snapshot.")),
    ...entries(["codex"], "subcommand", ["mcp-server"], exclusion("provider_internal_debug", e, "codex mcp-server is Gated pending an exact supported fingerprint.", { maturity: "gated", disposition: "catalog_only" })),
    ...entries(["codex"], "subcommand", ["app-server"], mapping("codex.app_server_driver", a, { maturity: "experimental", disposition: "exposed" })),
    ...entries(["codex"], "subcommand", ["remote-control", "app", "completion", "cloud"], interactive(e, "Remote control, desktop UI, completion, and cloud task browsing are outside the Gateway.")),
    ...entries(["codex"], "subcommand", ["doctor"], mapping("provider_catalog.codex.diagnostics", e, { safety: "control_plane" })),
    ...entries(["codex"], "subcommand", ["sandbox"], mapping("codex.sandbox", e, {
      disposition: "catalog_only", machineCallable: false, safety: "os_enforced",
      rationale: "The standalone native sandbox command is cataloged but is not an independent v1 Gateway operation."
    })),
    ...entries(["codex"], "subcommand", ["debug", "exec-server", "features"], internal(e, "Debug, standalone service, and feature administration are not public execution operations.")),
    ...entries(["codex"], "subcommand", ["apply", "a"], interactive(e, "Applying a provider-produced patch is not a separate normalized v1 operation.", "workspace_write")),
    ...entries(["codex"], "subcommand", ["resume"], mapping("codex.resume_session", e, {
      disposition: "catalog_only", machineCallable: false,
      rationale: "Native resume exists, while the v1 public Codex session operation is the separately bound fork contract."
    })),
    ...entries(["codex"], "subcommand", ["fork"], mapping("codex.fork_session", e)),
    ...entries(["codex"], "subcommand", ["archive", "delete", "unarchive"], lifecycle(e, "Native session lifecycle mutation is not exposed by the Gateway.")),
    ...entries(["codex"], "subcommand", ["help"], helpMapping(e))
  ];
  const exec: NativeHelpItem[] = [
    ...entries(["codex", "exec"], "command", ["exec"], mapping("codex.request", e, { sideEffect: "workspace_write" })),
    ...entries(["codex", "exec"], "positional", ["PROMPT"], mapping("codex.request.input.prompt", e)),
    ...codexCommonFlags(["codex", "exec"], e),
    ...entries(["codex", "exec"], "flag", ["--strict-config"], mapping("executionAccessProfile.ambientConfig", e)),
    ...entries(["codex", "exec"], "subcommand", ["resume"], mapping("codex.resume_session", e, {
      disposition: "catalog_only", machineCallable: false,
      rationale: "Native resume exists, while the v1 public Codex session operation is the separately bound fork contract."
    })),
    ...entries(["codex", "exec"], "subcommand", ["review"], mapping("codex.review", e, { sideEffect: "workspace_write" })),
    ...entries(["codex", "exec"], "subcommand", ["help"], helpMapping(e)),
    ...entries(["codex", "exec"], "flag", ["-i", "--image"], mapping("codex.request.input.images", e)),
    ...entries(["codex", "exec"], "flag", ["-m", "--model"], mapping("routeDecision.requestedModel", e)),
    ...entries(["codex", "exec"], "flag", ["--oss", "--local-provider"], exclusion("platform_unavailable", e, "Arbitrary local-provider execution is outside the accepted baseline.", { maturity: "experimental", disposition: "unavailable" })),
    ...entries(["codex", "exec"], "flag", ["-p", "--profile", "--ignore-user-config", "--ignore-rules"], mapping("executionAccessProfile.ambientConfig", e)),
    ...entries(["codex", "exec"], "flag", ["-s", "--sandbox"], mapping("codex.sandbox", e, {
      disposition: "catalog_only", machineCallable: false, safety: "os_enforced",
      rationale: "The native sandbox flag exists, but v1 derives sandbox strength from the normalized execution policy."
    })),
    ...entries(["codex", "exec"], "flag", ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"], unsafe(e, "Unsafe native bypass is never reproduced.")),
    ...entries(["codex", "exec"], "flag", ["-C", "--cd"], mapping("codex.request.input.workingDir", e)),
    ...entries(["codex", "exec"], "flag", ["--add-dir"], mapping("codex.workspace.extraDirectories", e, {
      disposition: "catalog_only", machineCallable: false,
      rationale: "The native extra-directory flag exists, but the v1 product request schema does not accept caller-selected extra roots."
    })),
    ...entries(["codex", "exec"], "flag", ["--skip-git-repo-check"], mapping("executionAccessProfile.workspaceTrust", e, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["codex", "exec"], "flag", ["--ephemeral"], mapping("providerLocalPersistencePolicy.suppress_if_supported", e)),
    ...entries(["codex", "exec"], "flag", ["--output-schema"], mapping("codex.structured_request.inputSchema", e, {
      maturity: "gated",
      disposition: "catalog_only",
      machineCallable: false,
      rationale: "The native flag accepts a filesystem path, but the built-in product assembly has no accepted safe schema-file materialization binding."
    })),
    ...entries(["codex", "exec"], "flag", ["--color", "-o", "--output-last-message"], internal(e, "Presentation and provider-local output files are not public Gateway result fields.")),
    ...entries(["codex", "exec"], "flag", ["--json"], mapping("codex.stream", e, {
      disposition: "catalog_only", machineCallable: false,
      rationale: "JSONL is an internal driver framing contract; v1 does not expose a separate public streaming operation."
    })),
    ...entries(["codex", "exec"], "flag", ["-V", "--version"], versionMapping("codex", e))
  ];
  const review: NativeHelpItem[] = [
    ...entries(["codex", "review"], "command", ["review"], mapping("codex.review", e, { sideEffect: "workspace_write" })),
    ...entries(["codex", "review"], "positional", ["PROMPT"], mapping("codex.review.input.prompt", e)),
    ...codexCommonFlags(["codex", "review"], e),
    ...entries(["codex", "review"], "flag", ["--strict-config"], mapping("executionAccessProfile.ambientConfig", e)),
    ...entries(["codex", "review"], "flag", ["--uncommitted", "--base", "--commit", "--title"], mapping("codex.review.scope", e, { sideEffect: "workspace_write" }))
  ];
  const mcp: NativeHelpItem[] = [
    ...entries(["codex", "mcp"], "command", ["mcp"], dynamic(e, "Configured MCP servers are a dated dynamic extension surface.")),
    ...codexCommonFlags(["codex", "mcp"], e),
    ...entries(["codex", "mcp"], "subcommand", ["list", "get"], dynamic(e, "Configured MCP instances are not frozen into the public API.")),
    ...entries(["codex", "mcp"], "subcommand", ["add", "remove", "login", "logout"], lifecycle(e, "MCP configuration and authentication mutation stays provider-native.")),
    ...entries(["codex", "mcp"], "subcommand", ["help"], helpMapping(e))
  ];
  const mcpServer: NativeHelpItem[] = [
    ...entries(["codex", "mcp-server"], "command", ["mcp-server"], exclusion("provider_internal_debug", e, "The experimental Codex MCP server is Gated and not a declared v1 driver.", { maturity: "gated", disposition: "catalog_only" })),
    ...codexCommonFlags(["codex", "mcp-server"], e),
    ...entries(["codex", "mcp-server"], "flag", ["--strict-config"], mapping("executionAccessProfile.ambientConfig", e))
  ];
  const debug: NativeHelpItem[] = [
    ...entries(["codex", "debug"], "command", ["debug"], internal(e, "Debug surfaces are excluded from the public contract.")),
    ...codexCommonFlags(["codex", "debug"], e),
    ...entries(["codex", "debug"], "subcommand", ["models", "app-server", "prompt-input"], internal(e, "Raw model/app-server/prompt debug output is provider-private.")),
    ...entries(["codex", "debug"], "subcommand", ["help"], helpMapping(e))
  ];
  const doctor: NativeHelpItem[] = [
    ...entries(["codex", "doctor"], "command", ["doctor"], mapping("provider_catalog.codex.diagnostics", e, { safety: "control_plane" })),
    ...codexCommonFlags(["codex", "doctor"], e),
    ...entries(["codex", "doctor"], "flag", ["--json", "--summary", "--all", "--no-color", "--ascii"], mapping("provider_catalog.codex.diagnostics", e, { safety: "control_plane" }))
  ];
  return [
    inventory("codex", "codex", fingerprints.codex, "codex.help.txt", sourceHashes.codex.root, root),
    inventory("codex", "codex exec", fingerprints.codex, "codex.exec.help.txt", sourceHashes.codex.exec, exec),
    inventory("codex", "codex review", fingerprints.codex, "codex.review.help.txt", sourceHashes.codex.review, review),
    inventory("codex", "codex mcp", fingerprints.codex, "codex.mcp.help.txt", sourceHashes.codex.mcp, mcp),
    inventory("codex", "codex mcp-server", fingerprints.codex, "codex.mcp-server.help.txt", sourceHashes.codex.mcpServer, mcpServer),
    inventory("codex", "codex debug", fingerprints.codex, "codex.debug.help.txt", sourceHashes.codex.debug, debug),
    inventory("codex", "codex doctor", fingerprints.codex, "codex.doctor.help.txt", sourceHashes.codex.doctor, doctor)
  ];
}

function grokSharedFlags(path: readonly string[], drivers: readonly string[]): NativeHelpItem[] {
  return [
    ...entries(path, "flag", ["--debug", "--debug-file"], internal(drivers, "Debug logs are provider-private.")),
    ...entries(path, "flag", ["-h", "--help"], helpMapping(drivers)),
    ...entries(path, "flag", ["--leader-socket"], internal(drivers, "Leader socket selection is an internal transport detail."))
  ];
}

function grokInventories(): NativeHelpInventory[] {
  const h = ["grok.headless"];
  const a = ["grok.acp"];
  const root: NativeHelpItem[] = [
    ...entries(["grok"], "command", ["grok"], mapping("grok.request", h, { sideEffect: "external_write" })),
    ...entries(["grok"], "positional", ["PROMPT"], mapping("grok.request.input.prompt", h)),
    ...entries(["grok"], "flag", ["--agent", "--agents", "--best-of-n", "--no-subagents"], mapping("grok.multi_agent", h, { maturity: "experimental", disposition: "catalog_only", sideEffect: "workspace_write" })),
    ...entries(["grok"], "flag", ["--allow"], mapping("executionAccessProfile.toolAllowlist", h)),
    ...entries(["grok"], "flag", ["--always-approve"], unsafe(h, "Automatic approval bypass is never reproduced.")),
    ...entries(["grok"], "flag", ["-c", "--continue"], mapping("grok.continue_session", h)),
    ...entries(["grok"], "flag", ["--check"], mapping("grok.review", h, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["grok"], "flag", ["--cwd"], mapping("grok.workspace.cwd", h)),
    ...grokSharedFlags(["grok"], h),
    ...entries(["grok"], "flag", ["--deny", "--disallowed-tools"], mapping("executionAccessProfile.toolDenylist", h)),
    ...entries(["grok"], "flag", ["--disable-web-search"], mapping("network.agentToolEgress", h)),
    ...entries(["grok"], "flag", ["--experimental-memory", "--no-memory"], mapping("executionAccessProfile.memory", h)),
    ...entries(["grok"], "flag", ["--fork-session"], mapping("grok.fork_session", h)),
    ...entries(["grok"], "flag", ["--json-schema"], mapping("grok.structured_request.inputSchema", h)),
    ...entries(["grok"], "flag", ["-m", "--model"], mapping("routeDecision.requestedModel", h)),
    ...entries(["grok"], "flag", ["--max-turns", "--no-plan", "--reasoning-effort", "--effort"], mapping("routeDecision.providerRequestPolicy", h)),
    ...entries(["grok"], "flag", ["--minimal", "--no-alt-screen", "--oauth"], interactive(h, "TUI rendering and interactive OAuth are outside the Gateway.")),
    ...entries(["grok"], "flag", ["--output-format"], mapping("grok.stream", h)),
    ...entries(["grok"], "flag", ["-p", "--single", "--prompt-file", "--prompt-json", "--verbatim"], mapping("grok.request.input", h)),
    ...entries(["grok"], "flag", ["--permission-mode"], mapping("executionAccessProfile.providerPermissionPolicy", h)),
    ...entries(["grok"], "flag", ["-r", "--resume"], mapping("grok.resume_session", h)),
    ...entries(["grok"], "flag", ["--restore-code"], interactive(h, "Automatic checkout during resume is not a normalized Gateway operation.", "workspace_write")),
    ...entries(["grok"], "flag", ["--rules", "--system-prompt-override"], mapping("contextManifest.explicitInputs", h)),
    ...entries(["grok"], "flag", ["-s", "--session-id"], mapping("grok.capture_session", h)),
    ...entries(["grok"], "flag", ["--sandbox"], mapping("grok.sandbox", h, { maturity: "experimental", disposition: "catalog_only" })),
    ...entries(["grok"], "flag", ["--tools"], mapping("executionAccessProfile.toolAllowlist", h)),
    ...entries(["grok"], "flag", ["-v", "--version"], versionMapping("grok", h)),
    ...entries(["grok"], "flag", ["-w", "--worktree", "--worktree-ref", "--ref"], interactive(h, "Native worktree management is not reproduced as a Gateway operation.", "workspace_write")),
    ...entries(["grok"], "subcommand", ["agent"], mapping("grok.acp_driver", a)),
    ...entries(["grok"], "subcommand", ["completions", "dashboard", "export", "import", "leader", "sessions", "trace", "worktree", "wrap"], interactive(h, "TUI, transcript, leader, trace, worktree, and wrapper administration are outside the Gateway.", "workspace_write")),
    ...entries(["grok"], "subcommand", ["help"], helpMapping(h)),
    ...entries(["grok"], "subcommand", ["inspect", "models", "version", "v"], mapping("provider_catalog.grok.discovery", h, { safety: "control_plane" })),
    ...entries(["grok"], "subcommand", ["login", "logout", "setup", "update"], lifecycle(h, "Authentication, managed setup, and updates stay provider-native.")),
    ...entries(["grok"], "subcommand", ["mcp", "plugin", "memory"], dynamic(h, "MCP, plugin, and memory instances use a dated dynamic extension snapshot."))
  ];
  const agent: NativeHelpItem[] = [
    ...entries(["grok", "agent"], "command", ["agent"], mapping("grok.acp_driver", a)),
    ...entries(["grok", "agent"], "subcommand", ["stdio"], mapping("grok.acp_driver", a)),
    ...entries(["grok", "agent"], "subcommand", ["headless"], mapping("grok.request", h, { sideEffect: "external_write" })),
    ...entries(["grok", "agent"], "subcommand", ["serve", "leader"], exclusion("provider_internal_debug", a, "Remote WebSocket and shared-leader services are outside local stdio v1.", { maturity: "experimental", disposition: "out_of_scope" })),
    ...entries(["grok", "agent"], "subcommand", ["help"], helpMapping(a)),
    ...entries(["grok", "agent"], "flag", ["--reauth"], lifecycle(a, "Authentication mutation stays provider-native.")),
    ...entries(["grok", "agent"], "flag", ["-m", "--model", "--reasoning-effort", "--effort"], mapping("routeDecision.providerRequestPolicy", a)),
    ...entries(["grok", "agent"], "flag", ["--always-approve"], unsafe(a, "Automatic approval bypass is never reproduced.")),
    ...entries(["grok", "agent"], "flag", ["--agent-profile", "--plugin-dir"], dynamic(a, "Profiles/plugins are bound as a dated dynamic extension surface.")),
    ...entries(["grok", "agent"], "flag", ["--leader", "--no-leader", "--grok-ws-origin", "--grok-ws-url", "--cli-chat-proxy-base-url", "--xai-api-base-url"], internal(a, "Leader and transport endpoint overrides are not public Gateway inputs.")),
    ...grokSharedFlags(["grok", "agent"], a)
  ];
  const headless: NativeHelpItem[] = [
    ...entries(["grok", "agent", "headless"], "command", ["headless"], mapping("grok.request", h, { sideEffect: "external_write" })),
    ...entries(["grok", "agent", "headless"], "flag", ["--grok-ws-origin", "--grok-ws-url"], internal(h, "Provider relay endpoints are not public Gateway inputs.")),
    ...grokSharedFlags(["grok", "agent", "headless"], h)
  ];
  const serve: NativeHelpItem[] = [
    ...entries(["grok", "agent", "serve"], "command", ["serve"], exclusion("provider_internal_debug", a, "Remote WebSocket server mode is outside local stdio v1.", { maturity: "experimental" })),
    ...entries(["grok", "agent", "serve"], "flag", ["--bind", "--secret", "--remote", "--grok-ws-origin", "--grok-ws-url"], exclusion("provider_internal_debug", a, "Remote server/auth/proxy inputs are outside local stdio v1.", { maturity: "experimental" })),
    ...grokSharedFlags(["grok", "agent", "serve"], a)
  ];
  const stdio: NativeHelpItem[] = [
    ...entries(["grok", "agent", "stdio"], "command", ["stdio"], mapping("grok.acp_driver", a)),
    ...grokSharedFlags(["grok", "agent", "stdio"], a)
  ];
  const mcp: NativeHelpItem[] = [
    ...entries(["grok", "mcp"], "command", ["mcp"], dynamic(h, "Configured MCP servers are a dated extension surface.")),
    ...entries(["grok", "mcp"], "subcommand", ["list", "doctor"], dynamic(h, "Configured MCP instances are not frozen into the Gateway API.")),
    ...entries(["grok", "mcp"], "subcommand", ["add", "remove"], lifecycle(h, "MCP configuration mutation stays provider-native.")),
    ...entries(["grok", "mcp"], "subcommand", ["help"], helpMapping(h)),
    ...grokSharedFlags(["grok", "mcp"], h)
  ];
  const plugin: NativeHelpItem[] = [
    ...entries(["grok", "plugin"], "command", ["plugin"], dynamic(h, "Plugin instances are a dated dynamic extension surface.")),
    ...entries(["grok", "plugin"], "subcommand", ["list", "details", "validate", "marketplace"], dynamic(h, "Plugin details and marketplace entries remain dynamic extension data.")),
    ...entries(["grok", "plugin"], "subcommand", ["install", "uninstall", "rm", "remove", "update", "enable", "disable", "tag"], lifecycle(h, "Plugin installation/mutation/release stays provider-native.")),
    ...entries(["grok", "plugin"], "subcommand", ["help"], helpMapping(h)),
    ...grokSharedFlags(["grok", "plugin"], h)
  ];
  return [
    inventory("grok", "grok", fingerprints.grok, "grok.help.txt", sourceHashes.grok.root, root),
    inventory("grok", "grok agent", fingerprints.grok, "grok.agent.help.txt", sourceHashes.grok.agent, agent),
    inventory("grok", "grok agent headless", fingerprints.grok, "grok.agent-headless.help.txt", sourceHashes.grok.headless, headless),
    inventory("grok", "grok agent serve", fingerprints.grok, "grok.agent-serve.help.txt", sourceHashes.grok.serve, serve),
    inventory("grok", "grok agent stdio", fingerprints.grok, "grok.agent-stdio.help.txt", sourceHashes.grok.stdio, stdio),
    inventory("grok", "grok mcp", fingerprints.grok, "grok.mcp.help.txt", sourceHashes.grok.mcp, mcp),
    inventory("grok", "grok plugin", fingerprints.grok, "grok.plugin.help.txt", sourceHashes.grok.plugin, plugin)
  ];
}

function agyInventories(): NativeHelpInventory[] {
  const h = ["agy.headless"];
  const root: NativeHelpItem[] = [
    ...entries(["agy"], "command", ["agy"], mapping("agy.request", h, { sideEffect: "external_write", safety: "host_privileged" })),
    ...entries(["agy"], "flag", ["--add-dir"], mapping("agy.workspace.extraDirectories", h, {
      disposition: "catalog_only", machineCallable: false, safety: "unenforced",
      rationale: "Task 16 binds extra directories only to agy.workspace; request and resume product schemas do not expose this field."
    })),
    ...entries(["agy"], "flag", ["-c", "--continue"], exclusion("duplicate_syntax", h, "Continue-latest is unavailable; only a fingerprint-bound caller-native conversation id may resume.", { maturity: "experimental", disposition: "unavailable" })),
    ...entries(["agy"], "flag", ["--conversation"], mapping("agy.resume_session", h, { sideEffect: "external_write", safety: "host_privileged" })),
    ...entries(["agy"], "flag", ["--dangerously-skip-permissions"], unsafe(h, "Host-privileged permission bypass is never reproduced.")),
    ...entries(["agy"], "flag", ["-i", "--prompt-interactive"], interactive(h, "Interactive prompt continuation is outside stdio MCP.")),
    ...entries(["agy"], "flag", ["--log-file"], internal(h, "Provider log files are not public Gateway artifacts.")),
    ...entries(["agy"], "flag", ["--mode"], mapping("executionAccessProfile.providerPermissionPolicy", h, { sideEffect: "external_write", safety: "host_privileged" })),
    ...entries(["agy"], "flag", ["--model"], mapping("agy.exact_model", h, { maturity: "experimental", disposition: "exposed", safety: "host_privileged" })),
    ...entries(["agy"], "flag", ["--new-project", "--project"], interactive(h, "Provider project administration is outside the Gateway.", "external_write")),
    ...entries(["agy"], "flag", ["-p", "--print", "--prompt"], mapping("agy.request.driverMode", h, { sideEffect: "external_write", safety: "host_privileged" })),
    ...entries(["agy"], "flag", ["--print-timeout"], mapping("execution.timeoutMs", h, { safety: "host_privileged" })),
    ...entries(["agy"], "flag", ["--sandbox"], exclusion("platform_unavailable", h, "The observed flag is not an enforced filesystem or network boundary.", { maturity: "gated", disposition: "catalog_only", safety: "unenforced" })),
    ...entries(["agy"], "subcommand", ["changelog", "models"], mapping("provider_catalog.agy.discovery", h, { safety: "control_plane" })),
    ...entries(["agy"], "subcommand", ["help"], helpMapping(h)),
    ...entries(["agy"], "subcommand", ["install", "update"], lifecycle(h, "Installation and updates stay provider-native.")),
    ...entries(["agy"], "subcommand", ["plugin", "plugins"], dynamic(h, "Plugin instances use a dated dynamic extension snapshot."))
  ];
  const changelog: NativeHelpItem[] = [
    ...entries(["agy", "changelog"], "command", ["changelog"], mapping("provider_catalog.agy.changelog", h, { safety: "control_plane" })),
    ...entries(["agy", "changelog"], "flag", ["-h", "--help"], helpMapping(h))
  ];
  const install: NativeHelpItem[] = [
    ...entries(["agy", "install"], "command", ["install"], lifecycle(h, "Installation stays provider-native.")),
    ...entries(["agy", "install"], "flag", ["--dir", "--skip-aliases", "--skip-path"], lifecycle(h, "PATH/shell profile mutation stays provider-native.")),
    ...entries(["agy", "install"], "flag", ["-h", "--help"], helpMapping(h))
  ];
  const plugin: NativeHelpItem[] = [
    ...entries(["agy", "plugin"], "command", ["plugin"], dynamic(h, "Plugin instances use a dated dynamic extension snapshot.")),
    ...entries(["agy", "plugin"], "subcommand", ["list", "validate"], dynamic(h, "Plugin inventory is dynamic extension data.")),
    ...entries(["agy", "plugin"], "subcommand", ["import", "install", "uninstall", "enable", "disable", "link"], lifecycle(h, "Plugin installation and mutation stay provider-native.")),
    ...entries(["agy", "plugin"], "subcommand", ["help"], helpMapping(h)),
    ...entries(["agy", "plugin", "import"], "positional", ["source"], lifecycle(h, "Plugin import arguments belong to excluded provider lifecycle operations.")),
    ...entries(["agy", "plugin", "install"], "positional", ["target"], lifecycle(h, "Plugin installation arguments belong to excluded provider lifecycle operations.")),
    ...["uninstall", "enable", "disable"].flatMap(command => entries(["agy", "plugin", command], "positional", ["name"], lifecycle(h, "Plugin mutation arguments belong to excluded provider lifecycle operations."))),
    ...entries(["agy", "plugin", "validate"], "positional", ["path"], dynamic(h, "Plugin validation paths belong to dynamic extension data.")),
    ...entries(["agy", "plugin", "link"], "positional", ["mp", "target"], lifecycle(h, "Plugin marketplace link arguments belong to excluded provider lifecycle operations.")),
    ...entries(["agy"], "dynamic_extension", ["plugins:*"], dynamic(h, "Individual plugin names are represented only by the dated extension snapshot."))
  ];
  return [
    inventory("agy", "agy", fingerprints.agy, "agy.help.txt", sourceHashes.agy.root, root),
    inventory("agy", "agy changelog", fingerprints.agy, "agy.changelog.help.txt", sourceHashes.agy.changelog, changelog),
    inventory("agy", "agy install", fingerprints.agy, "agy.install.help.txt", sourceHashes.agy.install, install),
    inventory("agy", "agy plugin", fingerprints.agy, "agy.plugin.help.txt", sourceHashes.agy.plugin, plugin)
  ];
}

function inheritedHelpTreeInventories(curated: NativeHelpInventory[]): NativeHelpInventory[] {
  const inventories = [...curated];
  const byPath = new Map(inventories.map(value => [value.surface, value]));
  const captures = helpTreeManifest.providers
    .flatMap(provider => provider.captures.map(capture => ({ provider: provider.provider, capture })))
    .sort((left, right) => left.capture.commandPath.length - right.capture.commandPath.length ||
      left.capture.commandPath.join("/").localeCompare(right.capture.commandPath.join("/")));
  for (const { provider, capture } of captures) {
    const surface = capture.commandPath.join(" ");
    if (byPath.has(surface) || capture.exitCode !== 0 || capture.parsedItems.length === 0) continue;
    const parentPath = capture.commandPath.slice(0, -1);
    const commandName = capture.commandPath.at(-1)!;
    const parent = byPath.get(parentPath.join(" "));
    const parentItem = parent?.items.find(item =>
      item.kind === "subcommand" && item.name.toLowerCase() === commandName.toLowerCase()
    );
    if (!parentItem?.classification) {
      throw new Error(`native_surface_help_parent_unclassified:${surface}`);
    }
    const classification = parentItem.classification;
    const items: NativeHelpItem[] = [
      {
        kind: "command",
        commandPath: capture.commandPath,
        name: commandName,
        sourceLine: commandName,
        classification
      },
      ...capture.parsedItems.map(item => ({
        kind: item.kind,
        commandPath: capture.commandPath,
        name: item.name,
        sourceLine: item.name,
        classification
      } satisfies NativeHelpItem))
    ];
    const value: NativeHelpInventory = Object.freeze({
      provider,
      surface,
      fingerprint: fingerprints[provider],
      source: Object.freeze({ ref: capture.ref, sha256: capture.sha256, observedAt: OBSERVED_AT }),
      items: Object.freeze(items.map(item => Object.freeze(item)))
    });
    inventories.push(value);
    byPath.set(surface, value);
  }
  return inventories;
}

export function acceptedHelpTreeManifest(): HelpTreeManifest {
  return structuredClone(helpTreeManifest);
}

export function acceptedHelpInventories(): NativeHelpInventory[] {
  return inheritedHelpTreeInventories([
    ...claudeInventories(), ...codexInventories(), ...grokInventories(), ...agyInventories()
  ]);
}

export function acceptedSurfaceFingerprints(): Readonly<Record<ProviderId, NativeSurfaceFingerprint>> {
  return fingerprints;
}
