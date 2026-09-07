import { defineProviderOperations } from "../capabilities/descriptors.js";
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

export const grokOperationDescriptors = defineProviderOperations("grok", "grok.headless", {
  request: "external_write",
  resume_session: "external_write"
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
