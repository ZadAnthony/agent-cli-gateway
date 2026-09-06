# Agent CLI Gateway

Use the AI CLIs already installed on your Mac through one local stdio MCP
server.

`agent-cli-gateway` discovers and calls:

`claude` · `codex` · `grok` · `agy`

Install and log in to whichever provider CLIs you want. A missing or logged-out
provider does not prevent the others from working. The Gateway does not require
its own API keys, provider mapping, model configuration, or routing file for the
normal path.

> Version: experimental `0.3.0`. The v0.3.0 release target supports macOS.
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

## Install v0.3.0

Add this fixed server definition to your MCP client:

```json
{
  "mcpServers": {
    "agent-cli-gateway": {
      "command": "npx",
      "args": ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz"]
    }
  }
}
```

The release artifact channel is GitHub Releases, not the npm registry. The tag
in this configuration pins the exact version; change it only when you
intentionally upgrade.

Then check readiness:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz' doctor
```

`doctor` reports each provider independently and gives an install, login, or
retry action when one is unavailable.
In `doctor --json`, `catalogs.source` is `live`, `cache`, or `unknown`, so
automation can distinguish a fresh probe from a cached fallback. The optional
`policyDenials` section summarizes seven days of bounded public/internal
pre-job denial counters without prompts, queries, paths, request ids, responses,
or credentials. Reports default to a seven-day window. Daily aggregates are
kept in at most 30 date buckets and are opportunistically pruned when the next
denial is recorded; this is not a wall-clock deletion guarantee.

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
blanket per-root filesystem-containment promise. Callers that need a stronger
declared write scope use the separately supported explicit `writableRoots`
policy boundary.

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
created. Full-surface legacy auto/agent routing uses explicit request settings
or native CLI defaults; it does not apply the selected provider's configured
Gateway defaults.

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
request. The Gateway only requires exact model proof for an explicitly strict
model request; an unavailable actual-model report does not by itself fail a
normal request.

For an Antigravity task that needs unattended file or command tools, explicitly
select `full_access` in the default compatibility mode:

```text
agent_run({
  "provider": "agy",
  "prompt": "Implement the requested change and run its tests.",
  "cwd": "/absolute/workspace",
  "access": "full_access"
})
```

The compatibility Agy adapter alone translates this to native automatic
approval of all tool requests. It is never enabled by `workspace_write`,
ordinary defaults, or another provider. A continuation without `access`
inherits the session's original choice; explicit `read_only` or
`workspace_write` overrides it for that turn. See [access
configuration](docs/CONFIGURATION.md#defaults-and-enums).

## Jobs, results, and continuation

```text
job_wait({ "jobId": "<jobId>", "timeoutMs": 60000 })
```

`job_wait` observes one job for at most 60 seconds. It returns the current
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
recovered after a restart. `job_wait` is only a 60-second observer and never
cancels a job; use `job_cancel` to request cancellation. A synchronous caller
must leave enough time for execution and cleanup. See the [request and terminal
wait budgets](docs/CONFIGURATION.md#request-and-terminal-wait-budgets).

## Default MCP tools

The default surface is the normal task path:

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

The optional full surface preserves legacy and specialist provider interfaces,
plus advanced catalogs, routing diagnostics, event streams, and native
invocation controls. Normal tasks should start with `agent_run` or
`agent_continue`; see [Configuration](docs/CONFIGURATION.md) when an explicit
specialist interface is needed. New clients should use `agent_continue` for
continuation: legacy provider continuation facades on the full surface are
compatibility-only and do not provide the unified session cwd/settings
inheritance.

## Provider capabilities

| Provider CLI | Text | Continue | Additional typed capability |
| --- | --- | --- | --- |
| Claude Code (`claude`) | yes | yes | exact model and effort when the CLI can verify them |
| Codex (`codex`) | yes | yes | image generation through Codex `$imagegen` |
| Grok (`grok`) | yes | yes | normal prompts can request native X search and media tools |
| Antigravity (`agy`) | yes | yes | host-privileged workspace execution |

This table describes implemented Gateway paths, not a promise that every
provider account, CLI version, model, or upstream service is available.
`doctor` is the runtime authority for the current machine.

The supported providers are exactly `claude`, `codex`, `grok`, and `agy`.
There is no separate Gemini CLI provider.

### Agy headless limitation

The installed Agy headless mode can soft-deny file reads and command
confirmations even when its edit setting is active, then exit successfully with
an explanatory reply. Gateway returns that reply for the primary agent to
assess; it is not proof that the requested task completed.

## Grok normal sessions

For Grok, use the normal `agent_run` and `agent_continue` flow and describe the
task in the prompt. The provider can use its native X search, image generation
and editing, and video tools when they are available to the installed CLI and
account. Ordinary Grok image, edit, and video results can report absolute
output paths in `value.result.text`; X results can also provide `links`. Those
optional references are not required for normal prompt work.

The optional full surface retains `grok_x_search`, `grok_generate_image`,
`grok_edit_image`, and `grok_generate_video` as legacy specialist interfaces.
They are not needed for the default normal-session path.

### Legacy `grok_request` structured output

On the full surface, `grok_request` accepts the optional serialized
`jsonSchema` and `disableWebSearch` fields. The Gateway forwards both fields to
Grok. When `jsonSchema` is supplied, the returned `structured` value must
validate against that schema before it is placed in the existing closed public
result envelope. Supported schema roots include objects, arrays, and scalars.
Ordinary text and JSON consumers that omit `jsonSchema` keep
their existing result shape.

### Legacy `grok_x_search` wrapper

For the legacy `grok.x_search` wrapper, `read_only` describes the business operation: the Gateway
does not treat it as a workspace or external business write. It does not mean
provider-local zero persistence. Grok CLI may create a local session trace,
whose location, contents, and lifecycle are controlled by that CLI. An optional
maintainer-only parser can inspect that provider data, but it does not
participate in normal compatibility success. Uninstalling the Gateway does not
delete provider-owned local data.

This legacy X-search wrapper is Experimental and is registered only by the
exact normalized `grok.x_search` opt-in on the full surface. Each invocation
uses a fresh Gateway-issued session and runs the provider from a private
Gateway-owned context directory rather than the canonical caller workspace; the
caller cwd remains part of request identity, but is not the provider process
cwd. The Gateway fails closed if the isolated directory is equal to or nested
within the caller workspace. This cwd separation is not an OS sandbox and does
not prove that global or provider-defined ancestor context is absent.
The operation uses the provider default model; configured or per-call model and
effort preferences do not become X-search success gates. A provider session is
published for continuation only when the output echoes the same bound session
id. Valid direct structured output without a session id succeeds without
creating a verified continuation identity.

Compatibility success validates the bound query and limit, a non-empty closed
structured result, and unique HTTPS X status URLs at the Gateway boundary. The
provider must exit zero before the configured timeout and output cap; nonzero
exit, timeout, or output overflow fails the operation. Compatibility does not
pin a provider `--model`, use private trace/fan-out/capacity evidence as a
normal success gate, or retry from trace contents. Runtime version/SHA drift is
a structured warning in compatibility mode. The Grok CLI `0.2.106`
qualification baseline belongs to compatibility X search only: strict product X
search is currently unavailable because it has no independent accepted strict
evidence. This is high-availability boundary validation, not end-to-end native
provenance.

### Legacy provider-specific media wrappers

The full surface retains provider-specific media wrappers for compatibility.
They can use an optional `idempotencyKey` when an explicit retry needs
deduplication:

```text
codex_generate_image({
  "prompt": "a minimal cobalt app icon"
})

