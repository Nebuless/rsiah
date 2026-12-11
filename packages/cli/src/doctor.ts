import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  bootstrapHarsiHome,
  HARSI_SEED_TAG,
  loadHarnessManifest,
  openNodeSqliteDatabase,
  pinTier3Digests,
  type Tier3Pin,
  verifyTier3Digests,
} from "@harsi/core";
import {
  lintRoleMarkdown,
  probeSandbox,
  validateStandingMarkdown,
} from "@harsi/guardrails";
import { EngramClient, MIN_ENGRAM_VERSION } from "@harsi/memory";
import {
  FileCredentialStore,
  getBetterCustomPaths,
  inspectBuiltinProviderCredentials,
  readCustomProvidersAuth,
  readCustomProvidersConfig,
  readCustomProviderSyncFile,
  toCustomProviderId,
} from "@harsi/providers";
import { ensureKernelVenv } from "@harsi/repl";

const execFileAsync = promisify(execFile);

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheckResult {
  readonly id:
    | "node_version"
    | "python_venv"
    | "os_sandbox"
    | "engram_fts5"
    | "credentials_split"
    | "harness_git"
    | "tier3_integrity"
    | "roles_lint"
    | "provider_auth";
  readonly title: string;
  readonly status: DoctorCheckStatus;
  readonly fixed: boolean;
  readonly message: string;
}

export interface DoctorOptions {
  readonly piHome?: string;
  readonly fix?: boolean;
  readonly noSandbox?: boolean;
  readonly nodeVersion?: string;
  readonly pythonBin?: string;
  readonly engramBin?: string;
  readonly engramUrl?: string;
  readonly engramTimeoutMs?: number;
  readonly expectedTier3Pin?: Tier3Pin;
  readonly workspaceDir?: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly piHome: string;
  readonly fixApplied: boolean;
  readonly checks: readonly DoctorCheckResult[];
}

function parseSemverTuple(raw: string): readonly [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  min: readonly [number, number, number],
): boolean {
  if (actual[0] !== min[0]) return actual[0] > min[0];
  if (actual[1] !== min[1]) return actual[1] > min[1];
  return actual[2] >= min[2];
}

async function checkNodeVersion(
  overrideVersion?: string,
): Promise<DoctorCheckResult> {
  const versionStr = overrideVersion ?? process.versions.node;
  const parsed = parseSemverTuple(versionStr);
  if (!parsed) {
    return {
      id: "node_version",
      title: "Node.js >= 22.19",
      status: "fail",
      fixed: false,
      message: `Unable to parse Node.js version '${versionStr}'`,
    };
  }
  const ok = isVersionAtLeast(parsed, [22, 19, 0]);
  return {
    id: "node_version",
    title: "Node.js >= 22.19",
    status: ok ? "pass" : "fail",
    fixed: false,
    message: ok
      ? `Node.js v${versionStr} meets >= 22.19.0`
      : `Node.js v${versionStr} is below required >= 22.19.0`,
  };
}

async function checkPythonAndVenv(
  piHome: string,
  fix: boolean,
  pythonBin: string,
): Promise<DoctorCheckResult> {
  let pyVersionStr: string;
  try {
    const { stdout, stderr } = await execFileAsync(pythonBin, ["--version"], {
      timeout: 5000,
    });
    pyVersionStr = `${stdout} ${stderr}`.trim();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      id: "python_venv",
      title: "Python >= 3.12 + venv",
      status: "fail",
      fixed: false,
      message: `Failed to execute '${pythonBin} --version': ${msg}`,
    };
  }

  const parsed = parseSemverTuple(pyVersionStr);
  if (!parsed || !isVersionAtLeast(parsed, [3, 12, 0])) {
    return {
      id: "python_venv",
      title: "Python >= 3.12 + venv",
      status: "fail",
      fixed: false,
      message: `Python '${pyVersionStr}' does not meet >= 3.12.0`,
    };
  }

  const venvDir = path.join(piHome, "venv");
  const preCheck = await ensureKernelVenv({
    piHome,
    pythonBin,
    fix: false,
  });

  let fixed = false;
  if (!preCheck.ok) {
    if (!fix) {
      return {
        id: "python_venv",
        title: "Python >= 3.12 + venv",
        status: "fail",
        fixed: false,
        message: `${pyVersionStr} detected, but ${preCheck.summary} (run with --fix)`,
      };
    }
    try {
      const installResult = await ensureKernelVenv({
        piHome,
        pythonBin,
        fix: true,
      });
      if (!installResult.ok) {
        return {
          id: "python_venv",
          title: "Python >= 3.12 + venv",
          status: "fail",
          fixed: false,
          message: installResult.summary,
        };
      }
      fixed = installResult.fixed;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        id: "python_venv",
        title: "Python >= 3.12 + venv",
        status: "fail",
        fixed: false,
        message: `Failed to set up virtualenv / harsi_kernel at ${venvDir}: ${msg}`,
      };
    }
  }

  return {
    id: "python_venv",
    title: "Python >= 3.12 + venv",
    status: "pass",
    fixed,
    message: fixed
      ? `${pyVersionStr}; installed harsi_kernel in virtualenv at ${venvDir}`
      : `${pyVersionStr}; virtualenv + harsi_kernel ready at ${venvDir}`,
  };
}

