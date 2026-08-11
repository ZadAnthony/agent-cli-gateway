# Configuration

`agent-cli-gateway` runs with no config file when supported provider binaries are on `PATH`. Missing default configuration uses the v2 defaults below. For MCP startup, use `AGENT_CLI_GATEWAY_CONFIG` to select an explicit file; a missing explicit file is an error. `--config` is accepted only by CLI subcommands that document it, such as `doctor`, `init`, and `run`; bare `agent-cli-gateway --config PATH` is not an MCP startup form.

The default path on macOS is
`~/.config/agent-cli-gateway/config.json`. `XDG_CONFIG_HOME` changes the default
directory, and `AGENT_CLI_GATEWAY_CONFIG` takes precedence over it.

## Init Template

```json
{
  "version": 2
}
```

`agent-cli-gateway init` writes only this version marker because every operational value is already a default. It never overwrites an existing file unless the command is explicitly forced. The Gateway never changes provider login, model, plugin, MCP, skill, or permission configuration.

## Strict Versioning

Current files use `"version": 2`. Every current-version object is strict: unknown keys are configuration errors. v1 files containing only still-supported fields are normalized as v2 for compatibility, but the Gateway never rewrites the file. Any v1 field that was removed or became ambiguous fails with a migration diagnostic.

In particular, split the old overloaded `tools.enabled` deliberately: put exact
capability operation ids in `tools.experimental`, and put MCP facade names in
`tools.allowlist` only when you want to restrict the whole public tool surface.
Remove `providers.<id>.driver`, `providers.<id>.model`,
`providers.<id>.effort`, `routing.primaryProvider`, `routing.offloadPolicy`,
`context`, `concurrency`, `transport`, `access`, `network`,
`sideEffects.policy`, and `persistence`. Replace `manual_only` host routing
with `trusted_workspace` or `disabled`. Model, effort, execution access,
network, side effects, and persistence are invocation preferences, not
Gateway-wide configuration. A v2 `routing.providerOrder`, when supplied, must
list all four providers exactly once; use `providers.<id>.enabled` to control
availability. The explicit v0 migration envelope
is `{"version":0,"config":{...v0 fields...}}`; it is accepted only when its
fields map without ambiguity. A v0 `tools.enabled` requires the same manual
split before moving to v2.

## Execution Mode

- `executionMode` defaults to `compatibility`. Soft CLI version and fingerprint drift is allowed when the platform/architecture and Gateway adapter revision still match a built-in supported build; doctor and discovery evidence may report degraded warnings.
- `executionMode: "strict"` restores exact accepted-fingerprint gating.
  Missing or drifted evidence fails closed with typed unavailability.
- Compatibility never silently switches provider, model, or driver after a bound route starts.
- Binary presence alone never proves authentication. Authentication and hard adapter/platform mismatches still block execution.

## Defaults And Enums

- `executionMode`: `compatibility` (default) or `strict`.
- `providers.<id>` for `claude`, `codex`, `grok`, and `agy`: `enabled` defaults to `true`; `binary` defaults to the provider command on `PATH`. They control provider discovery and the executable passed to the built-in adapter. Model and effort belong on the individual invocation, so one caller cannot silently change another caller's bound selection.
- `tools.surface`: `default` (the normal, small MCP tool set) or `full` (advanced catalogs, routing diagnostics, job enumeration/events, and native invocation controls).
- `tools.experimental`: exact normalized capability operation ids. It only opts experimental operations into registration; it never becomes an allowlist for normal MCP facades. Gated capabilities remain non-executable.
- `tools.allowlist`: exact MCP facade names. It defaults to empty (unrestricted). A non-empty array is an explicit global public-tool allowlist.
- `tools.disabled`: exact MCP facade names only. It defaults to empty and denial wins over `allowlist`; it does not accept operation ids.
- `routing.providerOrder` defaults to all providers. If supplied, it must be a unique complete ordering of `claude`, `codex`, `grok`, and `agy`; it controls ranking only, not provider availability. `routing.costClasses` values are `economy`, `standard` (default), or `premium` and feed route scoring.
- `sideEffects.hostPrivilegedRouting`: `trusted_workspace` (default under `executionMode: "compatibility"`) or `disabled` (default under `strict`).
- Execution access, network egress, side effects, and `gatewayPersistenceMode` are invocation-scoped policy inputs. They are intentionally not Gateway-wide v2 settings because different request, job, agent, and semantic calls have distinct policy contracts.

### Resident CLI refresh

Before a **new** request is routed, a running Gateway re-observes the configured
provider executable. If the resolved `PATH` target, symlink target, or an
explicit binary's file identity has changed, it refreshes only that provider's
discovery and verified driver facts, then binds the new request to the complete
replacement generation. A compatible CLI upgrade therefore normally needs no
Gateway restart.

