import type { ProviderProbePlan } from "../types.js";

export function codexProbePlan(executable = "codex"): ProviderProbePlan {
  return {
    provider: "codex",
    executable,
    commands: [
      { kind: "command", provider: "codex", probeId: "version", networkDomain: "local", argv: ["--version"] },
      { kind: "command", provider: "codex", probeId: "login.status", networkDomain: "provider_control", argv: ["login", "status"] },
      { kind: "command", provider: "codex", probeId: "help", networkDomain: "local", argv: ["--help"] }
    ],
    nativeControls: [
      { kind: "native_control", provider: "codex", probeId: "app-server.initialize", networkDomain: "provider_control", operation: "app-server.initialize" },
      { kind: "native_control", provider: "codex", probeId: "account/read", networkDomain: "provider_control", operation: "account/read" },
      { kind: "native_control", provider: "codex", probeId: "model/list", networkDomain: "provider_control", operation: "model/list" }
    ]
  };
}
