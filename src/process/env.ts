/**
 * Environment inheritance for provider CLI child processes.
 *
 * Default is deny-by-default: do NOT pass the full parent shell env (secrets,
 * IDE tokens, proxy noise). Only allow:
 * 1) basic process identity / path / temp dirs
 * 2) a curated list of provider-auth keys that host CLIs actually need
 *
 * Interactive `agy` / `claude` / `codex` in a login shell often "just work"
 * because the shell has GEMINI_API_KEY / OPENAI_API_KEY / etc. Gateway must
 * re-pass those explicitly or the CLI falls back to OAuth and prints
 * "Authentication required".
 */

const BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  // Locale / terminal — some CLIs assume these exist.
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  // macOS keychain / user session helpers used by some credential stores.
  "SSH_AUTH_SOCK"
] as const;

/** Curated host-CLI auth / endpoint keys (values never logged by Gateway). */
const PROVIDER_AUTH_ENV_KEYS = [
  // Google / Antigravity (agy) / Gemini
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_AUTH_ACCESS_TOKEN",
  "CLOUDSDK_CORE_PROJECT",
  // Anthropic / Claude Code
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  // OpenAI / Codex
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "CODEX_API_KEY",
  // xAI / Grok
  "XAI_API_KEY",
  "GROK_API_KEY"
] as const;

export const INHERITED_ENV_KEYS: readonly string[] = Object.freeze([
  ...BASE_ENV_KEYS,
  ...PROVIDER_AUTH_ENV_KEYS
]);

export function buildChildEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const key of INHERITED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined && value !== "") {
      env[key] = value;
    }
  }

  return {
    ...env,
    ...overrides
  };
}