async function checkOsSandbox(
  piHome: string,
  noSandbox: boolean,
  workspaceDir?: string,
): Promise<DoctorCheckResult> {
  const result = await probeSandbox({
    piHome,
    noSandbox,
    ...(workspaceDir ? { workspaceDir } : {}),
  });

  if (result.sandboxMode === "disabled") {
    return {
      id: "os_sandbox",
      title: "OS sandbox + credential-denial self-test",
      status: "warn",
      fixed: false,
      message: result.warning ?? result.details,
    };
  }

  return {
    id: "os_sandbox",
    title: "OS sandbox + credential-denial self-test",
    status: result.ok ? "pass" : "fail",
    fixed: false,
    message: result.details,
  };
}

async function checkEngramAndFts5(
  engramBin: string,
  engramUrl?: string,
  engramTimeoutMs?: number,
): Promise<DoctorCheckResult> {
  let engramVersion: string | null = null;
  try {
    const { stdout } = await execFileAsync(engramBin, ["--version"], {
      timeout: 3000,
    });
    engramVersion = stdout.trim() || "available";
  } catch {
    engramVersion = null;
  }

  let fts5Ok = false;
  let fts5Error = "";
  try {
    const db = await openNodeSqliteDatabase(":memory:", { mode: "read-write" });
    try {
      await db.exec(
        "CREATE VIRTUAL TABLE _harsi_fts5_probe USING fts5(content); INSERT INTO _harsi_fts5_probe(content) VALUES ('hello harsi');",
      );
      const rows = await db.all<{ readonly content: string }>(
        "SELECT content FROM _harsi_fts5_probe WHERE _harsi_fts5_probe MATCH 'harsi'",
      );
      fts5Ok = rows.length === 1;
    } finally {
      await db.close();
    }
  } catch (error) {
    fts5Error = error instanceof Error ? error.message : String(error);
  }

  const trimmedUrl = engramUrl?.trim();
  if (trimmedUrl) {
    const client = new EngramClient({
      baseUrl: trimmedUrl,
      timeoutMs: engramTimeoutMs ?? 3000,
    });
    const compat = await client.checkCompatibility();
    if (compat.compatible && fts5Ok) {
      return {
        id: "engram_fts5",
        title: "Engram + SQLite FTS5 fallback",
        status: "pass",
        fixed: false,
        message: `Engram HTTP (${trimmedUrl} v${compat.version ?? MIN_ENGRAM_VERSION} >= ${MIN_ENGRAM_VERSION}) and SQLite FTS5 fallback verified`,
      };
    }
    if (!compat.compatible && fts5Ok) {
      return {
        id: "engram_fts5",
        title: "Engram + SQLite FTS5 fallback",
        status: "warn",
        fixed: false,
        message: `Engram HTTP compatibility check failed at ${trimmedUrl} (${compat.reason ?? `requires >= ${MIN_ENGRAM_VERSION}`}); SQLite FTS5 local fallback verified active`,
      };
    }
    return {
      id: "engram_fts5",
      title: "Engram + SQLite FTS5 fallback",
      status: "fail",
      fixed: false,
      message: `SQLite FTS5 probe failed (${fts5Error || "unknown"}) and Engram HTTP at ${trimmedUrl} is ${compat.compatible ? `v${compat.version}` : (compat.reason ?? "incompatible")}`,
    };
  }

  if (engramVersion && fts5Ok) {
    return {
      id: "engram_fts5",
      title: "Engram + SQLite FTS5 fallback",
      status: "pass",
      fixed: false,
      message: `Engram (${engramVersion}) and SQLite FTS5 fallback verified`,
    };
  }

  if (!engramVersion && fts5Ok) {
    return {
      id: "engram_fts5",
      title: "Engram + SQLite FTS5 fallback",
      status: "warn",
      fixed: false,
      message:
        "Engram binary not found; SQLite FTS5 local fallback verified active",
    };
  }

  return {
    id: "engram_fts5",
    title: "Engram + SQLite FTS5 fallback",
    status: "fail",
    fixed: false,
    message: `SQLite FTS5 probe failed (${fts5Error || "unknown"}) and Engram is ${engramVersion ?? "missing"}`,
  };
}

function findLeakedSecretsInObject(
  value: unknown,
  pathLabel: string,
  leaks: string[],
): void {
  if (typeof value !== "object" || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      findLeakedSecretsInObject(item, `${pathLabel}[${index}]`, leaks);
    });
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === "apikey" ||
      lowerKey === "api_key" ||
      lowerKey === "secret" ||
      lowerKey === "token" ||
      lowerKey === "accesstoken" ||
      lowerKey === "refreshtoken" ||
      lowerKey === "password" ||
      lowerKey === "authorization" ||
      lowerKey === "x-api-key"
    ) {
      leaks.push(`${pathLabel}.${key}`);
    }
    findLeakedSecretsInObject(nested, `${pathLabel}.${key}`, leaks);
  }
}

async function checkCredentialsAndSplit(
  piHome: string,
  fix: boolean,
): Promise<DoctorCheckResult> {
  const credentialsDir = path.join(piHome, "credentials");
  const authPath = path.join(credentialsDir, "auth.json");
  const { authPath: customAuthPath } = getBetterCustomPaths(piHome);

  let fixed = false;
  const issues: string[] = [];

  const credentialTargets = [
    ["auth.json", authPath],
    ["custom-providers-auth.json", customAuthPath],
  ] as const;

  if (process.platform !== "win32") {
    if (existsSync(credentialsDir)) {
      const dirStat = await stat(credentialsDir);
      const dirMode = dirStat.mode & 0o777;
      if (dirMode !== 0o700) {
        if (fix) {
          await chmod(credentialsDir, 0o700);
          fixed = true;
        } else {
          issues.push(
            `credentials/ permissions are ${dirMode.toString(8)}, expected 700`,
          );
        }
      }
    } else {
      issues.push("credentials/ directory missing");
    }

    for (const [label, targetFile] of credentialTargets) {
      if (existsSync(targetFile)) {
        const fileStat = await stat(targetFile);
        const fileMode = fileStat.mode & 0o777;
        if (fileMode !== 0o600) {
          if (fix) {
            await chmod(targetFile, 0o600);
            fixed = true;
          } else {
            issues.push(
              `${label} permissions are ${fileMode.toString(8)}, expected 600`,
            );
          }
        }
      }
    }
  }

  for (const [label, targetFile] of credentialTargets) {
    if (!existsSync(targetFile)) {
      continue;
    }
    try {
      const raw = await readFile(targetFile, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        issues.push(`${label} must contain a JSON object`);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      issues.push(`${label} contains invalid JSON: ${msg}`);
    }
  }

  const leaks: string[] = [];
  try {
    const cfg = await readCustomProvidersConfig(piHome);
    findLeakedSecretsInObject(cfg, "custom-providers.json", leaks);
    const syncCfg = await readCustomProviderSyncFile(piHome);
    findLeakedSecretsInObject(syncCfg, "custom-provider-sync.json", leaks);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    issues.push(`Failed reading better-custom config: ${msg}`);
  }

  if (leaks.length > 0) {
    issues.push(
      `Secret fields found in non-secret better-custom config: ${leaks.join(", ")}`,
    );
  }

  return {
    id: "credentials_split",
    title: "Credentials 0600 + better-custom split",
    status: issues.length === 0 ? "pass" : "fail",
    fixed,
    message:
      issues.length === 0
        ? fixed
          ? "Credential permissions repaired to 0700/0600 and better-custom secret split verified"
          : "Credential permissions (0700/0600) and better-custom secret split verified"
        : issues.join("; "),
  };
}

async function checkHarnessGitAndManifest(
  piHome: string,
  fix: boolean,
): Promise<DoctorCheckResult> {
  const harnessDir = path.join(piHome, "harness");
  const gitDir = path.join(harnessDir, ".git");
  let fixed = false;

  const checkTagAndManifest = async (): Promise<{
    readonly ok: boolean;
    readonly message: string;
  }> => {
    if (!existsSync(gitDir)) {
      return {
        ok: false,
        message: `Missing harness Git repository at ${harnessDir}`,
      };
    }
    try {
      await execFileAsync(
        "git",
        ["rev-parse", "--verify", `refs/tags/${HARSI_SEED_TAG}`],
        { cwd: harnessDir },
      );
    } catch {
      return {
        ok: false,
        message: `Missing Git seed tag '${HARSI_SEED_TAG}' in ${harnessDir}`,
      };
    }
    try {
      await loadHarnessManifest(harnessDir);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `Manifest validation failed: ${msg}`,
      };
    }
    return {
      ok: true,
      message: `Harness Git repo, '${HARSI_SEED_TAG}' tag, and manifest.json verified`,
    };
  };

  let status = await checkTagAndManifest();
  if (!status.ok && fix) {
    await bootstrapHarsiHome(piHome);
    fixed = true;
    status = await checkTagAndManifest();
  }

  return {
    id: "harness_git",
    title: "Harness Git repo + v1.0.0-seed",
    status: status.ok ? "pass" : "fail",
    fixed,
    message: fixed && status.ok ? `Repaired: ${status.message}` : status.message,
  };
}

