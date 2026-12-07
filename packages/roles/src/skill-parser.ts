import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseMarkdownFrontmatter } from "@harsi/guardrails";
import { isSkillAllowedByRole } from "./discovery.js";
import { isProjectTrusted } from "./trust.js";
import type {
  DiscoveredSkillSummary,
  ParsedSkillInput,
  ResolvedRoleProfile,
  ResolvedSkill,
  RoleDiagnostic,
  SkillDiscoveryResult,
  SkillPipelinePlan,
  SkillPipelineStage,
  SkillRootKind,
  SkillSource,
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
  readonly agentsHome?: string;
}

export interface ListDiscoveredSkillsOptions extends LoadSkillOptions {
  readonly includeUntrustedProjectSkills?: boolean;
}

export interface ExpandSkillPromptOptions extends LoadSkillOptions {
  readonly role: Pick<ResolvedRoleProfile, "name" | "allowedSkills" | "deniedSkills">;
}

interface SkillSearchRoot {
  readonly dir: string;
  readonly source: SkillSource;
  readonly rootKind: SkillRootKind;
}

/**
 * Resolve the global `.agents` home directory (`agentsHome`, `HARSI_AGENTS_HOME`, `AGENTS_HOME`, or `~/.agents`).
 */
export function resolveDefaultAgentsHome(explicitAgentsHome?: string): string {
  if (explicitAgentsHome && explicitAgentsHome.trim().length > 0) {
    return path.resolve(explicitAgentsHome.trim());
  }
  const fromEnv = process.env.HARSI_AGENTS_HOME ?? process.env.AGENTS_HOME;
  if (fromEnv && fromEnv.trim().length > 0) {
    return path.resolve(fromEnv.trim());
  }
  return path.join(os.homedir(), ".agents");
}

function getSkillSearchRoots(options: LoadSkillOptions): readonly SkillSearchRoot[] {
  const roots: SkillSearchRoot[] = [];
  if (options.repoDir) {
    const resolvedRepo = path.resolve(options.repoDir);
    roots.push(
      {
        dir: path.join(resolvedRepo, ".pi", "harness", "skills"),
        source: "project",
        rootKind: "project_pi",
      },
      {
        dir: path.join(resolvedRepo, ".agents", "skills"),
        source: "project",
        rootKind: "project_agents",
      },
    );
  }
  roots.push(
    {
      dir: path.join(path.resolve(options.piHome), "harness", "skills"),
      source: "global",
      rootKind: "global_pi",
    },
    {
      dir: path.join(resolveDefaultAgentsHome(options.agentsHome), "skills"),
      source: "global",
      rootKind: "global_agents",
    },
  );
  return roots;
}

function isValidSkillSlug(slug: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(slug) && !slug.includes("..");
}

async function readSkillFile(
  slug: string,
  filePath: string,
  source: SkillSource,
): Promise<ResolvedSkill | undefined> {
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) {
      return undefined;
    }
    const content = await readFile(filePath, "utf8");
    const parsed = parseMarkdownFrontmatter(content);
    const name =
      typeof parsed.frontmatter?.["name"] === "string" &&
      parsed.frontmatter["name"].trim().length > 0
        ? parsed.frontmatter["name"].trim()
        : undefined;
    const description =
      typeof parsed.frontmatter?.["description"] === "string"
        ? parsed.frontmatter["description"]
        : undefined;
    return {
      slug,
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      content,
      body: parsed.body.trim(),
      source,
      filePath,
    };
  } catch {
    return undefined;
  }
}