grok_generate_image({
  "prompt": "a minimal cobalt app icon"
})
```

Grok media also includes `grok_edit_image` and `grok_generate_video`. Some Grok
account policies require an `output.upload_url` that the installed CLI may not
expose. In that case the Gateway returns a structured
`zdr_upload_url_required` failure; retrying without changing the provider
prerequisite cannot fix it.

For Grok media, the Gateway selects recent regular files from the invocation's
native session directory, including when the provider reports a path directly.
Concurrent requests cannot borrow files from another session.

The one-shot command-line equivalents read prompts from stdin:

```bash
printf '%s\n' 'a minimal cobalt app icon' | agent-cli-gateway run \
  --provider codex --operation codex.generate_image \
  --aspect-ratio 1:1 --cwd /absolute/workspace
```

## Security and local data

- The Gateway is a local stdio server, not a hosted service or public HTTP
  endpoint.
- It invokes fixed typed adapters with `shell: false`; it is not a generic shell
  gateway.
- Provider CLIs may send prompts and workspace context to their own provider
  services under those providers' terms.
- SQLite can contain normalized job arguments, including prompt material,
  routes, sessions, and events.
- There is currently no automatic age-based deletion for primary job or session
  state. Stop the Gateway before manually removing its state directory. Bounded
  policy-denial date buckets are opportunistically
  pruned on the next denial record, not by a wall-clock scheduler.
- Antigravity is host-privileged. Workspace trust is not a sandbox.
- **Sensitive and restricted execution is Gated** on the default product path.
- Results use structural allowlists and known-secret redaction; this is not a
  guarantee that arbitrary model text can never contain sensitive material.

Read [Security](SECURITY.md) before using the Gateway with private repositories
or sensitive prompts.

## Update or uninstall

For the `npx` configuration above, changing or removing the MCP server entry is
enough to stop using the Gateway.

For a global installation:

```bash
npm install -g 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz'
npm uninstall -g agent-cli-gateway
```

Uninstalling the npm package does not delete Gateway state, provider CLI
sessions, or provider-service data.

## Troubleshooting

Start with:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz' doctor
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
