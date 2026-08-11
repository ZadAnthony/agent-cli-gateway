# Architecture

## Shape

`agent-cli-gateway` is a local stdio MCP server and script-friendly one-shot CLI with one durable execution service and provider drivers underneath.

Product assembly owns those drivers. A normal zero-argument launch automatically installs the built-in Claude, Codex, Grok, and Antigravity adapters; dependency injection remains a test seam, not a user configuration surface. The adapters exist because the CLIs do not share command grammar, machine protocols, session semantics, output framing, or enforceable safety boundaries. They stay internal while the product exposes one MCP and durable-job contract.

The npm package exports only its root entry point and `package.json`. Files such
as `dist/server.js` and `dist/providers/drivers/builtins.js` are internal
compilation output, not public subpaths. In particular,
`createGatewayServerForTest` and `createBuiltInExecutionDriversForTest` are
test-only symbols and package `exports` makes installed deep imports fail
closed.

```text
MCP client
  -> Agent CLI Gateway MCP tools
    -> one durable execution service
      -> SQLite job/route/policy/session/event state
        -> normalized provider driver
          -> strict: exact-fingerprinted accepted baseline
          -> compatibility: current-CLI adapter with explicit fail-closed proofs
          -> local CLI process
            -> structurally allowlisted public result + session metadata
```

Default installs use compatibility mode; strict mode requires the accepted
exact provider evidence. Compatibility must not widen protocol validators.
Allowlisted Claude exact-model requests use the structurally normalized native
stream result as their post-execution proof. The product-default Codex
compatibility surface registers request, resume, fork, and image generation;
it does not register continue or `addDirs`. Its request/resume path uses one
app-server client for `thread/start|resume`, `turn/start`, the required
terminal frame, and cleanup; its fork path uses that same lifecycle owner for
the profile handshake, `thread/fork` response proof, and cleanup (without a
synthetic turn). The thread response supplies the actual-model and native
identity proof. There is no `codex exec --json` result followed by a second
`thread/resume` proof process. Compatibility consumes only operation-required
proof frames and emits at most one additive-frame warning without reading an
ambient payload; strict mode treats inventory drift as failure. Both paths fail
closed if model, identity, terminal, policy, output, or cleanup proof fails.

Codex review remains its distinct native CLI product operation. The low-level
strict lifecycle retains its internal fresh/resume/continue core. The precise
read-only external-`addDirs` exception has no app-server equivalent: it may use
one direct CLI process for provider-default work, while exact-model work fails
closed rather than adding a proof sidecar. This design statement does not
publish or widen the accepted strict fingerprint evidence.

## Core Components

### MCP Tool Layer

Owns public tool names and schemas.

The default MCP surface is:

- `gateway_status`
- `agent_run`
- `agent_continue`
- `job_status`
- `job_result`
- `job_cancel`

The optional full surface adds engineering controls:

- `provider_catalog`
- `model_catalog`
- `capability_catalog`
- `route_plan`
- `discovery_refresh`
- `agent_fork`
- `job_list`
- `job_events`
- `provider_native_invoke`

Ready providers can add typed provider tools:

- `claude_request`
- `claude_structured_request`
- `codex_exec`
- `codex_review`
- `codex_fork_session`
- `codex_generate_image`
- `grok_request`
- `grok_generate_image`
- `grok_edit_image`
- `grok_generate_video`
- `agy_request`
- `agy_resume_conversation`

The exact list depends on discovered provider readiness. `grok_x_search` is
Experimental. Exact normalized `grok.x_search` opt-in is required for
registration. The compatibility driver emits version/SHA identity drift as a
warning. The Grok CLI `0.2.106` X-search qualification baseline is
compatibility-only; strict product X search is currently unavailable because no
independent accepted strict X-search evidence exists. For each X-search request,
the driver mints a fresh Gateway-issued session, uses a closed structured-output
schema, and validates the bound query and limit plus non-empty unique HTTPS X
status URLs. The canonical caller cwd remains part of request identity, while
the provider process runs from a private Gateway-owned context directory. The
operation fails closed if that directory is equal to or nested within the
canonical caller workspace. This separation is not an OS sandbox and cannot
exclude global or provider-defined ancestor context. A zero process exit within
the configured timeout and output cap is required.

The normal compatibility path does not pin a provider `--model` or require a
provider-private trace, native fan-out, or trace-derived result capacity for
success. A retained trace parser is maintainer-only; its availability or
contents do not affect normal success or trigger a retry. This is
high-availability boundary validation, not end-to-end native provenance. The
operation remains Experimental rather than Stable.
X search uses provider-default-model execution. Sessionless direct structured
output does not manufacture a native continuation identity; only an echoed,
matching bound session id is persisted as verified.

