import {
  COMMON_OUT_OF_SCOPE_OPERATIONS,
  FOLLOW_ON_CATALOG_OPERATIONS,
  defineProviderCapabilityFloor
} from "../capabilities/descriptors.js";
import { OperationDescriptorSchema } from "../contracts/index.js";
import type { ProviderCapabilities } from "../types.js";
import { StaticProviderAdapter } from "./shared.js";
import type { ProviderAdapterOptions } from "./base.js";

const capabilities: ProviderCapabilities = {
  provider: "claude",
  supports: {
    request: true,
    structuredOutput: true,
    sessions: true,
    modelListing: false,
    nativeMcpServer: true
  },
  fields: [
    { name: "prompt", supported: true },
    { name: "outputFormat", supported: true },
    { name: "jsonSchema", supported: true },
    { name: "sessionId", supported: true },
    { name: "mcpConfig", supported: true },
    { name: "models", supported: false, reason: "Claude Code does not expose a stable local models subcommand in v0." }
  ],
  warnings: [
    {
      code: "model_listing_unavailable",
      message: "Claude model listing is not wired until a stable local command is verified."
    }
  ]
};

const baseClaudeOperationDescriptors = defineProviderCapabilityFloor("claude", {
  driverId: "claude.headless",
  stable: [
    "auth_status",
    "request",
    "stream",
    "exact_model",
    "resume_session",
    "continue_session",
    "capture_session",
    "fork_session",
    "workspace"
  ],
  experimental: ["web_search", "image_input", "ultrareview"],
  gated: {
    model_catalog: "Claude Code has no verified account-aware full model catalog for the baseline fingerprint.",
    ephemeral_request: "External-process crash containment is not verified."
  },
  catalogOnlyExperimental: FOLLOW_ON_CATALOG_OPERATIONS,
  outOfScope: [
    ...COMMON_OUT_OF_SCOPE_OPERATIONS,
    "generate_image",
    "edit_image",
    "generate_video",
    "edit_video"
  ],
  sideEffects: {
    request: "workspace_write",
    stream: "workspace_write",
    continue_session: "workspace_write",
    fork_session: "workspace_write",
    ultrareview: "workspace_write"
  }
});

export const claudeOperationDescriptors = baseClaudeOperationDescriptors;

export type ClaudeProviderOptions = ProviderAdapterOptions;

export class ClaudeProvider extends StaticProviderAdapter {
  constructor(options: ClaudeProviderOptions = {}) {
    super(
      {
        id: "claude",
        executable: "claude",
        versionArgs: ["--version"],
        capabilities
      },
      options
    );
  }

}
