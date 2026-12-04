# Client Integration

Local stdio MCP. Prefer **zero install** through the pinned v0.5.1 GitHub
Release tarball with `npx` (Agent-friendly). Global bin is optional. The
release artifact channel is GitHub Releases, not the npm registry.

Do not wrap the command with scripts that print banners or diagnostics to stdout.
Client config only launches the Gateway — no driver resolvers, executors, or evidence objects.

For scripts that need a single model result rather than MCP transport, use `run`: prompt on stdin,
provider/model/effort/cwd as arguments, and one versioned canonical JSON object on stdout.

```bash
printf '%s\n' 'Return a short digest' | agent-cli-gateway run \
  --provider codex --model gpt-5.6-sol --effort high --cwd /absolute/workspace
```

`run` uses `contractVersion: "1.0"`. Every success includes `operation`,
`provider`, and `ok: true`, plus the request's text or structured value; a
Claude or Codex request also returns `value.actualModel` when the CLI proves it.
Failures use `ok: false` plus `code`, `message`, and `retryable`. Exit codes are
`0` for canonical success, `1` for execution/provider failure, and `2` for CLI
input or bootstrap validation failure. Validate the canonical envelope first,
then the value shape.

`--cwd` is optional for `run` and defaults to the CLI process's own working
directory when omitted. This differs from the MCP `agent_run` tool, which
always requires an absolute `cwd`: an MCP server is a separate long-lived
process with no view of the calling agent's directory, while a one-shot `run`
invocation already runs inside the caller's own process and shell.

