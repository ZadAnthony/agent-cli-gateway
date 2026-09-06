# Compatibility

## Runtime modes

| Mode | Default? | What “compatible” means |
| --- | --- | --- |
| `executionMode: "compatibility"` | **Yes** | Host CLI on supported platform/arch with present binary may execute via the simple request path. Soft version/fingerprint drift yields degraded warnings, not hard block. Hard platform/adapter mismatches still fail closed. |
| `executionMode: "strict"` | Opt-in | Exact accepted fingerprints and their evidence are required. Soft drift fails closed. |

Default product usability is **compatibility**. The fingerprint table below is
the strict-mode engineering baseline (`darwin/arm64`), not a compatibility
runtime pin or ordinary success gate.

## Runtime

- The v0.3.0 release target formally supports macOS.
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
| Claude Code | Claude Code `2.1.202` | `darwin/arm64` | exact binary/help evidence in accepted driver descriptors |
| Codex CLI | Codex CLI `0.142.5` | `darwin/arm64` | exact exec/review and bounded app-server evidence |
| Grok CLI | Grok CLI `0.2.93` | `darwin/arm64` | accepted strict-mode `grok.headless` identity; no accepted strict X-search evidence (`0.2.106` is compatibility X-search qualification only) |
| Antigravity CLI | Antigravity CLI `1.1.0` | `darwin/arm64` | exact host-privileged headless/config/model-catalog evidence |

## Providers

| Provider | Binary | Login Precondition | Supported Tools | Known Limitations |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | Must already be authenticated through Claude's native CLI flow | unified default core plus full-surface legacy Claude compatibility facades | MCP inventory is Experimental; exact driver availability is reported separately |
| Codex CLI | `codex` | Must already be authenticated through Codex's native CLI flow | unified default core plus full-surface legacy Codex compatibility facades, including image generation through `$imagegen` | The default surface exposes the unified core, including `agent_continue`, and hides fork and image generation. The full surface retains legacy request, resume, fork, and image-generation facades. Request/resume uses one app-server lifecycle with thread-response model proof and a required terminal; fork uses the same lifecycle owner for its profile handshake, `thread/fork` proof, and cleanup. Compatibility ignores non-proof additive notification payloads and returns at most one warning; strict inventory drift fails closed. Review and the precise read-only external-`addDirs` provider-default exception retain one direct CLI process; the latter rejects exact-model work rather than spawning a proof sidecar. |
| Grok CLI | `grok` | Must already be authenticated through Grok's native CLI flow | unified default core plus full-surface legacy Grok compatibility facades | X search is Experimental and callable only with exact opt-in in compatibility mode. Compatibility mode surfaces version/SHA drift from the `0.2.106` qualification baseline as a warning. Strict product X search is currently unavailable because no independent accepted strict X-search evidence exists. A fresh isolated compatibility run validates its bound query and limit plus non-empty structured X status URLs at the Gateway boundary, with timeout/output-cap and zero-exit enforcement. It does not pin a provider model or require private trace, fan-out, or capacity proof; this is not end-to-end native provenance. Media facades use the local Imagine tools and return best-effort local artifact paths. |
| Antigravity CLI | `agy` | Must already be authenticated through Antigravity's native CLI flow | unified default core; full surface retains the legacy resume facade | Host-privileged native memory; no sandbox or writable-root enforcement claim. Only the compatibility Agy adapter maps explicit `full_access` to native automatic approval. The legacy `agy_resume_conversation` facade can swap a Gateway/native id but does not inherit the session's original cwd, so its caller must supply that directory. New clients should use `agent_continue` for session cwd/settings inheritance. |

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
- `codex_generate_image` is a compatibility facade over Codex `$imagegen`.
  `grok_generate_image`, `grok_edit_image`, and `grok_generate_video` are
  compatibility facades over Grok's local Imagine tools. They are registered
  only when the corresponding compatibility driver and provider are ready and
  return normalized local artifact paths. Grok keeps its native UUID and path
  fallback state per invocation so concurrent media work cannot mix artifacts.
