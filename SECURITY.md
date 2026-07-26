# Security

Report security issues privately through
[GitHub Security Advisories](https://github.com/ZadAnthony/agent-cli-gateway/security/advisories/new).
Do not open a public issue for a suspected vulnerability.

## For users (short)

| Fact | Meaning |
| --- | --- |
| Local only | Runs as a **stdio MCP** process on your machine; no public HTTP server by default |
| No shell | Invokes **fixed** adapters for `claude` / `codex` / `grok` / `agy` only |
| No credential vault | Does **not** store or fetch your API keys; use each CLI’s own login |
| No install/login bots | Will not install CLIs or complete OAuth for you |
| Results are filtered | Public results/artifacts use **structural allowlists** + secret redaction — not “we guarantee zero secrets forever” |
| Antigravity is powerful | **Antigravity is host-privileged** — treat it like giving another agent rights to your workspace |
| Sensitive work is blocked | **Sensitive and restricted execution is Gated** until/unless you deliberately change policy |
| Local data on disk | Jobs/sessions may land under XDG state/artifact dirs (`stateBaseDir` / `artifactBaseDir`) |
| X-search cwd separation | Grok exact X search uses a private process cwd outside the caller workspace, but this is **not an OS sandbox** |

**PurgeService remains unreachable from production**; there is no product “secure wipe all traces including provider clouds” button.

## Security model (detail)

`agent-cli-gateway` is a local stdio MCP server. It does not run a remote service and does not expose arbitrary shell execution.

The gateway invokes only supported provider CLIs: `claude`, `codex`, `grok`, and `agy`.

Public results and artifacts use **structural allowlists** plus exact known-secret redaction. This is not semantic filtering of arbitrary public text. Provider processes may still access whatever the selected, evidence-bound driver and host policy allow.

Antigravity is host-privileged: its observed `--sandbox` flag is neither accepted nor represented as a filesystem or network boundary. Compatibility mode defaults to workspace-level trust (`sideEffects.hostPrivilegedRouting: "trusted_workspace"`), which may omit per-call `riskAcknowledgement`. Set `hostPrivilegedRouting: "disabled"` or `executionMode: "strict"` to require `riskAcknowledgement: "host_privileged_native_memory"` on every Antigravity invocation.

For `grok.x_search`, the canonical caller cwd remains bound into request
identity, but the provider process runs from a private Gateway-owned context
directory. The Gateway fails closed if that directory is equal to or nested
within the caller workspace. This prevents the provider process cwd from being
the caller project, but it is not an OS sandbox and does not prove that global
or provider-defined ancestor context is absent. Tool allow/deny rules and
persisted-trace verification, including the one-to-three-call limit, remain
the exact-operation evidence boundary. Only a zero-call first trace can be
retried once with a fresh session and positive time remaining; a successful
retry surfaces `grok_x_search_native_retry`.

Sensitive and restricted execution is Gated before durable state, artifacts, or provider spawn. PurgeService remains unreachable from production; the prototype is not a deletion, cryptographic-erasure, or provider-service guarantee.

## Non-goals

The project does not accept features that add:

- arbitrary shell command execution
- provider login automation
- provider install/update automation
- default permission bypass
- remote unauthenticated transport

## Local data

SQLite may contain normalized public/internal job arguments needed for durable execution, plus route, policy, session, and event state. Gateway artifacts accept only normalized descriptors and allowlisted public result/event/debug values; raw request text, argv, executable, cwd, stdout, stderr, unknown provider envelopes, and private protocol fields are excluded. Provider-native CLIs and services have independent persistence and retention behavior. In particular, Grok CLI creates a provider-local session trace for `grok.x_search`; the Gateway reads it as native-call evidence, but the installed CLI controls its location, contents, and lifecycle. The Gateway-owned X-search context directory is created under `stateBaseDir`. The operation's `read_only` classification is not a provider-local zero-persistence claim, and uninstalling the Gateway does not remove provider-owned local data. Configure both `stateBaseDir` and `artifactBaseDir` according to local data policy, and do not place the X-search context within a caller workspace.

The Gateway does not currently delete primary job, session, or artifact state
automatically based on age. Stop the Gateway before manually removing those
directories. No `retentionDays` value is accepted as a deletion guarantee.
Policy-denial diagnostics are a narrow exception: the default report covers
seven days, daily aggregates retain at most 30 date buckets, and old buckets
are opportunistically removed when the next denial is recorded. This is not a
wall-clock deletion guarantee.
