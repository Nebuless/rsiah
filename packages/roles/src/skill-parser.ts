import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseMarkdownFrontmatter } from "@harsi/guardrails";
import { isSkillAllowedByRole } from "./discovery.js";
import { isProjectTrusted } from "./trust.js";
import type {
  ParsedSkillInput,
  ResolvedRoleProfile,
  ResolvedSkill,
  RoleDiagnostic,
  SkillPipelinePlan,
  SkillPipelineStage,
} from "./types.js";

export class UnauthorizedSkillError extends Error {
  readonly slug: string;
  readonly roleName: string;

  constructor(slug: string, roleName: string, message?: string) {
    super(
      message ??
        `Skill '/skill:${slug}' is not permitted for role '${roleName}'.`,
    );
    this.name = "UnauthorizedSkillError";
    this.slug = slug;
    this.roleName = roleName;
  }
}

export class SkillNotFoundError extends Error {
  readonly slug: string;

  constructor(slug: string, message?: string) {
    super(message ?? `Skill '/skill:${slug}' was not found in trusted project or global skills.`);
    this.name = "SkillNotFoundError";
    this.slug = slug;
  }
}

export interface LoadSkillOptions {
  readonly piHome: string;
  readonly repoDir?: string;
}

export interface ExpandSkillPromptOptions extends LoadSkillOptions {
  readonly role: Pick<ResolvedRoleProfile, "name" | "allowedSkills" | "deniedSkills">;
}

function isValidSkillSlug(slug: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(slug) && !slug.includes("..");
}

/**
 * Load a skill definition (`SKILL.md`) from trusted `<repo>/.pi/harness/skills/<slug>/SKILL.md`
 * or global `<piHome>/harness/skills/<slug>/SKILL.md`.
 */
export async function loadSkill(
  slug: string,
  options: LoadSkillOptions,
): Promise<{ readonly skill: ResolvedSkill; readonly warnings: readonly RoleDiagnostic[] }> {
  if (!isValidSkillSlug(slug)) {
    throw new SkillNotFoundError(slug, `Invalid skill slug '${slug}'.`);
  }

  const warnings: RoleDiagnostic[] = [];

  if (options.repoDir) {
    const projectSkillPath = path.join(
      path.resolve(options.repoDir),
      ".pi",
      "harness",
      "skills",
      slug,
      "SKILL.md",
    );
    if (existsSync(projectSkillPath)) {
      const trusted = await isProjectTrusted(options.piHome, options.repoDir);
      if (trusted) {
        const content = await readFile(projectSkillPath, "utf8");
        const parsed = parseMarkdownFrontmatter(content);
        const description =
          typeof parsed.frontmatter?.["description"] === "string"
            ? parsed.frontmatter["description"]
            : undefined;
        return {
          skill: {
            slug,
            ...(description !== undefined ? { description } : {}),
            content,
            body: parsed.body.trim(),
            source: "project",
            filePath: projectSkillPath,
          },
          warnings,
        };
      }
      warnings.push({
        code: "untrusted_project_skill",
        message: `Ignored untrusted project skill '${slug}' at '${projectSkillPath}'.`,
        filePath: projectSkillPath,
        slug,
      });
    }
  }

  const globalSkillPath = path.join(
    path.resolve(options.piHome),
    "harness",
    "skills",
    slug,
    "SKILL.md",
  );
  if (!existsSync(globalSkillPath)) {
    throw new SkillNotFoundError(slug);
  }

  const content = await readFile(globalSkillPath, "utf8");
  const parsed = parseMarkdownFrontmatter(content);
  const description =
    typeof parsed.frontmatter?.["description"] === "string"
      ? parsed.frontmatter["description"]
      : undefined;
  return {
    skill: {
      slug,
      ...(description !== undefined ? { description } : {}),
      content,
      body: parsed.body.trim(),
      source: "global",
      filePath: globalSkillPath,
    },
    warnings,
  };
}

function formatSkillRefBlock(skill: ResolvedSkill): string {
  const body = skill.body.length > 0 ? skill.body : skill.content.trim();
  return `<skill-ref slug="${skill.slug}" source="${skill.source}">\n${body}\n</skill-ref>`;
}

interface ParsedChainStage {
  readonly slug: string;
  readonly tailText: string;
}

