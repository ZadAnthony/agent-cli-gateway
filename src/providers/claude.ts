import { defineProviderOperations } from "../capabilities/descriptors.js";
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

export const claudeOperationDescriptors = defineProviderOperations("claude", "claude.headless", {
  request: "workspace_write",
  resume_session: "workspace_write"
});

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
