# Troubleshooting

## Start with doctor

Run the check from the same environment that starts your MCP client:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.1.1/agent-cli-gateway-0.1.1.tgz' doctor
```

For machine-readable output:

```bash
npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.1.1/agent-cli-gateway-0.1.1.tgz' doctor --json
```

Each provider is reported independently. One missing or logged-out CLI should
not prevent another ready CLI from working. A binary found on `PATH` proves only
that it exists; authentication, model, policy, and request eligibility are
separate checks.

## The Gateway command is not found

- Install Node.js 22.13.0 or newer.
- Prefer the pinned GitHub Release asset `npx` MCP configuration from README.
- For a global installation, run
  `npm install -g 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.1.1/agent-cli-gateway-0.1.1.tgz'`.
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

## A provider is unavailable

Check `doctor --json` for the first failed readiness stage:

- `binary`: install the CLI or correct its configured path;
- `authentication`: use the provider's own login command;
- `catalog` or `model`: remove an invalid explicit model or refresh the CLI;
- `policy`: adjust only the narrow policy that the requested operation needs;
- `requestEligibility`: follow the attached remediation.

`capability_unavailable` means the requested Gateway binding cannot currently
run. It does not mean other providers are unavailable, and the Gateway does not
silently switch a manually selected provider.

When no exact model is configured, `requestedModel: "unknown"` may coexist with
`requestEligibility: "eligible"` because the provider's default model is still
usable.

## The MCP client cannot connect

- Configure the client to launch only `npx -y` with the pinned GitHub package
  argument from README.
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

## A request needs an idempotency key

Synchronous read-only `agent_run` requests can omit `idempotencyKey`.
Asynchronous requests and operations that can write require a non-empty key.

Use a new key for a new logical operation. Reuse the same key only to retry the
same request; changing the request while reusing its key returns
`idempotency_conflict`.

## Codex or Grok media tools are missing

Media tools appear only when the corresponding provider CLI and compatibility
driver are ready. Check `gateway_status` or `doctor`.

Direct MCP media calls require `idempotencyKey` because they can create files.
The one-shot terminal `run --operation` commands generate a key automatically.

- Codex `$imagegen` must save a selected result inside the requested
  `workingDir`.
- Grok media must return a recoverable local artifact path.
- Provider success text without a usable local file is treated as failure.

If Grok video returns `details.reason: "zdr_upload_url_required"`, the provider
account requires `output.upload_url` but the installed CLI does not expose that
input. This is a provider/CLI prerequisite, not Gateway throttling; repeating
the same request will not resolve it.

Supported one-shot media operation names are:

- `codex.generate_image`
- `grok.generate_image`
- `grok.edit_image`
- `grok.generate_video`

## `grok_x_search` is not listed

X search is Experimental and off by default. Enable the exact normalized
operation id `grok.x_search` in `tools.enabled`; the facade name
`grok_x_search` is not a valid opt-in id.

A call can still return `capability_unavailable` when runtime identity or the
required native trace cannot be verified. A successful result must prove
a bounded fan-out of one to three native `x_search` calls from one model action.
Every call must preserve the same query and effective Latest mode, with the same
positive limit no greater than requested. Additional or divergent calls fail
closed, and normalized results must contain schema-valid X status URLs.

## A durable job does not resume after restart

Jobs, sessions, and events are SQLite-backed and restart-safe, but redispatch
still revalidates the saved operation, route, policy, working directory, and
driver evidence.

- `incompatible` means revalidation failed before a provider was started.
- `orphan_process_unknown` means a previous owner may have started a provider
  but process closure could not be proven. Related locks remain quarantined to
  avoid repeating a side effect.

Inspect `job_status` and `job_result`. `job_events` is available on the optional
full MCP surface.

## Local state or artifacts use the wrong directory

Set `stateBaseDir` and `artifactBaseDir` to user-writable locations. The Gateway
does not currently delete data automatically by age. Stop all Gateway
processes before manually removing those directories.

Provider CLIs and provider services keep data under their own policies; deleting
Gateway files does not delete provider-side data.

## Antigravity sandbox input is rejected

This is expected. The observed Antigravity flag is not represented as a verified
filesystem or network boundary. Treat Antigravity execution as host-privileged;
workspace trust is not a sandbox.

## Still stuck?

Open an issue using the bug template and include:

- Gateway, Node.js, macOS, and provider CLI versions;
- redacted `doctor --json` output;
- the operation name and structured error code;
- whether the same provider CLI works directly for the same macOS user.

Do not include prompts, credentials, private paths, provider session files, or
raw provider output. Security vulnerabilities should be reported privately as
described in [SECURITY.md](../SECURITY.md).
