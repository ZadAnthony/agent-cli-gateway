import { z } from "zod";

import {
  COMMON_OUT_OF_SCOPE_OPERATIONS,
  FOLLOW_ON_CATALOG_OPERATIONS,
  defineProviderCapabilityFloor
} from "../capabilities/descriptors.js";
import { OperationDescriptorSchema } from "../contracts/index.js";
import type { PreparedCommand, ProviderCapabilities } from "../types.js";
import { StaticProviderAdapter } from "./shared.js";
import type { ProviderAdapterOptions } from "./base.js";
import {
  createClaudeHeadlessDriver,
  type ClaudeHeadlessDriverOptions
} from "./drivers/claude/headless.js";
import {
  createClaudeMcpDriver,
  type CreateClaudeMcpDriverOptions
} from "./drivers/claude/mcp.js";
import type { ProviderDriver } from "./drivers/types.js";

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
    "structured_request",
    "exact_model",
    "resume_session",
    "continue_session",
    "capture_session",
    "fork_session",
    "workspace"
  ],
  experimental: ["web_search", "image_input", "ultrareview", "native_mcp_driver"],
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
    structured_request: "workspace_write",
    continue_session: "workspace_write",
    fork_session: "workspace_write",
    ultrareview: "workspace_write"
  }
});

export const claudeOperationDescriptors = baseClaudeOperationDescriptors.map(descriptor =>
  descriptor.operationId === "claude.native_mcp_driver"
    ? OperationDescriptorSchema.parse({ ...descriptor, driverIds: ["claude.mcp"] })
    : descriptor
);

export interface ClaudeV1DriverOptions {
  headless?: ClaudeHeadlessDriverOptions;
  mcp?: CreateClaudeMcpDriverOptions;
}

export interface ClaudeProviderOptions extends ProviderAdapterOptions {
  /**
   * v1 drivers are deliberately opt-in until accepted build/protocol evidence
   * and a lifecycle-owning runtime are supplied by a later integration task.
   */
  v1?: ClaudeV1DriverOptions;
}

export class ClaudeProvider extends StaticProviderAdapter {
  readonly v1Drivers?: readonly ProviderDriver[];

  constructor(options: ClaudeProviderOptions = {}) {
    const { v1, ...adapterOptions } = options;
    super(
      {
        id: "claude",
        executable: "claude",
        versionArgs: ["--version"],
        capabilities
      },
      adapterOptions
    );

    if (v1) {
      const drivers: ProviderDriver[] = [];
      if (v1.headless) drivers.push(createClaudeHeadlessDriver(v1.headless));
      if (v1.mcp) drivers.push(createClaudeMcpDriver(v1.mcp));
      this.v1Drivers = Object.freeze(drivers);
    }
  }

  prepareRequest(input: unknown): PreparedCommand {
    const request = ClaudeRequestSchema.parse(input);
    const argv = ["-p"];

    if (request.outputFormat) {
      argv.push("--output-format", request.outputFormat);
    }

    if (request.jsonSchema) {
      argv.push("--json-schema", request.jsonSchema);
    }

    if (request.sessionId) {
      argv.push("--session-id", request.sessionId);
    }

    if (request.continueLatest) {
      argv.push("--continue");
    }

    for (const dir of request.addDir ?? []) {
      argv.push("--add-dir", dir);
    }

    argv.push(request.prompt);

    return this.makeRequestCommand(argv, request.outputFormat ?? "text");
  }

  prepareStructuredRequest(input: unknown): PreparedCommand {
    const request = ClaudeStructuredRequestSchema.parse(input);
    return this.prepareRequest({
      ...request,
      outputFormat: "json"
    });
  }
}

const ClaudeRequestBaseSchema = z.object({
  prompt: z.string().min(1),
  outputFormat: z.enum(["text", "json", "stream-json"]).optional(),
  jsonSchema: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  continueLatest: z.boolean().optional(),
  addDir: z.array(z.string().min(1)).optional()
}).strict();

export const ClaudeRequestSchema = ClaudeRequestBaseSchema.refine(input => !(input.sessionId && input.continueLatest), {
  message: "sessionId and continueLatest are mutually exclusive",
  path: ["continueLatest"]
});

export const ClaudeStructuredRequestSchema = ClaudeRequestBaseSchema.extend({
  jsonSchema: z.string().min(1)
}).refine(input => !(input.sessionId && input.continueLatest), {
  message: "sessionId and continueLatest are mutually exclusive",
  path: ["continueLatest"]
});
