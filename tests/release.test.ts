import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, posix, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createHermeticTestEnvironment } from "../scripts/run-hermetic-tests.mjs";

interface PackageManifest {
  contractVersion: 1;
  files: string[];
  forbiddenPrefixes: string[];
  totalFiles: number;
}

interface PackResult {
  filename: string;
  size: number;
  unpackedSize: number;
  entryCount: number;
  files: Array<{ path: string; size: number }>;
}

function isPackResult(value: unknown): value is PackResult {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Partial<PackResult>).filename === "string" &&
    typeof (value as Partial<PackResult>).size === "number" &&
    typeof (value as Partial<PackResult>).unpackedSize === "number" &&
    typeof (value as Partial<PackResult>).entryCount === "number" &&
    Array.isArray((value as Partial<PackResult>).files)
  );
}

/** Parses npm 11 array and npm 12 package-keyed object output from `npm pack --json`. */
function parsePackResult(stdout: string): PackResult {
  const parsed: unknown = JSON.parse(stdout);
  const candidate = Array.isArray(parsed)
    ? parsed[0]
    : typeof parsed === "object" && parsed !== null
      ? Object.values(parsed)[0]
      : undefined;

  if (!isPackResult(candidate)) {
    throw new Error(`Unexpected npm pack --json output: ${stdout}`);
  }
  return candidate;
}

function runCommand(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
  }
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", chunk => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", code => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function localMarkdownTargets(markdownPath: string, source: string): string[] {
  const targets: string[] = [];
  for (const match of source.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
    let target = match[1]!.trim().split(/\s+/u, 1)[0]!;
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
    if (!target || target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/iu.test(target)) continue;
    target = target.split("#", 1)[0]!.split("?", 1)[0]!;
    try { target = decodeURIComponent(target); } catch { /* Invalid URLs fail through the exact path check. */ }
    if (target) targets.push(posix.normalize(posix.join(posix.dirname(markdownPath), target)));
  }
  return targets;
}

