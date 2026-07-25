import type {
  CompletedProcess,
  PreparedCommand,
  ProviderCapabilities,
  ProviderHealth,
  ProviderModel,
  ProviderWarning
} from "../types.js";
import type { ProviderId } from "../contracts/index.js";
import type { ProviderDriver } from "./drivers/types.js";

export type CommandRunner = (command: PreparedCommand) => Promise<CompletedProcess>;

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly executable: string;
  readonly v1Drivers?: readonly ProviderDriver[];
  probe(): Promise<ProviderHealth>;
  capabilities(): ProviderCapabilities;
  listModels(): Promise<ProviderModel[]>;
  prepareRequest(input: unknown): PreparedCommand;
  prepareStructuredRequest?(input: unknown): PreparedCommand;
  prepareReview?(input: unknown): PreparedCommand;
  prepareForkSession?(input: unknown): PreparedCommand;
  prepareResumeConversation?(input: unknown): PreparedCommand;
  prepareXSearch?(input: unknown): PreparedCommand;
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
