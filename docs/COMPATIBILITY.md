# Compatibility

## Runtime modes

| Mode | Default? | What “compatible” means |
| --- | --- | --- |
| `executionMode: "compatibility"` | **Yes** | Host CLI on supported platform/arch with present binary may execute via the simple request path. Soft version/fingerprint drift yields degraded warnings, not hard block. Hard platform/adapter mismatches still fail closed. |
| `executionMode: "strict"` | Opt-in | Exact accepted fingerprints and their evidence are required. Soft drift fails closed. |

Default product usability is **compatibility**. The fingerprint table below is
the exact engineering evidence baseline (`darwin/arm64`), not a claim that
everyday hosts must pin those exact versions to get any work done.

## Runtime

- Formally supported for the first public release: macOS.
- Current exact live provider evidence: `darwin/arm64`.
- Linux runs package and deterministic CI checks, but is not a formally
  supported user platform in this release.
- Windows is unsupported and remains a roadmap item.
- Minimum Node.js: 22.13.0.

## Accepted Provider Fingerprints

These versions are the accepted exact evidence pins for `executionMode:
"strict"`. Under the compatibility default, newer host patches may still run
with degraded warnings.

| Provider | Accepted version | Platform | Evidence boundary |
| --- | --- | --- | --- |
| Claude Code | Claude Code `2.1.202` | `darwin/arm64` | exact binary/native-surface/help evidence in accepted descriptors and snapshots |
| Codex CLI | Codex CLI `0.142.5` | `darwin/arm64` | exact exec/review and bounded app-server evidence |
| Grok CLI | Grok CLI `0.2.93` | `darwin/arm64` | exact ACP/headless evidence; non-empty extra directories remain unavailable |
| Antigravity CLI | Antigravity CLI `1.1.0` | `darwin/arm64` | exact host-privileged headless/config/model-catalog evidence |

## Providers

| Provider | Binary | Login Precondition | Supported Tools | Known Limitations |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | Must already be authenticated through Claude's native CLI flow | common control/execution/job tools plus bounded Claude compatibility facades | MCP inventory is Experimental; exact driver availability is reported separately |
| Codex CLI | `codex` | Must already be authenticated through Codex's native CLI flow | common control/execution/job tools plus bounded Codex compatibility facades, including image generation through `$imagegen` | The default compatibility registration exposes request, resume, fork, and image generation—not continue or `addDirs`. Request/resume uses one app-server lifecycle with thread-response model proof and a required terminal; fork uses the same lifecycle owner for its profile handshake, `thread/fork` proof, and cleanup. Compatibility ignores non-proof additive notification payloads and returns at most one warning; strict inventory drift fails closed. Review and the precise read-only external-`addDirs` provider-default exception retain one direct CLI process; the latter rejects exact-model work rather than spawning a proof sidecar. |
| Grok CLI | `grok` | Must already be authenticated through Grok's native CLI flow | common control/execution/job tools plus bounded Grok compatibility facades | X search is Experimental and callable only with exact opt-in. Compatibility mode surfaces version/hash drift from the accepted baseline as a warning; strict mode rejects it. Grok 0.2.111 may fan one model action out to at most three native `x_search` calls; successful invocations require every persisted call to use the same bound query, effective Latest mode, and a positive limit no greater than requested. Any divergent or additional call fails closed. Individual result rows are schema-validated X URLs but are not bound to a persisted native tool result. Media facades use the local Imagine tools and return best-effort local artifact paths. |
| Antigravity CLI | `agy` | Must already be authenticated through Antigravity's native CLI flow | common control/execution/job tools plus caller-native resume facade | Host-privileged native memory; no sandbox or writable-root enforcement claim |

## Notes

- First public release supports only `claude`, `codex`, `grok`, and `agy`.
- The gateway is local stdio MCP only.
- Missing config is valid. A binary resolving from `PATH` proves only binary
  presence; authentication, catalog, model, policy, and request eligibility are
  reported separately.
- Config is only for overrides: binary path, artifact directory, enabled providers/tools,
  timeouts, `executionMode`, and related policy.
- `codex_generate_image` is a compatibility facade over Codex `$imagegen`.
  `grok_generate_image`, `grok_edit_image`, and `grok_generate_video` are
  compatibility facades over Grok's local Imagine tools. They are registered
  only when the corresponding compatibility driver and provider are ready and
  return normalized local artifact paths.
- The internal 0.146 compatibility profile can map native `outputSchema`, image
  inputs, workspace-write roots/network policy, and `webSearch` as thread
  config `web_search: "live"` when a caller maps them. That is not a default
  product-operation registration, accepted strict fingerprint update, or live
  publication claim.
- Grok X search is unregistered by default. Exact `grok.x_search` opt-in
  registers it. Compatibility mode permits CLI version/hash drift only as a
  structured warning; strict mode still requires the accepted identity. In
  either mode, the persisted trace must prove a bounded one-to-three-call
  same-parameter native X backend fan-out. The provider process runs from a
  private Gateway-owned context directory instead of the canonical caller
  workspace. The canonical caller cwd remains part of request identity but is
  not the provider process cwd, and the operation fails closed if the isolated
  directory is equal to or nested within that workspace. This cwd separation
  is not an OS sandbox: global or provider-defined ancestor context may remain.
  Exact-operation allow/deny rules and persisted-trace verification remain the
  fail-closed evidence boundary. A trace containing zero native X-search calls
  permits one fresh-session retry only while the original timeout has positive
  time remaining. A successful retry adds the public
  `grok_x_search_native_retry` warning; no other contract or provenance failure
  is retryable.
- `grok.x_search` is classified as `read_only`. Public/internal pre-job denials
  are retained only as bounded daily aggregates and surfaced by `doctor`;
  prompt, query, cwd, request id, response, and credentials are never stored.
  Sensitive/restricted requests preserve the zero-persistence gate. Here
  `read_only` describes the business operation, not provider-local zero
  persistence: Grok CLI creates and manages a local session trace that the
  Gateway reads to verify native X-search evidence. Its location, contents,
  and lifecycle remain controlled by the installed CLI, and uninstalling the
  Gateway does not remove provider-owned local data.
- Job, session, and event state is restart-safe SQLite state. Provider/cwd/
  conversation leases and idempotency work across independent Gateway processes.
- Binary presence does not by itself prove authentication or catalog readiness.
  Under **compatibility**, soft fingerprint drift is allowed with degraded
  warnings. Under **strict**, version/build/evidence, authentication, policy,
  and requested-model checks each fail closed against the accepted pins above.
- Exact-driver evidence is narrower than ordinary compatibility-mode support.
  Deterministic tests do not prove that a provider account, model, or upstream
  service is currently available; `doctor` reports the current machine.
