# Changelog

All notable user-visible changes are recorded here.

## 0.5.1 - 2026-12-04

- Concurrent provider command probes: `DiscoveryManager.executePlan` now runs independent CLI probes (`--version`, `inspect`, `models`, `--help`) concurrently via `Promise.all` instead of serially, cutting live `doctor` and cold-start discovery latency down to ~7.8s while keeping Codex `app-server` handshake order intact.
- Raised default `output.maxBytes` / `DEFAULT_MAX_OUTPUT_BYTES` from `1 MiB` (`1048576`) to `4 MiB` (`4194304`) to prevent false `output_overflow` failures on verbose `streaming-json` turns (e.g., multi-step Grok X searches).
- Relaxed `job_wait` maximum wait budget from `60_000` ms to `300_000` ms (retaining the `60_000` ms default for client compatibility).
- Added concise, secret-redacted failure diagnostic summaries (`<= 240` chars, plus `exitCode`) on compatibility CLI process failures (`claude`, `grok`, `agy`) instead of opaque generic errors.
- Added bounded startup pruning (`JobRepository.pruneTerminalJobs`) for terminal jobs beyond the newest 500 and older than 30 days, preserving unconfirmed orphans, resource locks, unexpired idempotency keys, and non-closed sessions.
- Streamed executable SHA-256 verification in `assertExpectedExecutableIdentity` with fast-fail on `realpath`/`size`/`mtimeMs` drift, avoiding full-binary heap allocation on every spawn.
- Fixed `tests/release.test.ts` to support npm 12 `npm pack --json` output format.

## 0.5.0 - 2026-09-08

Breaking for the config file and the state file, not for the published MCP
tools or the CLI `run` command.

- Collapsed the permission surface to a single field. `access`
  (`read_only` / `workspace_write` / `full_access`) is now the only
  permission input `agent_run` and `agent_continue` accept. The enforcement
  matrix, sensitivity tiers, network policy, sandbox-strength settings, and
  tool allow/deny-list dimensions that used to sit alongside it are gone;
  `sideEffects` (including its host-privileged-routing field) is no longer an
  accepted config block, and a config that still sets one fails with a
  message pointing at `providers.agy.enabled` instead.
- Made Antigravity (`agy`) an opt-in provider. `providers.agy.enabled` now
  defaults to `false`. A disabled `agy` is never probed by `doctor` or at
  startup, and a request naming it returns `policy_denied` before anything
  native runs. Enable it with
  `{"version":2,"providers":{"agy":{"enabled":true}}}`.
- Made provider discovery lazy and per-provider. The Gateway no longer probes
  every provider at startup; a provider is probed the first time a request
  names it, or when `doctor` runs; concurrent first requests for different
  providers probe in parallel and merge into one published generation. `doctor`
  now reports each provider's own
  `live`/`cache`/`unknown` freshness, so one slow or unreachable provider no
  longer forces the whole report onto a stale cached snapshot. Removed the
  `policyDenials` summary from `doctor --json`.
- Replaced in-place state migrations and backups with a versioned state
  file: `<stateBaseDir>/state-v12.sqlite`. A 0.5.0 Gateway never reads or
  rewrites an older install's state file, so upgrading a global install no
  longer breaks a different install still pinned to an older Gateway version
  — the failure mode behind the 0.4.0 incident. The trade-off is explicit:
  sessions created before 0.5.0 are not visible to 0.5.0 and cannot be
  continued with `agent_continue`; the old file is left untouched and can be
  deleted manually. Dropped the tables nothing still read: `route_decisions`,
  `job_events`, `job_event_receipts`, `artifacts`, `purge_audit`,
  `policy_denial_daily`, and `schema_migrations`. Job events are no longer
  recorded — nothing consumed them.
- Documented the one-shot CLI `run` command as a first-class entry point
  alongside the MCP tool surface, not a secondary path: two of the three real
  consumers on this machine call the Gateway through `run`, not MCP.
- Gave every provider a single driver-owned capability descriptor instead of
  a separately maintained catalog entry, so the catalog and what a driver can
  actually run cannot drift apart.
- Deleted more dead paths: the legacy provider adapter layer, an unused
  sanitizer module, an unreachable Codex exec path, an unused worker cancel
  path, and a read-time re-sanitize step nothing needed. No behavior the
  published tools expose changed.

## 0.4.1 - 2026-09-07

- Claude results now report the model the turn actually billed, the way Grok
  and Codex already did. The code that read Claude's model sat behind an
  exact-model mode the published tools can no longer select, so `actualModel`
  came back empty for Claude alone. It is an observation of what the CLI ran,
  not a Gateway guarantee: a turn that billed more than one model still
  reports none.

## 0.4.0 - 2026-09-07

Breaking. This release removes machinery that never reached a caller. The
delegation surface — dispatch a task to a named CLI, collect the result,
continue the conversation — is unchanged.

- Removed two-phase routing. The Gateway binds the provider the caller names
  and never ranks, scores, or substitutes one. Candidate scoring, route plans,
  their reservation and consumption markers, and the durable `route_plans`
  tables are gone; admission is now a single yes/no on the named provider.
- Reduced the capability catalog to the eight operations a built-in driver
  actually implements — a request and a session continuation for each of the
  four provider CLIs. Roughly 140 cataloged operations that no driver backed,
  along with the maturity ladder and catalog-only tiers that described them,
  no longer exist. A test now fails if the catalog and the driver set disagree.
- Trimmed the published error taxonomy from 43 codes to 30. Every remaining
  code is one the Gateway can actually return.
