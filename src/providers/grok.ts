import {
  COMMON_OUT_OF_SCOPE_OPERATIONS,
  FOLLOW_ON_CATALOG_OPERATIONS,
  defineProviderCapabilityFloor
} from "../capabilities/descriptors.js";
import { OperationDescriptorSchema } from "../contracts/index.js";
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
    xSearch: true,
    imageGeneration: true,
    videoGeneration: true
  },
  fields: [
    { name: "prompt", supported: true },
    { name: "outputFormat", supported: true },
    { name: "jsonSchema", supported: true },
    { name: "sessionId", supported: true },
    { name: "tools", supported: true },
    { name: "disableWebSearch", supported: true },
    { name: "xSearch", supported: true },
    { name: "imageGeneration", supported: true },
    { name: "videoGeneration", supported: true }
  ],
  warnings: [
    {
      code: "grok_x_search_experimental",
      message: "Grok X search is Experimental and requires exact opt-in plus bounded request and structured X-source validation."
    }
  ]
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
    "web_search",
    // Product path: Grok Build Imagine tools via headless agent (image_gen / image_edit / image_to_video).
    "generate_image",
    "edit_image",
    "generate_video"
  ],
  experimental: ["x_search", "image_input", "sandbox", "review", "multi_agent"],
  gated: {
    edit_video: "Video-edit has no stable headless product path yet.",
    ephemeral_request: "External-process crash containment is not verified."
  },
  catalogOnlyExperimental: FOLLOW_ON_CATALOG_OPERATIONS,
  outOfScope: COMMON_OUT_OF_SCOPE_OPERATIONS,
  sideEffects: {
    request: "external_write",
    stream: "workspace_write",
    structured_request: "workspace_write",
    continue_session: "workspace_write",
    fork_session: "workspace_write",
    x_search: "read_only",
    generate_image: "external_write",
    edit_image: "external_write",
    generate_video: "external_write",
    edit_video: "external_write"
  }
});

export const grokOperationDescriptors = baseGrokOperationDescriptors.map(descriptor => {
  if (descriptor.operationId === "grok.x_search") {
    return OperationDescriptorSchema.parse({
      ...descriptor,
      disposition: "exposed"
    });
  }
  return descriptor;
});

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
