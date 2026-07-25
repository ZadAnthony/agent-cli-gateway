export type PublicJobEventKind =
  | "status"
  | "message_delta"
  | "tool"
  | "artifact"
  | "warning"
  | "error"
  | "completed";

export interface PublicJobEvent {
  version: 1;
  jobId: string;
  sequence: number;
  kind: PublicJobEventKind;
  observedAt: string;
  payload: Record<string, unknown>;
}

export interface AppendJobEventInput {
  jobId: string;
  nativeEventId?: string;
  kind: PublicJobEventKind;
  observedAt?: string;
  payload: Record<string, unknown>;
}

export interface JobEventPage {
  events: PublicJobEvent[];
  nextCursor: number | null;
}

export type EventErrorCode =
  | "capability_gated"
  | "job_not_found"
  | "job_terminal"
  | "invalid_event"
  | "event_payload_too_large";

export class EventError extends Error {
  constructor(
    readonly code: EventErrorCode,
    message: string = code,
    readonly details?: Record<string, unknown>,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "EventError";
  }
}
