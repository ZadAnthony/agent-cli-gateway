import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { buildChildEnv } from "../process/env.js";
import { BoundedLineFramer, ProtocolError } from "./framing.js";
import { assertJsonValue } from "./jsonValues.js";

const DEFAULT_INITIALIZE_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FRAME_BYTES = 256 * 1024;
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;
const DEFAULT_MAX_PENDING_REQUESTS = 256;
const DEFAULT_MAX_OUTBOUND_MESSAGES = 256;
const DEFAULT_MAX_OUTBOUND_BYTES = 1024 * 1024;
export const JSON_RPC_DEFAULT_TERMINATION_GRACE_MS = 100;
export const JSON_RPC_DEFAULT_GROUP_CLOSE_TIMEOUT_MS = 1_000;
/**
 * Worst-case default shutdown sequence: graceful group wait, forced group
 * close, then child close/stdio confirmation.
 */
export const JSON_RPC_DEFAULT_SHUTDOWN_BUDGET_MS =
  JSON_RPC_DEFAULT_TERMINATION_GRACE_MS + (2 * JSON_RPC_DEFAULT_GROUP_CLOSE_TIMEOUT_MS);

export const JSON_RPC_INITIALIZE_METHOD = "initialize" as const;
export const JSON_RPC_CANCEL_REQUEST_METHOD = "$/cancelRequest" as const;
export const JSON_RPC_CANCEL_REQUEST_ID_FIELD = "id" as const;

export interface JsonRpcProcessClientOptions {
  executable: string;
  argv: readonly string[];
  cwd: string;
  env?: Record<string, string>;
  initializeTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxFrameBytes?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  maxPendingRequests?: number;
  maxOutboundMessages?: number;
  maxOutboundBytes?: number;
  terminationGraceMs?: number;
  groupCloseTimeoutMs?: number;
  onProcessGroupSignal?: (signal: "SIGTERM" | "SIGKILL") => Promise<void> | void;
  wireFormat?: "jsonrpc2" | "headerless_jsonrpc2";
}

export interface JsonRpcRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

type NotificationHandler = (notification: JsonRpcNotification) => Promise<void> | void;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timeout: NodeJS.Timeout;
  signal?: AbortSignal;
  abort?: () => void;
}

interface OutboundMessage {
  line: string;
  bytes: number;
}

function bounded(value: number | undefined, fallback: number, field: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected <= 0) {
    throw new ProtocolError("protocol_incompatible", `${field} must be a positive integer`);
  }
  return selected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isolateObserver(invoke: () => Promise<void> | void): void {
  try {
    void Promise.resolve(invoke()).catch(() => { /* observers never control protocol or process lifecycle */ });
  } catch { /* synchronous observer errors are isolated too */ }
}

