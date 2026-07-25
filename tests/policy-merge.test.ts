import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { ZodError } from "zod";

import { normalizeGatewayConfig } from "../src/config/schema.js";
import {
  GatewayPolicyMergeError,
  mergeGatewayExecutionPolicy
} from "../src/policy/merge.js";

const candidate = { provider: "codex" } as const;

function gatewayConfig(overrides: Record<string, unknown> = {}) {
  return normalizeGatewayConfig({ version: 1, ...overrides });
}

function captureMergeError(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error("Expected gateway execution policy merge to fail.");
}

function withTemporaryDirectory<T>(operation: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "agent-cli-gateway-policy-"));
  try {
    return operation(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function createDirectory(root: string, name: string): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
}

describe("gateway execution policy merge", () => {
  it("does not relax global access or side-effect limits", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: {
        workspaceScope: "explicit_paths",
        ambientConfig: "minimal",
        memory: "session_only"
      },
      sideEffects: { policy: "allow_workspace" }
    }), {
      workspaceScope: "workspace_plus",
      ambientConfig: "native",
      memory: "native",
      sideEffectPolicy: "allow_external"
    }, candidate);

    expect(policy).toMatchObject({
      workspaceScope: "explicit_paths",
      ambientConfig: "minimal",
      memory: "session_only",
      sideEffectPolicy: "allow_workspace"
    });
  });

  it("keeps caller access and side-effect restrictions that are stricter than config", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: {
        workspaceScope: "workspace_plus",
        ambientConfig: "native",
        memory: "native"
      },
      sideEffects: { policy: "allow_external" }
    }), {
      workspaceScope: "none",
      ambientConfig: "isolated",
      memory: "disabled",
      sideEffectPolicy: "read_only"
    }, candidate);

    expect(policy).toMatchObject({
      workspaceScope: "none",
      ambientConfig: "isolated",
      memory: "disabled",
      sideEffectPolicy: "read_only"
    });
  });

  it("requires the strongest sandbox requested by config or invocation", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: { requiredSandboxStrength: "provider_policy" }
    }), { requiredSandboxStrength: "os_enforced" }, candidate);

    expect(policy.requiredSandboxStrength).toBe("os_enforced");
  });

  it("keeps a stronger sandbox requirement from config", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: { requiredSandboxStrength: "os_enforced" }
    }), { requiredSandboxStrength: "none" }, candidate);

    expect(policy.requiredSandboxStrength).toBe("os_enforced");
  });

  it("rejects malformed invocation policy before merging it", () => {
    for (const invocation of [
      { requiredSandboxStrength: "bogus" },
      { network: null }
    ]) {
      expect(() => mergeGatewayExecutionPolicy(
        gatewayConfig(),
        invocation as unknown as Parameters<typeof mergeGatewayExecutionPolicy>[1],
        candidate
      )).toThrow(ZodError);
    }
  });

  it("lets network denial override allow and require", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      network: {
        gatewayDiscoveryEgress: "deny",
        providerControlEgress: "allow",
        modelEgress: "deny",
        agentToolEgress: "require"
      }
    }), {
      network: {
        gatewayDiscoveryEgress: "require",
        providerControlEgress: "deny",
        modelEgress: "require",
        agentToolEgress: "allow"
      }
    }, candidate);

    expect(policy.network).toEqual({
      gatewayDiscoveryEgress: "deny",
      providerControlEgress: "deny",
      modelEgress: "deny",
      agentToolEgress: "require"
    });
  });

  it("fails closed when local-only discovery conflicts with required discovery egress", () => {
    const error = captureMergeError(() => mergeGatewayExecutionPolicy(gatewayConfig({
      network: { gatewayDiscoveryEgress: "local_only" }
    }), {
      network: { gatewayDiscoveryEgress: "require" }
    }, candidate));

    expect(error).toBeInstanceOf(GatewayPolicyMergeError);
    expect(error).toMatchObject({ code: "policy_denied" });
  });

  it("fails closed when required discovery egress conflicts with caller local-only discovery", () => {
    const error = captureMergeError(() => mergeGatewayExecutionPolicy(gatewayConfig({
      network: { gatewayDiscoveryEgress: "require" }
    }), {
      network: { gatewayDiscoveryEgress: "local_only" }
    }, candidate));

    expect(error).toBeInstanceOf(GatewayPolicyMergeError);
    expect(error).toMatchObject({ code: "policy_denied" });
  });

  it("intersects non-empty tool allowlists and unions denylists", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: {
        toolAllowlist: ["fs.read", "fs.write"],
        toolDenylist: ["config.read"]
      }
    }), {
      toolAllowlist: ["fs.write", "shell.exec"],
      toolDenylist: ["shell.exec"]
    }, candidate);

    expect(policy.toolAllowlist).toEqual(["fs.write"]);
    expect(policy.toolDenylist).toEqual(["config.read", "shell.exec"]);
  });

  it("treats an empty tool allowlist as unrestricted before applying the other side", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: { toolAllowlist: ["fs.read"] }
    }), {}, candidate);

    expect(policy.toolAllowlist).toEqual(["fs.read"]);
  });

  it("keeps a caller tool allowlist when config has no allowlist", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig(), {
      toolAllowlist: ["shell.exec"]
    }, candidate);

    expect(policy.toolAllowlist).toEqual(["shell.exec"]);
  });

  it("fails closed instead of treating an empty allowlist intersection as unrestricted", () => {
    const error = captureMergeError(() => mergeGatewayExecutionPolicy(gatewayConfig({
      access: { toolAllowlist: ["fs.read"] }
    }), { toolAllowlist: ["shell.exec"] }, candidate));

    expect(error).toBeInstanceOf(GatewayPolicyMergeError);
    expect(error).toMatchObject({ code: "policy_denied" });
  });

  it("accepts physical caller roots that remain inside configured roots", () => withTemporaryDirectory(root => {
    const project = createDirectory(root, "project");
    createDirectory(project, "src");
    const generated = createDirectory(project, "generated");
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: { writableRoots: [project] }
    }), {
      writableRoots: [join(project, "src", "..", "generated")]
    }, candidate);

    expect(policy.writableRoots).toEqual([realpathSync.native(generated)]);
  }));

  it("uses physical configured roots when the caller omits writable roots", () => withTemporaryDirectory(root => {
    const project = createDirectory(root, "project");
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: { writableRoots: [join(project, "."), project] }
    }), {}, candidate);

    expect(policy.writableRoots).toEqual([realpathSync.native(project)]);
  }));

  it("lets callers explicitly remove all writable roots", () => withTemporaryDirectory(root => {
    const project = createDirectory(root, "project");
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: { writableRoots: [project] }
    }), { writableRoots: [] }, candidate);

    expect(policy.writableRoots).toEqual([]);
  }));

  it("does not mistake a child path beginning with dots for parent traversal", () => withTemporaryDirectory(root => {
    const project = createDirectory(root, "project");
    const dotChild = createDirectory(project, "..generated");
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: { writableRoots: [project] }
    }), {
      writableRoots: [dotChild]
    }, candidate);

    expect(policy.writableRoots).toEqual([realpathSync.native(dotChild)]);
  }));

  it("rejects caller roots outside configured physical path segments", () => withTemporaryDirectory(root => {
    const project = createDirectory(root, "project");
    const privateProject = createDirectory(root, "project-private");
    const error = captureMergeError(() => mergeGatewayExecutionPolicy(gatewayConfig({
      access: { writableRoots: [project] }
    }), {
      writableRoots: [privateProject]
    }, candidate));

    expect(error).toBeInstanceOf(GatewayPolicyMergeError);
    expect(error).toMatchObject({ code: "policy_denied" });
  }));

  it("rejects a symlinked caller root that resolves outside the configured root", () => withTemporaryDirectory(root => {
    const project = createDirectory(root, "project");
    const outside = createDirectory(root, "outside");
    const escaped = join(project, "escaped");
    symlinkSync(outside, escaped, "dir");
    const error = captureMergeError(() => mergeGatewayExecutionPolicy(gatewayConfig({
      access: { writableRoots: [project] }
    }), {
      writableRoots: [escaped]
    }, candidate));

    expect(error).toBeInstanceOf(GatewayPolicyMergeError);
    expect(error).toMatchObject({ code: "policy_denied" });
  }));

  it("rejects writable roots that cannot be physically canonicalized", () => withTemporaryDirectory(root => {
    const missing = join(root, "missing");
    const error = captureMergeError(() => mergeGatewayExecutionPolicy(gatewayConfig({
      access: { writableRoots: [missing] }
    }), {}, candidate));

    expect(error).toBeInstanceOf(GatewayPolicyMergeError);
    expect(error).toMatchObject({ code: "policy_denied" });
  }));

  it("accepts a casing alias for the same physical root on case-insensitive darwin volumes", context => {
    if (process.platform !== "darwin") context.skip("requires darwin");

    withTemporaryDirectory(root => {
      const project = createDirectory(root, "PolicyRoot");
      const casingAlias = join(root, "policyroot");
      if (realpathSync.native(casingAlias) !== realpathSync.native(project)) {
        context.skip("current volume is case-sensitive");
      }

      const policy = mergeGatewayExecutionPolicy(gatewayConfig({
        access: { writableRoots: [project] }
      }), {
        writableRoots: [casingAlias]
      }, candidate);

      expect(policy.writableRoots).toEqual([realpathSync.native(project)]);
    });
  });

  it("does not let callers add roots when config permits none", () => withTemporaryDirectory(root => {
    const project = createDirectory(root, "project");
    const error = captureMergeError(() => mergeGatewayExecutionPolicy(gatewayConfig(), {
      writableRoots: [project]
    }, candidate));

    expect(error).toBeInstanceOf(GatewayPolicyMergeError);
    expect(error).toMatchObject({ code: "policy_denied" });
  }));

  it("normalizes unordered policy sets into stable JSON", () => withTemporaryDirectory(root => {
    const firstRoot = createDirectory(root, "first");
    const secondRoot = createDirectory(root, "second");
    const first = mergeGatewayExecutionPolicy(gatewayConfig({
      access: {
        toolAllowlist: ["tool.z", "tool.a"],
        toolDenylist: ["deny.z", "deny.a"],
        writableRoots: [secondRoot, firstRoot]
      }
    }), {
      toolAllowlist: ["tool.a", "tool.z"],
      toolDenylist: ["deny.c", "deny.a"],
      writableRoots: [secondRoot, firstRoot]
    }, candidate);
    const second = mergeGatewayExecutionPolicy(gatewayConfig({
      access: {
        toolAllowlist: ["tool.a", "tool.z"],
        toolDenylist: ["deny.a", "deny.z"],
        writableRoots: [firstRoot, secondRoot]
      }
    }), {
      toolAllowlist: ["tool.z", "tool.a"],
      toolDenylist: ["deny.a", "deny.c"],
      writableRoots: [firstRoot, secondRoot]
    }, candidate);

    expect(first.toolAllowlist).toEqual(["tool.a", "tool.z"]);
    expect(first.toolDenylist).toEqual(["deny.a", "deny.c", "deny.z"]);
    expect(first.writableRoots).toEqual([realpathSync.native(firstRoot), realpathSync.native(secondRoot)]);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  }));

  it("preserves the operation side effect while tightening its permission", () => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      sideEffects: { policy: "read_only" }
    }), {
      sideEffect: "external_write",
      sideEffectPolicy: "allow_external"
    }, candidate);

    expect(policy).toMatchObject({
      sideEffect: "external_write",
      sideEffectPolicy: "read_only"
    });
  });

  it.each(["sensitive", "restricted"] as const)("preserves %s automatic narrowing", sensitivity => {
    const policy = mergeGatewayExecutionPolicy(gatewayConfig({
      access: { ambientConfig: "native", memory: "native" },
      network: { agentToolEgress: "allow" }
    }), {}, { provider: "codex", sensitivity });

    expect(policy).toMatchObject({
      sensitivity,
      ambientConfig: "minimal",
      memory: "disabled",
      network: { agentToolEgress: "deny" }
    });
  });
});
