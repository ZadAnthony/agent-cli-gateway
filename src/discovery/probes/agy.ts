import type { ProviderModel } from "../../types.js";
import type { ProviderProbePlan } from "../types.js";

export function agyProbePlan(executable = "agy"): ProviderProbePlan {
  return {
    provider: "agy",
    executable,
    commands: [
      { kind: "command", provider: "agy", probeId: "version", networkDomain: "local", argv: ["--version"] },
      { kind: "command", provider: "agy", probeId: "models", networkDomain: "provider_control", argv: ["models"] },
      { kind: "command", provider: "agy", probeId: "help", networkDomain: "local", argv: ["--help"] }
    ],
    nativeControls: []
  };
}

// Positive compatibility grammars derived from observed `agy models`
// catalogs. The canonical-ID grammar is intentionally limited to the three
// live families and their observed version/tier shapes. Unknown families stay
// unavailable until reviewed; arbitrary printable status text is never a model.
const AGY_DISPLAY_MODEL_SELECTOR = /^(?:Gemini \d+(?:\.\d+)* (?:Flash|Pro) \((?:Low|Medium|High)\)|Claude (?:Sonnet|Opus) \d+(?:\.\d+)* \(Thinking\)|GPT-OSS \d+B \((?:Low|Medium|High)\))$/u;
const AGY_CANONICAL_MODEL_ID = /^(?:gemini-\d+(?:\.\d+)*-(?:flash|pro)-(?:low|medium|high)|claude-(?:sonnet|opus)-\d+-\d+(?:-thinking)?|gpt-oss-\d+b-(?:low|medium|high))$/u;

function isAgyModelSelector(value: string): boolean {
  return AGY_DISPLAY_MODEL_SELECTOR.test(value) || AGY_CANONICAL_MODEL_ID.test(value);
}

export function parseAgyModels(stdout: string): ProviderModel[] {
  const seen = new Set<string>();
  const models: ProviderModel[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const selector = rawLine
      .trim()
      .replace(/^[-*]\s*/, "")
      .replace(/^\d+[.)]\s*/, "")
      .replace(/\s+/g, " ");

    if (!isAgyModelSelector(selector) || seen.has(selector)) {
      continue;
    }

    seen.add(selector);
    models.push({
      provider: "agy",
      id: selector,
      displayName: selector
    });
  }

  return models;
}
