import type { ProviderId } from "../types.js";
import { AgyProvider } from "./agy.js";
import type { ProviderAdapter, ProviderAdapterOptions } from "./base.js";
import { ClaudeProvider } from "./claude.js";
import { CodexProvider } from "./codex.js";
import { GrokProvider } from "./grok.js";
import { DriverRegistry } from "./drivers/registry.js";
import type { ProviderDriver } from "./drivers/types.js";

const providerConstructors = {
  claude: ClaudeProvider,
  codex: CodexProvider,
  grok: GrokProvider,
  agy: AgyProvider
} satisfies Record<ProviderId, new (options?: ProviderAdapterOptions) => ProviderAdapter>;

export const providerIds = Object.keys(providerConstructors) as ProviderId[];

export function getProvider(id: ProviderId, options: ProviderAdapterOptions = {}): ProviderAdapter {
  return new providerConstructors[id](options);
}

export function listProviders(options: ProviderAdapterOptions = {}): ProviderAdapter[] {
  return providerIds.map(id => getProvider(id, options));
}

export function createProviderDriverRegistry(drivers: readonly ProviderDriver[] = []): DriverRegistry {
  return new DriverRegistry(drivers);
}
