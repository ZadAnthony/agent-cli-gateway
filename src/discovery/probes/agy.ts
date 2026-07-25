import type { ProviderProbePlan } from "../types.js";

export function agyProbePlan(executable = "agy"): ProviderProbePlan {
  return {
    provider: "agy",
    executable,
    commands: [
      { kind: "command", provider: "agy", probeId: "version", networkDomain: "local", argv: ["--version"] },
      { kind: "command", provider: "agy", probeId: "models", networkDomain: "provider_control", argv: ["models"] },
      { kind: "command", provider: "agy", probeId: "help", networkDomain: "local", argv: ["--help"] }
    ],
    nativeControls: []
  };
}
