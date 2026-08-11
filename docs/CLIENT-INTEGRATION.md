# Client Integration

Local stdio MCP. Prefer **zero install** through the pinned, prebuilt GitHub
Release asset with `npx` (Agent-friendly). Global bin is optional.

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

## Generic MCP Client (recommended)

```json
{
  "mcpServers": {
    "agent-cli-gateway": {
      "command": "npx",
      "args": ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz"]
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

## Codex CLI

Codex uses `~/.codex/config.toml`. Minimal entry with npx:

```toml
[mcp_servers.agent_cli_gateway]
command = "npx"
args = ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz"]
startup_timeout_sec = 30
tool_timeout_sec = 180
```

Or install the pinned GitHub release globally and use the binary
(`command = "agent-cli-gateway"`, no args):

```bash
npm install -g 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz'
```

Optional: narrow `enabled_tools` if the client should not see every tool. When the
corresponding CLI is ready, Codex image generation (`codex_generate_image`) and Grok
media tools (`grok_generate_image` / `grok_edit_image` / `grok_generate_video`)
appear in the tool list. Multi-turn uses `agent_continue` with a gateway `sessionId`
from a prior `agent_run` (Claude, Codex, Grok, Agy).

## Claude Code / Claude CLI

Register once for the current project (npx, no global install):

```bash
claude mcp add --transport stdio agent-cli-gateway -- npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz'
```

Or with a global bin:

```bash
claude mcp add --transport stdio agent-cli-gateway -- agent-cli-gateway
```

Register for all projects:

```bash
claude mcp add --transport stdio --scope user agent-cli-gateway -- npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz'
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
      "args": ["-y", "https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz"]
    }
  }
}
```

After editing Desktop configuration, fully quit and restart Claude Desktop. In current Desktop builds, connected servers and tools can also be checked from the chat input `+` menu under Connectors or from Developer/Extension settings.

Packaging this server as `.mcpb` is a later candidate for a first-class Desktop install flow.

## Development Checkout

Use source-path commands only when running from a local repository checkout during development:

```bash
cd /path/to/agent-cli-gateway
npm ci
npm run build
```

Direct source command:

```bash
./node_modules/.bin/tsx ./src/cli.ts
```

## Recommended First Calls

Use `gateway_status` with `{}` to verify the MCP connection without invoking a
model. Then make the smallest read-only request:

```text
agent_run({ "prompt": "Reply with the name of the provider CLI you are using." })
```

For a synchronous read-only request, no caller-supplied `idempotencyKey` is
needed. Asynchronous or write-capable requests require one. Poll async work
with `job_status`, then call `job_result`; `job_events` is available when the
optional full tool surface is enabled. Catalog tools, `job_list`, `job_events`,
and `agent_fork` are also full-surface controls rather than default tools.
`agent_continue` requires a verified durable Gateway session identity returned
by an earlier call.

## Experimental Grok X Search

`grok_x_search` is not registered by default. The exact normalized
Experimental opt-in id `grok.x_search` in the Gateway `tools.experimental` config is
required. The facade name `grok_x_search` is not a valid opt-in id. With the
exact opt-in, the facade is listed and routed through the unified driver.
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

## Script-Friendly Media

The package CLI exposes the same provider-ready compatibility media facades as
MCP. Prompts come from stdin and results are canonical JSON:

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
- The gateway never exposes a raw shell tool.
- Gateway result envelopes use structural public allowlists. Raw stdout,
  stderr, argv, environment, cwd, and provider envelopes are excluded.
- Codex `$imagegen` and Grok Imagine media tools are listed when their provider
  is ready and return local file paths through compatibility execution. Those
  files are provider output; the Gateway does not inspect or filter their
  contents.

## References Checked

- OpenAI Codex configuration reference: https://developers.openai.com/codex/config-reference
- Claude Code MCP quickstart: https://code.claude.com/docs/en/mcp-quickstart
- Claude Desktop local MCP server guidance: https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop
