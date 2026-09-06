import {
  COMMON_OUT_OF_SCOPE_OPERATIONS,
  FOLLOW_ON_CATALOG_OPERATIONS,
  defineProviderCapabilityFloor
} from "../capabilities/descriptors.js";
import type { PreparedCommand, ProviderCapabilities, ProviderModel } from "../types.js";
import type { ProviderAdapterOptions } from "./base.js";
import type { ProviderDriver } from "./drivers/types.js";
import { StaticProviderAdapter } from "./shared.js";

const capabilities: ProviderCapabilities = {
  provider: "agy",
  supports: {
    request: true,
    structuredOutput: false,
    sessions: true,
    modelListing: true,
    nativeMcpServer: false
  },
  fields: [
    { name: "prompt", supported: true },
    { name: "conversation", supported: true },
    { name: "continue", supported: true },
    { name: "mode", supported: true },
    {
      name: "sandbox",
      supported: false,
      reason: "The Gateway does not accept or emit this unverified isolation flag."
    },
    { name: "model", supported: true },
    { name: "effort", supported: true },
    { name: "mcpServers", supported: false, reason: "No native Antigravity MCP server command was observed." },
    { name: "jsonOutput", supported: false, reason: "No machine-readable Antigravity output mode has been verified." }
  ],
  warnings: []
};

export const agyOperationDescriptors = defineProviderCapabilityFloor("agy", {
  driverId: "agy.headless",
  stable: ["request", "model_catalog", "resume_session"],
  catalogOnlyStable: ["workspace"],
  experimental: [
    "auth_status",
    "exact_model",
    "continue_session",
    "capture_session",
    "web_search",
    "review",
    "multi_agent"
  ],
  gated: {
    stream: "No verified streaming output contract exists.",
    structured_request: "No verified structured-output contract exists.",
    fork_session: "No verified session-fork contract exists.",
    sandbox: "The observed --sandbox flag is not proven to enforce filesystem or network isolation.",
    generate_image: "The local image artifact contract is unverified.",
    ephemeral_request: "External-process crash containment is not verified."
  },
  catalogOnlyExperimental: FOLLOW_ON_CATALOG_OPERATIONS,
  outOfScope: [...COMMON_OUT_OF_SCOPE_OPERATIONS, "generate_video", "edit_video"],
  unavailable: {
    native_agent_protocol: "No native MCP or ACP server was observed."
  },
  sideEffects: {
    request: "external_write",
    exact_model: "external_write",
    resume_session: "external_write",
    workspace: "external_write",
    continue_session: "external_write",
    review: "external_write",
    generate_image: "external_write"
  }
});

// Positive compatibility grammars derived from observed `agy models`
// catalogs. The canonical-ID grammar is intentionally limited to the three
// live families and their observed version/tier shapes. Unknown families stay
// unavailable until reviewed; arbitrary printable status text is never a model.
const AGY_DISPLAY_MODEL_SELECTOR = /^(?:Gemini \d+(?:\.\d+)* (?:Flash|Pro) \((?:Low|Medium|High)\)|Claude (?:Sonnet|Opus) \d+(?:\.\d+)* \(Thinking\)|GPT-OSS \d+B \((?:Low|Medium|High)\))$/u;
const AGY_CANONICAL_MODEL_ID = /^(?:gemini-\d+(?:\.\d+)*-(?:flash|pro)-(?:low|medium|high)|claude-(?:sonnet|opus)-\d+-\d+(?:-thinking)?|gpt-oss-\d+b-(?:low|medium|high))$/u;

function isAgyModelSelector(value: string): boolean {
  return AGY_DISPLAY_MODEL_SELECTOR.test(value) || AGY_CANONICAL_MODEL_ID.test(value);
}

export function parseAgyModels(stdout: string): ProviderModel[] {
  const seen = new Set<string>();
  const models: ProviderModel[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const selector = rawLine
      .trim()
      .replace(/^[-*]\s*/, "")
      .replace(/^\d+[.)]\s*/, "")
      .replace(/\s+/g, " ");

    if (!isAgyModelSelector(selector) || seen.has(selector)) {
      continue;
    }

    seen.add(selector);
    models.push({
      provider: "agy",
      id: selector,
      displayName: selector
    });
  }

  return models;
}

export type AgyProviderOptions = ProviderAdapterOptions;

export class AgyProvider extends StaticProviderAdapter {
  constructor(options: AgyProviderOptions = {}) {
    super(
      {
        id: "agy",
        executable: "agy",
        versionArgs: ["--version"],
        modelArgs: ["models"],
        capabilities,
        parseModels: parseAgyModels
      },
      options
    );
  }

}
