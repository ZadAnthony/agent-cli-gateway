import Ajv from "ajv";
import { describe, expect, it } from "vitest";

import {
  callControlTool,
  controlToolDefinitions,
  type ControlToolServices,
  type GatewayStatus
} from "../src/tools/controlTools.js";

const status: GatewayStatus = {
  version: "0.4.0",
  transport: "stdio",
  stateStore: "sqlite",
  revisions: {
    discovery: "discovery-rev-1",
    capability: "capability-rev-1",
    router: "router-rev-1",
    policy: "policy-rev-1"
  },
  diagnostics: {
    ready: true,
    eligibleProviders: ["claude"],
    verifiedExecutionDriverCount: 1,
    verifiedExecutionProviders: ["claude"],
    availability: "available",
    matrixRevision: "matrix-rev-1"
  }
};

const services: ControlToolServices = { status: () => status, requestId: () => "request-1" };

function payload(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("control tools", () => {
  it("declares gateway_status as the only control tool", () => {
    const definitions = controlToolDefinitions();
    expect(definitions.map(tool => tool.name)).toEqual(["gateway_status"]);
    expect(definitions[0]!.inputSchema).toMatchObject({ additionalProperties: false });
    expect(definitions[0]!.outputSchema).toBeDefined();
  });

  it("returns the current status through the canonical envelope", async () => {
    const result = await callControlTool("gateway_status", {}, services);
    expect(payload(result)).toMatchObject({
      contractVersion: "1.0",
      requestId: "request-1",
      operation: "gateway_status",
      ok: true,
      value: status
    });
  });

  it("validates the result against the declared output schema", async () => {
    const definition = controlToolDefinitions()[0]!;
    const result = await callControlTool("gateway_status", {}, services);
    const ajv = new Ajv({ strict: false });
    expect(ajv.validate(definition.outputSchema as object, payload(result))).toBe(true);
    expect(ajv.validate(definition.outputSchema as object, {
      ...payload(result),
      unexpectedEnvelope: true
    })).toBe(false);
  });

  it("rejects additional input fields", async () => {
    const result = await callControlTool("gateway_status", { unexpected: true }, services);
    expect(payload(result)).toMatchObject({ ok: false, code: "unsupported_field", phase: "validation" });
  });

  it("rejects an unknown control tool", async () => {
    const result = await callControlTool("capability_catalog", {}, services);
    expect(payload(result)).toMatchObject({ ok: false, code: "unsupported_field" });
  });

  it("reports a status failure without throwing", async () => {
    const failing: ControlToolServices = {
      status: () => { throw new Error("state store is unavailable"); },
      requestId: () => "request-2"
    };
    const result = await callControlTool("gateway_status", {}, failing);
    expect(payload(result)).toMatchObject({
      ok: false,
      code: "capability_unavailable",
      phase: "control",
      message: "state store is unavailable"
    });
  });
});