The observation is an entrypoint identity check, not a lock or copy of the
provider's installation tree. Finish an upgrade before submitting work. If an
installer changes the CLI concurrently with the final worker-authority check or
OS exec, retry after the upgrade completes; the next request observes the
installed entrypoint.

This is not configuration hot reload: changing the config file, enabled
providers, model settings, or the parent shell's `PATH` still requires
restarting the MCP client/Gateway. Existing queued and running jobs are never
rewritten to a newer CLI. A queued job whose saved binding no longer matches
fails before provider spawn (`binding_manifest_mismatch` or a typed
unavailability); it is not silently rebound, retried, or moved to another
provider or model.

The Gateway does not currently perform automatic age-based cleanup for primary
job or session state. There is no public `retentionDays` setting
because accepting one without enforcing it would create a false deletion
guarantee. Stop the Gateway before manually removing old data under
`stateBaseDir`. Provider CLIs and provider services have their own independent
retention behavior.
- `timeouts.healthMs`, `requestMs`, and `idleMs` default to `30000`, `180000`, and `30000` milliseconds. `output.maxBytes` defaults to `1048576`.
- `stateBaseDir` preserves the v0.1 zero-config location: when
  `XDG_DATA_HOME` is set it uses
  `$XDG_DATA_HOME/agent-cli-gateway/state`; otherwise it uses
  `~/.local/share/agent-cli-gateway/state`. `artifactBaseDir` is no longer a v2
  setting; remove it from older configuration files.

## Default And Full Tool Surfaces

The default tool surface is intended for normal MCP clients and needs no
configuration. It exposes `agent_run`, `agent_continue`, `gateway_status`,
`job_status`, `job_result`, and `job_cancel`, plus ready provider shortcuts.

Maintainers and integrations that need catalogs, routing diagnostics,
`job_list`, `job_events`, or native invocation controls can opt into the full
surface:

```json
{
  "version": 2,
  "tools": {
    "surface": "full"
  }
}
```

Choosing `full` only changes which MCP tools are registered. It does not bypass
provider readiness, capability gates, side-effect policy, or risk
acknowledgements. Most users should leave the default unchanged.

## Experimental Operations And Tool Allowlisting

An experimental capability is not a global surface restriction. For example,
this makes the bounded Grok X-search operation eligible while leaving the
normal facades available:

```json
{
  "version": 2,
  "tools": {
    "experimental": ["grok.x_search"]
  }
}
```

Only add `allowlist` when the integration deliberately wants a smaller public
MCP surface. This is separate from capability registration:

```json
{
  "version": 2,
  "tools": {
    "experimental": ["grok.x_search"],
    "allowlist": ["agent_run", "agent_continue", "gateway_status", "grok_x_search"],
    "disabled": ["job_cancel"]
  }
}
```

The example still registers the experimental operation, but the non-empty
allowlist controls which public facades are exposed and `disabled` wins.
`tools.disabled` never accepts operation ids: experimental registration is
controlled only by `tools.experimental`, while calls are controlled only by
the facade allowlist and facade disable list.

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

Antigravity is host-privileged (no Gateway-enforced sandbox boundary). Its observed native memory and `external_write` behavior are accepted under the compatibility product default via `sideEffects.hostPrivilegedRouting: "trusted_workspace"`, which lets the workspace accept that risk without repeating `riskAcknowledgement` on every call. Set `hostPrivilegedRouting: "disabled"` (or run `executionMode: "strict"`) to require the invocation-scoped `riskAcknowledgement: "host_privileged_native_memory"` on each Antigravity call. Workspace trust is not a sandbox, tool-policy, network, or writable-root guarantee. Sensitive and restricted execution remains Gated for every invocation persistence mode. Provider-service retention acknowledgement remains invocation-scoped and is never stored in Gateway configuration.

## Policy Rules

Zero configuration starts the MCP control plane and discovery under `executionMode: "compatibility"`. Candidate policy starts with disabled memory for fresh Claude, Codex, and Grok operations, session-only memory for their continuation operations, and native memory for Antigravity. A binary on `PATH` is necessary but not sufficient: authentication, platform/architecture support, and adapter compatibility still apply. Under `strict`, exact accepted fingerprints are also required. Stronger caller requirements for memory, sandboxing, persistence, tools, or network egress are never weakened. Workspace writes require invocation-scoped `sideEffectPolicy: "allow_workspace"` and explicit writable roots. Provider-specific policy enforcement is accepted only when the selected driver proves it; otherwise the route fails closed.

Built-in drivers are assembled by the packaged product. There is no end-user setting for driver resolvers or process executors; those are internal implementation contracts. A failed compatibility or strict gate only makes that operation unavailable through the Gateway and does not affect direct use of the CLI.
