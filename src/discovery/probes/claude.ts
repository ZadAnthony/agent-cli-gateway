import type { ProviderProbePlan } from "../types.js";

export function claudeProbePlan(executable = "claude"): ProviderProbePlan {
  return {
    provider: "claude",
    executable,
    commands: [
      { kind: "command", provider: "claude", probeId: "version", networkDomain: "local", argv: ["--version"] },
      { kind: "command", provider: "claude", probeId: "auth.status", networkDomain: "provider_control", argv: ["auth", "status", "--json"] },
      { kind: "command", provider: "claude", probeId: "help", networkDomain: "local", argv: ["--help"] }
    ],
    nativeControls: []
  };
}