async function snapshotTree(path: string): Promise<string[]> {
  const entries: string[] = [];
  async function visit(currentPath: string, relativePath: string): Promise<void> {
    let stat;
    try {
      stat = await lstat(currentPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && relativePath === "") {
        entries.push("missing");
        return;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      entries.push(`symlink:${relativePath}:${await readlink(currentPath)}`);
      return;
    }
    if (stat.isFile()) {
      entries.push(`file:${relativePath}:${createHash("sha256").update(await readFile(currentPath)).digest("hex")}`);
      return;
    }
    if (!stat.isDirectory()) {
      entries.push(`other:${relativePath}`);
      return;
    }
    entries.push(`directory:${relativePath}`);
    const children = await readdir(currentPath, { withFileTypes: true });
    for (const child of children.sort((left, right) => left.name.localeCompare(right.name))) {
      await visit(join(currentPath, child.name), relativePath ? join(relativePath, child.name) : child.name);
    }
  }
  await visit(path, "");
  return entries;
}

async function copyReleaseSource(repoRoot: string, destinationRoot: string): Promise<string> {
  const sourceRoot = join(destinationRoot, "source");
  const resolvedRepoRoot = resolve(repoRoot);
  const excludedTopLevelEntries = new Set([".git", ".worktrees", "coverage", "dist", "node_modules"]);
  await cp(repoRoot, sourceRoot, {
    recursive: true,
    filter: source => {
      const sourceRelativePath = relative(resolvedRepoRoot, source);
      return !sourceRelativePath || !excludedTopLevelEntries.has(sourceRelativePath.split(/[\\/]/u, 1)[0]!);
    }
  });
  await symlink(
    join(repoRoot, "node_modules"),
    join(sourceRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir"
  );
  return sourceRoot;
}

describe("release package metadata", () => {
  it("is configured as a public MIT npm package with a bin", async () => {
    const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
      private?: boolean;
      version?: string;
      license?: string;
      bin?: Record<string, string>;
      engines?: Record<string, string>;
      files?: string[];
      scripts?: Record<string, string>;
      exports?: Record<string, unknown>;
      repository?: { type?: string; url?: string };
      bugs?: { url?: string };
      homepage?: string;
      publishConfig?: { access?: string };
    };

    expect(pkg.private).not.toBe(true);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(pkg.license).toBe("MIT");
    expect(pkg.bin?.["agent-cli-gateway"]).toBe("dist/cli.js");
    expect(pkg.engines?.node).toBe(">=22.13.0");
    expect(pkg.exports).toEqual({
      ".": { import: "./dist/index.js" },
      "./package.json": "./package.json"
    });
    expect(pkg.files).toEqual([
      "dist",
      "README.md",
      "LICENSE",
      "SECURITY.md",
      "CONTRIBUTING.md",
      "SUPPORT.md",
      "CHANGELOG.md",
      "CODE_OF_CONDUCT.md",
      "docs/ARCHITECTURE.md",
      "docs/CLIENT-INTEGRATION.md",
      "docs/CONFIGURATION.md",
      "docs/TROUBLESHOOTING.md",
      "docs/COMPATIBILITY.md"
    ]);
    expect(pkg.scripts?.test).toBe("node scripts/run-hermetic-tests.mjs");
    expect(pkg.scripts?.verify).toBe("npm test && npm run build && npm audit");
    expect(pkg.scripts?.prepack).toBe("npm run build");
    expect(pkg.repository).toEqual({
      type: "git",
      url: "git+https://github.com/ZadAnthony/agent-cli-gateway.git"
    });
    expect(pkg.bugs?.url).toBe("https://github.com/ZadAnthony/agent-cli-gateway/issues");
    expect(pkg.homepage).toBe("https://github.com/ZadAnthony/agent-cli-gateway#readme");
    expect(pkg.publishConfig?.access).toBe("public");

    const lockfile = JSON.parse(await readFile("package-lock.json", "utf8")) as {
      version?: string;
      packages?: Record<string, { version?: string; engines?: Record<string, string> }>;
    };
    expect(lockfile.version).toBe(pkg.version);
    expect(lockfile.packages?.[""]?.version).toBe(pkg.version);
    expect(lockfile.packages?.[""]?.engines?.node).toBe(">=22.13.0");

    const clientIntegration = await readFile("docs/CLIENT-INTEGRATION.md", "utf8");
    const normalizedClientIntegration = clientIntegration.replace(/\s+/gu, " ");
    const readme = await readFile("README.md", "utf8");
    const support = await readFile("SUPPORT.md", "utf8");
    const compatibility = await readFile("docs/COMPATIBILITY.md", "utf8");
    const normalizedCompatibility = compatibility.replace(/\s+/gu, " ");
    const configuration = await readFile("docs/CONFIGURATION.md", "utf8");
    const normalizedConfiguration = configuration.replace(/\s+/gu, " ");
    const troubleshooting = await readFile("docs/TROUBLESHOOTING.md", "utf8");
    const releaseAssetUrl = `https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v${pkg.version}/agent-cli-gateway-${pkg.version}.tgz`;
    for (const publicInstallDoc of [readme, clientIntegration, support, troubleshooting]) {
      expect(publicInstallDoc.includes(releaseAssetUrl)).toBe(true);
      expect(publicInstallDoc.includes("npx -y agent-cli-gateway")).toBe(false);
      expect(publicInstallDoc.includes("npm install -g agent-cli-gateway")).toBe(false);
    }
    // The published docs must not advertise a surface the Gateway no longer has.
    for (const removed of [
      "grok_x_search", "grok_generate_image", "grok_edit_image", "grok_generate_video",
      "codex_exec", "claude_request", "agy_request", "agy_resume_conversation",
      "route_plan", "capability_catalog", "provider_native_invoke", "discovery_refresh",
      "job_start", "job_events", "agent_fork",
      // Retired request inputs: the public tool schemas are closed, so a doc
      // that still names one would document something a client cannot send.
      "jsonSchema", "disableWebSearch", "nativePermissions", "policy.writableRoots",
      "routing.primaryProvider is unsupported"
    ]) {
      for (const doc of [readme, clientIntegration, troubleshooting, configuration, compatibility]) {
        expect({ removed, present: doc.includes(removed) }).toEqual({ removed, present: false });
      }
    }
    expect(normalizedClientIntegration.includes("Gateway results/artifacts")).toBe(false);
    expect(normalizedClientIntegration.includes("the Gateway does not inspect or filter their contents")).toBe(true);
    expect(normalizedCompatibility).toContain("it is not an immutable snapshot of the provider package");
    expect(normalizedCompatibility).toContain("concurrently with the final worker-authority check or OS exec");
    expect(compatibility).not.toContain("A second change between bind and spawn is");
    expect(normalizedConfiguration).toContain(
      "when `XDG_DATA_HOME` is set it uses `$XDG_DATA_HOME/agent-cli-gateway/state`; otherwise it uses `~/.local/share/agent-cli-gateway/state`"
    );
    expect(normalizedConfiguration).not.toContain("even when `XDG_DATA_HOME` is set");
  });

  it("launches the packaged bin from a temp install and emits doctor json", async () => {
    const repoRoot = process.cwd();
    const activeDistBefore = await snapshotTree(join(repoRoot, "dist"));
    const environment = await createHermeticTestEnvironment();

    try {
      const packageRoot = await copyReleaseSource(repoRoot, environment.root);
      const packDir = await mkdtemp(join(environment.root, "pack-"));
      const installDir = await mkdtemp(join(environment.root, "install-"));
      const packagedConfig = join(installDir, "gateway.json");
      await writeFile(packagedConfig, `${JSON.stringify({
        version: 2,
        stateBaseDir: join(installDir, "state"),
        providers: {
          claude: { binary: join(installDir, "missing-claude") },
          codex: { binary: join(installDir, "missing-codex") },
          grok: { binary: join(installDir, "missing-grok") },
          agy: { binary: join(installDir, "missing-agy") }
        }
      })}\n`, "utf8");
      // npm pack must build through prepack; publishing cannot depend on a
      // maintainer remembering to prepare dist manually. It runs in a copied
      // source tree so release verification never rebuilds the active dist.
      const pack = await runCommand("npm", ["pack", "--json", "--pack-destination", packDir], {
        cwd: packageRoot,
        env: environment.env
      });
      expect(pack.code).toBe(0);
      const packResult = parsePackResult(pack.stdout);
      const tarballName = basename(packResult.filename);
      expect(tarballName).toMatch(/^agent-cli-gateway-.*\.tgz$/);
      expect(packResult.size).toBeGreaterThan(0);
      expect(packResult.unpackedSize).toBeGreaterThan(packResult.size);

      const packedPaths = packResult.files.map(file => file.path).sort();
      // Product package: slim user surface. Acceptance trust-root is no longer shipped.
      expect(packResult.entryCount).toBe(packedPaths.length);
      expect(packedPaths.some(path => path.startsWith("dist/"))).toBe(true);
      expect(packedPaths.some(path => path.startsWith("dist/surface/"))).toBe(false);
      expect(packedPaths).toContain("README.md");
      expect(packedPaths).toContain("docs/CLIENT-INTEGRATION.md");
      expect(packedPaths).toContain("SUPPORT.md");
      expect(packedPaths).toContain("docs/ARCHITECTURE.md");
      expect(packedPaths.some(path => path.includes("docs/acceptance/"))).toBe(false);
      expect(packedPaths.some(path => path.includes("/.github/") || path.includes("/.superpowers/") ||
        path.startsWith("src/") || path.startsWith("tests/") ||
        path.includes("verification/"))).toBe(false);

      const packedSet = new Set(packedPaths);
      const requiredDocs = [
        "README.md",
        "LICENSE",
        "SECURITY.md",
        "CONTRIBUTING.md",
        "SUPPORT.md",
        "CHANGELOG.md",
        "CODE_OF_CONDUCT.md",
        "docs/ARCHITECTURE.md",
        "docs/CLIENT-INTEGRATION.md",
        "docs/CONFIGURATION.md",
        "docs/TROUBLESHOOTING.md",
        "docs/COMPATIBILITY.md"
      ];
      for (const file of requiredDocs) expect(packedSet.has(file)).toBe(true);
      // Authority/internal docs stay out of the published package.
      expect(packedSet.has("docs/ACCEPTANCE-MATRIX.md")).toBe(false);
      expect(packedSet.has("docs/PRODUCT-SIMPLIFICATION-V1.md")).toBe(false);
      const brokenLinks: string[] = [];
      for (const markdownPath of [...packedSet].filter(path => path.endsWith(".md"))) {
        const source = await readFile(join(packageRoot, ...markdownPath.split("/")), "utf8");
        for (const target of localMarkdownTargets(markdownPath, source)) {
          if (!packedSet.has(target)) brokenLinks.push(`${markdownPath}->${target}`);
        }
      }
      expect(brokenLinks).toEqual([]);

      const init = await runCommand("npm", ["init", "-y"], { cwd: installDir, env: environment.env });
      expect(init.code).toBe(0);
      const gitInit = await runCommand("git", ["init"], { cwd: installDir, env: environment.env });
      expect(gitInit.code).toBe(0);

      const install = await runCommand("npm", ["install", join(packDir, tarballName!)], {
        cwd: installDir,
        env: {
          ...environment.env,
          npm_config_audit: "false",
          npm_config_fund: "false"
        }
      });
      expect(install.code).toBe(0);

      const publicImport = await runCommand("node", [
        "--input-type=module",
        "-e",
        [
          "const value = await import('agent-cli-gateway');",
          "if ('createGatewayServerForTest' in value || 'createBuiltInExecutionDriversForTest' in value) process.exit(2);"
        ].join(" ")
      ], { cwd: installDir });
      expect(publicImport.code).toBe(0);
      for (const specifier of [
        "agent-cli-gateway/server.js",
        "agent-cli-gateway/dist/server.js",
        "agent-cli-gateway/providers/drivers/builtins.js",
        "agent-cli-gateway/dist/providers/drivers/builtins.js"
      ]) {
        const deepImport = await runCommand("node", [
          "--input-type=module",
          "-e",
          [
            "try { await import(process.argv[1]); process.exit(2); }",
            "catch (error) { if (error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') { console.error(error); process.exit(3); } }"
          ].join(" "),
          specifier
        ], { cwd: installDir });
        expect(deepImport.code).toBe(0);
      }

      const doctor = await runCommand(
        join(installDir, "node_modules", ".bin", "agent-cli-gateway"),
        ["doctor", "--json"],
        {
          cwd: installDir,
          env: {
            ...environment.env,
            AGENT_CLI_GATEWAY_CONFIG: packagedConfig,
            XDG_CONFIG_HOME: join(installDir, "xdg"),
            XDG_CACHE_HOME: join(installDir, "cache"),
            XDG_DATA_HOME: join(installDir, "data")
          }
        }
      );

      expect([0, 1, 2]).toContain(doctor.code);
      const doctorOut = `${doctor.stdout}\n${doctor.stderr}`.trim();
      expect(doctorOut).not.toBe("");
      // Prefer stdout JSON; fall back to last JSON object if the host prints warnings.
      const jsonText = doctor.stdout.trim() || doctorOut.match(/\{[\s\S]*\}\s*$/u)?.[0] || "";
      expect(jsonText).not.toBe("");
      const doctorReport = JSON.parse(jsonText) as { status?: string; nextSteps?: string[] };
      expect(doctorReport.status).toBe(
        doctor.code === 0 ? "ok" : doctor.code === 1 ? "provider_unavailable" : "runtime_error"
      );
      expect(Array.isArray(doctorReport.nextSteps)).toBe(true);
      const installedPackage = JSON.parse(await readFile(
        join(installDir, "node_modules", "agent-cli-gateway", "package.json"),
        "utf8"
      )) as { version?: string };
      const installedReleaseAssetUrl = `https://github.com/ZadAnthony/agent-cli-gateway/releases/download/v${installedPackage.version}/agent-cli-gateway-${installedPackage.version}.tgz`;
      const doctorNextSteps = doctorReport.nextSteps?.join("\n") ?? "";
      expect(doctorNextSteps).toContain(installedReleaseAssetUrl);
      expect(doctorNextSteps).not.toContain("npx -y agent-cli-gateway");

      const help = await runCommand(
        join(installDir, "node_modules", ".bin", "agent-cli-gateway"),
        ["help"],
        { cwd: installDir, env: environment.env }
      );
      expect(help.code).toBe(0);
      expect(help.stdout).toContain("doctor");
      for (const command of ["surface-snapshot", "surface-verify"]) {
        const removed = await runCommand(
          join(installDir, "node_modules", ".bin", "agent-cli-gateway"),
          [command],
          { cwd: installDir, env: environment.env }
        );
        expect(removed.code).toBe(2);
        expect(`${removed.stdout}\n${removed.stderr}`).toContain(`Unknown command: ${command}`);
      }

      const client = new Client({
        name: "agent-cli-gateway-release-test",
        version: "0.1.0"
      });
      const transport = new StdioClientTransport({
        command: join(installDir, "node_modules", ".bin", "agent-cli-gateway"),
        cwd: installDir,
        env: {
            ...environment.env,
          AGENT_CLI_GATEWAY_CONFIG: packagedConfig,
          XDG_CONFIG_HOME: join(installDir, "xdg")
        },
        stderr: "pipe"
      });

      try {
        await client.connect(transport);
        const installedPackage = JSON.parse(await readFile(
          join(installDir, "node_modules", "agent-cli-gateway", "package.json"),
          "utf8"
        )) as { version: string };
        expect(client.getServerVersion()).toEqual({
          name: "agent-cli-gateway",
          version: installedPackage.version
        });
        const listed = await client.listTools(undefined, { timeout: 30_000 });
        const toolNames = listed.tools.map(tool => tool.name).sort();
        // Slim product surface from a clean package install with missing provider binaries.
        expect(toolNames).toEqual(expect.arrayContaining([
          "agent_run", "agent_continue", "gateway_status", "job_status", "job_result", "job_cancel"
        ]));
        expect(toolNames).not.toContain("route_plan");
        expect(toolNames).not.toContain("provider_native_invoke");

        // Every dispatch names its CLI, so a prompt with no provider is a
        // schema refusal rather than an execution attempt.
        const promptOnly = await client.callTool({
          name: "agent_run",
          arguments: { prompt: "packaged prompt-only preflight", cwd: process.cwd() }
        });
        expect(promptOnly.structuredContent).toMatchObject({
          ok: false,
          code: "unsupported_field",
          artifact: null
        });
        expect(promptOnly.structuredContent).not.toMatchObject({
          code: "idempotency_conflict"
        });

        const unavailable = await client.callTool({
          name: "agent_run",
          arguments: {
            prompt: "packaged execution preflight",
            provider: "claude",
            cwd: process.cwd(),
            responseMode: "sync",
            access: "read_only"
          }
        });
        expect(unavailable.structuredContent).toMatchObject({
          ok: false,
          code: "capability_unavailable",
          artifact: null
        });
        expect(unavailable.content).toEqual([{
          type: "text",
          text: JSON.stringify(unavailable.structuredContent)
        }]);
      } finally {
        await transport.close();
      }
    } finally {
      try {
        await rm(environment.root, { recursive: true, force: true });
      } finally {
        expect(await snapshotTree(join(repoRoot, "dist"))).toEqual(activeDistBefore);
      }
    }
  }, 180000);
});
