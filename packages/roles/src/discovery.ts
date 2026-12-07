import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { lintRoleMarkdown, parseMarkdownFrontmatter } from "@harsi/guardrails";
import { BUILTIN_ROLE_DEFINITIONS, type BuiltinRoleDefinition } from "./built-in.js";
import {
  DEFAULT_PARENT_TOOL_CEILING,
  deriveReplPermissions,
  evaluateCapabilitySelectors,
} from "./selectors.js";
import { isProjectTrusted } from "./trust.js";
import type {
  ResolvedRoleProfile,
  RoleDiagnostic,
  RoleDiscoveryResult,
  RoleParentCeiling,
  RoleSource,
} from "./types.js";

export interface DiscoverRolesOptions {
  readonly piHome: string;
  readonly repoDir?: string;
  readonly parentCeiling?: RoleParentCeiling;
}

interface RawRoleSpec {
  readonly name: string;
  readonly description: string;
  readonly source: RoleSource;
  readonly filePath?: string;
  readonly model?: string;
  readonly readOnly?: boolean;
  readonly tools?: readonly string[];
  readonly skills?: readonly string[];
  readonly extensions?: readonly string[];
  readonly namespaces?: readonly string[];
  readonly body: string;
}

function toStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === "string");
}

function evaluateOpenOrBoundedSelectors(
  selectors: readonly string[] | undefined,
  explicitCeiling: readonly string[] | undefined,
): { readonly allowed: string[]; readonly denied: string[] } {
  if (explicitCeiling !== undefined) {
    return {
      allowed: evaluateCapabilitySelectors(selectors, explicitCeiling),
      denied: [],
    };
  }
  const effective = selectors === undefined ? ["*"] : selectors;
  let mode: "wildcard" | "explicit" = "explicit";
  const explicitSet = new Set<string>();
  const deniedSet = new Set<string>();

  for (const raw of effective) {
    const token = raw.trim();
    if (!token) {
      continue;
    }
    if (token === "!*") {
      mode = "explicit";
      explicitSet.clear();
      deniedSet.clear();
      continue;
    }
    if (token === "*") {
      mode = "wildcard";
      explicitSet.clear();
      deniedSet.clear();
      continue;
    }
    if (token.startsWith("!")) {
      const name = token.slice(1);
      if (mode === "wildcard") {
        deniedSet.add(name);
      } else {
        explicitSet.delete(name);
      }
      continue;
    }
    if (mode === "wildcard") {
      deniedSet.delete(token);
    } else {
      explicitSet.add(token);
    }
  }

  if (mode === "wildcard") {
    return { allowed: ["*"], denied: [...deniedSet] };
  }
  return { allowed: [...explicitSet], denied: [] };
}

function resolveRawRole(
  raw: RawRoleSpec,
  parentCeiling?: RoleParentCeiling,
): ResolvedRoleProfile {
  const toolCeiling = parentCeiling?.tools ?? DEFAULT_PARENT_TOOL_CEILING;
  let allowedTools = evaluateCapabilitySelectors(raw.tools, toolCeiling);
  if (raw.readOnly === true) {
    allowedTools = allowedTools.filter((t) => t !== "write" && t !== "edit");
  }

  const skillEval = evaluateOpenOrBoundedSelectors(raw.skills, parentCeiling?.skills);
  const extEval = evaluateOpenOrBoundedSelectors(raw.extensions, parentCeiling?.extensions);
  const replPerms = deriveReplPermissions(
    allowedTools,
    raw.namespaces,
    parentCeiling?.namespaces,
  );

  const workspaceReadOnly =
    raw.readOnly === true ||
    (!allowedTools.includes("write") && !allowedTools.includes("edit"));

  return {
    name: raw.name,
    description: raw.description,
    source: raw.source,
    ...(raw.filePath !== undefined ? { filePath: raw.filePath } : {}),
    ...(raw.model !== undefined ? { model: raw.model } : {}),
    body: raw.body,
    allowedTools,
    allowedSkills: skillEval.allowed,
    allowedExtensions: extEval.allowed,
    allowedNamespaces: replPerms.allowedNamespaces,
    allowedReplTools: replPerms.allowedReplTools,
    deniedSkills: skillEval.denied,
    workspaceReadOnly,
  };
}

function builtinToRaw(def: BuiltinRoleDefinition): RawRoleSpec {
  return {
    name: def.name,
    description: def.description,
    source: "builtin",
    readOnly: def.readOnly,
    tools: def.tools,
    skills: def.skills,
    extensions: def.extensions,
    body: def.body,
  };
}

