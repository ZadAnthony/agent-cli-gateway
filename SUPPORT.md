# Support

Agent CLI Gateway is an experimental open-source project.

## Before asking for help

1. Confirm macOS and Node.js 22.13 or newer.
2. Run
   `npx -y 'https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v0.5.0/agent-cli-gateway-0.5.0.tgz' doctor`.
3. Confirm at least one supported provider CLI is installed and logged in for
   the same macOS user that starts the MCP client.
4. Check [Troubleshooting](docs/TROUBLESHOOTING.md).

## Bug reports

Use the
[bug report form](https://github.com/ZadAnthony/agent-cli-gateway/issues/new?template=bug_report.yml)
for reproducible defects. Include Gateway, Node.js, macOS, and provider CLI
versions, plus redacted `doctor --json` output and the structured error code.

Do not include credentials, prompts, private repository paths, provider session
files, or raw provider output.

## Feature requests

Use the
[feature request form](https://github.com/ZadAnthony/agent-cli-gateway/issues/new?template=feature_request.yml).
The first release is intentionally limited to macOS, local stdio MCP, and the
four documented provider CLIs.

## Security

Do not report vulnerabilities in a public issue. Follow
[SECURITY.md](SECURITY.md) to open a private security advisory.

Private conduct concerns may use the same advisory channel with a title that
starts with `Conduct:` so maintainers can route the report correctly.

## Provider service problems

The Gateway cannot fix provider account access, quotas, outages, model
availability, or login flows. Reproduce the problem directly with the provider
CLI before deciding whether it belongs in this project.
