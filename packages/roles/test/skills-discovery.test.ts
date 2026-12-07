import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import {
  expandSkillPrompt,
  listDiscoveredSkills,
  loadSkill,
  resolveDefaultAgentsHome,
  resolveRole,
  SkillNotFoundError,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeSkillMd(
  skillsRoot: string,
  slug: string,
  opts: { readonly name?: string; readonly description?: string; readonly body: string },
): Promise<string> {
  const skillDir = path.join(skillsRoot, slug);
  await mkdir(skillDir, { recursive: true });
  const frontmatterLines = [
    "---",
    ...(opts.name ? [`name: ${opts.name}`] : []),
    ...(opts.description ? [`description: ${opts.description}`] : []),
    "---",
  ];
  const filePath = path.join(skillDir, "SKILL.md");
  await writeFile(filePath, `${frontmatterLines.join("\n")}\n${opts.body}\n`, "utf8");
  return filePath;
}

afterEach(async () => {
  delete process.env.HARSI_AGENTS_HOME;
  delete process.env.AGENTS_HOME;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("@harsi/roles: .agents/skills discovery, trust, precedence, and symlinks", () => {
  it("resolves agentsHome from explicit arg, HARSI_AGENTS_HOME, AGENTS_HOME, or ~/.agents", () => {
    assert.equal(
      resolveDefaultAgentsHome("/tmp/custom-agents"),
      path.resolve("/tmp/custom-agents"),
    );

    process.env.AGENTS_HOME = "/tmp/env-agents";
    assert.equal(resolveDefaultAgentsHome(), path.resolve("/tmp/env-agents"));

    process.env.HARSI_AGENTS_HOME = "/tmp/harsi-env-agents";
    assert.equal(resolveDefaultAgentsHome(), path.resolve("/tmp/harsi-env-agents"));

    delete process.env.HARSI_AGENTS_HOME;
    delete process.env.AGENTS_HOME;
    assert.equal(
      resolveDefaultAgentsHome(),
      path.join(os.homedir(), ".agents"),
    );
  });

  it("enforces trust for project .agents/skills and .pi/harness/skills in loadSkill and listDiscoveredSkills", async () => {
    const piHome = await makeTempDir("harsi-roles-trust-pi-");
    const repoDir = await makeTempDir("harsi-roles-trust-repo-");
    const agentsHome = await makeTempDir("harsi-roles-trust-agents-");

    const projAgentsSkillPath = await writeSkillMd(
      path.join(repoDir, ".agents", "skills"),
      "proj-only",
      {
        name: "proj-only",
        description: "Project agents skill",
        body: "Project agents instructions.",
      },
    );
    await writeSkillMd(path.join(repoDir, ".agents", "skills"), "shared-skill", {
      name: "shared-proj",
      description: "Project override",
      body: "Project shared body.",
    });
    const globalAgentsSkillPath = await writeSkillMd(
      path.join(agentsHome, "skills"),
      "shared-skill",
      {
        name: "shared-global",
        description: "Global agents fallback",
        body: "Global shared body.",
      },
    );

    // Untrusted repo: project skill is ignored with diagnostic and falls back to global
    await assert.rejects(
      () => loadSkill("proj-only", { piHome, repoDir, agentsHome }),
      SkillNotFoundError,
    );

    const fallbackLoaded = await loadSkill("shared-skill", {
      piHome,
      repoDir,
      agentsHome,
    });
    assert.equal(fallbackLoaded.skill.source, "global");
    assert.equal(fallbackLoaded.skill.filePath, globalAgentsSkillPath);
    assert.equal(fallbackLoaded.warnings.length, 1);
    assert.equal(fallbackLoaded.warnings[0]?.code, "untrusted_project_skill");
    assert.equal(fallbackLoaded.warnings[0]?.slug, "shared-skill");

    const untrustedList = await listDiscoveredSkills({
      piHome,
      repoDir,
      agentsHome,
    });
    assert.deepEqual(
      untrustedList.skills.map((s) => ({ slug: s.slug, source: s.source })),
      [{ slug: "shared-skill", source: "global" }],
    );
    assert.equal(untrustedList.diagnostics.length, 2);
    assert.ok(
      untrustedList.diagnostics.every((d) => d.code === "untrusted_project_skill"),
    );

    // Trust repo: project .agents/skills loads cleanly and overrides global
    await writeFile(
      path.join(piHome, "trusted-projects.json"),
      JSON.stringify({ trustedPaths: [repoDir] }),
      "utf8",
    );

    const trustedProjOnly = await loadSkill("proj-only", {
      piHome,
      repoDir,
      agentsHome,
    });
    assert.equal(trustedProjOnly.skill.source, "project");
    assert.equal(trustedProjOnly.skill.filePath, projAgentsSkillPath);
    assert.equal(trustedProjOnly.warnings.length, 0);

    const trustedShared = await loadSkill("shared-skill", {
      piHome,
      repoDir,
      agentsHome,
    });
    assert.equal(trustedShared.skill.source, "project");
    assert.equal(trustedShared.skill.body, "Project shared body.");

    const trustedList = await listDiscoveredSkills({
      piHome,
      repoDir,
      agentsHome,
    });
    assert.equal(trustedList.diagnostics.length, 0);
    assert.deepEqual(
      trustedList.skills.map((s) => ({
        slug: s.slug,
        source: s.source,
        rootKind: s.rootKind,
        trusted: s.trusted,
      })),
      [
        {
          slug: "proj-only",
          source: "project",
          rootKind: "project_agents",
          trusted: true,
        },
        {
          slug: "shared-skill",
          source: "project",
          rootKind: "project_agents",
          trusted: true,
        },
      ],
    );

    // expandSkillPrompt works with global + trusted project .agents/skills
    const { role } = await resolveRole("developer", { piHome, repoDir });
    const expanded = await expandSkillPrompt("Run /skill:proj-only now", {
      piHome,
      repoDir,
      agentsHome,
      role,
    });
    assert.equal(expanded.kind, "prompt");
    assert.ok(expanded.expandedPrompt.includes("Project agents instructions."));
  });

  it("enforces exact 4-tier precedence: project .pi > project .agents > global piHome > global agentsHome", async () => {
    const piHome = await makeTempDir("harsi-roles-prec-pi-");
    const repoDir = await makeTempDir("harsi-roles-prec-repo-");
    const agentsHome = await makeTempDir("harsi-roles-prec-agents-");

    await writeFile(
      path.join(piHome, "trusted-projects.json"),
      JSON.stringify({ trustedPaths: [repoDir] }),
      "utf8",
    );

    const p1 = await writeSkillMd(
      path.join(repoDir, ".pi", "harness", "skills"),
      "tiered",
      { name: "tier-1", description: "Project Pi", body: "From project .pi" },
    );
    const p2 = await writeSkillMd(
      path.join(repoDir, ".agents", "skills"),
      "tiered",
      { name: "tier-2", description: "Project Agents", body: "From project .agents" },
    );
    const p3 = await writeSkillMd(
      path.join(piHome, "harness", "skills"),
      "tiered",
      { name: "tier-3", description: "Global Pi", body: "From global piHome" },
    );
    const p4 = await writeSkillMd(
      path.join(agentsHome, "skills"),
      "tiered",
      { name: "tier-4", description: "Global Agents", body: "From global agentsHome" },
    );

    // Tier 1 wins
    let loaded = await loadSkill("tiered", { piHome, repoDir, agentsHome });
    assert.equal(loaded.skill.filePath, p1);
    assert.equal(loaded.skill.source, "project");
    let listed = await listDiscoveredSkills({ piHome, repoDir, agentsHome });
    assert.equal(listed.skills[0]?.rootKind, "project_pi");

    // Remove Tier 1 -> Tier 2 wins
    await rm(path.dirname(p1), { recursive: true, force: true });
    loaded = await loadSkill("tiered", { piHome, repoDir, agentsHome });
    assert.equal(loaded.skill.filePath, p2);
    assert.equal(loaded.skill.source, "project");
    listed = await listDiscoveredSkills({ piHome, repoDir, agentsHome });
    assert.equal(listed.skills[0]?.rootKind, "project_agents");

    // Remove Tier 2 -> Tier 3 wins
    await rm(path.dirname(p2), { recursive: true, force: true });
    loaded = await loadSkill("tiered", { piHome, repoDir, agentsHome });
    assert.equal(loaded.skill.filePath, p3);
    assert.equal(loaded.skill.source, "global");
    listed = await listDiscoveredSkills({ piHome, repoDir, agentsHome });
    assert.equal(listed.skills[0]?.rootKind, "global_pi");

    // Remove Tier 3 -> Tier 4 wins
    await rm(path.dirname(p3), { recursive: true, force: true });
    loaded = await loadSkill("tiered", { piHome, repoDir, agentsHome });
    assert.equal(loaded.skill.filePath, p4);
    assert.equal(loaded.skill.source, "global");
    listed = await listDiscoveredSkills({ piHome, repoDir, agentsHome });
    assert.equal(listed.skills[0]?.rootKind, "global_agents");
  });

  it("discovers and loads symlinked skill directories and skips broken symlinks", async () => {
    const piHome = await makeTempDir("harsi-roles-sym-pi-");
    const repoDir = await makeTempDir("harsi-roles-sym-repo-");
    const agentsHome = await makeTempDir("harsi-roles-sym-agents-");
    const externalStore = await makeTempDir("harsi-roles-sym-ext-");

    await writeFile(
      path.join(piHome, "trusted-projects.json"),
      JSON.stringify({ trustedPaths: [repoDir] }),
      "utf8",
    );

    const extProjTarget = path.join(externalStore, "proj-sym-src");
    await mkdir(extProjTarget, { recursive: true });
    await writeFile(
      path.join(extProjTarget, "SKILL.md"),
      "---\nname: proj-sym\ndescription: Symlinked project skill\n---\nSymlinked project body.\n",
      "utf8",
    );

    const extGlobalTarget = path.join(externalStore, "global-sym-src");
    await mkdir(extGlobalTarget, { recursive: true });
    await writeFile(
      path.join(extGlobalTarget, "SKILL.md"),
      "---\nname: global-sym\ndescription: Symlinked global skill\n---\nSymlinked global body.\n",
      "utf8",
    );

    const projAgentsSkills = path.join(repoDir, ".agents", "skills");
    const globalAgentsSkills = path.join(agentsHome, "skills");
    await mkdir(projAgentsSkills, { recursive: true });
    await mkdir(globalAgentsSkills, { recursive: true });

    await symlink(extProjTarget, path.join(projAgentsSkills, "proj-sym"));
    await symlink(extGlobalTarget, path.join(globalAgentsSkills, "global-sym"));
    await symlink(
      path.join(externalStore, "missing-target"),
      path.join(globalAgentsSkills, "broken-sym"),
    );

    const listed = await listDiscoveredSkills({ piHome, repoDir, agentsHome });
    assert.deepEqual(
      listed.skills.map((s) => ({
        slug: s.slug,
        source: s.source,
        description: s.description,
      })),
      [
        {
          slug: "global-sym",
          source: "global",
          description: "Symlinked global skill",
        },
        {
          slug: "proj-sym",
          source: "project",
          description: "Symlinked project skill",
        },
      ],
    );

    const loadedGlobal = await loadSkill("global-sym", {
      piHome,
      repoDir,
      agentsHome,
    });
    assert.equal(loadedGlobal.skill.source, "global");
    assert.equal(loadedGlobal.skill.body, "Symlinked global body.");

    const loadedProj = await loadSkill("proj-sym", {
      piHome,
      repoDir,
      agentsHome,
    });
    assert.equal(loadedProj.skill.source, "project");
    assert.equal(loadedProj.skill.body, "Symlinked project body.");

    await assert.rejects(
      () => loadSkill("broken-sym", { piHome, repoDir, agentsHome }),
      SkillNotFoundError,
    );
  });
});
