import { StringDecoder } from "node:string_decoder";

export type ProtocolErrorCode =
  | "protocol_incompatible"
  | "timeout"
  | "cancelled"
  | "output_overflow"
  | "provider_failure";

export class ProtocolError extends Error {
  constructor(
    readonly code: ProtocolErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(`${code}: ${message}`);
    this.name = "ProtocolError";
  }
}

export interface LineFramerOptions {
  maxFrameBytes: number;
  maxBufferedBytes: number;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ProtocolError("protocol_incompatible", `${field} must be a positive integer`);
  }
  return value;
}

export class BoundedLineFramer {
  private readonly decoder = new StringDecoder("utf8");
  private readonly maxFrameBytes: number;
  private readonly maxBufferedBytes: number;
  private buffer = "";
  private ended = false;

  constructor(options: LineFramerOptions) {
    this.maxFrameBytes = positiveInteger(options.maxFrameBytes, "maxFrameBytes");
    this.maxBufferedBytes = positiveInteger(options.maxBufferedBytes, "maxBufferedBytes");
  }

  push(chunk: Buffer | string): string[] {
    if (this.ended) throw new ProtocolError("protocol_incompatible", "cannot append after framing ended");
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer += this.decoder.write(bytes);
    const lines: string[] = [];
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const raw = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (Buffer.byteLength(line, "utf8") > this.maxFrameBytes) {
        throw new ProtocolError("output_overflow", "protocol frame exceeded its byte cap");
      }
      if (line.trim()) lines.push(line);
    }
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxFrameBytes) {
      throw new ProtocolError("output_overflow", "unterminated protocol frame exceeded its byte cap");
    }
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxBufferedBytes) {
      throw new ProtocolError("output_overflow", "protocol stdout exceeded its buffered byte cap");
    }
    return lines;
  }

  finish(): string[] {
    if (this.ended) return [];
    this.ended = true;
    this.buffer += this.decoder.end();
    if (!this.buffer.trim()) {
      this.buffer = "";
      return [];
    }
    throw new ProtocolError("protocol_incompatible", "protocol stream ended with an unterminated frame");
  }
}
