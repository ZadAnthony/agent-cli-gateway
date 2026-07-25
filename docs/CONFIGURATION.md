# Configuration

`agent-cli-gateway` runs with no config file when supported provider binaries are on `PATH`. Missing default configuration uses the v1 defaults below. `AGENT_CLI_GATEWAY_CONFIG` and `--config` select an explicit file; a missing explicit file is an error.

The default path on macOS is
`~/.config/agent-cli-gateway/config.json`. `XDG_CONFIG_HOME` changes the default
directory, and `AGENT_CLI_GATEWAY_CONFIG` takes precedence over it.

## Init Template

```json
{
  "version": 1
}
```

`agent-cli-gateway init` writes only this version marker because every operational value is already a default. It never overwrites an existing file unless the command is explicitly forced. The Gateway never changes provider login, model, plugin, MCP, skill, or permission configuration.

## Strict Versioning

Current files use `"version": 1`. Every current-version object is strict: unknown keys are configuration errors. The explicit v0 migration envelope is `{"version":0,"config":{...v0 fields...}}`; existing unversioned v0 files are also migrated for compatibility. v0 accepts only `artifactBaseDir`, provider `enabled`/`binary`, `tools`, and `timeouts.healthMs`/`requestMs`.

## Execution Mode

- `executionMode` defaults to `compatibility`. Soft CLI version and fingerprint drift is allowed when the platform/architecture and Gateway adapter revision still match a built-in supported build; doctor and discovery evidence may report degraded warnings.
- `executionMode: "strict"` restores exact accepted-fingerprint gating.
  Missing or drifted evidence fails closed with typed unavailability.
- Compatibility never silently switches provider, model, or driver after a bound route starts.
- Binary presence alone never proves authentication. Authentication and hard adapter/platform mismatches still block execution.

## Defaults And Enums

- `executionMode`: `compatibility` (default) or `strict`.
- `providers.<id>` for `claude`, `codex`, `grok`, and `agy`: `enabled` defaults to `true`; `binary` defaults to the provider command on `PATH`. Optional `driver`, `model`, and `effort` select Gateway routing preferences only.
- `tools.surface`: `default` (the normal, small MCP tool set) or `full` (advanced catalogs, routing diagnostics, job enumeration/events, and native invocation controls).
- `tools.enabled` and `tools.disabled`: arrays of exact normalized operation ids. Experimental capabilities need exact opt-in; disabled wins; Gated capabilities remain non-executable.
- `routing.primaryProvider`: `claude`, `codex`, `grok`, or `agy`, default none. `offloadPolicy`: `disabled` (default), `cost_aware`, or `provider_order`. `providerOrder` defaults to all providers. `costClasses` values are `economy`, `standard` (default), or `premium`.
- `context.mode`: `task_only`, `scoped`, `handoff`, or `auto` (default). `budgetBytes` defaults to `262144`.
- `access.workspaceScope`: `none`, `explicit_paths`, `workspace` (default), or `workspace_plus`. `ambientConfig`: `isolated`, `minimal`, or `native` (default). `memory`: `disabled` (default), `session_only`, or `native`. `toolAllowlist` and `toolDenylist` default to empty arrays. `requiredSandboxStrength`: `none` (default), `provider_policy`, or `os_enforced`. `writableRoots` defaults to empty.
- `network.gatewayDiscoveryEgress`: `deny`, `allow`, `require`, or `local_only` (default). `providerControlEgress`, `modelEgress`, and `agentToolEgress`: `deny`, `allow`, or `require`; defaults are `allow`, `require`, and `allow` respectively.
- `sideEffects.policy`: `read_only` (default), `allow_workspace`, or `allow_external`. `hostPrivilegedRouting`: `trusted_workspace` (default under `executionMode: "compatibility"`), `manual_only`, or `disabled` (default under `strict`).
- `persistence.gatewayPersistenceMode`: `auto` (default), `ephemeral`, or `durable`.

