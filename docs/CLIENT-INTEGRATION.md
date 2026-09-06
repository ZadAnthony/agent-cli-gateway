# Client Integration

Local stdio MCP. Prefer **zero install** through the pinned v0.3.0 GitHub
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
`provider`, and `ok: true`. Ordinary agent and X-search operations return their
operation-specific text/structured value; an exact Claude or Codex request also
returns `value.actualModel`. Media operations return
`value.structured.path` plus `value.structured.kind` (`image` or `video`) rather
than requiring `value.text`. Failures use `ok: false` plus `code`, `message`,
and `retryable`. Exit codes are `0` for canonical success, `1` for
execution/provider failure, and `2` for CLI input or bootstrap validation
failure. Validate the canonical envelope first, then validate the value shape
for the selected operation.

For long research, select a caller-owned file with `run --config PATH` and set
`timeouts.requestMs` there, or use `run --timeout-ms N` for one invocation.
The default is 600 seconds of provider execution. `--timeout-ms` accepts a
positive integer up to `2147483647` for normal and specialist operations. Set
the caller's process/tool deadline above the Gateway's execution and settlement
budgets, including startup and any queue wait; changing only the caller deadline
leaves the Gateway budget unchanged. See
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
      "args": ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz"]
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

## Codex CLI (v0.3.0 release target)

Codex uses `~/.codex/config.toml`. Minimal entry with npx:

```toml
[mcp_servers.agent_cli_gateway]
command = "npx"
args = ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz"]
startup_timeout_sec = 30
tool_timeout_sec = 75
```

This timeout is for the default asynchronous workflow: `agent_run` returns a
durable job, and each `job_wait` call waits at most 60 seconds. For an explicit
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
npm install -g 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz'
```

Optional: narrow `enabled_tools` if the client should not see every tool. The
default surface contains the core status, model discovery, agent, session, and
job tools. `tools.surface: "full"` preserves legacy and specialist provider
interfaces, including the retained Grok compatibility facades
`grok_generate_image`, `grok_edit_image`, and `grok_generate_video`. They are
for older full-surface consumers; normal prompt work uses `agent_run` and
`agent_continue`. Multi-turn uses `agent_continue` with a gateway `sessionId`
from a prior `agent_run` (Claude, Codex, Grok, Agy).

## Claude Code / Claude CLI

Register once for the current project (npx, no global install):

```bash
claude mcp add --transport stdio agent-cli-gateway -- npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz'
```

Or with a global bin:

```bash
claude mcp add --transport stdio agent-cli-gateway -- agent-cli-gateway
```

Register for all projects:

```bash
claude mcp add --transport stdio --scope user agent-cli-gateway -- npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz'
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
      "args": ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.3.0/agent-cli-gateway-0.3.0.tgz"]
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
it does not. Full-surface Codex tools name the same directory through
`workingDir`; those tools accept either field and require one of them.
`workspace_write` requests native CLI edit permission; it is not a blanket
per-root containment guarantee. Use the separately supported explicit
`writableRoots` policy boundary when the caller needs a stronger declared write
scope.

For unattended Antigravity file and command tasks, use `provider: "agy"` with
`access: "full_access"`. Only the compatibility Agy adapter translates this to
native approval of all tools; the default remains `workspace_write`, and no
other provider receives that approval.

Save `job.jobId`, then call `job_wait` to wait for up to 60 seconds:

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
`job_wait` remains a separate observation tool capped at 60 seconds and does
not cancel work. Use `job_cancel` when cancellation is intended.

New clients should use `agent_continue` for continuation. Legacy provider
continuation facades on the full surface are compatibility-only and do not
provide the same session cwd/settings inheritance. In particular,
`agy_resume_conversation` can swap a Gateway/native id but cannot recover the
original cwd when the Gateway was launched elsewhere.

`idempotencyKey` is optional. Reusing the same key for the same explicit retry
deduplicates that retry. Omitting it means there is no cross-retry deduplication
guarantee.

For a fresh session in the selected-provider flow, per-call `model` and
`effort` take precedence over optional `providers.<id>.model` and
`providers.<id>.effort` defaults, then native CLI defaults. Full-surface legacy
auto/agent routing uses explicit request settings or native CLI defaults; it
does not apply the selected provider's configured Gateway defaults.
`provider_models` is useful for discovery, but a normal request does not wait
for it. Exact model proof is required only for an explicit strict request; an
unknown actual model does not fail a normal one.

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

## Grok normal sessions and legacy X search

Normal Grok sessions use provider-native search and media tools from the task
prompt. The legacy X and media interfaces remain available on the full surface
for compatibility; they are not needed for the default session path.

The full-surface `grok_request` facade also accepts optional serialized
`jsonSchema` and `disableWebSearch` inputs. Gateway forwards both to Grok. If
`jsonSchema` is supplied, the returned structured value must validate before it
is returned inside the existing closed public result envelope. Calls that omit
the schema keep the ordinary text/JSON result behavior.

