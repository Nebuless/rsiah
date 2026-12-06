import { scanContent, type ScanFinding } from "./scanner.js";

export const MAX_STANDING_ENTRIES = 20;
export const MAX_STANDING_CHARS = 2000;

export interface StandingEntry {
  readonly line: number;
  readonly text: string;
}

export interface StandingValidationResult {
  readonly valid: boolean;
  readonly charCount: number;
  readonly entryCount: number;
  readonly entries: readonly StandingEntry[];
  readonly errors: readonly string[];
  readonly scanFindings: readonly ScanFinding[];
}

const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+(.+?)\s*$/;

/**
 * Parse bulleted or numbered standing instruction entries from `STANDING.md`.
 */
export function parseStandingEntries(markdown: string): StandingEntry[] {
  const entries: StandingEntry[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) {
      continue;
    }
    const match = LIST_ITEM_RE.exec(line);
    if (match?.[1]) {
      entries.push({
        line: i + 1,
        text: match[1].trim(),
      });
    }
  }
  return entries;
}

/**
 * Validate `guardrails/STANDING.md` limits (`<= 20` entries, `<= 2,000` chars)
 * and content safety via `scanContent()`.
 */
export function validateStandingMarkdown(
  markdown: string,
): StandingValidationResult {
  const charCount = markdown.length;
  const entries = parseStandingEntries(markdown);
  const errors: string[] = [];

  if (charCount > MAX_STANDING_CHARS) {
    errors.push(
      `STANDING.md exceeds maximum character limit (${charCount} > ${MAX_STANDING_CHARS})`,
    );
  }

  if (entries.length > MAX_STANDING_ENTRIES) {
    errors.push(
      `STANDING.md exceeds maximum entry count (${entries.length} > ${MAX_STANDING_ENTRIES})`,
    );
  }

  const scan = scanContent(markdown);
  if (!scan.clean) {
    for (const finding of scan.findings) {
      errors.push(
        `STANDING.md failed content scan (${finding.category}): ${finding.message}`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    charCount,
    entryCount: entries.length,
    entries,
    errors,
    scanFindings: scan.findings,
  };
}
