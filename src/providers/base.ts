import type {
  CompletedProcess,
  PreparedCommand,
  ProviderCapabilities,
  ProviderHealth,
  ProviderModel,
  ProviderWarning
} from "../types.js";
import type { ProviderId } from "../contracts/index.js";
export type CommandRunner = (command: PreparedCommand) => Promise<CompletedProcess>;

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly executable: string;
  probe(): Promise<ProviderHealth>;
  capabilities(): ProviderCapabilities;
  listModels(): Promise<ProviderModel[]>;
}

export interface ProviderAdapterOptions {
  executable?: string;
  cwd?: string;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  runner?: CommandRunner;
}

export interface ProviderDefinition {
  id: ProviderId;
  executable: string;
  versionArgs: string[];
  modelArgs?: string[];
  capabilities: ProviderCapabilities;
  parseModels?: (stdout: string) => ProviderModel[];
  unsupportedModelWarning?: ProviderWarning;
}