async function readRolesFromDirectory(
  rolesDir: string,
  source: "project" | "global",
  diagnostics: RoleDiagnostic[],
): Promise<RawRoleSpec[]> {
  if (!existsSync(rolesDir)) {
    return [];
  }
  const entries = await readdir(rolesDir, { withFileTypes: true });
  const results: RawRoleSpec[] = [];

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      continue;
    }
    const filePath = path.join(rolesDir, entry.name);
    const markdown = await readFile(filePath, "utf8");
    const lint = lintRoleMarkdown(filePath, markdown);
    if (!lint.valid || !lint.frontmatter) {
      diagnostics.push({
        code: "invalid_role_frontmatter",
        message: `Invalid role markdown '${filePath}': ${lint.errors.join("; ")}`,
        filePath,
        roleName: path.basename(entry.name, ".md"),
      });
      continue;
    }
    const parsed = parseMarkdownFrontmatter(markdown);
    const fm = lint.frontmatter;
    const roleName = String(fm["name"]).trim();
    const tools = toStringArray(fm["tools"]);
    const skills = toStringArray(fm["skills"]);
    const extensions = toStringArray(fm["extensions"]);
    const namespaces = toStringArray(fm["namespaces"]);

    results.push({
      name: roleName,
      description:
        typeof fm["description"] === "string"
          ? fm["description"]
          : `${roleName} (${source})`,
      source,
      filePath,
      ...(typeof fm["model"] === "string" ? { model: fm["model"] } : {}),
      ...(typeof fm["readOnly"] === "boolean" ? { readOnly: fm["readOnly"] } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(extensions !== undefined ? { extensions } : {}),
      ...(namespaces !== undefined ? { namespaces } : {}),
      body: parsed.body.trim(),
    });
  }

  return results;
}

/**
 * Check whether a skill slug is allowed by a resolved role profile.
 */
export function isSkillAllowedByRole(
  slug: string,
  role: Pick<ResolvedRoleProfile, "allowedSkills" | "deniedSkills">,
): boolean {
  if (role.deniedSkills.includes(slug)) {
    return false;
  }
  if (role.allowedSkills.includes("*")) {
    return true;
  }
  return role.allowedSkills.includes(slug);
}

/**
 * Discover roles in precedence order:
 * 1. Trusted project-local `<repo>/.pi/harness/roles/<role>.md`
 * 2. Global `<piHome>/harness/roles/<role>.md`
 * 3. Five built-in model-free fallback roles (`scout`, `researcher`, `oracle`, `developer`, `reviewer`)
 */
export async function discoverRoles(
  options: DiscoverRolesOptions,
): Promise<RoleDiscoveryResult> {
  const diagnostics: RoleDiagnostic[] = [];
  const rawByName = new Map<string, RawRoleSpec>();

  // 3. Built-in fallbacks (lowest precedence)
  for (const def of BUILTIN_ROLE_DEFINITIONS) {
    rawByName.set(def.name, builtinToRaw(def));
  }

  // 2. Global <piHome>/harness/roles/*.md
  const globalRolesDir = path.join(path.resolve(options.piHome), "harness", "roles");
  const globalRoles = await readRolesFromDirectory(globalRolesDir, "global", diagnostics);
  for (const role of globalRoles) {
    rawByName.set(role.name, role);
  }

  // 1. Project-local <repo>/.pi/harness/roles/*.md (only when repo is trusted)
  if (options.repoDir) {
    const projectRolesDir = path.join(
      path.resolve(options.repoDir),
      ".pi",
      "harness",
      "roles",
    );
    if (existsSync(projectRolesDir)) {
      const trusted = await isProjectTrusted(options.piHome, options.repoDir);
      if (!trusted) {
        const entries = await readdir(projectRolesDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && entry.name.endsWith(".md")) {
            const filePath = path.join(projectRolesDir, entry.name);
            diagnostics.push({
              code: "untrusted_project_override",
              message: `Ignored untrusted project role override at '${filePath}'. Add repo to trusted-projects.json to enable.`,
              filePath,
              roleName: path.basename(entry.name, ".md"),
            });
          }
        }
      } else {
        const projectRoles = await readRolesFromDirectory(
          projectRolesDir,
          "project",
          diagnostics,
        );
        for (const role of projectRoles) {
          rawByName.set(role.name, role);
        }
      }
    }
  }

  const resolved = new Map<string, ResolvedRoleProfile>();
  for (const [name, raw] of rawByName) {
    resolved.set(name, resolveRawRole(raw, options.parentCeiling));
  }

  return {
    roles: resolved,
    diagnostics,
  };
}

/**
 * Resolve a single role by name, applying `parentCeiling` monotonically.
 */
export async function resolveRole(
  name: string,
  options: DiscoverRolesOptions,
): Promise<{ readonly role: ResolvedRoleProfile; readonly diagnostics: readonly RoleDiagnostic[] }> {
  const discovery = await discoverRoles(options);
  const found = discovery.roles.get(name);
  if (!found) {
    throw new Error(`Unknown role '${name}'. Available roles: ${[...discovery.roles.keys()].join(", ")}`);
  }
  return { role: found, diagnostics: discovery.diagnostics };
}
