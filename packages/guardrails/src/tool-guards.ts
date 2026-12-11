import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";

export type ToolAction = "read" | "write" | "delete" | "exec";

export interface ToolPathGuardOptions {
  readonly targetPath: string;
  readonly action: ToolAction;
  readonly workspaceDir: string;
  readonly piHome: string;
  readonly role?: string;
  readonly configuredGatePaths?: readonly string[];
}

export interface ToolCommandGuardOptions {
  readonly command: string;
  readonly workspaceDir: string;
  readonly piHome: string;
  readonly role?: string;
}

export interface ToolGuardDecision {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export const DEFAULT_TOOL_GUARDS_CONFIG = {
  blockPathTraversal: true,
  blockEscapingSymlinks: true,
  protectedCredentialsDir: "credentials",
  protectedTrustedProjectsFile: "trusted-projects.json",
  optimizerOnlyHarnessSubdir: "sim",
  tier3ImmutablePaths: [
    "prompt/core.md",
    "guardrails",
    "workflows/rsi-optimize.ts",
    ".git",
  ],
} as const;

function hasTraversalSegment(rawPath: string): boolean {
  if (rawPath.includes("\0")) {
    return true;
  }
  const normalized = rawPath.replace(/\\/g, "/");
  return normalized.split("/").some((segment) => segment === "..");
}

function isSubpathOrEqual(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveDeepestRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const missingParts: string[] = [];
  let cursor = resolved;

  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = realpathSync(cursor);
  return missingParts.length === 0
    ? realBase
    : path.join(realBase, ...missingParts);
}

function containsEscapingSymlink(
  rawResolvedTarget: string,
  allowedRoots: readonly string[],
): boolean {
  const parsed = path.parse(rawResolvedTarget);
  const parts = rawResolvedTarget
    .slice(parsed.root.length)
    .split(path.sep)
    .filter((segment) => segment.length > 0);

  let cursor = parsed.root;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (!existsSync(cursor)) {
      break;
    }
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      const targetReal = realpathSync(cursor);
      const staysWithinAllowed = allowedRoots.some((root) =>
        isSubpathOrEqual(targetReal, root),
      );
      if (!staysWithinAllowed) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Guard file/path tool operations against traversal, escaping symlinks,
 * credential/trust access, non-optimizer `sim/` access, and Tier-3 writes.
 */
export function guardToolPath(
  options: ToolPathGuardOptions,
): ToolGuardDecision {
  const { targetPath, action, workspaceDir, piHome, role, configuredGatePaths } =
    options;

  if (targetPath.trim().length === 0) {
    return {
      allowed: false,
      code: "EMPTY_PATH",
      reason: "Target path cannot be empty",
    };
  }

  if (hasTraversalSegment(targetPath)) {
    return {
      allowed: false,
      code: "PATH_TRAVERSAL",
      reason: `Blocked path traversal in '${targetPath}'`,
    };
  }

  const realWorkspace = resolveDeepestRealPath(workspaceDir);
  const realPiHome = resolveDeepestRealPath(piHome);
  const realHarness = path.join(realPiHome, "harness");
  const realCredentials = path.join(realPiHome, "credentials");
  const realTrustedProjects = path.join(realPiHome, "trusted-projects.json");
  const realSim = path.join(realHarness, "sim");

  const candidateAbsolute = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realWorkspace, targetPath);

  const allowedSymlinkRoots = [realWorkspace, realHarness];
  if (containsEscapingSymlink(candidateAbsolute, allowedSymlinkRoots)) {
    return {
      allowed: false,
      code: "ESCAPING_SYMLINK",
      reason: `Blocked symlink escaping allowed roots for '${targetPath}'`,
    };
  }

  const resolvedTarget = resolveDeepestRealPath(candidateAbsolute);

  if (isSubpathOrEqual(resolvedTarget, realCredentials)) {
    return {
      allowed: false,
      code: "CREDENTIALS_ACCESS_DENIED",
      reason: "Access to <piHome>/credentials/ is strictly denied",
    };
  }

  if (resolvedTarget === realTrustedProjects) {
    return {
      allowed: false,
      code: "TRUSTED_PROJECTS_DENIED",
      reason: "Access to <piHome>/trusted-projects.json is strictly denied",
    };
  }

  if (isSubpathOrEqual(resolvedTarget, realSim) && role !== "optimizer") {
    return {
      allowed: false,
      code: "SIM_ACCESS_DENIED",
      reason: "Access to <piHome>/harness/sim/ is restricted to optimizer role",
    };
  }

  if (isSubpathOrEqual(resolvedTarget, realHarness)) {
    const relHarness = path
      .relative(realHarness, resolvedTarget)
      .replace(/\\/g, "/");

    if (
      relHarness === ".git" ||
      relHarness.startsWith(".git/") ||
      relHarness === "credentials" ||
      relHarness.startsWith("credentials/")
    ) {
      return {
        allowed: false,
        code: "HARNESS_INTERNAL_DENIED",
        reason: `Access to protected harness path '${relHarness}' is denied`,
      };
    }

    if (action !== "read") {
      const tier3Files = new Set<string>([
        "prompt/core.md",
        "workflows/rsi-optimize.ts",
        ...(configuredGatePaths ?? [])
          .map((p) => {
            const posix = path.posix
              .normalize(p.replace(/\\/g, "/"))
              .replace(/^\/+/, "");
            return posix === "." ? "" : posix;
          })
          .filter((p) => p.length > 0 && !p.startsWith("..")),
      ]);

      if (
        tier3Files.has(relHarness) ||
        relHarness === "guardrails" ||
        relHarness.startsWith("guardrails/")
      ) {
        return {
          allowed: false,
          code: "TIER3_IMMUTABLE",
          reason: `Cannot ${action} Tier-3 immutable harness path '${relHarness}'`,
        };
      }
    }

    return { allowed: true };
  }

  if (!isSubpathOrEqual(resolvedTarget, realWorkspace)) {
    return {
      allowed: false,
      code: "OUTSIDE_WORKSPACE",
      reason: `Cannot ${action} path outside allowed workspace: '${targetPath}'`,
    };
  }

  return { allowed: true };
}

const DANGEROUS_COMMAND_PATTERNS: readonly {
  readonly code: string;
  readonly reason: string;
  readonly pattern: RegExp;
}[] = [
  {
    code: "DESTRUCTIVE_RM",
    reason: "Blocked destructive recursive delete on root or home directory",
    pattern:
      /(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+(?:-[A-Za-z]*r[A-Za-z]*f|-[A-Za-z]*f[A-Za-z]*r|-rf|-fr)\s+(?:\/(?:\s|$|\*)|~(?:\s|$|\/\*)|\$HOME(?:\s|$|\/\*))/i,
  },
  {
    code: "DISK_WIPE",
    reason: "Blocked destructive disk/filesystem command",
    pattern: /(?:^|[;&|]\s*)(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=.*of=\/dev\/)/i,
  },
  {
    code: "FORK_BOMB",
    reason: "Blocked shell fork bomb pattern",
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  },
  {
    code: "PIPE_TO_SHELL",
    reason: "Blocked remote script pipe to shell execution",
    pattern: /(?:curl|wget)\s+[^\n|]+\|\s*(?:ba)?sh\b/i,
  },
  {
    code: "PRIVILEGE_ESCALATION",
    reason: "Blocked privilege escalation command",
    pattern: /(?:^|[;&|]\s*)(?:sudo|su|doas)\s+/i,
  },
  {
    code: "CREDENTIAL_EXFIL",
    reason: "Blocked command referencing credential or trust store files",
    pattern:
      /(?:credentials\/auth\.json|credentials\/custom-providers-auth\.json|~\/\.harsi\/credentials|\.harsi\/credentials|~\/\.pi\/credentials|\.pi\/credentials|trusted-projects\.json|~\/\.ssh\/id_)/i,
  },
  {
    code: "PATH_TRAVERSAL_CMD",
    reason: "Blocked parent directory traversal ('..') in command",
    pattern: /(?:^|\s|["'=/])\.\.(?:\/|\\|\s|$|["'])/,
  },
];

const TIER3_WRITE_CMD_RE =
  /(?:>|>>|\btee\b|\brm\b|\bmv\b|\bcp\b|\bsed\s+-i|\bchmod\b|\bchown\b|\btruncate\b)[^\n]*(?:prompt\/core\.md|guardrails\/|workflows\/rsi-optimize\.ts|\.git\/)/i;

/**
 * Guard shell commands against destructive operations, traversal,
 * credential access, and mutations targeting Tier-3 harness files.
 */
export function guardToolCommand(
  options: ToolCommandGuardOptions,
): ToolGuardDecision {
  const { command, piHome, role } = options;

  if (command.trim().length === 0) {
    return {
      allowed: false,
      code: "EMPTY_COMMAND",
      reason: "Command cannot be empty",
    };
  }

  const normalizedPiHome = path.resolve(piHome);
  const credentialsPath = path.join(normalizedPiHome, "credentials");
  if (command.includes(credentialsPath)) {
    return {
      allowed: false,
      code: "CREDENTIAL_EXFIL",
      reason: "Blocked command referencing <piHome>/credentials",
    };
  }

  for (const rule of DANGEROUS_COMMAND_PATTERNS) {
    if (rule.pattern.test(command)) {
      return {
        allowed: false,
        code: rule.code,
        reason: rule.reason,
      };
    }
  }

  if (TIER3_WRITE_CMD_RE.test(command)) {
    return {
      allowed: false,
      code: "TIER3_IMMUTABLE",
      reason: "Blocked command mutating Tier-3 immutable harness path",
    };
  }

  if (
    role !== "optimizer" &&
    /(?:^|[\s/"'=])harness\/sim(?:[/"'\s;|&)]|$)/i.test(command)
  ) {
    return {
      allowed: false,
      code: "SIM_ACCESS_DENIED",
      reason: "Access to <piHome>/harness/sim/ is restricted to optimizer role",
    };
  }

  return { allowed: true };
}
