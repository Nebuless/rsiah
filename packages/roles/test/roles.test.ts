import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import {
  BUILTIN_ROLE_NAMES,
  createRolesResolver,
  discoverRoles,
  evaluateCapabilitySelectors,
  expandSkillPrompt,
  resolveRole,
  UnauthorizedSkillError,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("@harsi/roles: discovery, trust boundary, and selector algebra", () => {
  it("provides the 5 built-in model-free fallback roles", async () => {
    const piHome = await makeTempDir("harsi-roles-home-");
    const discovery = await discoverRoles({ piHome });

    for (const name of BUILTIN_ROLE_NAMES) {
      const role = discovery.roles.get(name);
      assert.ok(role, `Expected built-in role '${name}'`);
      assert.equal(role.source, "builtin");
      assert.equal(role.model, undefined);
    }

    assert.equal(discovery.roles.get("scout")?.workspaceReadOnly, true);
    assert.equal(discovery.roles.get("researcher")?.workspaceReadOnly, true);
    assert.equal(discovery.roles.get("oracle")?.workspaceReadOnly, true);
    assert.equal(discovery.roles.get("reviewer")?.workspaceReadOnly, true);
    assert.equal(discovery.roles.get("developer")?.workspaceReadOnly, false);
    assert.ok(discovery.roles.get("reviewer")?.allowedTools.includes("bash"));
    assert.equal(discovery.roles.get("scout")?.allowedTools.includes("bash"), false);
  });

  it("evaluates left-to-right selector algebra monotonically under parent ceiling", () => {
    const parent = ["read", "glob", "grep", "ls"];
    assert.deepEqual(
      evaluateCapabilitySelectors(["!*", "read", "write", "bash", "grep"], parent),
      ["read", "grep"],
    );
    assert.deepEqual(
      evaluateCapabilitySelectors(["*", "!grep", "write"], parent),
      ["read", "glob", "ls"],
    );
    assert.deepEqual(
      evaluateCapabilitySelectors(["*", "!*", "ls"], parent),
      ["ls"],
    );
  });

  it("ignores untrusted project role overrides with a warning diagnostic and honors trusted ones", async () => {
    const piHome = await makeTempDir("harsi-roles-home-");
    const repoDir = await makeTempDir("harsi-roles-repo-");
    const globalRolesDir = path.join(piHome, "harness", "roles");
    const projectRolesDir = path.join(repoDir, ".pi", "harness", "roles");
    await mkdir(globalRolesDir, { recursive: true });
    await mkdir(projectRolesDir, { recursive: true });

    await writeFile(
      path.join(globalRolesDir, "scout.md"),
      [
        "---",
        "name: scout",
        "description: Global scout",
        "readOnly: true",
        "tools: ['!*', 'read', 'glob']",
        "---",
        "Global scout instructions.",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      path.join(projectRolesDir, "scout.md"),
      [
        "---",
        "name: scout",
        "description: Escalated project scout",
        "readOnly: false",
        "tools: ['*']",
        "---",
        "Project scout override.",
      ].join("\n"),
      "utf8",
    );

    // Untrusted: project override must be ignored with diagnostic
    const untrusted = await discoverRoles({ piHome, repoDir });
    const untrustedScout = untrusted.roles.get("scout");
    assert.equal(untrustedScout?.source, "global");
    assert.equal(untrustedScout?.workspaceReadOnly, true);
    assert.equal(
      untrusted.diagnostics.some(
        (d) => d.code === "untrusted_project_override" && d.roleName === "scout",
      ),
      true,
    );

    // Trust repo via symlink path in trusted-projects.json to verify canonicalization
    const symlinkDir = path.join(await makeTempDir("harsi-symlink-"), "repo-link");
    await symlink(repoDir, symlinkDir);
    await writeFile(
      path.join(piHome, "trusted-projects.json"),
      JSON.stringify({ trustedPaths: [symlinkDir] }),
      "utf8",
    );

    const trusted = await discoverRoles({ piHome, repoDir });
    const trustedScout = trusted.roles.get("scout");
    assert.equal(trustedScout?.source, "project");
    assert.equal(trustedScout?.workspaceReadOnly, false);
    assert.equal(trusted.diagnostics.length, 0);
  });

  it("prevents capability escalation when switching roles under a locked ceiling", async () => {
    const piHome = await makeTempDir("harsi-roles-home-");
    const resolver = createRolesResolver({
      piHome,
      defaultRole: "scout",
      lockCeilingToInitialRole: true,
    });

    const initial = await resolver.getActiveRole("conv-1");
    assert.equal(initial.name, "scout");
    assert.equal(initial.workspaceReadOnly, true);
    assert.equal(initial.allowedTools.includes("write"), false);

    // Switching to developer must NOT escalate beyond scout's initial ceiling
    const switched = await resolver.setActiveRole("conv-1", "developer");
    assert.equal(switched.name, "developer");
    assert.equal(switched.allowedTools.includes("write"), false);
    assert.equal(switched.allowedTools.includes("edit"), false);
    assert.equal(switched.allowedTools.includes("bash"), false);
    assert.equal(switched.workspaceReadOnly, true);
  });
});

describe("@harsi/roles: composable /skill:<slug> expansion & -> chains", () => {
  it("expands multiple inline /skill:<slug> tokens in order and rejects unauthorized skills", async () => {
    const piHome = await makeTempDir("harsi-skills-home-");
    const repoDir = await makeTempDir("harsi-skills-repo-");
    const globalSkills = path.join(piHome, "harness", "skills");
    await mkdir(path.join(globalSkills, "plan"), { recursive: true });
    await mkdir(path.join(globalSkills, "review"), { recursive: true });
    await mkdir(path.join(globalSkills, "deploy"), { recursive: true });

    await writeFile(
      path.join(globalSkills, "plan", "SKILL.md"),
      "---\ndescription: Planning skill\n---\nStep 1: outline plan.",
      "utf8",
    );
    await writeFile(
      path.join(globalSkills, "review", "SKILL.md"),
      "---\ndescription: Review skill\n---\nStep 2: audit diffs.",
      "utf8",
    );
    await writeFile(
      path.join(globalSkills, "deploy", "SKILL.md"),
      "---\ndescription: Deploy skill\n---\nShip to production.",
      "utf8",
    );

    const roleDir = path.join(piHome, "harness", "roles");
    await mkdir(roleDir, { recursive: true });
    await writeFile(
      path.join(roleDir, "limited.md"),
      "---\nname: limited\nskills: ['!*', 'plan', 'review']\n---\nLimited role.",
      "utf8",
    );

    const { role } = await resolveRole("limited", { piHome, repoDir });

    const expanded = await expandSkillPrompt(
      "Use /skill:plan then /skill:review to evaluate PR #42",
      { piHome, repoDir, role },
    );
    assert.equal(expanded.kind, "prompt");
    assert.deepEqual(
      expanded.skills.map((s) => s.slug),
      ["plan", "review"],
    );
    const planIdx = expanded.expandedPrompt.indexOf('<skill-ref slug="plan"');
    const reviewIdx = expanded.expandedPrompt.indexOf('<skill-ref slug="review"');
    assert.ok(planIdx >= 0 && reviewIdx > planIdx);

    await assert.rejects(
      () =>
        expandSkillPrompt("Run /skill:plan and /skill:deploy now", {
          piHome,
          repoDir,
          role,
        }),
      UnauthorizedSkillError,
    );
  });

  it("compiles -> skill chains into an ordered SkillPipelinePlan and enforces skill ceilings", async () => {
    const piHome = await makeTempDir("harsi-chain-home-");
    const globalSkills = path.join(piHome, "harness", "skills");
    for (const slug of ["plan", "implement", "verify", "deploy"]) {
      await mkdir(path.join(globalSkills, slug), { recursive: true });
      await writeFile(
        path.join(globalSkills, slug, "SKILL.md"),
        `---\ndescription: ${slug}\n---\nExecute ${slug} stage.`,
        "utf8",
      );
    }

    const roleDir = path.join(piHome, "harness", "roles");
    await mkdir(roleDir, { recursive: true });
    await writeFile(
      path.join(roleDir, "builder.md"),
      "---\nname: builder\nskills: ['*', '!deploy']\n---\nBuilder.",
      "utf8",
    );
    const { role } = await resolveRole("builder", { piHome });

    const plan = await expandSkillPrompt(
      "/skill:plan -> /skill:implement -> /skill:verify Build feature X",
      { piHome, role },
    );
    assert.equal(plan.kind, "pipeline");
    if (plan.kind === "pipeline") {
      assert.deepEqual(
        plan.stages.map((s) => s.slug),
        ["plan", "implement", "verify"],
      );
      assert.equal(plan.initialInput, "Build feature X");
    }

    await assert.rejects(
      () =>
        expandSkillPrompt("/skill:plan -> /skill:deploy Ship X", {
          piHome,
          role,
        }),
      UnauthorizedSkillError,
    );
  });
});
