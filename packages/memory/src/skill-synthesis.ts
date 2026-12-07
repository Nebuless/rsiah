import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertContentSafe } from "./safety.js";

export const DEFAULT_SKILL_DUPLICATE_THRESHOLD = 0.72 as const;

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/;

export interface SynthesizeSkillOptions {
  readonly piHome: string;
  readonly slug: string;
  readonly title: string;
  readonly content: string;
  readonly description?: string;
  readonly threshold?: number;
}

export interface SynthesizeSkillWrittenResult {
  readonly written: true;
  readonly slug: string;
  readonly path: string;
  readonly similarity: number;
}

export interface SynthesizeSkillBlockedResult {
  readonly written: false;
  readonly blockedReason: "duplicate";
  readonly matchedSlug: string;
  readonly similarity: number;
}

export type SynthesizeSkillResult =
  | SynthesizeSkillWrittenResult
  | SynthesizeSkillBlockedResult;

export function stripSkillFrontmatter(markdown: string): string {
  return markdown.replace(FRONTMATTER_RE, "").trim();
}

export function normalizeSkillText(text: string): string {
  return text
    .toLowerCase()
    .replace(/^---[\s\S]*?---/m, (block) =>
      block
        .replace(/^---$/gm, " ")
        .replace(/^(?:name|title|description):/gm, " "),
    )
    .replace(/[#*`>_~|[\](){}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeTrigrams(text: string): ReadonlySet<string> {
  const normalized = normalizeSkillText(text);
  const trigrams = new Set<string>();
  if (normalized.length === 0) {
    return trigrams;
  }
  if (normalized.length < 3) {
    trigrams.add(normalized);
    return trigrams;
  }
  for (let i = 0; i <= normalized.length - 3; i += 1) {
    trigrams.add(normalized.slice(i, i + 3));
  }
  return trigrams;
}

export function trigramJaccard(a: string, b: string): number {
  const setA = computeTrigrams(a);
  const setB = computeTrigrams(b);
  if (setA.size === 0 && setB.size === 0) {
    return 1;
  }
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const tri of setA) {
    if (setB.has(tri)) {
      intersection += 1;
    }
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function renderSkillMarkdown(options: {
  readonly slug: string;
  readonly title: string;
  readonly description?: string;
  readonly content: string;
}): string {
  const cleanTitle = options.title.trim();
  const cleanBody = options.content.trim();
  const descLine = options.description
    ? `description: ${JSON.stringify(options.description.trim())}\n`
    : "";
  const headingPrefix = cleanBody.startsWith("#") ? "" : `# ${cleanTitle}\n\n`;
  return `---\nname: ${options.slug}\ntitle: ${JSON.stringify(cleanTitle)}\n${descLine}---\n\n${headingPrefix}${cleanBody}\n`;
}

/**
 * Synthesize `<piHome>/harness/skills/<slug>/SKILL.md` with:
 * - strict slug validation (no path traversal)
 * - `scanContent()` safety gate (`MemorySafetyError`)
 * - trigram Jaccard duplicate detection against existing `SKILL.md` files
 *   (blocking whenever similarity `>= threshold`, default `0.72`)
 */
export async function synthesizeSkill(
  options: SynthesizeSkillOptions,
): Promise<SynthesizeSkillResult> {
  if (!VALID_SLUG_RE.test(options.slug)) {
    throw new Error(
      `Invalid skill slug '${options.slug}': must match ${VALID_SLUG_RE.source}`,
    );
  }
  const threshold = options.threshold ?? DEFAULT_SKILL_DUPLICATE_THRESHOLD;

  assertContentSafe(options.title, "skill title");
  if (options.description !== undefined && options.description.length > 0) {
    assertContentSafe(options.description, "skill description");
  }
  assertContentSafe(options.content, "skill content");

  const rendered = renderSkillMarkdown(options);
  assertContentSafe(rendered, "SKILL.md");

  const skillsRoot = path.join(options.piHome, "harness", "skills");
  let existingDirs: string[] = [];
  try {
    const entries = await readdir(skillsRoot, { withFileTypes: true });
    existingDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    const code =
      error instanceof Error && "code" in error
        ? (error as NodeJS.ErrnoException).code
        : undefined;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  let maxSimilarity = 0;
  let matchedSlug = "";

  for (const existingSlug of existingDirs) {
    const skillPath = path.join(skillsRoot, existingSlug, "SKILL.md");
    let existingRaw: string;
    try {
      existingRaw = await readFile(skillPath, "utf8");
    } catch {
      continue;
    }

    const fullSim = trigramJaccard(rendered, existingRaw);
    const bodySim = trigramJaccard(
      options.content,
      stripSkillFrontmatter(existingRaw),
    );
    const similarity = Math.max(fullSim, bodySim);
    if (similarity > maxSimilarity) {
      maxSimilarity = similarity;
      matchedSlug = existingSlug;
    }
  }

  if (maxSimilarity >= threshold) {
    return {
      written: false,
      blockedReason: "duplicate",
      matchedSlug,
      similarity: maxSimilarity,
    };
  }

  const targetDir = path.join(skillsRoot, options.slug);
  const targetPath = path.join(targetDir, "SKILL.md");
  await mkdir(targetDir, { recursive: true });
  await writeFile(targetPath, rendered, "utf8");

  return {
    written: true,
    slug: options.slug,
    path: targetPath,
    similarity: maxSimilarity,
  };
}