The Gateway does not currently perform automatic age-based cleanup for primary
job, session, or artifact state. There is no public `retentionDays` setting
because accepting one without enforcing it would create a false deletion
guarantee. Stop the Gateway before manually removing old data under
`stateBaseDir` and `artifactBaseDir`. Provider CLIs and provider services have
their own independent retention behavior.
- `concurrency.maxConcurrentJobs` defaults to `4`; `maxConcurrentPerProvider` defaults to `1`.
- `timeouts.healthMs`, `requestMs`, and `idleMs` default to `30000`, `180000`, and `30000` milliseconds. `output.maxBytes` defaults to `1048576`.
- `artifactBaseDir` defaults to `~/.local/share/agent-cli-gateway/runs`; `stateBaseDir` defaults to its sibling `state` directory.
- `transport.kind` is `stdio` by default and is the only wired runtime
  transport. `loopback_http` is a reserved, strictly parsed configuration shape
  only: its token/host/port/origin fields can be validated, but selecting it
  does not start an HTTP listener. Do not rely on it unless a future release
  documents support.

## Default And Full Tool Surfaces

The default tool surface is intended for normal MCP clients and needs no
configuration. It exposes `agent_run`, `agent_continue`, `gateway_status`,
`job_status`, `job_result`, and `job_cancel`, plus ready provider shortcuts.

Maintainers and integrations that need catalogs, routing diagnostics,
`job_list`, `job_events`, or native invocation controls can opt into the full
surface:

```json
{
  "version": 1,
  "tools": {
    "surface": "full"
  }
}
```

Choosing `full` only changes which MCP tools are registered. It does not bypass
provider readiness, capability gates, side-effect policy, or risk
acknowledgements. Most users should leave the default unchanged.

`doctor --json` reports `policyDenials`, a seven-day summary of bounded
public/internal pre-job denial aggregates. These records contain only operation,
provider, phase, stable code/reason, route/response mode, count, and timestamps.
Operation and provider dimensions are fixed Gateway allowlists; unknown values
collapse to `unknown` before persistence.
They never contain prompt, query, cwd, request id, provider response, or
credentials. Sensitive/restricted execution remains zero-persistence.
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
        "routeMode": "auto",
        "responseMode": "sync",
        "count": 3,
        "firstSeenAt": "2026-01-01T00:00:00.000Z",
        "lastSeenAt": "2026-01-02T00:00:00.000Z"
      }
    ]
  }
}
```

## Invocation Acknowledgements

Antigravity is host-privileged (no Gateway-enforced sandbox boundary). Its observed native memory and `external_write` behavior are accepted under the compatibility product default via `sideEffects.hostPrivilegedRouting: "trusted_workspace"`, which lets the workspace accept that risk without repeating `riskAcknowledgement` on every call. Set `hostPrivilegedRouting: "disabled"` (or run `executionMode: "strict"`) to require the invocation-scoped `riskAcknowledgement: "host_privileged_native_memory"` on each Antigravity call. `manual_only` auto-acknowledges only when the caller manually selects the provider. Workspace trust is not a sandbox, tool-policy, network, or writable-root guarantee. Sensitive and restricted execution remains Gated for every persistence mode. Provider-service retention acknowledgement remains invocation-scoped and is never stored in Gateway configuration.

## Policy Rules

Zero configuration starts the MCP control plane and discovery under `executionMode: "compatibility"`. Candidate policy starts with disabled memory for fresh Claude, Codex, and Grok operations, session-only memory for their continuation operations, and native memory for Antigravity. A binary on `PATH` is necessary but not sufficient: authentication, platform/architecture support, and adapter compatibility still apply. Under `strict`, exact accepted fingerprints are also required. Stronger caller requirements for memory, sandboxing, persistence, tools, or network egress are never weakened. Workspace writes require both `sideEffects.policy = "allow_workspace"` and explicit writable roots. Provider-specific policy enforcement is accepted only when the selected driver proves it; otherwise the route fails closed.

Built-in drivers are assembled by the packaged product. There is no end-user setting for driver resolvers or process executors; those are internal implementation contracts. A failed compatibility or strict gate only makes that operation unavailable through the Gateway and does not affect direct use of the CLI.
