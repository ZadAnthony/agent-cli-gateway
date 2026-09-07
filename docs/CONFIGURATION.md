# Configuration

`agent-cli-gateway` runs with no config file when supported provider binaries are on `PATH`. Missing default configuration uses the v2 defaults below. For MCP startup, use `AGENT_CLI_GATEWAY_CONFIG` to select an explicit file; a missing explicit file is an error. `--config` is accepted only by CLI subcommands that document it, such as `doctor`, `init`, and `run`; bare `agent-cli-gateway --config PATH` is not an MCP startup form.

The default path on macOS is
`~/.config/agent-cli-gateway/config.json`. `XDG_CONFIG_HOME` changes the default
directory, and `AGENT_CLI_GATEWAY_CONFIG` takes precedence over it.

## Init Template

```json
{
  "version": 2
}
```

`agent-cli-gateway init` writes only this version marker because every operational value is already a default. It never overwrites an existing file unless the command is explicitly forced. The Gateway never changes provider login, model, plugin, MCP, skill, or permission configuration.

## Strict Versioning

Current files use `"version": 2`. Every current-version object is strict: unknown keys are configuration errors. v1 files containing only still-supported fields are normalized as v2, but the Gateway never rewrites the file. Any field that was removed fails with a migration diagnostic naming the replacement. There is no v0 migration path.

The complete v2 surface is `version`, `stateBaseDir`, `providers.<id>`,
`tools.allowlist`, `tools.disabled`, `sideEffects.hostPrivilegedRouting`,
`timeouts`, and `output`. Everything else is rejected:

| Removed setting | What to do instead |
| --- | --- |
| `executionMode` | Nothing. The Gateway always runs its compatibility drivers. |
| `routing` (`providerOrder`, `costClasses`, `primaryProvider`, `offloadPolicy`) | Name the provider on each `agent_run`; use `providers.<id>.enabled` to withdraw one. |
| `tools.surface`, `tools.enabled`, `tools.experimental` | Use `tools.allowlist`/`tools.disabled` with exact MCP tool names. The published tool set is fixed and every cataloged operation is stable. |
| `providers.<id>.driver` | Nothing. The Gateway assembles its built-in driver. |
| `access`, `network`, `sideEffects.policy`, `persistence` | Nothing Gateway-wide. `agent_run`/`agent_continue` take a per-turn `access`; sandbox strength, egress, and persistence are fixed defaults. |
| `artifactBaseDir`, `context`, `concurrency`, `transport` | Nothing. `stateBaseDir` owns durable state and the Gateway serves stdio only. |
| `sideEffects.hostPrivilegedRouting: "manual_only"` | Use `trusted_workspace` or `disabled`. |

V2 accepts optional `providers.<id>.model` and `providers.<id>.effort` defaults
for fresh selected-provider sessions; they do not rewrite an existing session.

## Execution Mode

- CLI version and fingerprint drift is allowed when the platform/architecture and Gateway adapter revision still match a built-in supported build; doctor and discovery evidence may report degraded warnings.
- There is one execution mode. Missing or drifted evidence fails closed with typed unavailability.
- The Gateway never silently switches provider, model, or driver after a binding starts.
- Binary presence alone never proves authentication. Authentication and hard adapter/platform mismatches still block execution.

## Defaults And Enums

- `providers.<id>` for `claude`, `codex`, `grok`, and `agy`: `enabled` defaults to `true`; `binary` defaults to the provider command on `PATH`. Optional `model` and `effort` set defaults only for a new compact selected-provider session.
- `tools.allowlist`: exact MCP facade names. It defaults to empty (unrestricted). A non-empty array is an explicit global public-tool allowlist.
- `tools.disabled`: exact MCP facade names only. It defaults to empty and denial wins over `allowlist`; it does not accept operation ids.
- `sideEffects.hostPrivilegedRouting`: `trusted_workspace` (default) or `disabled`.
- There is no Gateway-wide permission setting. The per-turn `access` field on `agent_run` and `agent_continue` is the whole permission surface; network egress, persistence mode, and sandbox strength are fixed defaults the caller cannot widen.

`access: "workspace_write"` requests native CLI edit permission, while `cwd`
names the task working directory. Every fresh run supplies `cwd` as an absolute
path: the Gateway is a separate process, so its own working directory is never
used as a fallback. Neither statement is a per-root filesystem-containment
guarantee, and the published tools accept no field that adds one. Choose the
directory you pass as `cwd` accordingly.

`access: "full_access"` is an explicit Antigravity-only option in compatibility
mode. Only the compatibility Agy adapter translates it into automatic approval
of file and shell tool requests; no other provider, `workspace_write`, or
ordinary default enables that flag, and full access makes no per-root
containment promise. The initial session choice
is inherited when continuation omits `access`; explicit `read_only` or
`workspace_write` returns that turn to native limited-permission behavior. This
option does not edit the provider's global settings.

`agent_continue` inherits the session's side-effect access, workspace scope,
sandbox requirement, and writable roots; `access` overrides the side effect for
this turn. An older explicit-path session that stored no writable roots falls
back to the requested access scope instead of failing.

`access` is the only permission control on the public surface. Memory follows
the same rule automatically: a continuation selects session-only memory for
Claude, Codex, and Grok, while Antigravity uses its native default. There is no
data-classification tier: every request runs under one policy, and provider
CLIs keep their own sessions under their own terms.

### Model and effort selection

For a fresh compact selected-provider session, the Gateway chooses model and
effort in this order:

1. Explicit `agent_run` fields.
2. Optional `providers.<id>.model` and `providers.<id>.effort` values.
3. The provider CLI's own defaults.

When continuation fields are omitted, `agent_continue` preserves the original
session's explicit choices and inherits the latest job's working directory.
`provider_models` can help inspect a provider, but it is not a prerequisite for
starting a normal request. Exact model proof is required only when the caller
explicitly makes a strict model request; an unknown actual model does not turn a
normal result into a failure.

### Resident CLI refresh

Before a **new** request is routed, a running Gateway re-observes the configured
provider executable. If the resolved `PATH` target, symlink target, or an
explicit binary's file identity has changed, it refreshes only that provider's
discovery and verified driver facts, then binds the new request to the complete
replacement generation. A compatible CLI upgrade therefore normally needs no
Gateway restart.

The observation is an entrypoint identity check, not a lock or copy of the
provider's installation tree. Finish an upgrade before submitting work. If an
installer changes the CLI concurrently with the final worker-authority check or
OS exec, retry after the upgrade completes; the next request observes the
installed entrypoint.

This is not configuration hot reload: changing the config file, enabled
providers, model settings, or the parent shell's `PATH` still requires
restarting the MCP client/Gateway. Existing queued and running jobs are never
rewritten to a newer CLI. A queued job whose saved binding no longer matches
fails before provider spawn (`binding_manifest_mismatch` or a typed
unavailability); it is not silently rebound, retried, or moved to another
provider or model.

