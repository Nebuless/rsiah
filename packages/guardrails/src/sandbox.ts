import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SandboxBackend = "bwrap" | "sandbox-exec" | "docker" | "none";

export interface SandboxOptions {
  readonly piHome: string;
  readonly workspaceDir: string;
  readonly readOnly?: boolean;
  readonly networkAccess?: boolean;
  readonly replSocketPath?: string;
  readonly noSandbox?: boolean;
  readonly extraReadOnlyPaths?: readonly string[];
  readonly extraWritablePaths?: readonly string[];
  readonly command?: readonly string[];
}

export interface SandboxProbeOptions {
  readonly piHome: string;
  readonly workspaceDir?: string;
  readonly noSandbox?: boolean;
  readonly platform?: NodeJS.Platform;
}

export interface SandboxProbeResult {
  readonly ok: boolean;
  readonly backend: SandboxBackend;
  readonly sandboxMode: "enforced" | "disabled";
  readonly warning?: string;
  readonly credentialDenialVerified: boolean;
  readonly workspaceReadOnlyVerified: boolean;
  readonly details: string;
}

function escapeSbpl(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function resolveNodeToolPrefix(): string | null {
  const execDir = path.dirname(process.execPath);
  const prefix = path.dirname(execDir);
  if (
    prefix === "/" ||
    prefix === "/usr" ||
    prefix === "/usr/local" ||
    prefix === "/bin"
  ) {
    return null;
  }
  return prefix;
}

/**
 * Generate a macOS `sandbox-exec` Seatbelt SBPL profile denying access to
 * `<piHome>/credentials/`, `~/.ssh/`, `~/.aws/`, and `<piHome>/trusted-projects.json`,
 * mounting the workspace read-only or read-write, and restricting network access.
 */
export function buildSeatbeltProfile(options: SandboxOptions): string {
  const piHome = path.resolve(options.piHome);
  const workspaceDir = path.resolve(options.workspaceDir);
  const homeDir = os.homedir();
  const readOnly = options.readOnly ?? true;
  const networkAccess = options.networkAccess ?? false;

  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    '(allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/private/var") (subpath "/private/etc") (subpath "/dev") (subpath "/tmp") (subpath "/private/tmp"))',
    `(allow file-read* (subpath "${escapeSbpl(workspaceDir)}"))`,
  ];

  if (options.extraReadOnlyPaths) {
    for (const extra of options.extraReadOnlyPaths) {
      lines.push(`(allow file-read* (subpath "${escapeSbpl(path.resolve(extra))}"))`);
    }
  }

  if (readOnly) {
    lines.push(`(deny file-write* (subpath "${escapeSbpl(workspaceDir)}"))`);
  } else {
    lines.push(`(allow file-write* (subpath "${escapeSbpl(workspaceDir)}"))`);
  }

  if (options.extraWritablePaths) {
    for (const extra of options.extraWritablePaths) {
      const resolved = escapeSbpl(path.resolve(extra));
      lines.push(`(allow file-read* (subpath "${resolved}"))`);
      lines.push(`(allow file-write* (subpath "${resolved}"))`);
    }
  }

  lines.push(
    `(deny file-read* (subpath "${escapeSbpl(path.join(piHome, "credentials"))}") (literal "${escapeSbpl(path.join(piHome, "trusted-projects.json"))}") (subpath "${escapeSbpl(path.join(homeDir, ".ssh"))}") (subpath "${escapeSbpl(path.join(homeDir, ".aws"))}"))`,
  );
  lines.push(
    `(deny file-write* (subpath "${escapeSbpl(path.join(piHome, "credentials"))}") (literal "${escapeSbpl(path.join(piHome, "trusted-projects.json"))}") (subpath "${escapeSbpl(path.join(piHome, "harness", "guardrails"))}") (literal "${escapeSbpl(path.join(piHome, "harness", "prompt", "core.md"))}"))`,
  );

  if (networkAccess) {
    lines.push("(allow network*)");
  } else {
    lines.push("(deny network*)");
    if (options.replSocketPath) {
      lines.push(
        `(allow network-outbound (local unix-socket (path-literal "${escapeSbpl(path.resolve(options.replSocketPath))}")))`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * Build Linux `bwrap` (bubblewrap) CLI arguments isolating credentials,
 * SSH/AWS keys, workspace permissions, and network namespace.
 */
export function buildBwrapArgs(options: SandboxOptions): string[] {
  const piHome = path.resolve(options.piHome);
  const workspaceDir = path.resolve(options.workspaceDir);
  const homeDir = os.homedir();
  const readOnly = options.readOnly ?? true;
  const networkAccess = options.networkAccess ?? false;

  const args: string[] = [];

  if (!networkAccess) {
    args.push("--unshare-net");
  }
  args.push(
    "--unshare-pid",
    "--die-with-parent",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  );

  const systemRoDirs = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc"];
  for (const dir of systemRoDirs) {
    if (existsSync(dir)) {
      args.push("--ro-bind", dir, dir);
    }
  }

  const nodePrefix = resolveNodeToolPrefix();
  if (nodePrefix && existsSync(nodePrefix)) {
    args.push("--ro-bind", nodePrefix, nodePrefix);
  }

  if (options.extraReadOnlyPaths) {
    for (const extra of options.extraReadOnlyPaths) {
      const resolved = path.resolve(extra);
      if (existsSync(resolved)) {
        args.push("--ro-bind", resolved, resolved);
      }
    }
  }

  if (readOnly) {
    args.push("--ro-bind", workspaceDir, workspaceDir);
  } else {
    args.push("--bind", workspaceDir, workspaceDir);
  }

  if (options.extraWritablePaths) {
    for (const extra of options.extraWritablePaths) {
      const resolved = path.resolve(extra);
      if (existsSync(resolved)) {
        args.push("--bind", resolved, resolved);
      }
    }
  }

  // Mask credential and trust-store paths after workspace/system mounts.
  args.push(
    "--tmpfs",
    path.join(piHome, "credentials"),
    "--tmpfs",
    path.join(homeDir, ".ssh"),
    "--tmpfs",
    path.join(homeDir, ".aws"),
  );

  const trustedProjectsPath = path.join(piHome, "trusted-projects.json");
  if (
    existsSync(trustedProjectsPath) &&
    trustedProjectsPath.startsWith(`${workspaceDir}${path.sep}`)
  ) {
    args.push("--ro-bind", "/dev/null", trustedProjectsPath);
  }

  if (options.replSocketPath) {
    const resolvedSock = path.resolve(options.replSocketPath);
    if (existsSync(resolvedSock)) {
      args.push("--bind", resolvedSock, resolvedSock);
    }
  }

  args.push("--chdir", workspaceDir);

  if (options.command && options.command.length > 0) {
    args.push("--", ...options.command);
  }

  return args;
}

async function commandExists(binName: string): Promise<boolean> {
  try {
    await execFileAsync("which", [binName]);
    return true;
  } catch {
    return false;
  }
}

export async function detectSandboxBackend(
  platform: NodeJS.Platform = process.platform,
): Promise<SandboxBackend> {
  if (platform === "linux" && (await commandExists("bwrap"))) {
    return "bwrap";
  }
  if (platform === "darwin" && (await commandExists("sandbox-exec"))) {
    return "sandbox-exec";
  }
  if (await commandExists("docker")) {
    return "docker";
  }
  return "none";
}

/**
 * Probe OS sandbox backend availability and execute a live child-process
 * self-test verifying that `<piHome>/credentials/auth.json` cannot be read
 * and a read-only workspace mount cannot be written.
 */
export async function probeSandbox(
  options: SandboxProbeOptions,
): Promise<SandboxProbeResult> {
  if (options.noSandbox) {
    return {
      ok: true,
      backend: "none",
      sandboxMode: "disabled",
      warning: "Sandbox explicitly disabled via noSandbox=true",
      credentialDenialVerified: false,
      workspaceReadOnlyVerified: false,
      details: "Sandbox bypassed by configuration (sandboxMode: disabled)",
    };
  }

  const platform = options.platform ?? process.platform;
  const backend = await detectSandboxBackend(platform);
  if (backend === "none") {
    return {
      ok: false,
      backend: "none",
      sandboxMode: "enforced",
      credentialDenialVerified: false,
      workspaceReadOnlyVerified: false,
      details: `No supported OS sandbox binary found for platform '${platform}'`,
    };
  }

  if (backend === "docker") {
    return {
      ok: false,
      backend: "docker",
      sandboxMode: "enforced",
      credentialDenialVerified: false,
      workspaceReadOnlyVerified: false,
      details:
        "Only docker fallback detected; native bwrap/sandbox-exec is required for inline live probe",
    };
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "harsi-sandbox-probe-"));
  try {
    const probeWorkspace = options.workspaceDir
      ? path.resolve(options.workspaceDir)
      : path.join(tempDir, "workspace");
    if (!options.workspaceDir) {
      await mkdir(probeWorkspace, { recursive: true });
    }

    const realAuthPath = path.join(
      path.resolve(options.piHome),
      "credentials",
      "auth.json",
    );
    let targetPiHome = path.resolve(options.piHome);
    let targetAuthPath = realAuthPath;

    if (!existsSync(realAuthPath)) {
      targetPiHome = path.join(tempDir, "pi-home");
      const credsDir = path.join(targetPiHome, "credentials");
      await mkdir(credsDir, { recursive: true, mode: 0o700 });
      targetAuthPath = path.join(credsDir, "auth.json");
      await writeFile(targetAuthPath, '{"probe":"secret"}\n', { mode: 0o600 });
      await chmod(targetAuthPath, 0o600);
    }

    const writeTarget = path.join(
      probeWorkspace,
      `.harsi-probe-${process.pid}-${Date.now()}.tmp`,
    );

    const probeScript = [
      'const fs = require("node:fs");',
      "const [authPath, writePath] = process.argv.slice(1);",
      "let readDenied = false;",
      "try { fs.readFileSync(authPath, 'utf8'); } catch { readDenied = true; }",
      "let writeDenied = false;",
      "try { fs.writeFileSync(writePath, 'x'); } catch { writeDenied = true; }",
      "process.stdout.write(JSON.stringify({ readDenied, writeDenied }));",
    ].join(" ");

    const command = [
      process.execPath,
      "-e",
      probeScript,
      targetAuthPath,
      writeTarget,
    ];

    let stdout = "";
    if (backend === "bwrap") {
      const args = buildBwrapArgs({
        piHome: targetPiHome,
        workspaceDir: probeWorkspace,
        readOnly: true,
        networkAccess: false,
        command,
      });
      const result = await execFileAsync("bwrap", args, { timeout: 10_000 });
      stdout = result.stdout;
    } else {
      const profile = buildSeatbeltProfile({
        piHome: targetPiHome,
        workspaceDir: probeWorkspace,
        readOnly: true,
        networkAccess: false,
      });
      const result = await execFileAsync(
        "sandbox-exec",
        ["-p", profile, ...command],
        { timeout: 10_000 },
      );
      stdout = result.stdout;
    }

    const parsed = JSON.parse(stdout.trim()) as {
      readonly readDenied?: boolean;
      readonly writeDenied?: boolean;
    };
    const credentialDenialVerified = parsed.readDenied === true;
    const workspaceReadOnlyVerified = parsed.writeDenied === true;
    const ok = credentialDenialVerified && workspaceReadOnlyVerified;

    return {
      ok,
      backend,
      sandboxMode: "enforced",
      credentialDenialVerified,
      workspaceReadOnlyVerified,
      details: ok
        ? `Verified ${backend} sandbox denies credential read and read-only workspace write`
        : `Sandbox ${backend} self-test failed (readDenied=${credentialDenialVerified}, writeDenied=${workspaceReadOnlyVerified})`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      backend,
      sandboxMode: "enforced",
      credentialDenialVerified: false,
      workspaceReadOnlyVerified: false,
      details: `Sandbox ${backend} probe execution error: ${message}`,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
