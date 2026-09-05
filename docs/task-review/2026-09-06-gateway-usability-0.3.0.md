# Gateway 0.3.0 release qualification

The default workflow now delegates durable work to Claude, Codex, Grok, and
Antigravity, retrieves completed results, and continues verified native sessions.
The integrated review found four bounded defects; one repair cycle and a fresh
causal review resolved all four. The final carrier is qualified for publication.

## Review scope

- Chain: `gateway-usability-0.3.0-2026-09-06`.
- Stage: production release qualification; profile: integrated.
- Budget used: one full review, one repair cycle, one causal mini review.
- Baseline: `7b6c15c866b5a2f20714a5a4237b59b341dbee69`.
- Scope: the integrated Gateway 0.3.0 source, tests, package metadata, and user
  documentation, including the related pre-existing process-recovery changes.
- Authority: user-approved native handoff, practical task budgets, actual Codex
  MCP integration, and version delivery; explicit Antigravity full access.
- Non-Git effects: install the reviewed package and register its local Codex MCP
  entry. The old package and Codex configuration were backed up. Existing host
  settings were preserved; temporary canary trust entries were removed.

| Domain | Coverage | Result |
|---|---|---|
| Spec / outcome | Required: four-provider work, handoff, Grok consumers | Integrated Repair; causal Pass |
| Code | Required: execution, sessions, routing, public results | Integrated Repair; causal Pass |
| System | Required: detached workers, session order, provider integration | Integrated Repair; causal Pass |
| Observability | Required: durable jobs, events, disconnect and result visibility | Integrated Repair; causal Pass |
| Documentation | Required: default tools, budgets, access, installation | Integrated Repair; causal Pass |
| Independent second | N/A: no separate stopping decision | Not dispatched |

## Findings and repairs

| Finding | Cause | Repair and verification |
|---|---|---|
| TR-I-01: equal-time session order | Random UUIDs broke FIFO ties | SQLite insertion order breaks ties in scheduling and related listings; frozen-clock reverse-ID regression passes. |
| TR-I-02: Grok structured roots | Public projection rejected valid arrays and scalars | Preserve Grok-supported roots with validation and redaction; keep Claude's object contract. Array, string, zero, false, and null regressions pass. |
| TR-I-03: Grok media attribution | Direct stdout paths bypassed session ownership | Reported and discovered files share the current session's recent regular-file inventory; foreign and stale cases pass. |
| TR-I-04: stale test and support text | Old X argv assertion and 0.2 install URL | Match the observed native X path and 0.3.0 release URL; full suite passes. |

No design reset, unresolved blocker, or repair-caused material regression remains.

## Evidence

- Hermetic suite: **1,145 passed, 0 failed, 6 opt-in skipped**; final package
  installation tests also passed after the last documentation clarification.
- Build, TypeScript, diff checks, dependency audit, and secret scans passed.
- Installed native canaries: all four CLIs completed file work, continuation,
  MCP result recovery, and direct native handoff. Antigravity also passed an
  explicit read-only turn followed by restoration of its original full access.
- Grok installed canary: structured request, three X sources with one observed
  native search call, image generation, image editing, and six-second video.
- Two actual downstream adapters returned results through Gateway with isolated
  state. The PATH consumer also passed against the installed version.
- A fresh Codex primary used the configured MCP entry to complete two Grok jobs
  in one session and observed the exact delegated file `first\nsecond\n`.
  The first attempt was rejected by Codex's noninteractive approval policy before
  job creation; a scoped automatic-review run passed. No global approval bypass
  was added, and the host requirement is documented.
- Final tarball: `agent-cli-gateway-0.3.0.tgz`, **334,737 bytes**, **145 entries**.
  SHA-256: `c7c2af0b16c99a6fd1929b42cbb31d769eebe9fbf76fca20fd74ccf76ae08f0e`.
  All 131 installed runtime files match the live-tested code. The final repack
  changed only the Codex approval explanation in the client guide.

## Decision

**Resolved.** The integrated reviewer returned Repair; the fresh causal reviewer
returned Pass. Commit, CI, tag, upload, and release-download hash verification
are the controller's subsequent delivery actions. This report qualifies the
reviewed source and carrier; it does not itself assert publication.

Live evidence is scoped to the tested macOS host and installed CLI versions.
Documented strict qualification and legacy-specialist limitations still apply;
this review does not claim every historical mode or future provider version.
