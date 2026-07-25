import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { loadGatewayConfig, type LoadedGatewayConfig } from "./config/load.js";
import type { NormalizedGatewayConfig } from "./config/schema.js";
import { createGatewayServer, type GatewayServer } from "./server.js";

const gateway = createGatewayServer();

export const server = gateway.server;
export const sessionStore = gateway.sessionStore;

export interface IndexMainDependencies {
  loadConfig: () => Promise<LoadedGatewayConfig>;
  createRuntime: (options: { config: NormalizedGatewayConfig }) => GatewayServer;
  createTransport: () => Transport;
}

const defaultMainDependencies: IndexMainDependencies = {
  loadConfig: () => loadGatewayConfig(),
  createRuntime: options => createGatewayServer(options),
  createTransport: () => new StdioServerTransport()
};

export async function main(dependencies: IndexMainDependencies = defaultMainDependencies): Promise<void> {
  const loaded = await dependencies.loadConfig();
  const runtime = dependencies.createRuntime({ config: loaded.config });
  await runtime.startup();
  try {
    await runtime.server.connect(dependencies.createTransport());
  } catch (error) {
    try { await runtime.close(); } catch { /* Preserve the transport connection error. */ }
    throw error;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
