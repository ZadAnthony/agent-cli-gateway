# Architecture

## Shape

`agent-cli-gateway` is a local stdio MCP server and one-shot CLI that presents
four installed provider CLIs through one job and session contract: `claude`,
`codex`, `grok`, and `agy`. There is no separate Gemini CLI provider.

This document describes the v0.3.0 release target.

```text
MCP client
  -> Gateway request and SQLite job/session records
    -> detached worker for this turn
      -> selected provider CLI
        -> normalized result text, optional output references, and native session
```

Each turn is durable before its worker is launched. A runnable turn is handed
to its detached worker before asynchronous acceptance returns, so an immediate
MCP transport disconnect does not leave it waiting for a server timer.
Different Gateway sessions may run at the same time. Turns in the same session
are queued and run serially; a completing worker starts the next queued turn
even after the MCP client disconnects. If a worker cannot be spawned, its turn
and the remaining unstarted turns in that session fail explicitly.

## Core Components

### MCP Tool Layer

The default public surface is the normal task path:

- `gateway_status`
- `provider_models`
- `agent_run`
- `agent_continue`
- `agent_sessions`
- `agent_read`
- `job_list`
- `job_wait`
- `job_status`
- `job_result`
- `job_cancel`

Those tools are built around starting, observing, and continuing a task:

- `agent_run` requires `provider`, `prompt`, and an absolute `cwd`. It accepts
  optional `model`, `effort`, `access`, `responseMode`, `timeoutMs`, and
  `idempotencyKey`; the default response mode is asynchronous. The Gateway
  process directory is not a fallback for a missing `cwd`: the caller names the
  task directory or the request is refused.
- `agent_continue` requires `sessionId` and `prompt`, accepts the same optional
  task fields as `agent_run` except `provider`, and uses a prior Gateway session
  rather than asking the caller to select a provider again. It inherits the
  session's original working directory and refuses a different one.
- `job_wait` observes one job for no more than 60 seconds without cancelling
  it. `job_result` retrieves a stored result, and `job_list` returns the latest
  100 jobs in descending order by default or a positive caller-supplied `limit`.
- `agent_sessions` lists sessions and `agent_read` returns one session with a
  bounded job history.
- `gateway_status`, `job_status`, and `job_cancel` remain available for status
  and cancellation.

For coding, `workspace_write` is the default access. Callers can explicitly
use `read_only` for inspection. An optional `idempotencyKey` deduplicates an
explicit retry of the same request; without it, no cross-retry deduplication is
promised.

`cwd` is the task working directory. `workspace_write` requests native CLI edit
permission; it does not create blanket per-root filesystem containment. The
explicit `writableRoots` policy boundary is a separately supported stronger
write-scope control.

Result text can include absolute output paths or URLs. When an adapter provides
them, the completed result uses provider-neutral output references:

```text
files: [{ path: string, mimeType?: string }]
links: string[]
```

`files` and `links` are optional and do not automatically enumerate every
artifact.

`job_wait` and `job_result` return `value: { job, result }`. `result` is
`null` until a stored result exists, then contains `ok` and any applicable
text, structured data, model, error, session, file, or link fields. Stored
failures include a concise Gateway-authored message and bounded `details.stage`
and `details.reason` when available; raw provider stderr is never returned.
`agent_sessions` returns `value.sessions`; `agent_read` returns
`value: { session, jobs }` with a chronological bounded history and does not
otherwise expose native provider IDs. The optional `nativeResume` field is the
explicit, fixed-form handoff exception.

`provider_models` remains a discovery helper. It is not required before a
normal request can start. For a fresh compact selected-provider session,
per-call model and effort take precedence over optional provider defaults, then
native CLI defaults. Full-surface legacy auto/agent routing uses explicit
request settings or native CLI defaults; it does not apply the selected
provider's configured Gateway defaults. Exact model proof applies only to an
explicitly strict request; an unknown actual model does not make a normal
request fail.

The optional full surface preserves legacy and specialist provider interfaces,
as well as advanced catalogs, event streams, routing diagnostics, and native
invocation controls. For Grok, normal `agent_run` and `agent_continue` prompts
can request provider-native X search or media work when supported by the
installed CLI and account.
Ordinary Grok image, edit, and video results can report absolute output paths
in result text; X results can also provide `links`.
Legacy Grok X and media interfaces remain available on the full surface for
compatibility; they are not needed for the default path.

### Provider Adapter And Driver Layer

Each adapter translates the shared request into the fixed command grammar and
native session semantics of one provider CLI. It also normalizes the completed
turn into text, structured output, optional files and links, plus native
session identity when the provider supplies one. The public client never needs
to choose provider argv or interpret provider-specific result envelopes.

