import { describe, expect, it } from "vitest";

import { CLIENT_SMOKE_SERVER_ENV } from "../src/verification/clientSmoke.js";

describe("hermetic ambient smoke flags", () => {
  it("imports the smoke module without activating its server mode", () => {
    expect(process.env[CLIENT_SMOKE_SERVER_ENV]).toBeUndefined();
    expect(process.env.AGENT_CLI_GATEWAY_SMOKE_STATE_DIR).toBeUndefined();
    expect(process.env.AGENT_CLI_GATEWAY_SMOKE_LEDGER).toBeUndefined();
    expect(process.env.AGENT_CLI_GATEWAY_SMOKE_CWD).toBeUndefined();
  });
});