Tool registration is driven by normalized operation descriptors. A provider
compatibility facade exists only while its normalized operation is registered.
Binary presence, authentication, model catalog state, requested-model state,
policy, and request eligibility remain separate discovery facts.

Compatibility facade names and the `run` CLI remain input translators. Manual, Agent-selected,
auto, sync, async, semantic, native, and compatibility requests converge on
the same durable job and provider-driver worker path. `run` reads the prompt from stdin and returns
only the canonical versioned public JSON envelope; it does not add a second execution stack.

### Provider Adapter And Driver Layer

Each adapter implements:

```ts
type ProviderId = "claude" | "codex" | "grok" | "agy";

interface ProviderAdapter {
  id: ProviderId;
  probe(): Promise<ProviderHealth>;
  capabilities(): ProviderCapabilities;
  listModels(): Promise<ProviderModel[]>;
  prepareRequest(input: ProviderRequest): Promise<PreparedCommand | CapabilityError>;
  parseResult(run: CompletedProcess): Promise<ProviderResult>;
}
```

Accepted exact drivers additionally bind provider, driver revision, descriptor
hash, build SHA-256, platform/architecture, adapter revision, and any required
help/protocol/schema/config hashes. The worker revalidates the persisted route,
context, model, policy, cwd, session, and driver evidence immediately before
spawn. Unknown drift is `capability_unavailable` or `capability_drift`; there is
no runtime driver/provider/model fallback.

### Process Runner

Rules:

- Use `spawn(command, argv, options)`.
- Never shell-concatenate.
- Use explicit cwd.
- Validate paths before spawn.
- Use a minimal env with allowlisted variables.
- Close or null stdin unless the transport requires stdin.
- Enforce wall-clock timeout and output byte caps.
- Return bounded, normalized public projections; never persist raw stdout,
  stderr, argv, environment, cwd, or provider envelopes in Gateway durable state.
- Keep provider execution locks quarantined unless resolution or trusted
  typed process-close evidence proves all owned processes have closed.

### Session Registry

Gateway-owned session IDs map to provider-native sessions:

```ts
interface GatewaySession {
  gatewaySessionId: string;
  provider: ProviderId;
  nativeSessionId?: string;
  nativeConversationId?: string;
  cwd: string;
  createdAt: string;
  lastUsedAt: string;
  state: "active" | "closed" | "unknown";
}
```

Provider notes:

- Claude can use native session IDs from JSON output and resume flags.
- Codex conversation IDs need explicit mapping.
- Grok supports session, resume, continue, and fork flags.
- Antigravity supports `--conversation` and `--continue`; fresh session ID control is not yet verified.

### Durable Job, Session, And Event Store

SQLite-backed durable jobs are the single sync/async execution authority:

```ts
interface GatewayJob {
  jobId: string;
  provider: ProviderId;
  operationSpec: ExactOperationSpec;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled" |
    "incompatible" | "orphan_process_unknown";
  fence: number;
  spawnIntentAt?: string;
  terminationConfirmed: boolean;
}
```

WAL transactions provide idempotent job creation, fencing, provider/cwd/
conversation leases, restart-safe sessions, and monotonic bounded event
cursors. Two independent stdio processes can share one database without
duplicating idempotent provider execution. Ambiguous post-spawn ownership ends
as `orphan_process_unknown` and keeps locks quarantined.

## Error Taxonomy

Return typed errors:

- `binary_not_found`
- `auth_missing`
- `unsupported_field`
- `invalid_path`
- `spawn_failed`
- `timeout`
- `output_overflow`
- `provider_exit`
- `parse_failed`
- `artifact_contract_unverified`
- `capability_drift`

## Safety Defaults

- Local stdio MCP is the supported transport.
- No raw shell tool.
- Loopback HTTP remains Experimental and is not part of the release client gate.
- No permission bypass by default.
- No provider install, update, or login tools.
- Antigravity's observed `--sandbox` flag is not an enforced filesystem or
  network boundary. It is cataloged as Gated, rejected as request input, and
  never emitted by the Gateway pending proof.
- Sensitive/restricted and external-process ephemeral execution remain Gated.
- Antigravity is host-privileged. Compatibility mode may accept this through
  trusted-workspace policy; strict or disabled host-privileged routing requires
  the exact native-memory risk acknowledgement.

## Version Drift Strategy

- Probe each binary on startup or first use.
- Keep golden argv tests for each provider.
- Store help snapshots for supported versions.
- Report capability drift instead of trying stale flags.
- Keep exact evidence and deterministic tests for operations that make native
  behavior claims.
- Do not use fixtures, binary presence, or documentation as proof that a
  provider account, model, or upstream service is currently available.
