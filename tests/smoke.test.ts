import { describe, expect, it } from "vitest";

import { server, sessionStore } from "../src/index.js";
import { createGatewayServer } from "../src/server.js";

describe("server bootstrap", () => {
  it("exports an MCP server instance", () => {
    expect(server).toBeDefined();
    expect(sessionStore).toBeDefined();
  });

  it("creates a configured gateway server through the factory", () => {
    const gateway = createGatewayServer();
    expect(gateway.server).toBeDefined();
    expect(gateway.sessionStore).toBeDefined();
    expect(gateway.config.providers.codex.binary).toBe("codex");
  });
});
