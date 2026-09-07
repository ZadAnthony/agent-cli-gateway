import type { ProviderModel } from "../types.js";

export function parseLineModels(provider: ProviderModel["provider"], stdout: string): ProviderModel[] {
  const seen = new Set<string>();
  const models: ProviderModel[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^[-*]\s*/, "")
      .replace(/^\d+[.)]\s*/, "");

    if (!line || /^(available|default|models?|logged in|current)/i.test(line)) {
      continue;
    }

    const id = line.split(/\s+/)[0]?.replace(/[,:]$/, "");
    if (!id || seen.has(id)) {
      continue;
    }

    seen.add(id);
    models.push({
      provider,
      id,
      displayName: line,
      isDefault: /\bdefault\b/i.test(line)
    });
  }

  return models;
}