The full-surface `grok_request` facade forwards its optional serialized
`jsonSchema` and `disableWebSearch` fields to Grok. A structured response must
validate against the requested schema before it is placed in the existing
closed public result envelope; ordinary requests without a schema retain their
normal text/JSON projection. Grok media keeps native UUID and path fallback
state scoped to one invocation so concurrent requests cannot mix artifacts.

In the installed Agy headless mode, `read_file` and command confirmations can
be soft-denied even when the native accept-edits setting is active. The CLI can
exit successfully with an explanatory reply. Gateway returns that reply for the
primary agent to assess; it is not proof that the requested task completed.

### Process Runner

Rules:

- Use `spawn(command, argv, options)`.
- Never shell-concatenate.
- Use explicit cwd.
- Validate paths before spawn.
- Use a minimal env with allowlisted variables.
- Close or null stdin unless the transport requires stdin.
- Enforce wall-clock timeout and output byte caps.
- Bind the effective execution budget to the durable job. The default is
  600000 milliseconds; an explicit `agent_run` or `agent_continue` `timeoutMs`
  replaces it only for that job.
- Return bounded, normalized public projections; raw provider stdout, stderr,
  argv, environment, and envelopes are not exposed as the public result.
- Keep provider execution locks quarantined unless resolution or trusted
  typed process-close evidence proves all owned processes have closed.

### Session Registry

The Gateway creates its own `gatewaySessionId` for a usable native session. It
is distinct from the provider's native ID. `agent_continue` resolves that
mapping and binds the original provider. When continuation fields are omitted,
it uses the latest job's working directory and preserves explicit model, effort,
and access choices made for a new native session. `agent_sessions` and
`agent_read` provide the public discovery and bounded-history views.

For an active session with a verified native identity and a recoverable matching
working directory, those views and completed session results can carry optional
`nativeResume: { id, cwd, executable, argv }`. `id` is the provider-native
identity; `gatewaySessionId` remains the alias used for Gateway continuation.
The fixed native CLI arguments are `['--resume', id]` for Claude and Grok,
`['resume', id]` for Codex, and `['--conversation', id]` for Agy. This is an
argument-array handoff, not a shell command.

New clients should use `agent_continue` for continuation. Legacy provider
continuation facades on the full surface are compatibility-only and do not
provide the same session cwd/settings inheritance. In particular,
`agy_resume_conversation` can swap a Gateway/native id but cannot recover the
original cwd when the Gateway was launched elsewhere.

### Durable Job, Session, And Event Store

The existing SQLite store keeps durable job and session state. A queued job
that has not started can be recovered after a restart. If a process may already
have started and its outcome is uncertain, the Gateway never blindly replays
it. The same rule protects an explicit idempotency retry from becoming a second
turn.

The job retains its selected execution budget across restart. A synchronous
request can wait through that execution budget and terminal settlement;
`job_wait` is a separate observer capped at 60 seconds and cannot cancel work.
`job_cancel` is the explicit cancellation path.

Workers are detached per turn. Different sessions may have concurrent workers;
the active-turn record queues the next turn for a given session until the prior
turn is terminal. Ambiguous post-spawn ownership ends as
`orphan_process_unknown` and keeps its locks quarantined.

Dispatcher reconciliation can confirm a recorded orphan process group has
exited using OS absence checks for both the leader and its group. It then
atomically marks `terminationConfirmed` and releases that job's quarantine,
preserving the original outcome and terminal event. Unidentified or live
groups remain quarantined; reconciliation never replays or signals them.

## Error Taxonomy

Return typed errors:

- `binary_not_found`
- `auth_missing`
- `unsupported_field`
- `invalid_path`
- `spawn_failed`
- `timeout`
- `output_overflow`
- `provider_exit`
- `parse_failed`
- `artifact_contract_unverified`
- `capability_drift`

## Safety Defaults

- Local stdio MCP is the supported transport.
- No raw shell tool.
- Loopback HTTP remains Experimental and is not part of the release client gate.
- No permission bypass by default.
- Explicit Antigravity `access: full_access` is carried in the existing policy
  and session access profile. Only the compatibility Agy command translates it
  to `--dangerously-skip-permissions`; normal access and other providers do not.
- No provider install, update, or login tools.
- Antigravity's observed `--sandbox` flag is not an enforced filesystem or
  network boundary. It is cataloged as Gated, rejected as request input, and
  never emitted by the Gateway pending proof.
- Sensitive/restricted and external-process ephemeral execution remain Gated.
- Antigravity is host-privileged. Compatibility mode may accept this through
  trusted-workspace policy; strict or disabled host-privileged routing requires
  the exact native-memory risk acknowledgement.

## Version Drift Strategy

- Probe each binary on startup or first use.
- Keep golden argv tests for each provider.
- Store help snapshots for supported versions.
- Report capability drift instead of trying stale flags.
- Keep exact evidence and deterministic tests for operations that make native
  behavior claims.
- Do not use fixtures, binary presence, or documentation as proof that a
  provider account, model, or upstream service is currently available.
