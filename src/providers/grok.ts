import { z } from "zod";

import {
  COMMON_OUT_OF_SCOPE_OPERATIONS,
  FOLLOW_ON_CATALOG_OPERATIONS,
  defineProviderCapabilityFloor
} from "../capabilities/descriptors.js";
import { OperationDescriptorSchema } from "../contracts/index.js";
import type { PreparedCommand, ProviderCapabilities } from "../types.js";
import type { ProviderAdapterOptions } from "./base.js";
import {
  createGrokAcpDriver,
  type CreateGrokAcpDriverOptions
} from "./drivers/grok/acp.js";
import {
  createGrokHeadlessDriver,
  type CreateGrokHeadlessDriverOptions
} from "./drivers/grok/headless.js";
import { createGrokAcpDescriptor, createGrokHeadlessDescriptor } from "./drivers/grok/descriptor.js";
import type { ProviderDriver } from "./drivers/types.js";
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
    "acp_driver",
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

const ACP_PREFERRED_OPERATIONS = new Set([
  "grok.request", "grok.stream", "grok.structured_request",
  "grok.resume_session", "grok.continue_session", "grok.capture_session", "grok.workspace"
]);

export const grokOperationDescriptors = baseGrokOperationDescriptors.map(descriptor => {
  if (descriptor.operationId === "grok.x_search") {
    return OperationDescriptorSchema.parse({
      ...descriptor,
      disposition: "exposed"
    });
  }
  if (descriptor.operationId === "grok.acp_driver") {
    return OperationDescriptorSchema.parse({ ...descriptor, driverIds: ["grok.acp"] });
  }
  if (descriptor.operationId === "grok.stream") {
    return OperationDescriptorSchema.parse({ ...descriptor, driverIds: ["grok.acp"] });
  }
  if (ACP_PREFERRED_OPERATIONS.has(descriptor.operationId)) {
    return OperationDescriptorSchema.parse({ ...descriptor, driverIds: ["grok.acp", "grok.headless"] });
  }
  return descriptor;
});

const GrokXSearchOutputSchema = JSON.stringify({
  type: "object",
  additionalProperties: false,
  properties: {
    query: { type: "string" },
    canSearchX: { type: "boolean" },
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: true,
        properties: {
          author: { type: "string" },
          text: { type: "string" },
          url: { type: "string" },
          timestamp: { type: "string" }
        },
        required: ["text"]
      }
    },
    notes: { type: "string" }
  },
  required: ["query", "canSearchX", "results"]
});

export interface GrokV1DriverOptions {
  acp?: CreateGrokAcpDriverOptions;
  headless?: CreateGrokHeadlessDriverOptions;
}

export interface GrokV1PreselectionInput {
  operationId: string;
  modelPolicy: "exact" | "provider_default";
  requestedModel?: string;
}

const GROK_ACP_PRESELECTABLE = new Set([
  "grok.request", "grok.stream", "grok.structured_request", "grok.resume_session",
  "grok.continue_session", "grok.capture_session", "grok.workspace", "grok.acp_driver"
]);
const GROK_HEADLESS_PRESELECTABLE = new Set([
  "grok.request", "grok.structured_request", "grok.exact_model", "grok.resume_session",
  "grok.continue_session", "grok.capture_session", "grok.fork_session", "grok.workspace",
  "grok.web_search", "grok.x_search"
]);

/** Pure route-time hard filter. It never executes or retries another driver. */
export function preselectGrokV1DriverId(
  options: GrokV1DriverOptions,
  input: GrokV1PreselectionInput
): "grok.acp" | "grok.headless" {
  const requestedModel = input.requestedModel?.trim();
  if (input.modelPolicy === "exact" && !requestedModel) throw new Error("model_binding_unverifiable: exact model is missing");
  const acpDescriptor = options.acp === undefined
    ? undefined
    : createGrokAcpDescriptor(options.acp.evidence);
  const acpOperation = acpDescriptor?.operations.find(operation => operation.operationId === input.operationId);
  const acpEligible = options.acp !== undefined && GROK_ACP_PRESELECTABLE.has(input.operationId) &&
    acpOperation?.disposition === "exposed" &&
    // ACP cannot select a model per turn. A provider-default selection
    // preference therefore uses headless when one was requested, instead of
    // silently ignoring it on ACP.
    (input.modelPolicy === "provider_default"
      ? !requestedModel
      : requestedModel === options.acp.evidence.modelState.currentModelId);
  if (acpEligible) return "grok.acp";
  const headlessDescriptor = options.headless === undefined
    ? undefined
    : createGrokHeadlessDescriptor(options.headless.evidence);
  const headlessOperation = headlessDescriptor?.operations.find(operation => operation.operationId === input.operationId);
  if (options.headless !== undefined && GROK_HEADLESS_PRESELECTABLE.has(input.operationId) &&
      headlessOperation?.disposition === "exposed") {
    return "grok.headless";
  }
  throw new Error("capability_unavailable: no Grok v1 driver satisfies the bound route");
}

export interface GrokProviderOptions extends ProviderAdapterOptions {
  /** Task 17 owns common-runtime activation; Task 15 drivers require explicit injection. */
  v1?: GrokV1DriverOptions;
}

export class GrokProvider extends StaticProviderAdapter {
  readonly v1Drivers?: readonly ProviderDriver[];

  constructor(options: GrokProviderOptions = {}) {
    const { v1, ...adapterOptions } = options;
    super(
      {
        id: "grok",
        executable: "grok",
        versionArgs: ["--version"],
        modelArgs: ["models"],
        capabilities,
        parseModels: stdout => parseLineModels("grok", stdout)
      },
      adapterOptions
    );

    if (v1) {
      const drivers: ProviderDriver[] = [];
      if (v1.acp) drivers.push(createGrokAcpDriver(v1.acp));
      if (v1.headless) drivers.push(createGrokHeadlessDriver(v1.headless));
      this.v1Drivers = Object.freeze(drivers);
    }
  }

  prepareRequest(input: unknown): PreparedCommand {
    const request = GrokRequestSchema.parse(input);
    const argv = ["-p", request.prompt];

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

    if (request.disableWebSearch) {
      argv.push("--disable-web-search");
    }

    return this.makeRequestCommand(argv, request.outputFormat ?? "plain");
  }

  prepareXSearch(input: unknown): PreparedCommand {
    const request = GrokXSearchSchema.parse(input);
    const limit = request.limit ?? 10;
    const prompt = [
      "Use Grok's native X/Twitter search capability to answer this query.",
      "Return only data that is grounded in X/Twitter search results.",
      `Query: ${request.query}`,
      `Maximum results: ${limit}`,
      "For each result, include author, text, url, and timestamp when available.",
      "Set canSearchX to true only if you actually searched X/Twitter."
    ].join("\n");

    return this.makeRequestCommand(
      ["-p", prompt, "--output-format", "json", "--json-schema", GrokXSearchOutputSchema],
      "json"
    );
  }
}

export const GrokRequestSchema = z.object({
  prompt: z.string().min(1),
  outputFormat: z.enum(["plain", "json", "streaming-json"]).optional(),
  jsonSchema: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  continueLatest: z.boolean().optional(),
  disableWebSearch: z.boolean().optional()
}).strict().refine(input => !(input.sessionId && input.continueLatest), {
  message: "sessionId and continueLatest are mutually exclusive",
  path: ["continueLatest"]
});

export const GrokXSearchSchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().min(1).max(25).optional()
}).strict();
