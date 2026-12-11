import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bootstrapHarsiHome,
  BUILTIN_ORCHESTRATION_SKILLS,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("built-in orchestration skills", () => {
  it("seeds t3code-orchestration and herdr-orchestration SKILL.md files idempotently", async () => {
    const piHome = mkdtempSync(path.join(os.tmpdir(), "harsi-orch-skills-"));
    tempDirs.push(piHome);

    const first = await bootstrapHarsiHome(piHome);
    const t3SkillPath = path.join(
      first.harnessDir,
      "skills",
      "t3code-orchestration",
      "SKILL.md",
    );
    const herdrSkillPath = path.join(
      first.harnessDir,
      "skills",
      "herdr-orchestration",
      "SKILL.md",
    );

    expect(first.createdFiles).toContain(t3SkillPath);
    expect(first.createdFiles).toContain(herdrSkillPath);

    const t3Content = readFileSync(t3SkillPath, "utf8");
    expect(t3Content).toContain("name: t3code-orchestration");
    expect(t3Content).toContain("Agent Client Protocol (ACP)");
    expect(t3Content).toContain("session/request_permission");
    expect(t3Content).toContain("harsi acp");

    const herdrContent = readFileSync(herdrSkillPath, "utf8");
    expect(herdrContent).toContain("name: herdr-orchestration");
    expect(herdrContent).toContain("OSC 7501");
    expect(herdrContent).toContain("HC_TERMINAL_ID");
    expect(herdrContent).toContain("herdr.space");
    expect(herdrContent).toContain("HERDR_SOCKET");

    // Re-running bootstrap must not overwrite existing skill files.
    const second = await bootstrapHarsiHome(piHome);
    expect(second.createdFiles).not.toContain(t3SkillPath);
    expect(second.createdFiles).not.toContain(herdrSkillPath);
    expect(BUILTIN_ORCHESTRATION_SKILLS.map((s) => s.slug)).toEqual([
      "t3code-orchestration",
      "herdr-orchestration",
    ]);
  });
});
