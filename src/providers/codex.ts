import {
  COMMON_OUT_OF_SCOPE_OPERATIONS,
  FOLLOW_ON_CATALOG_OPERATIONS,
  defineProviderCapabilityFloor
} from "../capabilities/descriptors.js";
import { OperationDescriptorSchema } from "../contracts/index.js";
import type { ProviderCapabilities } from "../types.js";
import type { ProviderAdapterOptions } from "./base.js";
import type { ProviderDriver } from "./drivers/types.js";
import { parseJsonModels, StaticProviderAdapter } from "./shared.js";

const capabilities: ProviderCapabilities = {
  provider: "codex",
  supports: {
    request: true,
    structuredOutput: false,
    sessions: true,
    modelListing: true,
    nativeMcpServer: true,
    review: false,
    imageGeneration: false
  },
  fields: [
    { name: "prompt", supported: true },
    { name: "outputSchema", supported: false, reason: "The native flag requires a schema file; the built-in product assembly has no accepted safe materialization binding." },
    { name: "sandbox", supported: false, reason: "Sandbox strength is selected from the normalized execution policy, not caller-provided CLI flags." },
    { name: "images", supported: true },
    { name: "imageGeneration", supported: false, reason: "Media operations retired with the legacy provider facades." },
    { name: "review", supported: false, reason: "The exec/review driver retired with strict mode; delegate a review as an ordinary request." },
    { name: "fullAuto", supported: false, reason: "Current Codex uses explicit sandbox flags; --full-auto is not emitted." },
    { name: "search", supported: false, reason: "The accepted CLI exposes --search, but v1 has no independent public web-search operation." }
  ],
  warnings: []
};

const baseCodexOperationDescriptors = defineProviderCapabilityFloor("codex", {
  driverId: "codex.exec_review",
  stable: [
    "auth_status",
    "model_catalog",
    "request",
    "resume_session"
  ],
  catalogOnlyStable: [
    "stream",
    "exact_model",
    "continue_session",
    "capture_session",
    "sandbox",
    "workspace",
    "web_search",
    "image_input"
  ],
  experimental: ["app_server_driver", "multi_agent"],
  gated: {
    structured_request: "The native --output-schema flag requires a schema file and the built-in product assembly has no accepted safe materialization binding.",
    mcp_server: "The Codex MCP server surface is not part of the validated baseline driver.",
    ephemeral_request: "External-process crash containment is not verified."
  },
  catalogOnlyExperimental: FOLLOW_ON_CATALOG_OPERATIONS,
  outOfScope: [
    ...COMMON_OUT_OF_SCOPE_OPERATIONS,
    // Delegation is dispatch / result / continue. Forking a thread is not one
    // of them, so the Gateway no longer advertises or exposes it.
    "fork_session",
    "generate_image",
    "edit_image",
    "generate_video",
    "edit_video"
  ],
  sideEffects: {
    request: "workspace_write",
    stream: "workspace_write",
    structured_request: "workspace_write",
    continue_session: "workspace_write"
  }
});

export const codexOperationDescriptors = baseCodexOperationDescriptors.map(descriptor =>
  descriptor.operationId === "codex.app_server_driver"
    ? OperationDescriptorSchema.parse({ ...descriptor, driverIds: ["codex.app_server"] })
    : descriptor
);

export type CodexProviderOptions = ProviderAdapterOptions;

export class CodexProvider extends StaticProviderAdapter {
  constructor(options: CodexProviderOptions = {}) {
    super(
      {
        id: "codex",
        executable: "codex",
        versionArgs: ["--version"],
        modelArgs: ["debug", "models"],
        capabilities,
        parseModels: stdout => parseJsonModels("codex", stdout)
      },
      options
    );
  }

}