async function readSkillsFromDirectory(
  root: SkillSearchRoot,
  trusted: boolean,
): Promise<DiscoveredSkillSummary[]> {
  let entries;
  try {
    entries = await readdir(root.dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: DiscoveredSkillSummary[] = [];
  for (const entry of entries) {
    if (!isValidSkillSlug(entry.name)) {
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const entryDir = path.join(root.dir, entry.name);
    try {
      const dirStat = await stat(entryDir);
      if (!dirStat.isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }

    const skillPath = path.join(entryDir, "SKILL.md");
    const resolved = await readSkillFile(entry.name, skillPath, root.source);
    if (!resolved) {
      continue;
    }
    out.push({
      slug: entry.name,
      name: resolved.name ?? entry.name,
      description: resolved.description ?? "",
      filePath: skillPath,
      source: root.source,
      rootKind: root.rootKind,
      trusted,
    });
  }
  return out;
}

/**
 * Discover skills across all roots in precedence order:
 * 1. `<repo>/.pi/harness/skills/<slug>/SKILL.md` (`source: "project"`)
 * 2. `<repo>/.agents/skills/<slug>/SKILL.md` (`source: "project"`)
 * 3. `<piHome>/harness/skills/<slug>/SKILL.md` (`source: "global"`)
 * 4. `<agentsHome>/skills/<slug>/SKILL.md` (`source: "global"`)
 */
export async function listDiscoveredSkills(
  options: ListDiscoveredSkillsOptions,
): Promise<SkillDiscoveryResult> {
  const roots = getSkillSearchRoots(options);
  const bySlug = new Map<string, DiscoveredSkillSummary>();
  const diagnostics: RoleDiagnostic[] = [];

  let cachedTrusted: boolean | undefined;
  const checkProjectTrusted = async (): Promise<boolean> => {
    if (cachedTrusted === undefined) {
      cachedTrusted = options.repoDir
        ? await isProjectTrusted(options.piHome, options.repoDir)
        : false;
    }
    return cachedTrusted;
  };

  for (const root of roots) {
    const trusted =
      root.source === "project" ? await checkProjectTrusted() : true;
    const entries = await readSkillsFromDirectory(root, trusted);
    for (const entry of entries) {
      if (root.source === "project" && !trusted) {
        diagnostics.push({
          code: "untrusted_project_skill",
          message: `Ignored untrusted project skill '${entry.slug}' at '${entry.filePath}'.`,
          filePath: entry.filePath,
          slug: entry.slug,
        });
        if (!options.includeUntrustedProjectSkills) {
          continue;
        }
      }
      if (!bySlug.has(entry.slug)) {
        bySlug.set(entry.slug, entry);
      }
    }
  }

  const skills = [...bySlug.values()].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  );
  return { skills, diagnostics };
}

/**
 * Load a skill definition (`SKILL.md`) across project and global skill roots in precedence order:
 * 1. `<repo>/.pi/harness/skills/<slug>/SKILL.md` (trusted projects only)
 * 2. `<repo>/.agents/skills/<slug>/SKILL.md` (trusted projects only)
 * 3. `<piHome>/harness/skills/<slug>/SKILL.md`
 * 4. `<agentsHome>/skills/<slug>/SKILL.md`
 */
export async function loadSkill(
  slug: string,
  options: LoadSkillOptions,
): Promise<{ readonly skill: ResolvedSkill; readonly warnings: readonly RoleDiagnostic[] }> {
  if (!isValidSkillSlug(slug)) {
    throw new SkillNotFoundError(slug, `Invalid skill slug '${slug}'.`);
  }

  const warnings: RoleDiagnostic[] = [];
  const roots = getSkillSearchRoots(options);
  let cachedTrusted: boolean | undefined;
  const checkProjectTrusted = async (): Promise<boolean> => {
    if (cachedTrusted === undefined) {
      cachedTrusted = options.repoDir
        ? await isProjectTrusted(options.piHome, options.repoDir)
        : false;
    }
    return cachedTrusted;
  };

  for (const root of roots) {
    const skillPath = path.join(root.dir, slug, "SKILL.md");
    const skill = await readSkillFile(slug, skillPath, root.source);
    if (!skill) {
      continue;
    }
    if (root.source === "project") {
      const trusted = await checkProjectTrusted();
      if (!trusted) {
        warnings.push({
          code: "untrusted_project_skill",
          message: `Ignored untrusted project skill '${slug}' at '${skillPath}'.`,
          filePath: skillPath,
          slug,
        });
        continue;
      }
    }
    return { skill, warnings };
  }

  throw new SkillNotFoundError(slug);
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
