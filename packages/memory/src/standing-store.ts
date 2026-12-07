import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  MAX_STANDING_CHARS,
  MAX_STANDING_ENTRIES,
  type StandingValidationResult,
  validateStandingMarkdown,
} from "@harsi/guardrails";

export { MAX_STANDING_CHARS, MAX_STANDING_ENTRIES };

export class StandingValidationError extends Error {
  readonly errors: readonly string[];
  readonly entryCount: number;
  readonly charCount: number;

  constructor(validation: StandingValidationResult) {
    super(
      `STANDING.md validation failed: ${validation.errors.join("; ")}`,
    );
    this.name = "StandingValidationError";
    this.errors = validation.errors;
    this.entryCount = validation.entryCount;
    this.charCount = validation.charCount;
  }
}

async function atomicWriteUtf8(
  targetPath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${randomUUID()}`,
  );
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Validate and atomically write `STANDING.md`, enforcing `<= 20` entries,
 * `<= 2,000` chars, and `scanContent()` clean. Leaves the file untouched on
 * any validation failure.
 */
export async function updateStandingDocument(
  standingPath: string,
  content: string,
): Promise<StandingValidationResult> {
  const validation = validateStandingMarkdown(content);
  if (!validation.valid) {
    throw new StandingValidationError(validation);
  }
  await atomicWriteUtf8(standingPath, content);
  return validation;
}

function normalizeStandingBullet(entryText: string): string {
  const trimmed = entryText.trim();
  if (trimmed.length === 0) {
    throw new StandingValidationError({
      valid: false,
      entryCount: 0,
      charCount: 0,
      entries: [],
      scanFindings: [],
      errors: ["Standing entry text must not be empty"],
    });
  }
  const withoutBullet = trimmed.replace(/^(?:[-*+]|\d+\.)\s+/, "").trim();
  if (withoutBullet.length === 0) {
    throw new StandingValidationError({
      valid: false,
      entryCount: 0,
      charCount: 0,
      entries: [],
      scanFindings: [],
      errors: ["Standing entry text must not be empty"],
    });
  }
  return `- ${withoutBullet}`;
}

/**
 * Append a single standing rule entry to `STANDING.md` and validate the
 * resulting document (`<= 20` entries, `<= 2,000` chars, `scanContent()` clean)
 * before writing. Leaves the existing file byte-for-byte unchanged if rejected.
 */
export async function appendStandingEntry(
  standingPath: string,
  entryText: string,
): Promise<StandingValidationResult> {
  const bullet = normalizeStandingBullet(entryText);

  let existing = "";
  try {
    existing = await readFile(standingPath, "utf8");
  } catch (error) {
    const code =
      error instanceof Error && "code" in error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code !== "ENOENT") {
      throw error;
    }
    existing = "# Standing Instructions\n";
  }

  const separator =
    existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  const nextContent = `${existing}${separator}${bullet}\n`;
  return updateStandingDocument(standingPath, nextContent);
}
