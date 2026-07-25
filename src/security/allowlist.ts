export interface SanitizationPolicy {
  publicFields: readonly string[];
  privateFields: readonly string[];
  allowPublicText: boolean;
}

const textPolicy = Object.freeze<SanitizationPolicy>({
  publicFields: Object.freeze(["text"]),
  privateFields: Object.freeze([
    "analysis", "auth", "authToken", "chainOfThought", "command", "credentials",
    "environment", "privateReasoning", "reasoning", "stderr", "stdout", "thought", "token"
  ]),
  allowPublicText: true
});

const reviewPolicy = Object.freeze<SanitizationPolicy>({
  publicFields: Object.freeze(["review"]),
  privateFields: textPolicy.privateFields,
  allowPublicText: true
});

const policies: Readonly<Record<string, SanitizationPolicy>> = Object.freeze({
  "agy.request": textPolicy,
  "agy.resume_session": textPolicy,
  "agy.text": textPolicy,
  "claude.request": textPolicy,
  "claude.structured_request": textPolicy,
  "claude.text": textPolicy,
  "codex.fork_session": textPolicy,
  "codex.request": textPolicy,
  "codex.review": reviewPolicy,
  "codex.text": textPolicy,
  "grok.request": textPolicy,
  "grok.text": textPolicy,
  "grok.x_search": textPolicy
});

export function sanitizationPolicyFor(operationId: string): SanitizationPolicy | undefined {
  return policies[operationId];
}