function tryParseSkillChain(rawInput: string): {
  readonly stages: readonly ParsedChainStage[];
  readonly prefixText: string;
  readonly trailingInput: string;
} | null {
  if (!rawInput.includes("->")) {
    return null;
  }
  const parts = rawInput.split(/\s*->\s*/);
  if (parts.length < 2) {
    return null;
  }

  // Check if the first segment contains leading prose before the first /skill: token
  const firstPart = parts[0] ?? "";
  const firstTokenMatch = /(?:^|\s)(\/skill:([a-zA-Z0-9._-]+))(?:\s+([\s\S]*))?$/.exec(firstPart);
  if (!firstTokenMatch || !firstTokenMatch[2]) {
    return null;
  }
  const firstTokenIdx = firstPart.indexOf(firstTokenMatch[1] ?? "");
  const prefixText = firstTokenIdx > 0 ? firstPart.slice(0, firstTokenIdx).trim() : "";

  const stages: ParsedChainStage[] = [
    {
      slug: firstTokenMatch[2],
      tailText: (firstTokenMatch[3] ?? "").trim(),
    },
  ];

  for (let i = 1; i < parts.length; i += 1) {
    const part = (parts[i] ?? "").trim();
    const m = /^\/skill:([a-zA-Z0-9._-]+)(?:[:\s]+([\s\S]*))?$/.exec(part);
    if (!m || !m[1]) {
      return null;
    }
    stages.push({
      slug: m[1],
      tailText: (m[2] ?? "").trim(),
    });
  }

  const lastStage = stages[stages.length - 1];
  const trailingInput = lastStage ? lastStage.tailText : "";
  const allEarlierEmpty = stages.slice(0, -1).every((s) => s.tailText.length === 0);
  const normalizedStages = allEarlierEmpty
    ? stages.map((s, idx) =>
        idx === stages.length - 1 ? { slug: s.slug, tailText: "" } : s,
      )
    : stages;

  return {
    stages: normalizedStages,
    prefixText,
    trailingInput,
  };
}

/**
 * Expand inline `/skill:<slug>` tokens into ordered `<skill-ref>` blocks or compile
 * `->` skill chains into a `SkillPipelinePlan`, enforcing the active role's `allowedSkills`.
 */
export async function expandSkillPrompt(
  rawInput: string,
  options: ExpandSkillPromptOptions,
): Promise<ParsedSkillInput> {
  const warnings: RoleDiagnostic[] = [];
  const chain = tryParseSkillChain(rawInput);

  if (chain) {
    const stages: SkillPipelineStage[] = [];
    const blocks: string[] = [];

    for (let i = 0; i < chain.stages.length; i += 1) {
      const stageSpec = chain.stages[i]!;
      if (!isSkillAllowedByRole(stageSpec.slug, options.role)) {
        throw new UnauthorizedSkillError(stageSpec.slug, options.role.name);
      }
      const loaded = await loadSkill(stageSpec.slug, options);
      warnings.push(...loaded.warnings);
      const skill = loaded.skill;
      blocks.push(formatSkillRefBlock(skill));
      stages.push({
        id: `stage-${i + 1}-${skill.slug}`,
        slug: skill.slug,
        skillContent: skill.body.length > 0 ? skill.body : skill.content.trim(),
        ...(stageSpec.tailText.length > 0 ? { prompt: stageSpec.tailText } : {}),
        source: skill.source,
        filePath: skill.filePath,
      });
    }

    const initialInput =
      [chain.prefixText, chain.trailingInput].filter((s) => s.length > 0).join("\n") ||
      rawInput;
    const expandedPrompt = `${blocks.join("\n\n")}\n\n${initialInput}`.trim();

    const plan: SkillPipelinePlan = {
      kind: "pipeline",
      stages,
      initialInput,
      expandedPrompt,
      warnings,
    };
    return plan;
  }

  // Inline /skill:<slug> expansion in order of first appearance
  const tokenRegex = /(?:^|(?<=\s))\/skill:([a-zA-Z0-9._-]+)(?=$|\s|[.,;:!?])/g;
  const slugsInOrder: string[] = [];
  const seen = new Set<string>();
  for (const match of rawInput.matchAll(tokenRegex)) {
    const slug = match[1];
    if (slug && !seen.has(slug)) {
      seen.add(slug);
      slugsInOrder.push(slug);
    }
  }

  if (slugsInOrder.length === 0) {
    return {
      kind: "prompt",
      expandedPrompt: rawInput,
      skills: [],
      warnings,
    };
  }

  const skills: ResolvedSkill[] = [];
  const blocks: string[] = [];
  for (const slug of slugsInOrder) {
    if (!isSkillAllowedByRole(slug, options.role)) {
      throw new UnauthorizedSkillError(slug, options.role.name);
    }
    const loaded = await loadSkill(slug, options);
    warnings.push(...loaded.warnings);
    skills.push(loaded.skill);
    blocks.push(formatSkillRefBlock(loaded.skill));
  }

  const expandedPrompt = `${blocks.join("\n\n")}\n\n${rawInput.trim()}`;
  return {
    kind: "prompt",
    expandedPrompt,
    skills,
    warnings,
  };
}
