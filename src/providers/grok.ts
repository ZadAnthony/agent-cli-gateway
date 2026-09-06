import {
  COMMON_OUT_OF_SCOPE_OPERATIONS,
  FOLLOW_ON_CATALOG_OPERATIONS,
  defineProviderCapabilityFloor
} from "../capabilities/descriptors.js";
import type { ProviderCapabilities } from "../types.js";
import type { ProviderAdapterOptions } from "./base.js";
import { parseLineModels, StaticProviderAdapter } from "./shared.js";

const capabilities: ProviderCapabilities = {
  provider: "grok",
  supports: {
    request: true,
    structuredOutput: true,
    sessions: true,
    modelListing: true,
    nativeAgentStdio: true,
    webSearch: true,
    xSearch: false,
    imageGeneration: false,
    videoGeneration: false
  },
  fields: [
    { name: "prompt", supported: true },
    { name: "outputFormat", supported: true },
    { name: "jsonSchema", supported: false, reason: "Structured-output contracts retired with the legacy provider facades." },
    { name: "sessionId", supported: true },
    { name: "tools", supported: true },
    { name: "disableWebSearch", supported: false, reason: "Native search control retired with the legacy provider facades." },
    { name: "xSearch", supported: false, reason: "The dedicated X-search operation retired with the legacy provider facades." },
    { name: "imageGeneration", supported: false, reason: "Media operations retired with the legacy provider facades." },
    { name: "videoGeneration", supported: false, reason: "Media operations retired with the legacy provider facades." }
  ],
  warnings: []
};

const baseGrokOperationDescriptors = defineProviderCapabilityFloor("grok", {
  driverId: "grok.headless",
  stable: [
    "auth_status",
    "model_catalog",
    "request",
    "stream",
    "structured_request",
    "exact_model",
    "resume_session",
    "continue_session",
    "capture_session",
    "fork_session",
    "workspace",
    "web_search"
  ],
  experimental: ["image_input", "sandbox", "review", "multi_agent"],
  gated: {
    ephemeral_request: "External-process crash containment is not verified."
  },
  catalogOnlyExperimental: FOLLOW_ON_CATALOG_OPERATIONS,
  outOfScope: [
    ...COMMON_OUT_OF_SCOPE_OPERATIONS,
    "generate_image",
    "edit_image",
    "generate_video",
    "x_search"
  ],
  sideEffects: {
    request: "external_write",
    stream: "workspace_write",
    structured_request: "workspace_write",
    continue_session: "workspace_write",
    fork_session: "workspace_write"
  }
});

export const grokOperationDescriptors = baseGrokOperationDescriptors;

export type GrokProviderOptions = ProviderAdapterOptions;

export class GrokProvider extends StaticProviderAdapter {
  constructor(options: GrokProviderOptions = {}) {
    super(
      {
        id: "grok",
        executable: "grok",
        versionArgs: ["--version"],
        modelArgs: ["models"],
        capabilities,
        parseModels: stdout => parseLineModels("grok", stdout)
      },
      options
    );
  }

}
