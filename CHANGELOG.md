# Changelog

All notable user-visible changes are recorded here.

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