- Full-surface `grok_request` forwards its optional serialized `jsonSchema` and
  `disableWebSearch` fields to Grok. A structured result must validate against
  that schema before the existing closed public result envelope contains it;
  calls without a schema keep the ordinary text/JSON behavior.
- Every execution names its own task directory. Full-surface request and
  provider-semantic tools require `cwd`, except the Codex tools that already
  declare `workingDir`, which accept either field and require one of them. The
  Gateway process directory is not a fallback for a missing directory in any
  surface.
- A session can expose optional `nativeResume: { id, cwd, executable, argv }`
  only when it is active, has a verified native identity, and has a recoverable
  matching execution directory. The Gateway session id remains the normal
  continuation alias. `argv` is an argument array, so a consumer that invokes a
  shell is responsible for quoting it.
- The internal 0.146 compatibility profile can map native `outputSchema`, image
  inputs, workspace-write roots/network policy, and `webSearch` as thread
  config `web_search: "live"` when a caller maps them. That is not a default
  product-operation registration, accepted strict fingerprint update, or live
  publication claim.
- Grok X search is unregistered by default. Exact `grok.x_search` opt-in
  registers it. Every invocation uses a fresh Gateway-issued session and a
  private Gateway-owned context directory rather than the canonical caller
  workspace. The caller cwd remains part of request identity but is not the
  provider process cwd, and the operation fails closed if the isolated directory
  is equal to or nested within that workspace. This cwd separation is not an OS
  sandbox: global or provider-defined ancestor context may remain. In
  compatibility mode, runtime version/SHA drift from the `0.2.106`
  qualification baseline is a structured warning. Strict product X search is
  currently unavailable because there is no independent accepted strict
  X-search evidence; the qualification baseline does not enable it. Normal
  compatibility success validates the bound query and limit, non-empty
  structured X status URLs, zero exit, and the configured timeout/output cap at
  the Gateway boundary. It does not use a fixed provider `--model`, private
  trace, native fan-out, or trace-derived capacity as a success gate, and trace
  contents cannot trigger a retry. The retained trace parser is maintainer-only.
  This is high-availability boundary validation, not end-to-end native
  provenance.
  On Grok 1.0.13, the X wrapper supplies its closed result schema in the prompt
  and validates the returned JSON locally. It keeps the native search wrappers
  available and avoids native `--json-schema` decoding for this tool-bearing
  operation: current-host probes showed that constraint can skip the X action.
  Ordinary `grok_request` schema forwarding remains a separate interface.
  X search always uses the provider default model; configured/per-call model or
  effort preferences are not execution gates. Direct structured output that
  carries no provider session id can succeed, but the Gateway creates a
  continuable identity only when output echoes the same bound session id.
- `grok.x_search` is classified as `read_only`. Public/internal pre-job denials
  are retained only as bounded daily aggregates and surfaced by `doctor`;
  prompt, query, cwd, request id, response, and credentials are never stored.
  Sensitive/restricted requests preserve the zero-persistence gate. Here
  `read_only` describes the business operation, not provider-local zero
  persistence: Grok CLI may create and manage a local session trace. Its
  location, contents, and lifecycle remain controlled by the installed CLI. A
  maintainer-only parser can inspect it, but normal compatibility success does
  not depend on it; uninstalling the Gateway does not remove provider-owned
  local data.
- Job, session, and event state is restart-safe SQLite state. Provider/cwd/
  conversation leases and idempotency work across independent Gateway processes.
- Binary presence does not by itself prove authentication or catalog readiness.
  Under **compatibility**, soft fingerprint drift is allowed with degraded
  warnings. Under **strict**, version/build/evidence, authentication, policy,
  and requested-model checks each fail closed against the accepted pins above.
- Exact-driver evidence is narrower than ordinary compatibility-mode support.
  Deterministic tests do not prove that a provider account, model, or upstream
  service is currently available; `doctor` reports the current machine.