- Removed the v0 configuration envelope and the v1 normalization layer. v1
  files still load and normalize to v2; v0 does not.
- Removed the retired `executionMode`, `routing`, `tools.surface`, and
  `tools.experimental` settings. They previously parsed and were ignored; a
  config that still sets one now fails with a message naming the replacement.
  See [Configuration](docs/CONFIGURATION.md#strict-versioning).
- Corrected documentation that advertised gated sensitivity tiers and native
  operations the published tools cannot request. `access` is the only
  permission control the public surface accepts.
- Removed the sensitive/restricted data-classification tier. No published tool
  or CLI flag could ever select it, so its gates protected an input nobody
  could supply: the per-request classification, the storage and retention
  acknowledgements, the provider-local suppression and no-retention policies,
  the input-materialization mode, and the whole `persistence/policy.ts` module
  that nothing in the Gateway called. Schema 11 drops the payload
  classification column; the payloads it labelled are untouched.
- Codex turns always start a durable thread. The ephemeral-thread path existed
  only to serve the restricted tier, and resuming a thread was refused when it
  was requested, so `provider_persistence_unavailable` left the error taxonomy
  with it.
- Retired the v0.2 roadmap document from the published package.
- Deleted code no caller could reach: a whole unused Grok output-normalization
  module, fourteen exported functions and constants with no importer, and the
  private helpers and imports left behind by the removals above. No behaviour
  the published tools expose changed.

## 0.3.0 - 2026-09-06

- Redesigned the default MCP path around `gateway_status`, `provider_models`,
  `agent_run`, `agent_continue`, session discovery, and durable job observation
  and cancellation; legacy and specialist provider interfaces remain on the
  optional full surface.
- Made turns durable detached jobs, serialized turns within a Gateway session,
  and preserved the selected working directory, model, effort, and access when
  `agent_continue` omits them.
- Added optional native CLI handoff instructions for active, verified sessions
  with a recoverable working directory, while retaining the distinct Gateway
  session alias for normal continuation.
- Raised the default execution budget to ten minutes, added per-job MCP and
  one-shot CLI timeout selection, and kept bounded observation separate from
  cancellation and terminal cleanup.
- Added explicit Antigravity `full_access` handling only for the compatibility
  adapter; ordinary workspace-write behavior is unchanged.
- Corrected full-surface `grok_request` structured-output and web-search
  controls, and scoped Grok media artifact fallback data to each invocation.
- Restored the current Grok native X-search tool path and normalized its final
  JSON result without constraining the preceding search action.
- Closed the immediate MCP-disconnect dispatch gap and continued queued
  session turns through detached worker handoffs.

## 0.2.0 - 2026-08-11

- Simplified the default product path around the installed provider CLIs:
  compatibility mode now uses the executable currently configured or found on
  `PATH`, reports incompatible upgrades as normal typed failures, and no longer
  treats exact private traces or a qualification SHA as a general success gate.
- Added resident CLI hot refresh. A new request observes an in-place binary,
  `PATH` target, or symlink replacement, refreshes only that provider, and
  binds the observed canonical entrypoint without requiring a Gateway restart.
  Concurrent installer changes remain an external CLI-installation boundary;
  finish the upgrade and retry so the next request observes the stable install.
- Reworked provider execution around one durable invocation runtime with
  pre-spawn binding checks, process-group ownership, atomic Codex fork session
  commits, and consistent in-process and detached-worker behavior.
- Reduced the public configuration to fields that have observable runtime
  effects. Configuration version 2 separates experimental operation opt-ins
  from tool allowlists and rejects removed or ambiguous legacy fields with
  migration guidance.
- Made runtime discovery memory-only; disk discovery cache is now a diagnostic
  `doctor` concern instead of a startup dependency.
- Removed uncalled artifact/purge runtime, context-builder/policy-merge,
  generated source-manifest, surface-snapshot, and related maintainer-only
  machinery while preserving durable database compatibility and migration
  recovery.
- Kept ordinary Grok read-only requests able to use provider-native search
  while continuing to deny subagents, shell, and file mutation tools. Grok X
  Search remains an explicit experimental opt-in with boundary validation.
- Unified package, MCP handshake, worker, and status display identity on the
  package version without using patch-version drift as a durable job gate.

## 0.1.2 - 2026-07-25

- Hardened purge-root identity checks against same-path directory replacement
  and ensured initialization failures clear sensitive purge-key material.
- Made macOS process-group cleanup tolerate the owned leader exit race without
  suppressing genuine authorization errors.
- Stabilized SQLite busy-timeout verification across shared CI runners while
  preserving an explicit runtime bound.
- Updated the pinned GitHub Actions runtime and grouped routine Dependabot
  updates while keeping security updates enabled.

## 0.1.1 - 2026-07-25

- Made GitHub Releases the documented distribution channel.
- Added a prebuilt npm-compatible tarball release asset so installation does
  not require the npm registry or a local TypeScript build.
- Replaced npm-registry install examples with the pinned GitHub release asset.

## 0.1.0 - 2026-07-25

- Added a local stdio MCP Gateway for installed Claude Code, Codex, Grok, and
  Antigravity CLIs.
- Added zero-config provider discovery and per-provider readiness diagnostics.
- Added synchronous, asynchronous, and multi-turn execution with durable
  SQLite-backed jobs, sessions, events, and idempotency.
- Added Codex image generation and Grok image, image-edit, and video facades.
- Added clean-source export, privacy scanning, package-install smoke tests, and
  a single-root public-history release process.
- Declared macOS as the first supported platform. Linux remains CI-only and
  Windows remains on the roadmap.
