import { defineProviderOperations } from "../capabilities/descriptors.js";
import type { ProviderCapabilities } from "../types.js";
import type { ProviderAdapterOptions } from "./base.js";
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

export const codexOperationDescriptors = defineProviderOperations("codex", "codex.exec_review", {
  request: "workspace_write",
  resume_session: "workspace_write"
});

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
