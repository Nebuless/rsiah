import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const TIER3_CORE_PATHS = [
  "prompt/core.md",
  "guardrails/STANDING.md",
  "guardrails/tool-guards.ts",
] as const;

export const TIER3_OPTIONAL_PATHS = ["workflows/rsi-optimize.ts"] as const;

export interface Tier3Pin {
  readonly harnessDir: string;
  readonly digests: Readonly<Record<string, string>>;
  readonly pinnedAt: number;
}

export class Tier3IntegrityError extends Error {
  readonly violations: readonly string[];

  constructor(message: string, violations: readonly string[]) {
    super(message);
    this.name = "Tier3IntegrityError";
    this.violations = violations;
  }
}

function normalizeHarnessRelPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    normalized.length === 0 ||
    path.isAbsolute(normalized) ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    throw new Tier3IntegrityError(
      `Invalid Tier-3 path '${relPath}'`,
      [`Invalid Tier-3 path '${relPath}'`],
    );
  }
  return normalized;
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Compute and freeze SHA-256 digests for all Tier-3 immutable harness files
 * (`prompt/core.md`, `guardrails/STANDING.md`, `guardrails/tool-guards.ts`,
 * `workflows/rsi-optimize.ts` if present, plus any configured RSI gate paths).
 */
export async function pinTier3Digests(
  harnessDir: string,
  extraGatePaths: readonly string[] = [],
): Promise<Tier3Pin> {
  const resolvedHarness = path.resolve(harnessDir);
  const targets = new Set<string>(TIER3_CORE_PATHS);

  for (const optionalRel of TIER3_OPTIONAL_PATHS) {
    if (existsSync(path.join(resolvedHarness, optionalRel))) {
      targets.add(optionalRel);
    }
  }

  for (const gatePath of extraGatePaths) {
    targets.add(normalizeHarnessRelPath(gatePath));
  }

  const digests: Record<string, string> = {};
  const missing: string[] = [];

  for (const relPath of [...targets].sort()) {
    const absPath = path.join(resolvedHarness, relPath);
    if (!existsSync(absPath)) {
      missing.push(`Missing required Tier-3 file: ${relPath}`);
      continue;
    }
    digests[relPath] = await sha256File(absPath);
  }

  if (missing.length > 0) {
    throw new Tier3IntegrityError(
      `Cannot pin Tier-3 digests: ${missing.join("; ")}`,
      missing,
    );
  }

  return Object.freeze({
    harnessDir: resolvedHarness,
    digests: Object.freeze(digests),
    pinnedAt: Date.now(),
  });
}

/**
 * Verify all pinned Tier-3 SHA-256 digests against disk.
 * Throws `Tier3IntegrityError` on any missing file or digest mismatch.
 */
export async function verifyTier3Digests(
  pin: Tier3Pin,
  harnessDir: string = pin.harnessDir,
): Promise<void> {
  const resolvedHarness = path.resolve(harnessDir);
  const violations: string[] = [];

  for (const [relPath, expectedDigest] of Object.entries(pin.digests)) {
    const absPath = path.join(resolvedHarness, relPath);
    if (!existsSync(absPath)) {
      violations.push(`Missing pinned Tier-3 file: ${relPath}`);
      continue;
    }
    const actualDigest = await sha256File(absPath);
    if (actualDigest !== expectedDigest) {
      violations.push(
        `SHA-256 mismatch for Tier-3 file '${relPath}' (expected ${expectedDigest}, got ${actualDigest})`,
      );
    }
  }

  if (violations.length > 0) {
    throw new Tier3IntegrityError(
      `Tier-3 integrity check failed: ${violations.join("; ")}`,
      violations,
    );
  }
}
