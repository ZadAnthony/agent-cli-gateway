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
  createCodexAppServerDriver,
  type CreateCodexAppServerDriverOptions
} from "./drivers/codex/appServer.js";
import {
  createCodexExecReviewDriver,
  type CodexExecReviewDriverOptions
} from "./drivers/codex/exec.js";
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
    review: true,
    imageGeneration: true
  },
  fields: [
    { name: "prompt", supported: true },
    { name: "outputSchema", supported: false, reason: "The native flag requires a schema file; the built-in product assembly has no accepted safe materialization binding." },
    { name: "sandbox", supported: false, reason: "Sandbox strength is selected from the normalized execution policy, not caller-provided CLI flags." },
    { name: "images", supported: true },
    { name: "imageGeneration", supported: true },
    { name: "review", supported: true },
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
    "resume_session",
    "fork_session",
    "review",
    "generate_image"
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
    review: "workspace_write",
    generate_image: "external_write"
  }
});

export const codexOperationDescriptors = baseCodexOperationDescriptors.map(descriptor =>
  descriptor.operationId === "codex.app_server_driver"
    ? OperationDescriptorSchema.parse({ ...descriptor, driverIds: ["codex.app_server"] })
    : descriptor
);

export interface CodexV1DriverOptions {
  execReview?: CodexExecReviewDriverOptions;
  appServer?: CreateCodexAppServerDriverOptions;
}

export interface CodexProviderOptions extends ProviderAdapterOptions {
  /**
   * Task 14 drivers remain inert until exact build evidence and lifecycle-owning
   * runtimes are explicitly injected. Task 17 owns common runtime activation.
   */
  v1?: CodexV1DriverOptions;
}

export class CodexProvider extends StaticProviderAdapter {
  readonly v1Drivers?: readonly ProviderDriver[];

  constructor(options: CodexProviderOptions = {}) {
    const { v1, ...adapterOptions } = options;
    super(
      {
        id: "codex",
        executable: "codex",
        versionArgs: ["--version"],
        modelArgs: ["debug", "models"],
        capabilities,
        parseModels: stdout => parseJsonModels("codex", stdout)
      },
      adapterOptions
    );

    if (v1) {
      const drivers: ProviderDriver[] = [];
      if (v1.execReview) drivers.push(createCodexExecReviewDriver(v1.execReview));
      if (v1.appServer) drivers.push(createCodexAppServerDriver(v1.appServer));
      this.v1Drivers = Object.freeze(drivers);
    }
  }

  prepareRequest(input: unknown): PreparedCommand {
    const request = CodexRequestSchema.parse(input);
    const argv = ["exec"];

    if (request.json) {
      argv.push("--json");
    }

    argv.push("--sandbox", request.sandboxMode ?? "read-only");

    if (request.outputSchema) {
      argv.push("--output-schema", request.outputSchema);
    }

    if (request.workingDir) {
      argv.push("-C", request.workingDir);
    }

    for (const dir of request.addDir ?? []) {
      argv.push("--add-dir", dir);
    }

    for (const image of request.images ?? []) {
      argv.push("-i", image);
    }

    argv.push(request.prompt);

    const command = this.makeRequestCommand(argv, request.json ? "jsonl" : "text");
    if (request.workingDir) {
      command.cwd = request.workingDir;
    }
    return command;
  }

  prepareReview(input: unknown): PreparedCommand {
    const request = CodexReviewSchema.parse(input);
    const argv = ["review"];

    if (request.uncommitted) {
      argv.push("--uncommitted");
    }
    if (request.base) {
      argv.push("--base", request.base);
    }
    if (request.commit) {
      argv.push("--commit", request.commit);
    }
    if (request.title) {
      argv.push("--title", request.title);
    }
    if (request.prompt) {
      argv.push(request.prompt);
    }

    const command = this.makeRequestCommand(argv, "text");
    if (request.workingDir) {
      command.cwd = request.workingDir;
    }
    return command;
  }

  prepareForkSession(input: unknown): PreparedCommand {
    const request = CodexForkSessionSchema.parse(input);
    const argv = ["fork"];

    if (request.forkLast) {
      argv.push("--last");
    } else {
      if (!request.sessionId) {
        throw new Error("sessionId is required when forkLast is false");
      }
      argv.push(request.sessionId);
    }
    argv.push(request.prompt);

    const command = this.makeRequestCommand(argv, "text");
    if (request.workingDir) command.cwd = request.workingDir;
    return command;
  }
}

export const CodexRequestSchema = z.object({
  prompt: z.string().min(1),
  json: z.boolean().optional(),
  sandboxMode: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
  outputSchema: z.string().min(1).optional(),
  workingDir: z.string().min(1).optional(),
  addDir: z.array(z.string().min(1)).optional(),
  images: z.array(z.string().min(1)).optional(),
  fullAuto: z.boolean().optional()
}).strict();

export const CodexReviewSchema = z.object({
  prompt: z.string().min(1).optional(),
  uncommitted: z.boolean().optional(),
  base: z.string().min(1).optional(),
  commit: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  workingDir: z.string().min(1).optional()
}).strict();

export const CodexForkSessionSchema = z
  .object({
    prompt: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    forkLast: z.boolean().optional(),
    workingDir: z.string().min(1).optional()
  })
  .strict()
  .refine(input => Boolean(input.sessionId) !== Boolean(input.forkLast), {
    message: "exactly one of sessionId or forkLast is required",
    path: ["sessionId"]
  });
