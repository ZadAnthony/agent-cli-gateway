# Agent CLI Gateway

Use the AI CLIs already installed on your Mac through one local stdio MCP
server.

`agent-cli-gateway` discovers and calls:

`claude` · `codex` · `grok` · `agy`

Install and log in to whichever provider CLIs you want. A missing or logged-out
provider does not prevent the others from working. The Gateway does not require
its own API keys, provider mapping, model configuration, or routing file for the
normal path.

> Version: experimental `0.5.1`. The v0.5.1 release target supports macOS.
> Current live provider evidence is from macOS arm64. Linux is CI-only, and
> Windows is not supported.

## Prerequisites

- macOS
- Node.js 22.13 or newer, with npm
- At least one supported provider CLI on `PATH`, already logged in through its
  normal login flow
- Any MCP client that supports local stdio servers

The provider CLI must be logged in for the same macOS user and environment that
starts the MCP client.

## Install v0.5.1

Add this fixed server definition to your MCP client:

```json
{
  "mcpServers": {
    "agent-cli-gateway": {
      "command": "npx",
      "args": ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz"]
    }
  }
}
```

The release artifact channel is GitHub Releases, not the npm registry. The tag
in this configuration pins the exact version; change it only when you
intentionally upgrade.

Then check readiness:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz' doctor
```

`doctor` reports each provider independently and gives an install, login, or
retry action when one is unavailable. The Gateway no longer probes every
provider at startup; a provider is probed the first time a request names it,
or when `doctor` runs. `doctor --json` reports each provider's own
`live`/`cache`/`unknown` freshness, so one slow provider no longer forces the
whole report onto a stale cached snapshot.

## Develop from a checkout

Build a checkout and point a development MCP client at its local entry point:

```bash
cd /absolute/path/to/agent-cli-gateway
npm ci
npm run build
node /absolute/path/to/agent-cli-gateway/dist/cli.js doctor
```

```json
{
  "mcpServers": {
    "agent-cli-gateway-local": {
      "command": "node",
      "args": ["/absolute/path/to/agent-cli-gateway/dist/cli.js"]
    }
  }
}
```

## First call

The default public `agent_run` request requires `provider`, `prompt`, and `cwd`.
It starts an asynchronous job. Coding requests default to `workspace_write`; set
`access` to `read_only` when the task should only inspect files.

`cwd` is the task working directory and must be an absolute path. The Gateway
runs as its own process, so its working directory says nothing about the calling
agent's task and is never used as a fallback: a request that names no directory
is refused instead of running somewhere unrelated. Pass the calling agent's
current task directory to work on that project, exactly as a native sub-agent
would inherit it, or another absolute directory for work that belongs outside
it. `workspace_write` asks the native CLI for edit permission; it is not a
blanket per-root filesystem-containment promise.

```text
agent_run({
  "provider": "codex",
  "prompt": "Explain the failing tests",
  "cwd": "/absolute/workspace",
  "access": "workspace_write"
})
```

The response contains `job.jobId`. Save it before doing anything else with the
task.

`model`, `effort`, `access`, `responseMode`, `timeoutMs`, and
`idempotencyKey` are optional. `timeoutMs` is a positive integer in
milliseconds, at most `2147483647`; when omitted, the request uses the selected
configuration's execution timeout. For a new session in this selected-provider
flow, per-call model and effort win over `providers.<id>.model` and
`providers.<id>.effort`; those provider settings in turn win over native CLI
defaults. A continued session keeps the explicit fields chosen when it was
created.

```text
agent_run({
  "provider": "claude",
  "prompt": "Review this design",
  "model": "claude-sonnet-5",
  "effort": "high",
  "access": "read_only"
})
```

`provider_models` is a discovery helper, not a prerequisite for a normal
request. `model` is a preference for the turn; an unavailable actual-model
report does not by itself fail a request.

Antigravity (`agy`) is optional and disabled by default. Enable it first with
`{"version":2,"providers":{"agy":{"enabled":true}}}` in the Gateway config;
while disabled, `doctor` and startup never probe it, and `agent_run` with
`provider: "agy"` returns `policy_denied` ("Provider is disabled by
configuration"). Once enabled, an Antigravity task that needs unattended file
or command tools can explicitly select `full_access`:

```text
agent_run({
  "provider": "agy",
  "prompt": "Implement the requested change and run its tests.",
  "cwd": "/absolute/workspace",
  "access": "full_access"
})
```

The Agy adapter alone translates this to native automatic
approval of all tool requests. It is never enabled by `workspace_write`,
ordinary defaults, or another provider. A continuation without `access`
inherits the session's original choice; explicit `read_only` or
`workspace_write` overrides it for that turn. See [access
configuration](docs/CONFIGURATION.md#defaults-and-enums).

## One-shot CLI

Two of the three real consumers on this machine call the Gateway through its
CLI, not MCP — scheduled Python jobs run `agent-cli-gateway run --provider
grok` directly. `run` is a first-class entry point for a single request from a
script or scheduled job, with no MCP client involved:

```bash
printf '%s\n' 'Summarize open PRs' | agent-cli-gateway run --provider grok
```

```text
run --provider <claude|codex|grok|agy> [--cwd PATH] [--model M]
    [--effort E] [--timeout-ms N] [--config PATH]
