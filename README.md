# Agent CLI Gateway

Use the AI CLIs already installed on your Mac through one local stdio MCP
server.

`agent-cli-gateway` discovers and calls:

`claude` · `codex` · `grok` · `agy`

Install and log in to whichever provider CLIs you want. A missing or logged-out
provider does not prevent the others from working. The Gateway does not require
its own API keys, provider mapping, model configuration, or routing file for the
normal path.

> Status: experimental `0.2.0`. The first supported release target is macOS.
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

## MCP setup

Add this fixed server definition to your MCP client:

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

GitHub is the distribution channel for this release. The tag in this
configuration pins the exact version; change it only when you intentionally
upgrade.

Then check readiness:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz' doctor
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

## First call

The smallest valid MCP request is:

```text
agent_run({ "prompt": "Summarize this repository" })
```

For a synchronous read-only request, the Gateway selects an eligible installed
provider and creates its own internal idempotency identity.

To choose a provider for one call:

```text
agent_run({
  "prompt": "Explain the failing tests",
  "provider": "codex"
})
```

Setting `provider` makes that call manual; it does not create a provider mapping
or Gateway configuration.

If you need an exact model or reasoning effort:

```text
agent_run({
  "prompt": "Review this design",
  "provider": "claude",
  "model": "claude-sonnet-5",
  "effort": "high"
})
```

Model and effort values are validated by the selected CLI. Omit them to use the
provider CLI's default.

## Multi-turn and long-running work

On a successful first call, read `value.session.gatewaySessionId` when present:

```text
agent_continue({
  "prompt": "Now turn that into an implementation plan",
  "sessionId": "<gatewaySessionId>"
})
```

Asynchronous requests require an `idempotencyKey`:

```text
agent_run({
  "prompt": "Analyze the whole repository",
  "responseMode": "async",
  "idempotencyKey": "repo-analysis-2026-07-25-01"
})
```

Use a new key for a new logical request. Reuse the same key only when retrying
the same request. Poll with `job_status`, then read the result with `job_result`.

## Default MCP tools

The default surface stays small:

- `agent_run`
- `agent_continue`
- `gateway_status`
- `job_status`
- `job_result`
- `job_cancel`

Ready providers can add typed provider shortcuts such as `codex_exec`,
`grok_request`, or media tools. Catalogs, routing diagnostics, `job_list`, and
other engineering controls require the optional full tool surface described in
[Configuration](docs/CONFIGURATION.md).

## Provider capabilities

| Provider CLI | Text | Continue | Additional typed capability |
| --- | --- | --- | --- |
| Claude Code (`claude`) | yes | yes | exact model and effort when the CLI can verify them |
| Codex (`codex`) | yes | yes | image generation through Codex `$imagegen` |
| Grok (`grok`) | yes | yes | native X search opt-in; image generation/editing; video generation |
| Antigravity (`agy`) | yes | yes | host-privileged workspace execution |

This table describes implemented Gateway paths, not a promise that every
provider account, CLI version, model, or upstream service is available.
`doctor` is the runtime authority for the current machine.

For `grok.x_search`, `read_only` describes the business operation: the Gateway
does not treat it as a workspace or external business write. It does not mean
provider-local zero persistence. Grok CLI may create a local session trace,
whose location, contents, and lifecycle are controlled by that CLI. An optional
maintainer-only parser can inspect that provider data, but it does not
participate in normal compatibility success. Uninstalling the Gateway does not
delete provider-owned local data.

X search is Experimental and is registered only by the exact normalized
`grok.x_search` opt-in. Each invocation uses a fresh Gateway-issued session and
runs the provider from a private Gateway-owned context directory rather than
the canonical caller workspace; the caller cwd remains part of request identity,
but is not the provider process cwd. The Gateway fails closed if the isolated
directory is equal to or nested within the caller workspace. This cwd
separation is not an OS sandbox and does not prove that global or
provider-defined ancestor context is absent.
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

### Grok and Codex media

Media tools perform external writes and therefore require an `idempotencyKey`:

```text
codex_generate_image({
  "prompt": "a minimal cobalt app icon",
  "idempotencyKey": "icon-01"
})

grok_generate_image({
  "prompt": "a minimal cobalt app icon",
  "idempotencyKey": "icon-02"
})
```

Grok media also includes `grok_edit_image` and `grok_generate_video`. Some Grok
account policies require an `output.upload_url` that the installed CLI may not
expose. In that case the Gateway returns a structured
`zdr_upload_url_required` failure; retrying without changing the provider
prerequisite cannot fix it.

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
npm install -g 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz'
npm uninstall -g agent-cli-gateway
```

Uninstalling the npm package does not delete Gateway state, provider CLI
sessions, or provider-service data.

## Troubleshooting

Start with:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.2.0/agent-cli-gateway-0.2.0.tgz' doctor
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

Useful documentation:

- [Client integration](docs/CLIENT-INTEGRATION.md)
- [Configuration](docs/CONFIGURATION.md)
- [Compatibility](docs/COMPATIBILITY.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Contributing](CONTRIBUTING.md)
- [Support](SUPPORT.md)

Licensed under the [MIT License](LICENSE).
