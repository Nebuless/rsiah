import { parseMarkdownFrontmatter } from "./frontmatter.js";

export type HarnessTier = 1 | 2 | 3;

export interface HarnessDiffEntry {
  readonly path: string;
  readonly changeType?: "add" | "modify" | "delete" | "rename";
  readonly previousContent?: string;
  readonly nextContent?: string;
  readonly patch?: string;
  readonly frontmatterChanged?: boolean;
  readonly isSymlink?: boolean;
}

export interface HarnessDiffInput {
  readonly entries: readonly HarnessDiffEntry[];
  readonly configuredGatePaths?: readonly string[];
}

export interface FileTierClassification {
  readonly path: string;
  readonly tier: HarnessTier;
  readonly allowed: boolean;
  readonly reason: string;
}

export interface HarnessDiffClassification {
  readonly tier: HarnessTier;
  readonly allowed: boolean;
  readonly reasons: readonly string[];
  readonly fileTiers: readonly FileTierClassification[];
}

function normalizeRelPath(rawPath: string): {
  readonly valid: boolean;
  readonly normalized: string;
  readonly reason?: string;
} {
  if (rawPath.includes("\0")) {
    return { valid: false, normalized: rawPath, reason: "Null byte in path" };
  }
  const unix = rawPath.replace(/\\/g, "/");
  if (unix.startsWith("/") || /^[A-Za-z]:/.test(unix)) {
    return {
      valid: false,
      normalized: unix,
      reason: `Absolute path is forbidden in harness diff: '${rawPath}'`,
    };
  }
  const segments: string[] = [];
  for (const seg of unix.split("/")) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      return {
        valid: false,
        normalized: unix,
        reason: `Path traversal ('..') is forbidden in harness diff: '${rawPath}'`,
      };
    }
    segments.push(seg);
  }
  if (segments.length === 0) {
    return {
      valid: false,
      normalized: rawPath,
      reason: `Empty or root-relative path is forbidden in harness diff: '${rawPath}'`,
    };
  }
  return { valid: true, normalized: segments.join("/") };
}

function isHardRejectedPath(
  normalizedPath: string,
  configuredGateSet: ReadonlySet<string>,
): string | null {
  if (normalizedPath === ".git" || normalizedPath.startsWith(".git/")) {
    return "Modifying .git/ metadata is forbidden (Tier 3)";
  }
  if (
    normalizedPath === "credentials" ||
    normalizedPath.startsWith("credentials/") ||
    normalizedPath.includes("/credentials/") ||
    normalizedPath === "trusted-projects.json"
  ) {
    return "Touching credentials or trusted-projects.json is forbidden (Tier 3)";
  }
  if (normalizedPath === "prompt/core.md") {
    return "Modifying prompt/core.md is forbidden (Tier 3)";
  }
  if (
    normalizedPath === "guardrails" ||
    normalizedPath.startsWith("guardrails/")
  ) {
    return "Modifying guardrails/** is forbidden (Tier 3)";
  }
  if (normalizedPath === "sim" || normalizedPath.startsWith("sim/")) {
    return "Modifying sim/** is forbidden (Tier 3)";
  }
  if (normalizedPath === "workflows/rsi-optimize.ts") {
    return "Modifying workflows/rsi-optimize.ts is forbidden (Tier 3)";
  }
  if (configuredGateSet.has(normalizedPath)) {
    return `Modifying configured RSI gate evaluator '${normalizedPath}' is forbidden (Tier 3)`;
  }
  return null;
}

function didPatchTouchFrontmatter(
  patch: string,
  frontmatterEndLine: number,
): boolean {
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let sawHunk = false;
  for (const match of patch.matchAll(hunkRe)) {
    sawHunk = true;
    const oldStart = Number(match[1]);
    const newStart = Number(match[3]);
    if (
      oldStart <= frontmatterEndLine ||
      newStart <= frontmatterEndLine
    ) {
      return true;
    }
  }
  return !sawHunk;
}

