import { defineProviderOperations } from "../../capabilities/descriptors.js";

export const claudeOperationDescriptors = defineProviderOperations("claude", "claude.headless", {
  request: "workspace_write",
  resume_session: "workspace_write"
});

export const codexOperationDescriptors = defineProviderOperations("codex", "codex.exec_review", {
  request: "workspace_write",
  resume_session: "workspace_write"
});

export const grokOperationDescriptors = defineProviderOperations("grok", "grok.headless", {
  request: "external_write",
  resume_session: "external_write"
});

export const agyOperationDescriptors = defineProviderOperations("agy", "agy.headless", {
  request: "external_write",
  resume_session: "external_write"
});
