import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createModels,
  createRegistry,
  fauxProvider,
  NodeExecutionEnv,
  openSqliteHarness,
  pinTier3Digests,
} from "@harsi/core";
import { createRolesResolver } from "@harsi/roles";
import { WorkflowsEngine } from "@harsi/workflows";
import {
  CanaryMonitor,
  createHarsiHostClient,
  SimStore,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeSkill(
  rootDir: string,
  slug: string,
  meta: { readonly name: string; readonly description: string; readonly body: string },
): Promise<string> {
  const skillDir = path.join(rootDir, slug);
  await mkdir(skillDir, { recursive: true });
  const filePath = path.join(skillDir, "SKILL.md");
  await writeFile(
    filePath,
    `---\nname: ${meta.name}\ndescription: ${meta.description}\n---\n${meta.body}\n`,
    "utf8",
  );
  return filePath;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("HarsiHostClient .agents/skills discovery, precedence, autocomplete, and safe remove", () => {
  it("discovers project and global .agents/skills (including symlinks), respects 4-tier precedence, and protects external skills on remove", async () => {
    const piHome = await makeTempDir("harsi-rsi-skills-pi-");
    const workspaceDir = await makeTempDir("harsi-rsi-skills-ws-");
    const agentsHome = await makeTempDir("harsi-rsi-skills-agents-");
    const externalStore = await makeTempDir("harsi-rsi-skills-ext-");

    await bootstrapHarsiHome(piHome);
    const pin = await pinTier3Digests(path.join(piHome, "harness"));

    const projectPiSkills = path.join(workspaceDir, ".pi", "harness", "skills");
    const projectAgentsSkills = path.join(workspaceDir, ".agents", "skills");
    const globalPiSkills = path.join(piHome, "harness", "skills");
    const globalAgentsSkills = path.join(agentsHome, "skills");

    // 4-tier precedence test for slug "tiered-skill"
    const p1Path = await writeSkill(projectPiSkills, "tiered-skill", {
      name: "Tiered Project Pi",
      description: "Highest precedence project .pi skill",
      body: "# Project Pi",
    });
    const p2Path = await writeSkill(projectAgentsSkills, "tiered-skill", {
      name: "Tiered Project Agents",
      description: "Project .agents skill",
      body: "# Project Agents",
    });
    await writeSkill(globalPiSkills, "tiered-skill", {
      name: "Tiered Global Pi",
      description: "Global .pi skill",
      body: "# Global Pi",
    });
    await writeSkill(globalAgentsSkills, "tiered-skill", {
      name: "Tiered Global Agents",
      description: "Global .agents skill",
      body: "# Global Agents",
    });

    // Unique skills across roots + symlinks + broken symlink
    const projAgentsOnlyPath = await writeSkill(
      projectAgentsSkills,
      "proj-agents-only",
      {
        name: "Project Agents Only",
        description: "Discovered from <repo>/.agents/skills",
        body: "# Project Agents Only",
      },
    );
    const globalAgentsOnlyPath = await writeSkill(
      globalAgentsSkills,
      "global-agents-only",
      {
        name: "Global Agents Only",
        description: "Discovered from ~/.agents/skills",
        body: "# Global Agents Only",
      },
    );
    const removablePiSkillPath = await writeSkill(
      globalPiSkills,
      "removable-pi-skill",
      {
        name: "Removable Pi Skill",
        description: "Writable skill under piHome/harness/skills",
        body: "# Removable",
      },
    );

    const extTarget = path.join(externalStore, "symlinked-skill");
    await mkdir(extTarget, { recursive: true });
    await writeFile(
      path.join(extTarget, "SKILL.md"),
      "---\nname: Symlinked Agents Skill\ndescription: Installed via symlink\n---\n# Symlinked Skill\n",
      "utf8",
    );
    await symlink(extTarget, path.join(globalAgentsSkills, "symlinked-skill"));
    await symlink(
      path.join(externalStore, "nonexistent-target"),
      path.join(projectAgentsSkills, "broken-link"),
    );

    const faux = fauxProvider({
      models: [{ id: "faux-sonnet", name: "Faux Sonnet" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const rolesResolver = createRolesResolver({
      piHome,
      repoDir: workspaceDir,
      agentsHome,
    });
    const workflows = new WorkflowsEngine({
      piHome,
      repoDir: workspaceDir,
      agentsHome,
      defaultModel: { provider: faux.provider.id, modelId: "faux-sonnet" },
    });
    registry.install(rolesResolver.extension);
    registry.install(workflows.extension);

    const { harness } = await openSqliteHarness(
      path.join(piHome, "host.sqlite"),
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? workspaceDir }),
        settings: {
          extensions: [rolesResolver.extension, workflows.extension],
        },
      },
      BACKGROUND_CONTEXT,
    );

    const simStore = new SimStore(piHome);
    const canary = new CanaryMonitor({ piHome, simStore, tier3Pin: pin });
    const client = createHarsiHostClient({
      piHome,
      workspaceDir,
      agentsHome,
      harness,
      roles: rolesResolver,
      workflows,
      simStore,
      canary,
      initialModel: `${faux.provider.id}/faux-sonnet`,
    });

    try {
      // 1. manageSkills({ action: "list" }) surfaces all 4 roots + symlinks, respecting precedence
      const listRes = (await client.manageSkills({ action: "list" })) as {
        skills: Array<{
          slug: string;
          name: string;
          description: string;
          path: string;
          filePath: string;
          source: "project" | "global";
          enabled: boolean;
        }>;
      };
      const bySlug = new Map(listRes.skills.map((s) => [s.slug, s]));
      expect(bySlug.has("broken-link")).toBe(false);

      expect(bySlug.get("tiered-skill")).toMatchObject({
        slug: "tiered-skill",
        name: "Tiered Project Pi",
        description: "Highest precedence project .pi skill",
        filePath: p1Path,
        path: p1Path,
        source: "project",
        enabled: true,
      });
      expect(bySlug.get("proj-agents-only")).toMatchObject({
        slug: "proj-agents-only",
        name: "Project Agents Only",
        description: "Discovered from <repo>/.agents/skills",
        filePath: projAgentsOnlyPath,
        source: "project",
        enabled: true,
      });
      expect(bySlug.get("global-agents-only")).toMatchObject({
        slug: "global-agents-only",
        name: "Global Agents Only",
        description: "Discovered from ~/.agents/skills",
        filePath: globalAgentsOnlyPath,
        source: "global",
        enabled: true,
      });
      expect(bySlug.get("symlinked-skill")).toMatchObject({
        slug: "symlinked-skill",
        name: "Symlinked Agents Skill",
        description: "Installed via symlink",
        filePath: path.join(globalAgentsSkills, "symlinked-skill", "SKILL.md"),
        source: "global",
        enabled: true,
      });

      // 2. manageSkills({ action: "preview", slug }) returns content, source, name, description, and filePath
      const previewProj = (await client.manageSkills({
        action: "preview",
        slug: "proj-agents-only",
      })) as Record<string, unknown>;
      expect(previewProj).toMatchObject({
        found: true,
        slug: "proj-agents-only",
        name: "Project Agents Only",
        description: "Discovered from <repo>/.agents/skills",
        source: "project",
        filePath: projAgentsOnlyPath,
        path: projAgentsOnlyPath,
        enabled: true,
      });
      expect(String(previewProj.content)).toContain("# Project Agents Only");

      const previewSym = (await client.manageSkills({
        action: "preview",
        slug: "symlinked-skill",
      })) as Record<string, unknown>;
      expect(previewSym).toMatchObject({
        found: true,
        slug: "symlinked-skill",
        name: "Symlinked Agents Skill",
        source: "global",
      });
      expect(String(previewSym.content)).toContain("# Symlinked Skill");

      // 3. getAutocompleteIndex().skills includes .agents/skills and respects toggle
      const idxBefore = await client.getAutocompleteIndex();
      expect(idxBefore.skills).toContain("proj-agents-only");
      expect(idxBefore.skills).toContain("global-agents-only");
      expect(idxBefore.skills).toContain("symlinked-skill");

      await client.manageSkills({
        action: "toggle",
        slug: "global-agents-only",
        enabled: false,
      });
      const idxAfterToggle = await client.getAutocompleteIndex();
      expect(idxAfterToggle.skills).not.toContain("global-agents-only");
      expect(idxAfterToggle.skills).toContain("proj-agents-only");

      // 4. Removing project .pi, project .agents, or global ~/.agents skills MUST refuse safely without deleting files
      await expect(
        client.manageSkills({ action: "remove", slug: "tiered-skill" }),
      ).rejects.toThrow(/Cannot remove external project skill/);
      expect(existsSync(p1Path)).toBe(true);
      expect(existsSync(p2Path)).toBe(true);

      await expect(
        client.manageSkills({ action: "remove", slug: "proj-agents-only" }),
      ).rejects.toThrow(/Cannot remove external project skill/);
      expect(existsSync(projAgentsOnlyPath)).toBe(true);

      await expect(
        client.manageSkills({ action: "remove", slug: "global-agents-only" }),
      ).rejects.toThrow(/Cannot remove external global skill/);
      expect(existsSync(globalAgentsOnlyPath)).toBe(true);
      expect(
        await readFile(globalAgentsOnlyPath, "utf8"),
      ).toContain("# Global Agents Only");

      await expect(
        client.manageSkills({ action: "remove", slug: "symlinked-skill" }),
      ).rejects.toThrow(/Cannot remove external global skill/);
      expect(existsSync(path.join(extTarget, "SKILL.md"))).toBe(true);

      // 5. Removing a writable skill under <piHome>/harness/skills succeeds
      const removeRes = (await client.manageSkills({
        action: "remove",
        slug: "removable-pi-skill",
      })) as { ok: boolean; removed: string };
      expect(removeRes).toEqual({ ok: true, removed: "removable-pi-skill" });
      expect(existsSync(removablePiSkillPath)).toBe(false);
    } finally {
      await workflows.close().catch(() => undefined);
      await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
    }
  });
});