async function checkTier3Integrity(
  piHome: string,
  expectedPin?: Tier3Pin,
): Promise<DoctorCheckResult> {
  const harnessDir = path.join(piHome, "harness");
  try {
    const manifest = await loadHarnessManifest(harnessDir);
    const gatePaths = manifest.rsiGatePaths ?? [];
    if (expectedPin) {
      await verifyTier3Digests(expectedPin, harnessDir);
    } else {
      await pinTier3Digests(harnessDir, gatePaths);
    }

    const standingPath = path.join(harnessDir, "guardrails", "STANDING.md");
    const standingContent = await readFile(standingPath, "utf8");
    const standingCheck = validateStandingMarkdown(standingContent);
    if (!standingCheck.valid) {
      return {
        id: "tier3_integrity",
        title: "Tier-3 digests + STANDING.md limits",
        status: "fail",
        fixed: false,
        message: standingCheck.errors.join("; "),
      };
    }

    return {
      id: "tier3_integrity",
      title: "Tier-3 digests + STANDING.md limits",
      status: "pass",
      fixed: false,
      message: `Tier-3 SHA-256 digests pinned and STANDING.md valid (${standingCheck.entryCount}/20 entries, ${standingCheck.charCount}/2000 chars)`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      id: "tier3_integrity",
      title: "Tier-3 digests + STANDING.md limits",
      status: "fail",
      fixed: false,
      message: msg,
    };
  }
}

async function checkRolesFrontmatter(piHome: string): Promise<DoctorCheckResult> {
  const rolesDir = path.join(piHome, "harness", "roles");
  if (!existsSync(rolesDir)) {
    return {
      id: "roles_lint",
      title: "roles/*.md YAML frontmatter lint",
      status: "fail",
      fixed: false,
      message: `Missing roles directory at ${rolesDir}`,
    };
  }

  const entries = await readdir(rolesDir, { withFileTypes: true });
  const roleFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();

  const errors: string[] = [];
  for (const fileName of roleFiles) {
    const fullPath = path.join(rolesDir, fileName);
    const content = await readFile(fullPath, "utf8");
    const lint = lintRoleMarkdown(fileName, content);
    if (!lint.valid) {
      errors.push(`${fileName}: ${lint.errors.join(", ")}`);
    }
  }

  return {
    id: "roles_lint",
    title: "roles/*.md YAML frontmatter lint",
    status: errors.length === 0 ? "pass" : "fail",
    fixed: false,
    message:
      errors.length === 0
        ? `Linted ${roleFiles.length} role file(s) with valid YAML frontmatter`
        : errors.join("; "),
  };
}