```

The prompt comes from stdin. `run` prints exactly one JSON object to stdout
with `contractVersion: "1.0"`, `ok`, `provider`, `text`, `actualModel` (when
the CLI proves it), and on failure `error: { code, message, ... }`. `--cwd` is
optional here and defaults to the CLI process's own working directory — unlike
the MCP `agent_run` tool, which always requires an absolute `cwd` because the
Gateway process cannot see a separate caller's directory. See [Client
Integration](docs/CLIENT-INTEGRATION.md) for the full contract, exit codes, and
timeout guidance.

## Jobs, results, and continuation

```text
job_wait({ "jobId": "<jobId>", "timeoutMs": 60000 })
```

`job_wait` defaults to 60 seconds and observes one job for up to 300 seconds. It returns the current
status and includes the result when the job is terminal. Reaching that wait
limit does not cancel the task; call it again later or use `job_result` to read
the stored result. `job_list` returns the latest 100 jobs in descending order
by default; pass a positive `limit` to request another count. `agent_sessions`
and `agent_read` discover sessions and their bounded job history.

Successful `job_wait` and `job_result` responses put
`{ job, result }` in `value`. `result` is `null` until there is a stored result;
otherwise it contains `ok` plus any text, structured data, model, error,
session, file, and link fields. Stored failures include a concise
Gateway-authored message and bounded `details.stage` and `details.reason` when
available; raw provider stderr is never returned. `agent_sessions` returns
`value.sessions`, and `agent_read` returns `value.session` with chronological
`value.jobs`. They do not otherwise expose native provider IDs; the optional
`nativeResume` handoff below is the deliberate exception.

Result text can include absolute output paths or URLs. When an adapter provides
generic output references, they appear within `value.result`:

```text
files: [{ path: "/absolute/output.png", mimeType: "image/png" }]
links: ["https://example.com/result"]
```

`files` and `links` are optional; callers should not treat them as an automatic
inventory of every artifact.

When `job_result` includes `value.result.session.gatewaySessionId`, continue
with that distinct Gateway session id:

```text
agent_continue({
  "sessionId": "<gatewaySessionId>",
  "prompt": "Now turn that into an implementation plan"
})
```

`agent_continue` requires `sessionId` and `prompt`. It accepts the same optional
task fields as `agent_run` except `provider`, and binds the continuation to the
provider-native session. When those fields are omitted, it inherits the latest
job's `cwd` and keeps the session's explicit model, effort, and access choices
rather than silently choosing new ones.

### Native CLI handoff

An active session with a verified native identity and a usable recorded working
directory can include this optional handoff instruction. It can appear in a
session returned by `agent_sessions` or `agent_read`, a synchronous
`agent_run` or `agent_continue` result, or a stored result from `job_wait` or
`job_result`:

```text
session: {
  gatewaySessionId: "<gatewaySessionId>",
  nativeResume: {
    id: "<native-provider-id>",
    cwd: "/absolute/workspace",
    executable: "codex",
    argv: ["resume", "<native-provider-id>"]
  }
}
```

`gatewaySessionId` remains the Gateway alias for `agent_continue`; the
`nativeResume.id` is the distinct provider-native identity. The Gateway omits
`nativeResume` if the session is inactive or unverified, or if it cannot
recover a matching working directory. Its fixed arguments are:

| Provider | `executable` and `argv` |
| --- | --- |
| Claude Code | `claude`, `['--resume', id]` |
| Grok | `grok`, `['--resume', id]` |
| Codex | `codex`, `['resume', id]` |
| Antigravity | `agy`, `['--conversation', id]` |

Treat `argv` as an argument array, not a shell command. A consumer that renders
it for a shell is responsible for quoting every value and for starting the CLI
in the supplied `cwd`.

`idempotencyKey` is optional. Reuse one only for an explicit retry of the same
request to deduplicate that retry. When it is omitted, the Gateway makes no
cross-retry deduplication guarantee.

Provider execution defaults to 600 seconds, including asynchronous work. An
explicit `timeoutMs` is bound to its job and remains unchanged if that job is
recovered after a restart. `job_wait` is a bounded observer (default 60 seconds, max 300 seconds) and never
cancels a job; use `job_cancel` to request cancellation. A synchronous caller
must leave enough time for execution and cleanup. See the [request and terminal
wait budgets](docs/CONFIGURATION.md#request-and-terminal-wait-budgets).

## MCP tools

The published surface is the delegation lifecycle and nothing else:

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

This list is fixed. There is no second, larger tool surface and no
provider-specific facade: every dispatch goes through `agent_run`, every
continuation through `agent_continue`, and a provider CLI that the Gateway
cannot verify is refused at dispatch rather than hidden from the tool list.

## Provider capabilities

| Provider CLI | Text | Continue | Additional typed capability |
| --- | --- | --- | --- |
| Claude Code (`claude`) | yes | yes | exact model and effort when the CLI can verify them |
| Codex (`codex`) | yes | yes | app-server thread execution with verified thread identity |
| Grok (`grok`) | yes | yes | normal prompts can request the CLI's own native tools |
| Antigravity (`agy`) | yes | yes | optional, off by default — host-privileged workspace execution once enabled |

This table describes implemented Gateway paths, not a promise that every
provider account, CLI version, model, or upstream service is available.
`doctor` is the runtime authority for the current machine. `agy` must be
enabled with `providers.agy.enabled: true` before it is probed or dispatched;
see [Configuration](docs/CONFIGURATION.md#defaults-and-enums).

The supported providers are exactly `claude`, `codex`, `grok`, and `agy`.
There is no separate Gemini CLI provider.

### Agy headless limitation

The installed Agy headless mode can soft-deny file reads and command
confirmations even when its edit setting is active, then exit successfully with
an explanatory reply. Gateway returns that reply for the primary agent to
assess; it is not proof that the requested task completed.

## Grok normal sessions

For Grok, use the normal `agent_run` and `agent_continue` flow and describe the
task in the prompt. The provider can use its own native tools — including X
search, image generation and editing, and video — when they are available to
the installed CLI and account. Those results can report absolute output paths
in `value.result.text` and X results can provide `links`; both are optional and
are produced by the CLI itself, not by a Gateway-specific operation.

The Gateway no longer ships dedicated X-search or media operations. They pinned
provider CLI versions and native flags that upstream releases changed, so a CLI
upgrade broke them while the ordinary prompt path kept working. Ask for the
same work in the prompt instead.

## Security and local data

- The Gateway is a local stdio server, not a hosted service or public HTTP
  endpoint.
- It invokes fixed typed adapters with `shell: false`; it is not a generic shell
  gateway.
- Provider CLIs may send prompts and workspace context to their own provider
  services under those providers' terms.
- SQLite can contain normalized job arguments, including prompt material,
  sessions, and job payloads.
- The state file is versioned by name (`state-v12.sqlite` for this release).
  There are no in-place migrations and no automatic backups; an older Gateway
  install keeps using its own state file untouched. At startup, the Gateway performs bounded pruning of old terminal jobs beyond the newest 500 and older than 30 days (preserving active sessions, locks, and unexpired idempotency keys), while there is no user-configurable retention period. Stop the Gateway before manually removing its state directory.
- Antigravity is host-privileged and optional (disabled by default). Workspace
  trust is not a sandbox.
- `access` is the only permission control the public tools accept. There is no
  request field that widens sandboxing, network egress, persistence, or
  provider-local retention beyond the fixed defaults.
- Results use structural allowlists and known-secret redaction; this is not a
  guarantee that arbitrary model text can never contain sensitive material.

Read [Security](SECURITY.md) before using the Gateway with private repositories
or sensitive prompts.

## Update or uninstall

For the `npx` configuration above, changing or removing the MCP server entry is
enough to stop using the Gateway.

For a global installation:

```bash
npm install -g 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz'
npm uninstall -g agent-cli-gateway
```

Uninstalling the npm package does not delete Gateway state, provider CLI
sessions, or provider-service data.

## Troubleshooting

Start with:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz' doctor
```

Common cases:

- One provider says “not logged in”: log in with that CLI and restart the MCP
  client; other ready providers remain usable.
- The CLI works in Terminal but not through MCP: the desktop client may have a
  different `PATH`, `HOME`, or login environment.
- No provider is eligible: install or log in to at least one supported CLI.
- A call takes a long time: provider model and network time are included in the
  wall-clock duration.

See [Troubleshooting](docs/TROUBLESHOOTING.md) for structured errors and
recovery steps.

## Development

```bash
git clone https://github.com/ZadAnthony/agent-cli-gateway.git
cd agent-cli-gateway
npm ci
npm test
npm run build
```

`npm run smoke:mcp` separately exercises the four real CLIs using their existing
logins and temporary workspaces. It requests Antigravity `full_access`, checks
file work and result retrieval across MCP reconnection, then verifies session
continuation and Antigravity's explicit read-only override.

Useful documentation:

- [Client integration](docs/CLIENT-INTEGRATION.md)
- [Configuration](docs/CONFIGURATION.md)
- [Compatibility](docs/COMPATIBILITY.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Contributing](CONTRIBUTING.md)
- [Support](SUPPORT.md)

Licensed under the [MIT License](LICENSE).
