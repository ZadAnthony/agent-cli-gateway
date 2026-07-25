import { sanitizationPolicyFor } from "./allowlist.js";
import {
  SanitizationError,
  redactKnownSecrets,
  type KnownSecretSet
} from "./redact.js";

export { SanitizationError } from "./redact.js";

function requirePlainObject(input: unknown): Record<string, unknown> {
  if (!input || Array.isArray(input) || typeof input !== "object") {
    throw new SanitizationError("invalid_sanitization_input", "provider envelope must be a plain object");
  }
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new SanitizationError("invalid_sanitization_input", "provider envelope must be a plain object");
  }
  return input as Record<string, unknown>;
}

export function sanitizeProviderEnvelope(
  operationId: string,
  input: unknown,
  secrets: KnownSecretSet
): Record<string, unknown> {
  const policy = sanitizationPolicyFor(operationId);
  if (!policy) throw new SanitizationError("unknown_operation", `no public allowlist for ${operationId}`);
  const source = requirePlainObject(input);
  const output: Record<string, unknown> = {};
  for (const field of policy.publicFields) {
    if (!Object.hasOwn(source, field)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, field);
    if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string") {
      throw new SanitizationError("invalid_public_field", `${operationId}.${field} must be a string`);
    }
    if (!policy.allowPublicText) continue;
    output[field] = descriptor.value;
  }
  return redactKnownSecrets(output, secrets);
}
