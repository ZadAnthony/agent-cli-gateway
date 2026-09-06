# Compatibility

## Runtime matching

A host CLI on a supported platform/architecture with a present binary executes
through the simple request path. Version and fingerprint drift — a CLI upgrade,
for example — yields degraded warnings, not a hard block. Hard platform and
adapter-revision mismatches still fail closed, and a missing binary is still an
inability to run.

The exact-fingerprint "strict" execution mode was removed in 0.4.0. Older config
files that still set `executionMode` continue to load; the setting no longer
changes behavior. The fingerprint table below records the versions this release
was qualified against — it is engineering provenance, not a runtime pin or a
success gate.

## Runtime

- The v0.3.0 release target formally supports macOS.
- Current exact live provider evidence: `darwin/arm64`.
- Linux runs package and deterministic CI checks, but is not a formally
  supported user platform in this release.
- Windows is unsupported and remains a roadmap item.
- Minimum Node.js: 22.13.0.

## Accepted Provider Fingerprints

These are the versions this release was qualified against. Newer host versions
still run, with degraded warnings.

| Provider | Accepted version | Platform | Evidence boundary |
| --- | --- | --- | --- |
| Claude Code | Claude Code `2.1.202` | `darwin/arm64` | binary/help evidence observed at qualification |
| Codex CLI | Codex CLI `0.142.5` | `darwin/arm64` | bounded app-server evidence |
| Grok CLI | Grok CLI `0.2.106` | `darwin/arm64` | X-search qualification baseline |
| Antigravity CLI | Antigravity CLI `1.1.0` | `darwin/arm64` | host-privileged config/model-catalog evidence |

## Providers

| Provider | Binary | Login Precondition | Supported Tools | Known Limitations |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | Must already be authenticated through Claude's native CLI flow | the fixed delegation surface (`agent_run` / `agent_continue` plus job and session tools) | MCP inventory is Experimental; exact driver availability is reported separately |
| Codex CLI | `codex` | Must already be authenticated through Codex's native CLI flow | the fixed delegation surface | Request/resume uses one app-server lifecycle with thread-response model proof and a required terminal. Thread forking and image generation are outside the product scope and are not exposed. Non-proof additive notification payloads are ignored and yield at most one warning. |
| Grok CLI | `grok` | Must already be authenticated through Grok's native CLI flow | the fixed delegation surface | Dedicated X-search and media operations were removed: they pinned the `0.2.106` CLI baseline and its native flags, so a CLI upgrade broke them. Ask for that work in the prompt; the CLI's own native tools handle it and any artifact paths or links come back in the normal result envelope. |
| Antigravity CLI | `agy` | Must already be authenticated through Antigravity's native CLI flow | the fixed delegation surface | Host-privileged native memory; no sandbox or writable-root enforcement claim. Only the Agy adapter maps explicit `full_access` to native automatic approval. `agent_continue` is the only continuation entry point and inherits the session's working directory and settings. |

## Notes

- The v0.3.0 release target supports only `claude`, `codex`, `grok`, and `agy`.
- The gateway is local stdio MCP only.
- Missing config is valid. A binary resolving from `PATH` proves only binary
  presence; authentication, catalog, model, policy, and request eligibility are
  reported separately.
- Config is only for overrides: binary path, durable state directory, enabled providers/tools,
  timeouts, `executionMode`, and related policy.
- `timeouts.requestMs` defaults to 600000 milliseconds. `agent_run` and
  `agent_continue` can select a positive per-job `timeoutMs`, and one-shot
  `run --timeout-ms N` does the same for normal and specialist operations. The
  selected budget is retained across restart; `job_wait` is only a 60-second
  observer, while `job_cancel` is the explicit cancellation path.
- A resident Gateway observes the configured provider entrypoint before each
  new request. An upgrade that has completed before that observation refreshes
  the provider's discovery and driver generation without a Gateway restart. It
  does not reload configuration or a parent shell's later `PATH` changes.
- The new generation is used only for new bindings. Queued and running jobs
  retain their original provider, model, session, and executable commitment;
  an incompatible queued binding fails before spawn instead of being rebound,
  retried, or silently falling back. Drift observed by the pre-spawn identity
  check is a typed `capability_drift` failure with no provider process started.
- The identity check observes the canonical entrypoint's realpath, size, mtime,
  and SHA-256; it is not an immutable snapshot of the provider package. The
  Gateway does not lock or copy an externally managed CLI installation. If an
  installer changes the entrypoint or adjacent package files concurrently with
  the final worker-authority check or OS exec, that request may use the
  already-resolved generation, observe the replacement, or fail with a normal
  OS/provider compatibility error. Finish the upgrade and retry; the next new
  request observes the installed CLI. Prefer atomic/versioned CLI upgrades
  when available.
- Every execution names its own task directory. `agent_run` requires an
  absolute `cwd`; `agent_continue` inherits the session's directory unless the
  caller names the same one. The Gateway process directory is never a fallback.
- A session can expose optional `nativeResume: { id, cwd, executable, argv }`
  only when it is active, has a verified native identity, and has a recoverable
  matching execution directory. The Gateway session id remains the normal
  continuation alias. `argv` is an argument array, so a consumer that invokes a
  shell is responsible for quoting it.
- The internal 0.146 compatibility profile can map native `outputSchema`, image
  inputs, workspace-write roots/network policy, and `webSearch` as thread
  config `web_search: "live"` when a caller maps them. That is not a default
  product-operation registration or a live publication claim.
- Job, session, and event state is restart-safe SQLite state. Provider/cwd/
  conversation leases and idempotency work across independent Gateway processes.
- Binary presence does not by itself prove authentication or catalog readiness.
  Soft fingerprint drift is allowed with degraded warnings; a missing binary,
  an unsupported platform, or an adapter-revision mismatch still fails closed.
- Deterministic tests do not prove that a provider account, model, or upstream
  service is currently available; `doctor` reports the current machine.
