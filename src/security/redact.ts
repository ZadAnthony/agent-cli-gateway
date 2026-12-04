export type SanitizationErrorCode =
  | "invalid_sanitization_input"
  | "invalid_public_field"
  | "unknown_operation";

export class SanitizationError extends Error {
  constructor(readonly code: SanitizationErrorCode, message: string = code, options?: ErrorOptions) {
    super(message, options);
    this.name = "SanitizationError";
  }
}

export interface KnownSecretSet {
  readonly values: readonly string[];
}

export function knownSecrets(values: readonly string[]): KnownSecretSet {
  if (!Array.isArray(values) || values.some(value => typeof value !== "string")) {
    throw new SanitizationError("invalid_sanitization_input", "known secrets must be strings");
  }
  return Object.freeze({
    values: Object.freeze([...new Set(values.filter(Boolean))].sort((left, right) => right.length - left.length))
  });
}

function redactText(value: string, secrets: KnownSecretSet): string {
  let output = value;
  for (const secret of secrets.values) output = output.split(secret).join("[REDACTED]");
  return output;
}

function cloneAndRedact(value: unknown, secrets: KnownSecretSet, seen: Set<object>, path: string): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return redactText(value, secrets);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new SanitizationError("invalid_sanitization_input", `non-finite number at ${path}`);
    return value;
  }
  if (typeof value !== "object") {
    throw new SanitizationError("invalid_sanitization_input", `non-JSON value at ${path}`);
  }
  if (seen.has(value)) throw new SanitizationError("invalid_sanitization_input", `cyclic value at ${path}`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0 ||
          Object.keys(value).some(key => !/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= value.length)) {
        throw new SanitizationError("invalid_sanitization_input", `non-JSON array property at ${path}`);
      }
      const output: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) throw new SanitizationError("invalid_sanitization_input", `sparse array at ${path}`);
        output.push(cloneAndRedact(value[index], secrets, seen, `${path}[${index}]`));
      }
      return output;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new SanitizationError("invalid_sanitization_input", `non-plain object at ${path}`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new SanitizationError("invalid_sanitization_input", `symbol key at ${path}`);
    }
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) {
        throw new SanitizationError("invalid_sanitization_input", `accessor at ${path}.${key}`);
      }
      if (descriptor.value === undefined) continue;
      const redactedKey = redactText(key, secrets);
      if (Object.hasOwn(output, redactedKey)) {
        throw new SanitizationError("invalid_sanitization_input", `redacted key collision at ${path}`);
      }
      output[redactedKey] = cloneAndRedact(descriptor.value, secrets, seen, `${path}.${key}`);
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

export const DIAGNOSTIC_SUMMARY_MAX_CHARS = 240;

const ENV_SECRET_KEY_PATTERN = /(?:^|_)(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|TOKEN|PRIVATE_KEY)(?:_|$)/u;
const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/gu;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]+/gu;
const INLINE_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu,
  /\b(?:sk|xai|gsk|ghp|gho|glpat)-[A-Za-z0-9._-]{8,}/gu,
  /\bAIza[A-Za-z0-9_-]{16,}/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/gu
];

export function collectEnvSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && value.length >= 6 && ENV_SECRET_KEY_PATTERN.test(key)) {
      values.push(value);
    }
  }
  return values;
}

export function scrubInlineTokens(text: string): string {
  let output = text.replace(INLINE_TOKEN_PATTERNS[0]!, "$1[REDACTED]");
  for (let index = 1; index < INLINE_TOKEN_PATTERNS.length; index += 1) {
    output = output.replace(INLINE_TOKEN_PATTERNS[index]!, "[REDACTED]");
  }
  return output;
}

export function normalizeDiagnosticLine(text: string): string {
  return text
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_CHAR_PATTERN, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function boundDiagnosticText(text: string, maxChars = DIAGNOSTIC_SUMMARY_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 3)}...`;
}

export function sanitizeDiagnosticText(
  text: string,
  extraSecrets: readonly string[] = [],
  maxChars = DIAGNOSTIC_SUMMARY_MAX_CHARS
): string {
  const secrets = knownSecrets([...extraSecrets, ...collectEnvSecrets()]);
  const normalized = normalizeDiagnosticLine(text);
  const redacted = scrubInlineTokens(redactKnownSecrets(normalized, secrets));
  return boundDiagnosticText(redacted, maxChars);
}

export function redactKnownSecrets<T>(value: T, secrets: KnownSecretSet): T {
  return cloneAndRedact(value, secrets, new Set(), "$") as T;
}
