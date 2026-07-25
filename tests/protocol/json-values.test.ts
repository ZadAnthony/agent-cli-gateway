import { describe, expect, it } from "vitest";

import { BoundedLineFramer } from "../../src/protocol/framing.js";
import { parseConcatenatedJsonValues } from "../../src/protocol/jsonValues.js";

describe("parseConcatenatedJsonValues", () => {
  it("frames concatenated objects and arrays without being confused by quoted braces", () => {
    const input = String.raw`{"message":"a } brace and a \" quote","nested":{"items":[1,2]}}[{"text":"[not depth]"}]`;
    expect(parseConcatenatedJsonValues(input)).toEqual([
      { message: "a } brace and a \" quote", nested: { items: [1, 2] } },
      [{ text: "[not depth]" }]
    ]);
  });

  it("supports every top-level JSON value and surrounding whitespace", () => {
    expect(parseConcatenatedJsonValues("  true false null -12.5e+2 \"text\" {} []  ")).toEqual([
      true, false, null, -1250, "text", {}, []
    ]);
  });

  it("rejects log prefixes, trailing garbage, incomplete values, and invalid escapes", () => {
    expect(() => parseConcatenatedJsonValues("log: {\"ok\":true}")).toThrow("protocol_incompatible");
    expect(() => parseConcatenatedJsonValues("{\"ok\":true} trailing")).toThrow("protocol_incompatible");
    expect(() => parseConcatenatedJsonValues("{\"ok\":true")).toThrow("protocol_incompatible");
    expect(() => parseConcatenatedJsonValues(String.raw`{"bad":"\x"}`)).toThrow("protocol_incompatible");
    expect(() => parseConcatenatedJsonValues("01")).toThrow("protocol_incompatible");
    expect(() => parseConcatenatedJsonValues("\u00a0{}")) .toThrow("protocol_incompatible");
  });

  it("enforces byte, depth, and value-count bounds before returning parsed data", () => {
    expect(() => parseConcatenatedJsonValues("{}", { maxBytes: 1 })).toThrow("output_overflow");
    expect(() => parseConcatenatedJsonValues("[[[]]]", { maxDepth: 2 })).toThrow("protocol_incompatible");
    expect(() => parseConcatenatedJsonValues("{}{}{}", { maxValues: 2 })).toThrow("output_overflow");
  });
});

describe("BoundedLineFramer", () => {
  it("bounds the current frame buffer rather than cumulative healthy throughput", () => {
    const framer = new BoundedLineFramer({ maxFrameBytes: 32, maxBufferedBytes: 32 });
    for (let index = 0; index < 1_000; index += 1) {
      expect(framer.push(`{"n":${index % 10}}\n`)).toEqual([`{"n":${index % 10}}`]);
    }
    expect(framer.finish()).toEqual([]);
  });

  it("still rejects an oversized current unterminated frame", () => {
    const framer = new BoundedLineFramer({ maxFrameBytes: 8, maxBufferedBytes: 8 });
    expect(() => framer.push("123456789")).toThrow("output_overflow");
  });
});
