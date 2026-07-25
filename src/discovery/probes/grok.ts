import type { ProviderProbePlan } from "../types.js";

export function grokProbePlan(executable = "grok"): ProviderProbePlan {
  return {
    provider: "grok",
    executable,
    commands: [
      { kind: "command", provider: "grok", probeId: "version", networkDomain: "local", argv: ["--version"] },
      { kind: "command", provider: "grok", probeId: "inspect", networkDomain: "provider_control", argv: ["inspect", "--json"] },
      { kind: "command", provider: "grok", probeId: "models", networkDomain: "provider_control", argv: ["models"] },
      { kind: "command", provider: "grok", probeId: "help", networkDomain: "local", argv: ["--help"] }
    ],
    nativeControls: [
      { kind: "native_control", provider: "grok", probeId: "acp.initialize", networkDomain: "provider_control", operation: "acp.initialize" }
    ]
  };
}