`grok_x_search` is a legacy full-surface wrapper, not a default tool. The exact
normalized Experimental opt-in id `grok.x_search` in
`tools.experimental` is required in addition to `tools.surface: "full"`. The
facade name `grok_x_search` is not a valid opt-in id. With the exact opt-in,
the facade is listed and routed through the unified driver.
Compatibility mode surfaces runtime version/SHA drift from the Grok CLI
`0.2.106` X-search qualification baseline as a structured warning. Strict
product X search is currently unavailable because there is no independent
accepted strict X-search evidence; that qualification baseline does not enable
it. Each X-search request uses a fresh Gateway-issued session. Normal
compatibility success validates the bound query and limit, a non-empty closed
structured result, and unique HTTPS X status URLs at the Gateway boundary. The
provider must exit zero before the configured timeout and output cap; nonzero
exit, timeout, or output overflow fails the operation. It does not pin a
provider `--model` or require private trace, native fan-out, or trace-derived
result capacity as a normal success gate.
Invocation-scoped model/effort preferences do not apply to X search, and the
CLI rejects explicit X-search model controls rather than converting them into
an exact-model gate. A continuation identity is returned only when provider output
echoes the bound session id; sessionless direct structured output remains a
successful one-shot result but is not continuable.

The canonical `--cwd` remains part of the caller request identity, but it is
not the Grok provider process cwd for this workspace-independent operation.
The provider runs from a private Gateway-owned context directory, and the
Gateway fails closed if that directory is equal to or nested within the
canonical caller workspace. This cwd separation is not an OS sandbox and does
not prove that global or provider-defined ancestor context is absent.
The retained provider-trace parser is maintainer-only. Trace availability or
contents do not affect normal compatibility success and cannot trigger a retry.
This is high-availability boundary validation, not end-to-end native
provenance.

The operation's `read_only` classification is business-facing. It does not
promise provider-local zero persistence. Grok CLI may create a local session
trace whose location, contents, and lifecycle the CLI controls. A
maintainer-only parser can inspect it, but normal compatibility success does
not depend on it. Uninstalling the Gateway does not delete provider-owned local
data.

The script-friendly equivalent is:

```bash
printf '%s\n' 'bitcoin' | agent-cli-gateway run \
  --provider grok --operation grok.x_search --limit 5 --cwd /absolute/workspace
```

## Legacy Script-Friendly Media

The package CLI retains provider-specific compatibility media facades. Prompts
come from stdin and results are canonical JSON. They are separate from the
default normal-session path:

```bash
printf '%s\n' 'a clean geometric app icon' | agent-cli-gateway run \
  --provider codex --operation codex.generate_image \
  --aspect-ratio 1:1 --cwd /absolute/workspace

printf '%s\n' 'a clean geometric app icon' | agent-cli-gateway run \
  --provider grok --operation grok.generate_image \
  --aspect-ratio 1:1 --cwd /absolute/workspace

printf '%s\n' 'replace the background with navy' | agent-cli-gateway run \
  --provider grok --operation grok.edit_image \
  --image /absolute/workspace/source.png --cwd /absolute/workspace

printf '%s\n' 'subtle six-second camera push-in' | agent-cli-gateway run \
  --provider grok --operation grok.generate_video \
  --duration 6 --cwd /absolute/workspace
```

Media operations do not accept `--model` or `--effort`. The CLI generates a
unique idempotency key for each invocation. `--image` is required for
`grok.edit_image` and optional for `grok.generate_video`; `--duration` accepts
only `6` or `10`.

Grok media keeps native UUID and path fallback state within one invocation, so
concurrent requests cannot attach one another's artifacts.

Grok video is callable when the provider account and installed CLI expose all
required inputs. Some Zero Data Retention account policies require
`output.upload_url`, while an installed Grok CLI may not expose that input in
its `image_to_video` schema. This is not a Gateway rate limit and a retry cannot
add a missing provider field. The canonical failure is nonzero and includes:

```json
{
  "ok": false,
  "code": "provider_failure",
  "details": {
    "reason": "zdr_upload_url_required"
  }
}
```

A successful image command has this minimum operation-specific shape:

```json
{
  "contractVersion": "1.0",
  "requestId": "request-id",
  "operation": "codex_generate_image",
  "provider": "codex",
  "ok": true,
  "warnings": [],
  "value": {
    "structured": {
      "path": "/absolute/workspace/generated.png",
      "kind": "image"
    }
  }
}
```

## Safety Defaults

- Exact Codex policy is route-owned and may use the accepted provider policy;
  the Gateway does not describe every Codex path as OS-sandboxed.
- Antigravity requests are host-privileged. The Gateway rejects the unverified
  `sandbox` input and never emits Antigravity's `--sandbox` flag.
- Agy can return a successful explanatory reply after soft-denying a headless
  file or command confirmation. Treat that reply as agent output, not task
  completion proof.
- The gateway never exposes a raw shell tool.
- Gateway result envelopes use structural public allowlists. Raw stdout,
  stderr, argv, environment, cwd, and provider envelopes are excluded.
- The full surface can list Codex `$imagegen` and Grok Imagine compatibility
  media tools when their provider is ready. Those files are provider output;
  the Gateway does not inspect or filter their contents.

## References Checked

- OpenAI Codex configuration reference: https://developers.openai.com/codex/config-reference
- Claude Code MCP quickstart: https://code.claude.com/docs/en/mcp-quickstart
- Claude Desktop local MCP server guidance: https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop
