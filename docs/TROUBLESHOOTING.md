# Troubleshooting

## Start with doctor

Run the check from the same environment that starts your MCP client:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz' doctor
```

For a development checkout, build it first and run its local entry point:

```bash
node /absolute/path/to/agent-cli-gateway/dist/cli.js doctor
```

For machine-readable output:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz' doctor --json
```

Each provider is reported independently. One missing or logged-out CLI should
not prevent another ready CLI from working. A binary found on `PATH` proves only
that it exists; authentication, model, policy, and request eligibility are
separate checks.

## The Gateway command is not found

- Install Node.js 22.13.0 or newer.
- Prefer the pinned GitHub Release asset `npx` MCP configuration from README.
- For a global installation, run
  `npm install -g 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz'`.
- If installed globally, confirm the npm global bin directory is on the MCP
  client's `PATH`.

## The CLI works in Terminal but not through MCP

Desktop clients may start with a different `PATH`, `HOME`, temporary directory,
or login environment from an interactive shell.

- Use an absolute provider binary path in `providers.<id>.binary` if needed.
- Log in with the provider CLI as the same macOS user that starts the MCP
  client.
- Fully restart the MCP client after installing or logging in to a CLI.
- Ensure any provider-required environment variables exist in the environment
  of the MCP client, not only in an unrelated Terminal tab.

The Gateway deliberately forwards a limited environment rather than copying
every shell variable into provider processes.

## A provider CLI was upgraded while the Gateway is running

For a changed configured executable, `PATH` target, or symlink target, send a
new request: the resident Gateway observes the executable before routing and
refreshes that provider automatically. It does not need a restart merely to
adopt a compatible CLI upgrade.

Finish the CLI upgrade before submitting work. The Gateway checks the provider
entrypoint but does not lock or copy the externally managed installation. If an
installer changes the entrypoint or adjacent package files concurrently with
the final worker-authority check or OS exec, the in-flight request may use the
already-resolved generation, observe the replacement, or fail with a normal
OS/provider compatibility error. Retry after the upgrade completes; the next
new request observes the installed entrypoint.

This does **not** reload the configuration file or import a `PATH` change made
to a different shell after the MCP client started; restart the MCP client for
those changes. If the refreshed CLI is incompatible, the new request returns a
typed availability error. Queued jobs keep their original binding and can end
as `incompatible` before a provider process is started; submit a new request
after resolving the CLI/driver issue rather than expecting the queued job to
be rebound.

## A provider is unavailable

Check `doctor --json` for the first failed readiness stage:

- `binary`: install the CLI or correct its configured path;
- `authentication`: use the provider's own login command;
- `model`: remove an invalid explicitly requested model or refresh the CLI;
- `policy`: adjust only the narrow policy that the requested operation needs;
- `requestEligibility`: follow the attached remediation.

`capability_unavailable` means the requested Gateway binding cannot currently
run. It does not mean other providers are unavailable, and the Gateway does not
silently switch a manually selected provider.

A request naming `provider: "agy"` that immediately returns `policy_denied`
("Provider is disabled by configuration") means Antigravity is still off:
`providers.agy.enabled` defaults to `false`. Set it to `true` in the Gateway
config and restart before delegating to `agy`; `doctor` does not probe a
disabled provider either.

`provider_models` is a discovery helper, not a prerequisite for a normal
request. When an invocation does not explicitly require an exact model, an
unknown actual-model report can coexist with an eligible request because the
provider's default model is still usable.

## The MCP client cannot connect

- For the release tarball, configure `npx -y` with the pinned GitHub argument
  from README. For a development checkout, use the local build entry point in
  [Client Integration](CLIENT-INTEGRATION.md#development-checkout).
- Do not wrap the command in a script that prints banners or diagnostics to
  stdout; stdio MCP reserves stdout for protocol messages.
- Increase the client's startup timeout if provider discovery is slow.
- Validate that the client configuration is valid JSON or TOML and restart the
  client after editing it.

## Configuration fails to parse

The configuration schema is strict:

- Check JSON syntax.
- Remove unknown keys.
- Check `~/.config/agent-cli-gateway/config.json` or the path selected by
  `AGENT_CLI_GATEWAY_CONFIG`.
- If no overrides are needed, remove the config file and use zero-config
  defaults.

## A research request fails with output_overflow but the saved result is small

For the compatibility provider-process path, `output_overflow` with stored
`details.stage: "provider_process"` means stdout or stderr exceeded the
configured capture budget. These are separate byte budgets, each defaulting
to 4 MiB. The final Gateway response and stored failure are produced later;
their small size does not contradict an earlier raw-stream overflow.

In Grok `streaming-json`, tool/status frames count alongside answer text.
Measure each raw stream without exposing its contents before choosing a finite
caller-specific `output.maxBytes`. Do not infer the needed limit from final
JSON size, and do not remove the cap or ignore the truncation flag. See
[Provider Output Budget](CONFIGURATION.md#provider-output-budget).

## A long research request times out

A successful short request does not prove that a full research request fits
the default 600-second execution budget. Inspect the canonical failure and
durable job before changing the budget.

Set a per-job budget with positive-integer `timeoutMs` on `agent_run` or
`agent_continue`, or use `run --timeout-ms N` for a one-shot invocation.
The maximum is `2147483647` milliseconds. When neither
is supplied, `timeouts.requestMs` from the selected configuration remains the
default. The effective budget is stored with the job, so a later configuration
change or Gateway restart does not alter it.

`agent_run` starts asynchronously by default. Use `job_wait` to observe one
job (defaults to 60 seconds, up to 300 seconds), then use it again or call `job_result` later. The
observation wait does not cancel the running job or change its execution
budget. Use `job_cancel` when cancellation is intended.

Stored job failures include a concise Gateway-authored message and bounded
`details.stage` and `details.reason` when available. Raw provider stderr is
never returned.

- `code: "timeout"` with `details.reason: "provider_process"` in the synchronous
  response means the Gateway's provider-process timer expired. The stored job
  failure records this as `details.stage: "provider_process"`. Check
  the selected `timeouts.requestMs` or the explicit per-job budget.
- `details.reason: "queue_wait_timeout"` means the synchronous caller exhausted
  its queue budget before observing execution.
- `details.reason: "execution_settlement_timeout"` means the synchronous wait
  expired before a terminal job result was observed. Read the job's current
  state and cancellation outcome; do not assume the provider has exited.
- A caller that kills the Gateway before receiving canonical JSON has reached
  its own deadline. Increasing that deadline alone does not change the
  Gateway's provider budget.

Use the existing [request and terminal wait configuration](CONFIGURATION.md#request-and-terminal-wait-budgets)
for longer work. `idleMs` is terminal-settlement allowance, not a silent-output
timeout. A synchronous caller's deadline must cover execution and cleanup, in
addition to startup and any queue wait. A larger budget does not make upstream
tools faster or guarantee a successful research result.

## A request needs an idempotency key

`idempotencyKey` is optional. Supply one only when retrying the same explicit
request and you want that retry deduplicated. Use a new key for a new logical
operation; changing the request while reusing a key returns
`idempotency_conflict`. If you omit it, the Gateway makes no cross-retry
deduplication guarantee.

## A media, X-search, or provider-specific tool is missing

The Gateway publishes exactly eleven tools: `gateway_status`,
`provider_models`, `agent_run`, `agent_continue`, `agent_sessions`,
`agent_read`, `job_list`, `job_wait`, `job_status`, `job_result`, and
`job_cancel`. There is no configuration that adds more.

Dedicated X-search, image, edit, and video operations were removed. They pinned
a provider CLI version and its native flags, so a CLI upgrade broke them while
the ordinary prompt path kept working. Ask for the same work through
`agent_run` or `agent_continue` instead:

```text
agent_run({
  "provider": "grok",
  "prompt": "Search X for recent posts about bitcoin and summarize the top 5.",
  "cwd": "/absolute/workspace"
})
```

The provider CLI uses its own native tools when they are available to the
installed CLI and account. Results can report an absolute local output path in
`value.result.text` and `links`; `files` is optional and is not an automatic
artifact inventory. What the provider can and cannot do is the provider's
contract, not the Gateway's.

## A job is still queued or has an unknown outcome

Jobs and sessions use the existing SQLite state. The Gateway launches a
detached worker per turn, so an MCP transport disconnect does not cancel that
turn. Separate sessions can run concurrently; later turns in the same session
wait for the current turn to finish and are handed off by its worker even after
the client disconnects. A runnable submission waits for the detached process
to spawn before returning acceptance. `spawn_failed` means this handoff could
not start; other unstarted queued turns in that session also fail, so they do
not remain silently queued. A later new request can attempt a new handoff.

A queued job that has not started can be recovered after restart. A job whose
provider process may already have started is never blindly replayed; inspect
its durable state instead.

- `incompatible` means revalidation failed before a provider was started.
- `orphan_process_unknown` means a previous owner may have started a provider
  but process closure could not be proven. Related locks remain quarantined to
  avoid repeating a side effect.

The existing dispatcher scan releases those locks only after the recorded
provider PID and its entire process group are both confirmed absent. The job
keeps its original `orphan_process_unknown` outcome and completed event;
`terminationConfirmed: true` means its resource quarantine has been resolved,
not that the original request succeeded. A missing process identity, a live
process group, or an inconclusive OS check keeps the quarantine in place.
There is no automatic replay or process killing during this reconciliation.

One-shot `run` handles SIGTERM and SIGINT by cancelling its own work and waiting
for process-group cleanup. SIGKILL cannot be handled; after the provider exits,
the next dispatcher scan performs the absence check described above. Callers
should allow the configured request timeout plus cleanup time, or use a
graceful termination signal before resorting to SIGKILL.

Use `job_wait` for a bounded observation of up to 60 seconds. It does not
cancel the task when its wait ends. Inspect `job_status`, `job_result`,
`job_list`, `agent_sessions`, or `agent_read` for durable status and history.
`job_list` returns the latest 100 jobs in descending order by default; pass a
positive `limit` to request another count.

## `nativeResume` is missing from a session

`nativeResume` is optional. The Gateway supplies it only when the session is
active, its provider-native identity has been verified, and the latest recorded
execution directory can still be recovered and matched to that session. Use the
Gateway `gatewaySessionId` with `agent_continue` when the field is absent.

When it is present, use its fixed `executable`, argument array, and `cwd` as a
direct-CLI handoff. The native `id` is distinct from `gatewaySessionId`. The
array is not a shell command: any consumer that creates one is responsible for
shell-quoting each value.

## A session from before the upgrade is missing

The state file is versioned by name (`state-v12.sqlite` for this release).
There are no in-place migrations and no automatic backups: a 0.5.0 Gateway
never reads or rewrites an older install's `state.sqlite`, so a global upgrade
no longer breaks a different install still pinned to an older Gateway version.
The trade-off is that sessions created before the upgrade are not visible to
the new version and cannot be continued with `agent_continue`. Start a new
session, or keep using the old version's binary against its own state file
until you no longer need that session; delete the old file manually once it is
no longer needed.

## Local state uses the wrong directory

Set `stateBaseDir` to a user-writable location. The Gateway does not currently
delete data automatically by age. Stop all Gateway processes before manually
removing that directory. `artifactBaseDir` is not a current configuration
setting and should be removed from older configuration files.

Provider CLIs and provider services keep data under their own policies; deleting
Gateway files does not delete provider-side data.

## Antigravity sandbox input is rejected, or a headless task reports it could not read or run

This is expected. The observed Antigravity flag is not represented as a verified
filesystem or network boundary. Treat Antigravity execution as host-privileged;
workspace trust is not a sandbox.

The installed Agy headless mode can soft-deny `read_file` and command
confirmations even when its native accept-edits setting is active, then exit
successfully with an explanatory reply. Gateway returns that reply for the
primary agent to assess; it does not prove that the requested task completed.

When the task should run with automatic tool approval, set
`access: "full_access"` on `agent_run` or `agent_continue` for Antigravity.
Only the Agy adapter then passes `--dangerously-skip-permissions` to that
invocation. Ordinary `workspace_write` and other providers do not enable this
flag.

For a continued task, use `agent_continue`. It inherits the session's provider
binding, working directory, and explicit settings.

## Still stuck?

Open an issue using the bug template and include:

- Gateway, Node.js, macOS, and provider CLI versions;
- redacted `doctor --json` output;
- the operation name and structured error code;
- whether the same provider CLI works directly for the same macOS user.

Do not include prompts, credentials, private paths, provider session files, or
raw provider output. Security vulnerabilities should be reported privately as
described in [SECURITY.md](../SECURITY.md).
