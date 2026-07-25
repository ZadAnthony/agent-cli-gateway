# Contributing

Thanks for helping improve Agent CLI Gateway.

## Development setup

The first public release supports macOS. Linux is used for CI and may be useful
for development, but it is not yet a supported user platform.

You need Node.js 22.13 or newer:

```bash
git clone https://github.com/ZadAnthony/agent-cli-gateway.git
cd agent-cli-gateway
npm ci
npm test
npm run build
npm audit
```

Provider CLIs and provider credentials are not required for the deterministic
test suite. Live tests must remain optional and must never print credentials,
prompts, private paths, or raw provider output.

## Before opening a pull request

- Open an issue first for a large behavior, policy, or public API change.
- Keep each pull request focused and explain the user-visible outcome.
- Add or update tests for behavior changes.
- Update README or the relevant public document when setup, configuration,
  security, compatibility, or troubleshooting behavior changes.
- Run `npm run verify`.
- Do not commit generated state, artifacts, credentials, local configuration,
  provider sessions, coverage output, package archives, or private fixtures.

Pull requests should describe:

1. the problem and intended behavior;
2. the implementation boundary;
3. the commands used to verify it;
4. any remaining compatibility or security limitations.

## Project map

- `src/tools/` — public MCP tool definitions
- `src/execution/` — synchronous and durable execution service
- `src/providers/` — typed provider adapters and drivers
- `src/discovery/` — provider binary, authentication, and readiness probes
- `src/state/` — SQLite-backed jobs, sessions, events, and idempotency
- `tests/` — deterministic unit, integration, package, and protocol tests

## Provider and tool changes

- Preserve the zero-config path for installed and logged-in provider CLIs.
- Keep the default MCP tool list small.
- Use fixed typed operations; do not add arbitrary shell or argv execution.
- Treat provider output as untrusted and keep public normalization structural.
- Missing or unavailable providers must not prevent other providers from
  starting.
- Sensitive and restricted operations remain Gated.
- New external-write operations must require idempotency and document their
  local and provider-side effects.

## Style

- Use strict TypeScript and clear typed errors.
- Include a practical next action in user-facing failures when possible.
- Prefer deterministic fake-process tests over credentialed tests.
- Preserve macOS support and avoid claiming Linux or Windows support without
  corresponding release evidence.

## Security reports

Do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