export class JsonRpcProcessClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly framer: BoundedLineFramer;
  private readonly initializeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxStderrBytes: number;
  private readonly maxPendingRequests: number;
  private readonly maxOutboundMessages: number;
  private readonly maxOutboundBytes: number;
  private readonly terminationGraceMs: number;
  private readonly groupCloseTimeoutMs: number;
  private readonly onProcessGroupSignal?: (signal: "SIGTERM" | "SIGKILL") => Promise<void> | void;
  private readonly wireFormat: "jsonrpc2" | "headerless_jsonrpc2";
  private readonly pending = new Map<number, PendingRequest>();
  private readonly outboundQueue: OutboundMessage[] = [];
  private readonly cancelledIds = new Set<number>();
  private readonly notificationHandlers = new Set<NotificationHandler>();
  private nextId = 1;
  private stderrBuffer = Buffer.alloc(0);
  private outboundMessages = 0;
  private outboundBytes = 0;
  private writing = false;
  private fatalError: ProtocolError | undefined;
  private closing = false;
  private exited = false;
  private readonly closePromise: Promise<void>;
  private resolveClose!: () => void;
  private terminationPromise: Promise<void> | undefined;
  private cleanupError: ProtocolError | undefined;

  constructor(options: JsonRpcProcessClientOptions) {
    this.initializeTimeoutMs = bounded(options.initializeTimeoutMs, DEFAULT_INITIALIZE_TIMEOUT_MS, "initializeTimeoutMs");
    this.requestTimeoutMs = bounded(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs");
    this.maxFrameBytes = bounded(options.maxFrameBytes, DEFAULT_MAX_FRAME_BYTES, "maxFrameBytes");
    this.maxStderrBytes = bounded(options.maxStderrBytes, DEFAULT_MAX_STDERR_BYTES, "maxStderrBytes");
    this.maxPendingRequests = bounded(options.maxPendingRequests, DEFAULT_MAX_PENDING_REQUESTS, "maxPendingRequests");
    this.maxOutboundMessages = bounded(options.maxOutboundMessages, DEFAULT_MAX_OUTBOUND_MESSAGES, "maxOutboundMessages");
    this.maxOutboundBytes = bounded(options.maxOutboundBytes, DEFAULT_MAX_OUTBOUND_BYTES, "maxOutboundBytes");
    this.terminationGraceMs = bounded(
      options.terminationGraceMs,
      JSON_RPC_DEFAULT_TERMINATION_GRACE_MS,
      "terminationGraceMs"
    );
    this.groupCloseTimeoutMs = bounded(
      options.groupCloseTimeoutMs,
      JSON_RPC_DEFAULT_GROUP_CLOSE_TIMEOUT_MS,
      "groupCloseTimeoutMs"
    );
    this.onProcessGroupSignal = options.onProcessGroupSignal;
    this.wireFormat = options.wireFormat ?? "jsonrpc2";
    this.framer = new BoundedLineFramer({
      maxFrameBytes: this.maxFrameBytes,
      maxBufferedBytes: bounded(options.maxStdoutBytes, DEFAULT_MAX_STDOUT_BYTES, "maxStdoutBytes")
    });
    this.closePromise = new Promise(resolve => { this.resolveClose = resolve; });
    this.child = spawn(options.executable, [...options.argv], {
      cwd: options.cwd,
      env: buildChildEnv(options.env),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32"
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => this.handleStderr(chunk));
    this.child.stdout.on("error", error => this.fail(new ProtocolError("provider_failure", "JSON-RPC process stdout failed", {
      cause: error.message
    })));
    this.child.stderr.on("error", error => this.fail(new ProtocolError("provider_failure", "JSON-RPC process stderr failed", {
      cause: error.message
    })));
    this.child.stdin.on("error", error => this.fail(new ProtocolError("provider_failure", "JSON-RPC process stdin failed", {
      cause: error.message
    })));
    this.child.on("error", error => this.fail(new ProtocolError("provider_failure", "JSON-RPC process failed", {
      cause: error.message
    })));
    this.child.on("close", (code, signal) => this.handleClose(code, signal));
  }

  get stderr(): string {
    return this.stderrBuffer.toString("utf8");
  }

  get cleanupFailure(): ProtocolError | undefined {
    return this.cleanupError;
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  async initialize(params: unknown): Promise<unknown> {
    try {
      return await this.request(JSON_RPC_INITIALIZE_METHOD, params, { timeoutMs: this.initializeTimeoutMs });
    } catch (error) {
      if (error instanceof ProtocolError && error.code === "timeout") {
        this.fail(error);
        // Initialization failure is terminal. Wait for the owned process group
        // to close so stderr diagnostics and cleanup state are stable before
        // the caller observes the rejection.
        await this.ensureTerminated().catch(() => undefined);
      }
      throw error;
    }
  }

  request(method: string, params?: unknown, options: JsonRpcRequestOptions = {}): Promise<unknown> {
    if (!method.trim()) return Promise.reject(new ProtocolError("protocol_incompatible", "request method is empty"));
    if (options.signal?.aborted) return Promise.reject(new ProtocolError("cancelled", "request was cancelled before send"));
    if (this.fatalError) return Promise.reject(this.fatalError);
    if (this.closing || this.exited) return Promise.reject(new ProtocolError("provider_failure", "JSON-RPC process is closed"));
    if (this.pending.size >= this.maxPendingRequests) {
      return Promise.reject(new ProtocolError("output_overflow", "JSON-RPC pending request cap was reached"));
    }
    try { if (params !== undefined) assertJsonValue(params); } catch (error) { return Promise.reject(error); }

    const id = this.nextId++;
    const timeoutMs = bounded(options.timeoutMs, this.requestTimeoutMs, "request timeout");
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.cancelPending(id, new ProtocolError("timeout", `request ${method} timed out`), true);
      }, timeoutMs);
      const pending: PendingRequest = { resolve, reject, timeout, signal: options.signal };
      if (options.signal) {
        pending.abort = () => this.cancelPending(id, new ProtocolError("cancelled", `request ${method} was cancelled`), true);
        options.signal.addEventListener("abort", pending.abort, { once: true });
      }
      this.pending.set(id, pending);
      try {
        this.writeMessage(this.outboundMessage({ id, method, ...(params === undefined ? {} : { params }) }));
      } catch (error) {
        this.settlePending(id, "reject", error);
        if (error instanceof ProtocolError) this.fail(error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (!method.trim()) throw new ProtocolError("protocol_incompatible", "notification method is empty");
    if (params !== undefined) assertJsonValue(params);
    this.writeMessage(this.outboundMessage({ method, ...(params === undefined ? {} : { params }) }));
  }

  private outboundMessage(message: Record<string, unknown>): Record<string, unknown> {
    return this.wireFormat === "jsonrpc2" ? { jsonrpc: "2.0", ...message } : message;
  }

  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      this.rejectAll(new ProtocolError("cancelled", "JSON-RPC client closed"));
      this.clearOutboundQueue();
      this.child.stdin.end();
    }
    await this.ensureTerminated();
  }

  private writeMessage(message: unknown): void {
    if (this.fatalError) throw this.fatalError;
    if (this.closing || this.exited || !this.child.stdin.writable) {
      throw new ProtocolError("provider_failure", "JSON-RPC process stdin is unavailable");
    }
    let line: string;
    try {
      line = `${JSON.stringify(message)}\n`;
    } catch (error) {
      throw new ProtocolError("protocol_incompatible", "outbound JSON-RPC value is not serializable", {
        cause: error instanceof Error ? error.message : String(error)
      });
    }
    if (Buffer.byteLength(line, "utf8") > this.maxFrameBytes) {
      throw new ProtocolError("output_overflow", "outbound JSON-RPC frame exceeded its byte cap");
    }
    this.enqueueMessage({ line, bytes: Buffer.byteLength(line, "utf8") });
  }

  private enqueueMessage(message: OutboundMessage): void {
    if (
      this.outboundMessages >= this.maxOutboundMessages ||
      this.outboundBytes + message.bytes > this.maxOutboundBytes
    ) {
      throw new ProtocolError("output_overflow", "JSON-RPC outbound queue cap was reached");
    }
    this.outboundMessages += 1;
    this.outboundBytes += message.bytes;
    this.outboundQueue.push(message);
    this.pumpWrites();
  }

  private pumpWrites(): void {
    if (this.writing || this.fatalError || this.closing || this.exited) return;
    const message = this.outboundQueue.shift();
    if (!message) return;
    this.writing = true;
    try {
      this.child.stdin.write(message.line, error => {
        this.writing = false;
        this.outboundMessages -= 1;
        this.outboundBytes -= message.bytes;
        if (error) {
          this.fail(new ProtocolError("provider_failure", "JSON-RPC process stdin write failed", {
            cause: error.message
          }));
          return;
        }
        this.pumpWrites();
      });
    } catch (error) {
      this.writing = false;
      this.outboundMessages -= 1;
      this.outboundBytes -= message.bytes;
      this.fail(error instanceof ProtocolError
        ? error
        : new ProtocolError("provider_failure", "JSON-RPC process stdin write failed", {
          cause: error instanceof Error ? error.message : String(error)
        }));
    }
  }

  private clearOutboundQueue(): void {
    for (const message of this.outboundQueue) {
      this.outboundMessages -= 1;
      this.outboundBytes -= message.bytes;
    }
    this.outboundQueue.length = 0;
  }

  private cancelPending(id: number, error: ProtocolError, notify: boolean): void {
    if (!this.pending.has(id)) return;
    if (notify && !this.fatalError && !this.closing && !this.exited) {
      try {
        this.notify(JSON_RPC_CANCEL_REQUEST_METHOD, { [JSON_RPC_CANCEL_REQUEST_ID_FIELD]: id });
      } catch { /* request still rejects deterministically */ }
      this.cancelledIds.add(id);
      if (this.cancelledIds.size > 1024) this.cancelledIds.delete(this.cancelledIds.values().next().value!);
    }
    this.settlePending(id, "reject", error);
  }

  private settlePending(id: number, outcome: "resolve" | "reject", value: unknown): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timeout);
    if (pending.signal && pending.abort) pending.signal.removeEventListener("abort", pending.abort);
    if (outcome === "resolve") pending.resolve(value);
    else pending.reject(value);
  }

  private handleStdout(chunk: Buffer): void {
    if (this.fatalError) return;
    try {
      for (const line of this.framer.push(chunk)) this.handleFrame(line);
    } catch (error) {
      this.fail(error instanceof ProtocolError
        ? error
        : new ProtocolError("protocol_incompatible", "protocol framing failed"));
    }
  }

  private handleStderr(chunk: Buffer): void {
    const combined = Buffer.concat([this.stderrBuffer, chunk]);
    this.stderrBuffer = combined.length <= this.maxStderrBytes
      ? combined
      : Buffer.from(combined.subarray(combined.length - this.maxStderrBytes));
  }

  private handleFrame(line: string): void {
    let decoded: unknown;
    try { decoded = JSON.parse(line); } catch {
      throw new ProtocolError("protocol_incompatible", "protocol frame is not valid JSON");
    }
    if (!isRecord(decoded) || (this.wireFormat === "jsonrpc2"
      ? decoded.jsonrpc !== "2.0"
      : hasOwn(decoded, "jsonrpc"))) {
      throw new ProtocolError("protocol_incompatible", "unknown JSON-RPC frame");
    }
    const hasId = hasOwn(decoded, "id");
    const hasMethod = hasOwn(decoded, "method");
    if (hasId && !hasMethod) {
      if (!Number.isSafeInteger(decoded.id)) throw new ProtocolError("protocol_incompatible", "response id is invalid");
      const id = decoded.id as number;
      const hasResult = hasOwn(decoded, "result");
      const hasError = hasOwn(decoded, "error");
      if (hasResult === hasError) throw new ProtocolError("protocol_incompatible", "response must contain exactly one result or error");
      if (!this.pending.has(id)) {
        if (this.cancelledIds.delete(id)) return;
        throw new ProtocolError("protocol_incompatible", "response id does not match a pending request");
      }
      if (hasResult) {
        this.settlePending(id, "resolve", decoded.result);
        return;
      }
      if (!isRecord(decoded.error) || typeof decoded.error.code !== "number" || typeof decoded.error.message !== "string") {
        throw new ProtocolError("protocol_incompatible", "JSON-RPC error response is malformed");
      }
      this.settlePending(id, "reject", new ProtocolError("provider_failure", decoded.error.message, {
        rpcCode: decoded.error.code, data: decoded.error.data
      }));
      return;
    }
    if (!hasId && hasMethod && typeof decoded.method === "string" && decoded.method.trim()) {
      const notification: JsonRpcNotification = {
        method: decoded.method,
        ...(hasOwn(decoded, "params") ? { params: decoded.params } : {})
      };
      for (const handler of this.notificationHandlers) isolateObserver(() => handler(notification));
      return;
    }
    throw new ProtocolError("protocol_incompatible", "unsupported JSON-RPC frame shape");
  }

  private handleClose(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    try { this.framer.finish(); } catch (error) {
      if (!this.fatalError) this.fatalError = error as ProtocolError;
    }
    this.exited = true;
    if (!this.closing && !this.fatalError) {
      this.fatalError = new ProtocolError("provider_failure", "JSON-RPC process exited", { code, signal });
    }
    if (this.fatalError) this.rejectAll(this.fatalError);
    this.resolveClose();
    if (!this.closing && this.groupAlive()) void this.ensureTerminated();
  }

  private fail(error: ProtocolError): void {
    if (this.fatalError) return;
    this.fatalError = error;
    this.rejectAll(error);
    this.clearOutboundQueue();
    void this.ensureTerminated();
  }

  private rejectAll(error: ProtocolError): void {
    for (const id of [...this.pending.keys()]) this.settlePending(id, "reject", error);
  }

  private async waitForClose(timeoutMs: number): Promise<boolean> {
    if (this.exited) return true;
    return await Promise.race([
      this.closePromise.then(() => true),
      new Promise<false>(resolve => setTimeout(() => resolve(false), timeoutMs))
    ]);
  }

  private groupAlive(): boolean {
    if (this.child.pid === undefined) return false;
    if (process.platform === "win32") return !this.exited && this.child.exitCode === null && this.child.signalCode === null;
    try {
      process.kill(-this.child.pid, 0);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EPERM") {
        return !this.exited && this.child.exitCode === null && this.child.signalCode === null;
      }
      return false;
    }
  }

  private signalGroup(signal: "SIGTERM" | "SIGKILL"): void {
    if (this.child.pid === undefined) return;
    isolateObserver(() => this.onProcessGroupSignal?.(signal));
    try {
      if (process.platform === "win32") this.child.kill(signal);
      else process.kill(-this.child.pid, signal);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)) throw error;
      if (error.code === "ESRCH") return;
      if (error.code === "EPERM" && this.exited) return;
      if (error.code === "EPERM") {
        this.child.kill(signal);
        return;
      }
      throw error;
    }
  }

  private async waitForGroupClose(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.groupAlive() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return !this.groupAlive();
  }

  private ensureTerminated(): Promise<void> {
    if (!this.terminationPromise) {
      this.terminationPromise = this.terminateGroup().catch(error => {
        this.cleanupError = error instanceof ProtocolError
          ? error
          : new ProtocolError("provider_failure", "JSON-RPC process cleanup failed", {
            cause: error instanceof Error ? error.message : String(error)
          });
        throw this.cleanupError;
      });
      void this.terminationPromise.catch(() => { /* cleanupFailure remains observable and close rejects */ });
    }
    return this.terminationPromise;
  }

  private async terminateGroup(): Promise<void> {
    if (this.groupAlive()) this.signalGroup("SIGTERM");
    if (!(await this.waitForGroupClose(this.terminationGraceMs)) && this.groupAlive()) this.signalGroup("SIGKILL");
    if (!(await this.waitForGroupClose(this.groupCloseTimeoutMs))) {
      throw new ProtocolError("provider_failure", "JSON-RPC process group did not close");
    }
    if (!(await this.waitForClose(this.groupCloseTimeoutMs))) {
      throw new ProtocolError("provider_failure", "JSON-RPC process close was not confirmed");
    }
  }
}