The Gateway does not currently perform automatic age-based cleanup for primary
job or session state. There is no public `retentionDays` setting
because accepting one without enforcing it would create a false deletion
guarantee. Stop the Gateway before manually removing old data under
`stateBaseDir`. Provider CLIs and provider services have their own independent
retention behavior.
- `output.maxBytes` defaults to `1048576`; see [Provider Output Budget](#provider-output-budget).
- `stateBaseDir` preserves the v0.1 zero-config location: when
  `XDG_DATA_HOME` is set it uses
  `$XDG_DATA_HOME/agent-cli-gateway/state`; otherwise it uses
  `~/.local/share/agent-cli-gateway/state`. `artifactBaseDir` is no longer a v2
  setting; remove it from older configuration files.

## Provider Output Budget

`output.maxBytes` is a positive integer byte limit on each captured provider
stream: stdout and stderr have separate budgets. It is not their combined
size, the final answer length, or the size of the canonical Gateway JSON.
At the default `1048576`, each stream can retain up to 1 MiB. A stream that
exceeds its budget is truncated; the Gateway continues draining the pipes
until process completion or the existing timeout/cancellation path ends it.
A truncation flag then fails the invocation with `output_overflow` at
`provider_process`, even if a small final answer would otherwise be usable.

Grok's ordinary compatibility request uses `streaming-json`. Tool calls,
tool updates, reasoning/status frames, and text emitted on that pipe all
consume the stdout budget before final-text extraction. Provider diagnostics
on stderr consume its separate budget. A provider-owned trace file is not
counted unless the CLI also prints its contents on one of these streams.
The compact stored failure contains safe error metadata, not the discarded
raw output; its size cannot identify which stream overflowed or by how much.

For an integration that needs a larger bounded capture, configure
`output.maxBytes` in its caller-owned JSON file and select it with
`run --config PATH` (or `AGENT_CLI_GATEWAY_CONFIG` for a resident MCP server).
The value is bound with the job's execution configuration and does not
retroactively extend a running job. For example, a 4 MiB budget per stream is:

```json
{
  "version": 2,
  "output": { "maxBytes": 4194304 }
}
```

Merge this field into the integration's existing configuration so its state
directory and deadlines remain selected. The example retains a finite limit
of 4 MiB per captured provider-output stream, up to 8 MiB across both streams; it does
not change the global default. Compare it with representative raw-stream
measurements when available. A successful run below the old limit does not
prove that a larger limit fixed an earlier overflow, whose discarded bytes
cannot be reconstructed from the compact failure record. More capture space
costs memory and does not guarantee a successful research result; retain the
execution deadline and fail on further truncation.

## Request And Terminal Wait Budgets

`timeouts` supplies Gateway-instance defaults. `agent_run` and
`agent_continue` can instead supply `timeoutMs` for one job, and one-shot
`run --timeout-ms N` does the same for one invocation. Each
invocation value must be a positive Node.js integer no greater than
`2147483647`. When it is omitted, the selected configuration's
`timeouts.requestMs` remains the execution default.

| Setting | Default | What it bounds |
| --- | --- | --- |
| `timeouts.healthMs` | `30000` | An individual provider discovery/health command; startup can require multiple commands. |
| `timeouts.requestMs` | `600000` | Provider process execution from spawn, including tool/search work and output, for a job without an explicit invocation timeout. It also supplies the separate synchronous queue-wait budget. |
| `timeouts.idleMs` | `30000` | Additional synchronous terminal-settlement allowance after the execution budget, so the worker can stop its process and persist the result. It is not an inactivity timer and does not reset when output arrives. |

The effective execution budget is bound to each durable job when it is created.
It stays with that job after a Gateway restart; later configuration changes do
not extend, shorten, or rebind queued or recovered work.

`job_wait` has a separate, client-facing maximum of 60 seconds. It only
observes a durable job and returns its current status or terminal result; it
does not change these execution budgets or cancel the job when the wait ends.
Use `job_cancel` to request cancellation. A synchronous `agent_run` or
`agent_continue` wait uses its job's execution and terminal-settlement timing;
it is not the 60-second observer limit.
Stored failures provide a concise Gateway-authored message and bounded
`details.stage` and `details.reason` when available; raw provider stderr is
never returned.

For example, give a long research request a fifteen-minute configured default:

```json
{
  "version": 2,
  "timeouts": {
    "requestMs": 900000,
    "idleMs": 30000
  }
}
```

Save this as a caller-owned configuration file and select it explicitly:

```bash
agent-cli-gateway run --provider grok --cwd /absolute/workspace \
  --config /absolute/research-gateway.json < /absolute/prompt.txt
```

For a resident MCP server, select the file with `AGENT_CLI_GATEWAY_CONFIG` and
restart that server. The chosen budget is included in the durable worker's
configuration binding. Editing the file does not extend a running job or
rewrite a queued job's saved configuration. There is no separate `terminalMs`
setting or `run --timeout` flag.

For one one-shot request, the equivalent is:

```bash
agent-cli-gateway run --provider grok --cwd /absolute/workspace \
  --timeout-ms 900000 < /absolute/prompt.txt
```

The caller's process/tool deadline must cover startup/routing, queue wait,
provider execution, and terminal settlement. With no queue wait, allow more
than the effective execution budget plus `idleMs`, startup/routing time, and a
caller margin. If a request queues, allow up to another execution budget for
that phase. For long work on a resident MCP server, asynchronous submission
plus `job_wait` or later `job_result` avoids holding one synchronous tool call
open; it does not change the provider execution budget.

Increasing the budget allows more time; it does not guarantee that an upstream
research request completes. Output remains subject to `output.maxBytes`.
Timeout still terminates the owned process group and returns a typed failure;
an unconfirmed process exit remains quarantined under the existing job rules.

## The Published Tool Surface

The published tool set is fixed and needs no configuration. It is
`gateway_status`, `provider_models`, `agent_run`, `agent_continue`,
`agent_sessions`, `agent_read`, `job_list`, `job_wait`, `job_status`,
`job_result`, and `job_cancel`.

`job_list` returns the latest 100 jobs in descending order by default. Pass a
positive `limit` to request another count.

There is no larger surface to opt into and no setting that reveals one.
Provider-specific facades, catalogs, routing diagnostics, native invocation
controls, and dedicated media or X-search operations were removed: they pinned
provider CLI versions and native flags, so a CLI upgrade broke them while the
ordinary prompt path kept working.

The capability catalog behind those tools declares exactly the eight operations
a built-in driver implements — a request and a session continuation for each of
the four provider CLIs. An operation nobody can execute is not cataloged.

## Restricting The Tool Surface

`tools.allowlist` and `tools.disabled` take exact MCP tool names and are the
only tool-surface settings that still do anything. Both default to empty, and
denial wins:

```json
{
  "version": 2,
  "tools": {
    "allowlist": ["agent_run", "agent_continue", "gateway_status"],
    "disabled": ["job_cancel"]
  }
}
```

`doctor --json` reports `policyDenials`, a seven-day summary of bounded
public/internal pre-job denial aggregates. These records contain only operation,
provider, phase, stable code/reason, response mode, count, and timestamps.
Operation and provider dimensions are fixed Gateway allowlists; unknown values
collapse to `unknown` before persistence.
They never contain prompt, query, cwd, request id, provider response, or
credentials.
The report defaults to seven days. Daily aggregates retain at most 30 date
buckets and older buckets are opportunistically removed when the next denial
is recorded; this is not a wall-clock deletion guarantee. A minimal
de-identified response shape is:

```json
{
  "policyDenials": {
    "windowDays": 7,
    "total": 3,
    "top": [
      {
        "publicOperation": "agent_run",
        "operationId": "codex.request",
        "provider": "codex",
        "phase": "routing",
        "code": "policy_denied",
        "reason": "provider_denied",
        "responseMode": "async",
        "count": 3,
        "firstSeenAt": "2026-01-01T00:00:00.000Z",
        "lastSeenAt": "2026-01-02T00:00:00.000Z"
      }
    ]
  }
}
```

## Invocation Acknowledgements

Antigravity is host-privileged (no Gateway-enforced sandbox boundary). Its observed native memory and `external_write` behavior are accepted by default via `sideEffects.hostPrivilegedRouting: "trusted_workspace"`, which lets the workspace accept that risk without repeating `riskAcknowledgement` on every call. Set `hostPrivilegedRouting: "disabled"` to require the invocation-scoped `riskAcknowledgement: "host_privileged_native_memory"` on each Antigravity call. Workspace trust is not a sandbox, tool-policy, network, or writable-root guarantee.

The installed Agy headless mode can soft-deny file reads and command
confirmations despite its edit setting, then exit successfully with an
explanatory reply. Gateway returns that reply for primary-agent assessment; it
does not prove that a requested task completed.

## Policy Rules

Zero configuration starts the MCP control plane and discovery. Candidate policy starts with disabled memory for fresh Claude, Codex, and Grok operations, session-only memory for their continuation operations, and native memory for Antigravity. A binary on `PATH` is necessary but not sufficient: authentication, platform/architecture support, and adapter compatibility still apply. Stronger caller requirements for memory, sandboxing, persistence, tools, or network egress are never weakened. Compact workspace writes request native edit permission; explicitly stronger write scopes remain subject to driver support. Provider-specific policy enforcement is accepted only when the selected driver proves it; otherwise the route fails closed.

Built-in drivers are assembled by the packaged product. There is no end-user setting for driver resolvers or process executors; those are internal implementation contracts. A failed compatibility gate only makes that operation unavailable through the Gateway and does not affect direct use of the CLI.
