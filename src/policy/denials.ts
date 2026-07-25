import type { ProviderId } from "../contracts/index.js";
import {
  POLICY_DENIAL_STATE_ACCESS,
  STATE_READ_ACCESS,
  type StateStore
} from "../state/store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_WINDOW_DAYS = 7;
const DEFAULT_LIMIT = 20;
const TOKEN = /^[A-Za-z0-9._:-]{1,256}$/u;
const PUBLIC_OPERATIONS = new Set([
  "agent_continue",
  "agent_fork",
  "agent_run",
  "agy_request",
  "agy_resume_conversation",
  "claude_request",
  "claude_structured_request",
  "codex_exec",
  "codex_fork_session",
  "codex_generate_image",
  "codex_review",
  "grok_edit_image",
  "grok_generate_image",
  "grok_generate_video",
  "grok_request",
  "grok_x_search",
  "job_start",
  "provider_native_invoke"
]);
const OPERATION_IDS = new Set([
  "agy.request",
  "agy.resume_session",
  "claude.request",
  "claude.resume_session",
  "claude.structured_request",
  "codex.fork_session",
  "codex.generate_image",
  "codex.request",
  "codex.resume_session",
  "codex.review",
  "grok.edit_image",
  "grok.generate_image",
  "grok.generate_video",
  "grok.request",
  "grok.resume_session",
  "grok.x_search"
]);
const PROVIDERS = new Set(["agy", "claude", "codex", "grok"]);

export interface PolicyDenialInput {
  publicOperation: string;
  operationId: string;
  provider?: ProviderId;
  phase: string;
  code: string;
  reason: string;
  routeMode: "manual" | "agent" | "auto";
  responseMode: "sync" | "async";
}

export interface PolicyDenialAggregate {
  publicOperation: string;
  operationId: string;
  provider: ProviderId | "unknown";
  phase: string;
  code: string;
  reason: string;
  routeMode: PolicyDenialInput["routeMode"];
  responseMode: PolicyDenialInput["responseMode"];
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface PolicyDenialSummary {
  windowDays: number;
  total: number;
  top: PolicyDenialAggregate[];
}

export interface PolicyDenialSink {
  record(input: PolicyDenialInput): void;
}

function token(value: string, field: string): string {
  if (!TOKEN.test(value)) throw new TypeError(`invalid policy denial ${field}`);
  return value;
}

function allowlisted(value: unknown, values: ReadonlySet<string>): string {
  return typeof value === "string" && values.has(value) ? value : "unknown";
}

export function policyDenialPublicOperation(value: unknown): string {
  return allowlisted(value, PUBLIC_OPERATIONS);
}

export function policyDenialOperationId(value: unknown): string {
  return allowlisted(value, OPERATION_IDS);
}

export function policyDenialProvider(value: unknown): ProviderId | "unknown" {
  return allowlisted(value, PROVIDERS) as ProviderId | "unknown";
}

function boundedInteger(value: number, fallback: number, max: number, field: string): number {
  const candidate = value ?? fallback;
  if (!Number.isSafeInteger(candidate) || candidate < 1 || candidate > max) {
    throw new RangeError(`invalid policy denial ${field}`);
  }
  return candidate;
}

function dayAt(nowMs: number, offsetDays = 0): string {
  return new Date(nowMs - offsetDays * DAY_MS).toISOString().slice(0, 10);
}

export class PolicyDenialRepository implements PolicyDenialSink {
  constructor(
    readonly store: StateStore,
    readonly retentionDays = DEFAULT_RETENTION_DAYS
  ) {
    boundedInteger(retentionDays, DEFAULT_RETENTION_DAYS, 365, "retention");
  }

  record(input: PolicyDenialInput): void {
    const publicOperation = policyDenialPublicOperation(input.publicOperation);
    const operationId = policyDenialOperationId(input.operationId);
    const provider = policyDenialProvider(input.provider);
    const phase = token(input.phase, "phase");
    const code = token(input.code, "code");
    const reason = token(input.reason, "reason");
    const routeMode = token(input.routeMode, "route mode");
    const responseMode = token(input.responseMode, "response mode");

    this.store[POLICY_DENIAL_STATE_ACCESS](({ database, nowIso, nowMs }) => {
      const day = dayAt(nowMs);
      const cutoff = dayAt(nowMs, this.retentionDays - 1);
      database.prepare("DELETE FROM policy_denial_daily WHERE day < ?").run(cutoff);
      database.prepare(`
        INSERT INTO policy_denial_daily(
          day, public_operation, operation_id, provider, phase, code, reason,
          route_mode, response_mode, count, first_seen_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(
          day, public_operation, operation_id, provider, phase, code, reason, route_mode, response_mode
        ) DO UPDATE SET
          count = policy_denial_daily.count + 1,
          last_seen_at = excluded.last_seen_at
      `).run(
        day, publicOperation, operationId, provider, phase, code, reason,
        routeMode, responseMode, nowIso, nowIso
      );
    });
  }

  summary(windowDays = DEFAULT_WINDOW_DAYS, limit = DEFAULT_LIMIT): PolicyDenialSummary {
    const boundedWindow = boundedInteger(windowDays, DEFAULT_WINDOW_DAYS, this.retentionDays, "window");
    const boundedLimit = boundedInteger(limit, DEFAULT_LIMIT, 100, "limit");
    return this.store[STATE_READ_ACCESS](({ database, nowMs }) => {
      const since = dayAt(nowMs, boundedWindow - 1);
      const rows = database.prepare(`
        SELECT
          public_operation, operation_id, provider, phase, code, reason, route_mode, response_mode,
          SUM(count) AS count, MIN(first_seen_at) AS first_seen_at, MAX(last_seen_at) AS last_seen_at
        FROM policy_denial_daily
        WHERE day >= ?
        GROUP BY public_operation, operation_id, provider, phase, code, reason, route_mode, response_mode
        ORDER BY count DESC, last_seen_at DESC
        LIMIT ?
      `).all(since, boundedLimit) as Array<{
        public_operation: string;
        operation_id: string;
        provider: ProviderId | "unknown";
        phase: string;
        code: string;
        reason: string;
        route_mode: PolicyDenialInput["routeMode"];
        response_mode: PolicyDenialInput["responseMode"];
        count: number;
        first_seen_at: string;
        last_seen_at: string;
      }>;
      const total = Number((database.prepare(
        "SELECT COALESCE(SUM(count), 0) AS total FROM policy_denial_daily WHERE day >= ?"
      ).get(since) as { total: number }).total);
      return {
        windowDays: boundedWindow,
        total,
        top: rows.map(row => ({
          publicOperation: row.public_operation,
          operationId: row.operation_id,
          provider: row.provider,
          phase: row.phase,
          code: row.code,
          reason: row.reason,
          routeMode: row.route_mode,
          responseMode: row.response_mode,
          count: Number(row.count),
          firstSeenAt: row.first_seen_at,
          lastSeenAt: row.last_seen_at
        }))
      };
    });
  }
}