async function checkProviderReadiness(piHome: string): Promise<DoctorCheckResult> {
  const credentials = new FileCredentialStore(piHome);
  const statuses = await inspectBuiltinProviderCredentials(credentials);
  const readyLabels = statuses
    .filter((s) => s.configured)
    .map((s) => `${s.providerId} (${s.detail})`);

  try {
    const customCfg = await readCustomProvidersConfig(piHome);
    const customAuth = await readCustomProvidersAuth(piHome);
    for (const entry of customCfg.providers) {
      const pid = toCustomProviderId(entry.slug);
      const hasSecret = Boolean(customAuth[pid]?.apiKey);
      const hasEnv = Boolean(entry.envVar && process.env[entry.envVar]?.trim());
      if (entry.authMode === "none" || hasSecret || hasEnv) {
        readyLabels.push(
          `${pid} (${entry.authMode === "none" ? "keyless" : hasSecret ? "stored" : entry.envVar})`,
        );
      }
    }
  } catch {
    // Ignore malformed custom provider files here (reported by credentials_split)
  }

  if (readyLabels.length === 0) {
    return {
      id: "provider_auth",
      title: "Provider credentials readiness",
      status: "warn",
      fixed: false,
      message:
        "No LLM provider credentials detected; set SYNTHETIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, or ANTHROPIC_API_KEY",
    };
  }

  return {
    id: "provider_auth",
    title: "Provider credentials readiness",
    status: "pass",
    fixed: false,
    message: `Ready: ${readyLabels.join(", ")}`,
  };
}

/**
 * Run all 8 Harsi preflight checks against `piHome` (optionally repairing
 * missing harness/venv/permissions when `fix: true`).
 */
export async function runDoctor(
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const piHome = path.resolve(
    options.piHome ?? process.env["HARSI_HOME"] ?? path.join(os.homedir(), ".harsi"),
  );
  const fix = options.fix ?? false;
  const noSandbox = options.noSandbox ?? false;
  const pythonBin = options.pythonBin ?? "python3";
  const engramBin = options.engramBin ?? process.env["ENGRAM_BIN"] ?? "engram";
  const engramUrl = options.engramUrl ?? process.env["ENGRAM_URL"];

  const nodeCheck = await checkNodeVersion(options.nodeVersion);
  const harnessCheck = await checkHarnessGitAndManifest(piHome, fix);
  const pythonCheck = await checkPythonAndVenv(piHome, fix, pythonBin);
  const sandboxCheck = await checkOsSandbox(
    piHome,
    noSandbox,
    options.workspaceDir,
  );
  const engramCheck = await checkEngramAndFts5(
    engramBin,
    engramUrl,
    options.engramTimeoutMs,
  );
  const credsCheck = await checkCredentialsAndSplit(piHome, fix);
  const tier3Check = await checkTier3Integrity(
    piHome,
    options.expectedTier3Pin,
  );
  const rolesCheck = await checkRolesFrontmatter(piHome);
  const providerAuthCheck = await checkProviderReadiness(piHome);

  const checks: readonly DoctorCheckResult[] = [
    nodeCheck,
    pythonCheck,
    sandboxCheck,
    engramCheck,
    credsCheck,
    harnessCheck,
    tier3Check,
    rolesCheck,
    providerAuthCheck,
  ];

  const hasFailures = checks.some((check) => check.status === "fail");
  return {
    ok: !hasFailures,
    exitCode: hasFailures ? 1 : 0,
    piHome,
    fixApplied: checks.some((check) => check.fixed),
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [`Harsi Doctor (${report.piHome})`];
  for (const check of report.checks) {
    const tag =
      check.status === "pass"
        ? "PASS"
        : check.status === "warn"
          ? "WARN"
          : "FAIL";
    const fixedSuffix = check.fixed ? " [FIXED]" : "";
    lines.push(`[${tag}]${fixedSuffix} ${check.title}: ${check.message}`);
  }
  lines.push(
    report.ok
      ? "Result: OK (exit code 0)"
      : "Result: FAILED (exit code 1)",
  );
  return lines.join("\n");
}