For long research, select a caller-owned file with `run --config PATH` and set
`timeouts.requestMs` there, or use `run --timeout-ms N` for one invocation.
The default is 600 seconds of provider execution. `--timeout-ms` accepts a
positive integer up to `2147483647`. Set the caller's process/tool deadline
above the Gateway's execution and settlement budgets, including startup and any
queue wait; changing only the caller deadline leaves the Gateway budget
unchanged. See
[Request And Terminal Wait Budgets](CONFIGURATION.md#request-and-terminal-wait-budgets)
for the configuration and timing contract. On caller cancellation, send
`SIGTERM` to a one-shot Gateway and wait for its cleanup before escalating;
`SIGKILL` cannot run the cancellation handler.

## Generic MCP Client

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

If `agent-cli-gateway` is already on `PATH`:

```json
{
  "mcpServers": {
    "agent-cli-gateway": {
      "command": "agent-cli-gateway"
    }
  }
}
```

## Development checkout

Build the checkout before using its local MCP surface:

```bash
cd /absolute/path/to/agent-cli-gateway
npm ci
npm run build
```

Point a development MCP client at the local build:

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

## Codex CLI (v0.5.1 release target)

Codex uses `~/.codex/config.toml`. Minimal entry with npx:

```toml
[mcp_servers.agent_cli_gateway]
command = "npx"
args = ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz"]
startup_timeout_sec = 30
tool_timeout_sec = 75
```

This timeout is for the default asynchronous workflow: `agent_run` returns a
durable job, and each `job_wait` call waits 60 seconds by default (up to 300 seconds). For an explicit
synchronous call, set the client timeout above queue wait + execution budget +
`idleMs` + startup/routing margin. The default fixed budgets alone total 1230
seconds; a per-request execution override can require more.

Codex's MCP approval rules still apply. With `approval_policy = "never"`, a
tool that requires approval can be rejected before the Gateway creates a job.
For an already authorized unattended task, `codex exec --approve-for-me`
routes approvals to Codex's automatic reviewer and selects its workspace-write
sandbox. Use the host's normal approval controls for interactive tasks.

Or install the pinned GitHub release tarball globally and use the binary
(`command = "agent-cli-gateway"`, no args):

```bash
npm install -g 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz'
```

Optional: narrow `enabled_tools` if the client should not see every tool. The
published surface is fixed — status, model discovery, agent, session, and job
tools — and there is no larger surface to opt into. Multi-turn uses
`agent_continue` with a gateway `sessionId` from a prior `agent_run` (Claude,
Codex, Grok, Agy).

## Claude Code / Claude CLI

Register once for the current project (npx, no global install):

```bash
claude mcp add --transport stdio agent-cli-gateway -- npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz'
```

Or with a global bin:

```bash
claude mcp add --transport stdio agent-cli-gateway -- agent-cli-gateway
```

Register for all projects:

```bash
claude mcp add --transport stdio --scope user agent-cli-gateway -- npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.1/agent-cli-gateway-0.5.1.tgz'
```

Check connection:

```bash
claude mcp list
claude mcp get agent-cli-gateway
```

Inside a Claude Code session, use `/mcp` to inspect the connected server and approve tool use when prompted.

## Claude Desktop

Current Claude Desktop guidance favors Desktop Extensions (`.mcpb`) for installing local MCP servers. This repository is not packaged as an extension yet.

For immediate use, use this **manual development configuration** if your Claude Desktop build exposes local MCP server configuration:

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

After editing Desktop configuration, fully quit and restart Claude Desktop. In current Desktop builds, connected servers and tools can also be checked from the chat input `+` menu under Connectors or from Developer/Extension settings.

Packaging this server as `.mcpb` is a later candidate for a first-class Desktop install flow.

## Development Checkout

Use the built local entry point when running from a repository checkout:

```bash
cd /path/to/agent-cli-gateway
npm ci
npm run build
```

The local MCP command is:

```bash
node /path/to/agent-cli-gateway/dist/cli.js
```

## Recommended First Calls

Use `gateway_status` with `{}` to verify the MCP connection without invoking a
model. `agent_run` requires `provider`, `prompt`, and `cwd`, starts
asynchronously by default, and uses `workspace_write` for a coding task unless
`access: "read_only"` is explicit:

```text
agent_run({
  "provider": "codex",
  "prompt": "Create a short implementation plan for this repository.",
  "cwd": "/absolute/workspace",
  "access": "workspace_write"
})
```

`cwd` is the task working directory and must be an absolute path. The Gateway is
a separate long-lived process and the MCP protocol carries no caller directory,
so the Gateway cannot infer where the calling agent is working and never falls
back to its own process directory. A request that names no directory is refused
rather than run somewhere unrelated to the task. Pass the calling agent's current
task directory when the delegated work belongs to that project — the same
directory a native sub-agent would inherit — or another absolute directory when
it does not. `workspace_write` requests native CLI edit permission; it is not a
blanket per-root containment guarantee.

Antigravity (`agy`) is optional and disabled by default
(`providers.agy.enabled: false`); enable it in the Gateway config before
delegating to it, or a request naming `provider: "agy"` returns
`policy_denied`. Once enabled, for unattended Antigravity file and command
tasks, use `provider: "agy"` with `access: "full_access"`. Only the
compatibility Agy adapter translates this to native approval of all tools; the
default remains `workspace_write`, and no other provider receives that
approval.

Save `job.jobId`, then call `job_wait` to wait for up to 60 seconds (or up to 300 seconds with an explicit `timeoutMs`):

```text
job_wait({ "jobId": "<jobId>", "timeoutMs": 60000 })
```

A successful `job_wait` or `job_result` returns
`value: { job, result }`. `result` is `null` until there is a stored result;
otherwise it contains `ok` and any text, structured data, model, error,
session, file, or link fields. Stored failures include a concise
Gateway-authored message and bounded `details.stage` and `details.reason` when
available; raw provider stderr is never returned. Reaching the wait limit does
not cancel the job. `job_list` returns the latest 100 jobs in descending order
by default; pass a positive `limit` to request another count. Use
`agent_sessions` plus `agent_read` for a session and its bounded history. The
latter returns `value: { session, jobs }`; it does not otherwise expose raw
native provider IDs.

When a completed `job_result` includes
`value.result.session.gatewaySessionId`, continue it with:

```text
agent_continue({
  "sessionId": "<gatewaySessionId>",
  "prompt": "Turn the plan into the first implementation step."
})
```

That Gateway session id is distinct from the native provider session.
`agent_continue` requires `sessionId` and `prompt`, accepts the same optional
task fields as `agent_run` except `provider`, and preserves the bound provider.
When continuation fields are omitted, it uses the latest job's `cwd` and the
explicit model, effort, and access choices from the new session. A continuation
therefore stays in the directory its session started in; supplying a different
`cwd` is refused rather than silently moving the session.
The inherited access fields and per-invocation memory behavior are defined in
[Configuration](CONFIGURATION.md#defaults-and-enums).

For a verified active session with a recoverable execution directory, the
session object can also contain `nativeResume: { id, cwd, executable, argv }`.
This is an optional direct-CLI handoff, not a replacement for the distinct
Gateway `sessionId` used by `agent_continue`. The field can appear in
`agent_sessions`, `agent_read`, synchronous agent results, and a stored
`job_wait` or `job_result` result. Use the supplied `cwd` and argument array;
if a consumer turns the array into a shell command, it must quote each value.
See [Native CLI handoff](../README.md#native-cli-handoff) for the fixed
per-provider argument forms.

`timeoutMs` on `agent_run` or `agent_continue` selects a positive execution
budget up to `2147483647` milliseconds for that job. When omitted, the
configured ten-minute default applies. The job retains its selected budget
across restart. A synchronous response can wait through execution and cleanup;
`job_wait` remains a separate observation tool capped at 300 seconds (60 seconds default) and does
not cancel work. Use `job_cancel` when cancellation is intended.

`agent_continue` is the only continuation entry point. It inherits the
session's provider binding, working directory, and explicit settings.

`idempotencyKey` is optional. Reusing the same key for the same explicit retry
deduplicates that retry. Omitting it means there is no cross-retry deduplication
guarantee.

For a fresh session in the selected-provider flow, per-call `model` and
`effort` take precedence over optional `providers.<id>.model` and
`providers.<id>.effort` defaults, then native CLI defaults.
`provider_models` is useful for discovery, but a normal request does not wait
for it. `model` is a preference for the turn, not an exact binding: an unknown
actual model does not fail a request.

Result text can include absolute output paths or URLs. When an adapter provides
generic output references, they appear within `value.result`:

```text
files: [{ path: "/absolute/workspace/output.png", mimeType: "image/png" }]
links: ["https://example.com/result"]
```

`files` and `links` are optional; callers should not treat them as an automatic
inventory of every artifact.

For Grok, normal prompts are the main path. Describe a search or media task in
`agent_run`, then continue the returned session when the task needs another
turn. The provider can use native X search plus image generation, image editing,
and video tools when available to its installed CLI and account. Ordinary Grok
image, edit, and video results can report absolute output paths in
`value.result.text`; X results can also provide `links`.

### Agy headless limitation

The installed Agy headless mode can soft-deny file reads and command
confirmations even when its edit setting is active, then exit successfully with
an explanatory reply. Gateway returns that reply for the primary agent to
assess; it is not proof that the requested task completed.

## Grok normal sessions

Normal Grok sessions reach the CLI's own native search and media tools from the
task prompt. Ask for the work in the prompt:

```text
agent_run({
  "provider": "grok",
  "prompt": "Search X for recent posts about bitcoin and summarize the top 5.",
  "cwd": "/absolute/workspace"
})
```

The Gateway no longer ships dedicated X-search, image, or video operations, and
the CLI no longer accepts `--operation`, `--limit`, `--image`, `--aspect-ratio`,
or `--duration`. Those operations pinned a specific Grok CLI version and its
native flags, so a CLI upgrade broke them while the ordinary prompt path kept
working. Whatever the provider produces — result text, absolute output paths,
`links` — comes back in the normal result envelope.

The script-friendly equivalent of a delegated task is:

```bash
printf '%s\n' 'Search X for recent posts about bitcoin and summarize the top 5.' \
  | agent-cli-gateway run --provider grok --cwd /absolute/workspace
```

`run` accepts `--provider`, `--model`, `--effort`, `--timeout-ms`, `--cwd`, and
`--config`. Its prompt comes from stdin and its result is canonical JSON.

## Safety Defaults

- Exact Codex policy is binding-owned and may use the accepted provider policy;
  the Gateway does not describe every Codex path as OS-sandboxed.
- Antigravity requests are host-privileged. The Gateway rejects the unverified
  `sandbox` input and never emits Antigravity's `--sandbox` flag.
- Agy can return a successful explanatory reply after soft-denying a headless
  file or command confirmation. Treat that reply as agent output, not task
  completion proof.
- The gateway never exposes a raw shell tool.
- Gateway result envelopes use structural public allowlists. Raw stdout,
  stderr, argv, environment, cwd, and provider envelopes are excluded.
- A provider CLI can write its own files (images, video, traces) while
  answering a prompt. Those files are provider output; the Gateway does not
  inspect or filter their contents.

## References Checked

- OpenAI Codex configuration reference: https://developers.openai.com/codex/config-reference
- Claude Code MCP quickstart: https://code.claude.com/docs/en/mcp-quickstart
- Claude Desktop local MCP server guidance: https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop
