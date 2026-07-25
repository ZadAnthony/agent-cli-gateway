# Changelog

All notable user-visible changes are recorded here.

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