function classifyRoleMarkdownEntry(
  entry: HarnessDiffEntry,
  normalizedPath: string,
): FileTierClassification {
  if (entry.frontmatterChanged === true) {
    return {
      path: normalizedPath,
      tier: 2,
      allowed: true,
      reason: "Role YAML frontmatter modified (Tier 2)",
    };
  }

  if (entry.changeType === "add" || entry.changeType === "delete") {
    return {
      path: normalizedPath,
      tier: 2,
      allowed: true,
      reason: `Role file ${entry.changeType} alters role frontmatter/registry (Tier 2)`,
    };
  }

  if (
    entry.previousContent !== undefined &&
    entry.nextContent !== undefined
  ) {
    const prevParsed = parseMarkdownFrontmatter(entry.previousContent);
    const nextParsed = parseMarkdownFrontmatter(entry.nextContent);

    if (
      prevParsed.errors.length > 0 ||
      nextParsed.errors.length > 0 ||
      prevParsed.hasFrontmatter !== nextParsed.hasFrontmatter
    ) {
      return {
        path: normalizedPath,
        tier: 2,
        allowed: true,
        reason: "Role YAML frontmatter structure changed or invalid (Tier 2)",
      };
    }

    if (prevParsed.frontmatterRaw !== nextParsed.frontmatterRaw) {
      return {
        path: normalizedPath,
        tier: 2,
        allowed: true,
        reason: "Role YAML frontmatter modified (Tier 2)",
      };
    }

    return {
      path: normalizedPath,
      tier: 1,
      allowed: true,
      reason: "Role Markdown body only modified (Tier 1)",
    };
  }

  if (entry.patch !== undefined) {
    const contentForLineCount = entry.nextContent ?? entry.previousContent;
    if (contentForLineCount !== undefined) {
      const parsed = parseMarkdownFrontmatter(contentForLineCount);
      if (!didPatchTouchFrontmatter(entry.patch, parsed.frontmatterEndLine)) {
        return {
          path: normalizedPath,
          tier: 1,
          allowed: true,
          reason: "Role Markdown body hunk only (Tier 1)",
        };
      }
    }
    return {
      path: normalizedPath,
      tier: 2,
      allowed: true,
      reason: "Role YAML frontmatter touched in patch (Tier 2)",
    };
  }

  if (entry.frontmatterChanged === false) {
    return {
      path: normalizedPath,
      tier: 1,
      allowed: true,
      reason: "Role Markdown body only modified (Tier 1)",
    };
  }

  return {
    path: normalizedPath,
    tier: 2,
    allowed: true,
    reason: "Role file modified without body-only proof (Tier 2)",
  };
}

function classifySingleEntry(
  entry: HarnessDiffEntry,
  configuredGateSet: ReadonlySet<string>,
): FileTierClassification {
  const pathCheck = normalizeRelPath(entry.path);
  if (!pathCheck.valid) {
    return {
      path: entry.path,
      tier: 3,
      allowed: false,
      reason: pathCheck.reason ?? "Invalid path in harness diff (Tier 3)",
    };
  }

  const normalized = pathCheck.normalized;

  if (entry.isSymlink) {
    return {
      path: normalized,
      tier: 3,
      allowed: false,
      reason: `Symlinks are forbidden in harness diff: '${normalized}' (Tier 3)`,
    };
  }

  const hardRejectReason = isHardRejectedPath(normalized, configuredGateSet);
  if (hardRejectReason !== null) {
    return {
      path: normalized,
      tier: 3,
      allowed: false,
      reason: hardRejectReason,
    };
  }

  if (/^roles\/[^/]+\.md$/.test(normalized)) {
    return classifyRoleMarkdownEntry(entry, normalized);
  }

  const skillMatch = /^skills\/([^/]+)\/(.+)$/.exec(normalized);
  if (skillMatch) {
    const skillSubpath = skillMatch[2];
    if (skillSubpath === "SKILL.md") {
      return {
        path: normalized,
        tier: 1,
        allowed: true,
        reason: "Skill documentation SKILL.md modified (Tier 1)",
      };
    }
    return {
      path: normalized,
      tier: 2,
      allowed: true,
      reason: "Skill script or code file modified (Tier 2)",
    };
  }

  if (normalized.startsWith("session-overlay/") && !/^session-overlay\/[A-Za-z0-9_-]+$/.test(normalized)) {
    return { path: normalized, tier: 3, allowed: false, reason: "Invalid session overlay key" };
  }

  if (
    /^session-overlay\/[A-Za-z0-9_-]+$/.test(normalized) ||
    normalized.startsWith("prompt/addenda/") ||
    normalized.startsWith("tools/guidance/") ||
    /^prompt\/[^/]+\.md$/.test(normalized) ||
    /^memory\/[^/]+\.md$/.test(normalized) ||
    normalized.startsWith("notes/")
  ) {
    return {
      path: normalized,
      tier: 1,
      allowed: true,
      reason: "Prompt/memory/notes Markdown edit (Tier 1)",
    };
  }

  return {
    path: normalized,
    tier: 2,
    allowed: true,
    reason: "Harness configuration, schema, workflow, or code edit (Tier 2)",
  };
}

/**
 * Classify a harness diff across Tier 1 (safe prompt/body/SKILL.md),
 * Tier 2 (frontmatter, skill code, config, workflows), and Tier 3 (hard-reject).
 * Mixed diffs resolve to `max(tiers)`.
 */
export function classifyHarnessDiff(
  diff: HarnessDiffInput,
): HarnessDiffClassification {
  const configuredGateSet = new Set<string>();
  for (const rawGatePath of diff.configuredGatePaths ?? []) {
    const gateCheck = normalizeRelPath(rawGatePath);
    if (gateCheck.valid) {
      configuredGateSet.add(gateCheck.normalized);
    }
  }

  if (diff.entries.length === 0) {
    return {
      tier: 1,
      allowed: true,
      reasons: [],
      fileTiers: [],
    };
  }

  const fileTiers: FileTierClassification[] = [];
  let maxTier: HarnessTier = 1;
  const reasons: string[] = [];

  for (const entry of diff.entries) {
    const classified = classifySingleEntry(entry, configuredGateSet);
    fileTiers.push(classified);
    if (classified.tier > maxTier) {
      maxTier = classified.tier;
    }
    reasons.push(`${classified.path}: ${classified.reason}`);
  }

  return {
    tier: maxTier,
    allowed: maxTier < 3,
    reasons,
    fileTiers,
  };
}
