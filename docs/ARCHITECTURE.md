# Architecture

## Shape

`agent-cli-gateway` is a local stdio MCP server and one-shot CLI that presents
four installed provider CLIs through one job and session contract: `claude`,
`codex`, `grok`, and `agy`. There is no separate Gemini CLI provider.

This document describes the v0.5.0 release target.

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

The published surface is the delegation lifecycle, and it is fixed:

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
- `job_wait` observes one job for up to 300 seconds (default 60 seconds) without cancelling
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
permission; it does not create per-root filesystem containment, and the
published tools have no field that does. Containment, when it is needed, is the
caller's own decision about which directory to hand the Gateway.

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
native CLI defaults. `model` is a preference for the turn, not an exact
binding, so an unknown actual model does not make a request fail.

There is no second, larger tool surface. Provider-specific facades, catalogs,
event streams, routing diagnostics, and native invocation controls were
removed. For Grok, normal `agent_run` and `agent_continue` prompts can still
reach provider-native X search or media work when the installed CLI and account
support it, and those results can report absolute output paths in result text
or `links`; that work is done by the CLI itself, not by a Gateway operation.

### Capability Catalog

The catalog declares exactly the operations a built-in driver implements: a
request and a session continuation for each of the four provider CLIs, eight
rows in total. Availability for every row is the readiness of that provider's
CLI, derived from discovery evidence. There is no maturity ladder, no
catalog-only tier, and no opt-in setting that reveals a larger set — an
operation nobody can execute is not cataloged, because a client cannot use a
capability claim the Gateway is unable to honor.

### Provider Adapter And Driver Layer

Each adapter translates the shared request into the fixed command grammar and
native session semantics of one provider CLI. It also normalizes the completed
turn into text, structured output, optional files and links, plus native
session identity when the provider supplies one. The public client never needs
to choose provider argv or interpret provider-specific result envelopes.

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

`agent_continue` is the only continuation entry point. It inherits the
session's provider binding, working directory, and explicit settings.

### Durable Job And Session Store

The SQLite store is versioned by filename — `<stateBaseDir>/state-v12.sqlite`
for this release. There are no in-place migrations and no automatic backups: a
schema change ships as a new file name, and an older Gateway install keeps
using its own `state.sqlite` untouched, so upgrading a global install no
longer breaks an older MCP client's server. Sessions created before 0.5.0 are
not visible to 0.5.0 and cannot be continued with `agent_continue`; the old
file can be deleted manually once it is no longer needed. Tables kept: `jobs`,
`job_payloads`, `idempotency_keys`, `resource_locks`, `sessions`, `leases`.
Job events are no longer recorded — nothing read them — along with the routing,
artifact, and policy-denial tables from earlier releases.

A queued job that has not started can be recovered after a restart. If a
process may already have started and its outcome is uncertain, the Gateway
never blindly replays it. The same rule protects an explicit idempotency retry
from becoming a second turn.

The job retains its selected execution budget across restart. A synchronous
request can wait through that execution budget and terminal settlement;
`job_wait` is a separate observer (default 60 seconds, max 300 seconds) and cannot cancel work.
`job_cancel` is the explicit cancellation path.

Workers are detached per turn. Different sessions may have concurrent workers;
the active-turn record queues the next turn for a given session until the prior
turn is terminal. Ambiguous post-spawn ownership ends as
`orphan_process_unknown` and keeps its locks quarantined.

Dispatcher reconciliation can confirm a recorded orphan process group has
exited using OS absence checks for both the leader and its group. It then
atomically marks `terminationConfirmed` and releases that job's quarantine,
preserving the job's original terminal outcome. Unidentified or live groups
remain quarantined; reconciliation never replays or signals them.

## Error Taxonomy

Return typed errors:

Every code below is one the Gateway actually returns.

Availability and admission: `binary_not_found`, `authentication_required`,
`catalog_unavailable`, `capability_unavailable`, `capability_gated`,
`capability_drift`, `model_unavailable`, `model_binding_unverifiable`.

Policy: `policy_denied`, `unsupported_field`.

Execution and lifecycle: `provider_failure`, `provider_exit`, `spawn_failed`,
`provider_busy`, `timeout`, `cancelled`, `orphan_process_unknown`,
`output_overflow`, `parse_failed`, `protocol_incompatible`,
`protocol_method_gated`, `structured_output_invalid`.

Jobs and sessions: `idempotency_conflict`, `session_continuation_unavailable`.

A disabled `agy` (`providers.agy.enabled: false`, the default) returns
`policy_denied` for any request naming that provider, before any native
process starts.

## Safety Defaults

- Local stdio MCP is the supported transport.
- No raw shell tool.
- No permission bypass by default.
- Explicit Antigravity `access: full_access` is carried in the existing policy
  and session access profile. Only the compatibility Agy command translates it
  to `--dangerously-skip-permissions`; normal access and other providers do not.
- No provider install, update, or login tools.
- Antigravity's observed `--sandbox` flag is not an enforced filesystem or
  network boundary. The Gateway rejects it as request input and never emits it.
- `access` is the only permission control on the published surface. Sandbox
  strength, network egress, persistence, and retention are fixed defaults, not
  request fields.
- Antigravity is host-privileged and optional. `providers.agy.enabled`
  defaults to `false`; a disabled `agy` is never probed and never dispatched.

## Version Drift Strategy

- Discovery is lazy and per-provider: the Gateway no longer probes every
  provider at startup. A provider is probed the first time a request names it,
  or when `doctor` runs. `doctor` reports each provider's own
  `live`/`cache`/`unknown` freshness, so one slow or unavailable provider no
  longer forces the whole report onto a stale cached snapshot.
- Keep golden argv tests for each provider.
- Store help snapshots for supported versions.
- Report capability drift instead of trying stale flags.
- Keep exact evidence and deterministic tests for operations that make native
  behavior claims.
- Do not use fixtures, binary presence, or documentation as proof that a
  provider account, model, or upstream service is currently available.
