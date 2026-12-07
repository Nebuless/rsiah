import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Canonicalize a filesystem path via `realpathSync` when the target exists,
 * falling back to `path.resolve` if it does not yet exist.
 */
export function canonicalizeProjectPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  return resolved;
}

function extractTrustedPaths(rawJson: unknown): string[] {
  if (Array.isArray(rawJson)) {
    return rawJson.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  }
  if (!rawJson || typeof rawJson !== "object") {
    return [];
  }
  const obj = rawJson as Record<string, unknown>;
  if (Array.isArray(obj.trustedPaths)) {
    return obj.trustedPaths.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
  }
  if (Array.isArray(obj.projects)) {
    return obj.projects.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
  }
  const paths: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === true) {
      paths.push(key);
    } else if (
      value &&
      typeof value === "object" &&
      (value as Record<string, unknown>).trusted === true
    ) {
      paths.push(key);
    }
  }
  return paths;
}

/**
 * Determine whether `repoDir` is explicitly listed as trusted in `<piHome>/trusted-projects.json`.
 */
export async function isProjectTrusted(
  piHome: string,
  repoDir: string | undefined,
): Promise<boolean> {
  if (!repoDir) {
    return false;
  }
  const trustFile = path.join(path.resolve(piHome), "trusted-projects.json");
  if (!existsSync(trustFile)) {
    return false;
  }
  try {
    const raw = await readFile(trustFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const trusted = extractTrustedPaths(parsed).map((p) => canonicalizeProjectPath(p));
    const canonicalRepo = canonicalizeProjectPath(repoDir);
    return trusted.includes(canonicalRepo);
  } catch {
    return false;
  }
}
