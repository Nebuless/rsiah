/**
 * This oracle owns `listDiscoveredSkills`, `loadSkill`, and `expandSkillPrompt`
 * in `src/skill-parser.ts`.
 *
 * ```ts
 * await loadSkill("alpha", { piHome, repoDir, agentsHome })
 * // → respects 4-tier precedence (project_pi > project_agents > global_pi > global_agents)
 * //   and blocks untrusted project skills
 *
 * await expandSkillPrompt("/skill:alpha -> /skill:beta build app", { piHome, role })
 * // → compiles to SkillPipelinePlan with stages in order and enforces role skill ceilings
 * ```
 *
 * Laws:
 * - For every combination of skills present across the 4 roots (`project_pi`,
 *   `project_agents`, `global_pi`, `global_agents`) and project trust bit,
 *   `listDiscoveredSkills` and `loadSkill` select the highest-precedence trusted
 *   root, never execute or return untrusted project skills, and emit an
 *   `untrusted_project_skill` diagnostic whenever an untrusted project skill is
 *   skipped (`specs/harsi-agent-SPEC.md` §6.2, HARS-8).
 * - For every inline `/skill:<slug>` prompt or `->` skill chain and every role
 *   ceiling (`allowedSkills`, `deniedSkills`), `expandSkillPrompt` throws
 *   `UnauthorizedSkillError` whenever any referenced slug violates the role
 *   ceiling, deduplicates repeated inline slugs in order of first appearance,
 *   and compiles valid `->` chains into ordered `SkillPipelinePlan` stages
 *   (`specs/harsi-agent-SPEC.md` §6.2).
 *
 * Limits: Exercises filesystem roots under a per-run temp directory.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Verdict,
} from "@tanstack/oracles";
import {
  expandSkillPrompt,
  listDiscoveredSkills,
  loadSkill,
  SkillNotFoundError,
  UnauthorizedSkillError,
} from "../src/skill-parser.js";

function writeSkill(rootDir: string, slug: string, marker: string): void {
  const dir = path.join(rootDir, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${slug}\ndescription: Skill ${marker}\n---\nBody from ${marker}\n`,
    "utf8",
  );
}

// ---------------------------------------------------------------------------
// Law 1: 4-Tier Precedence & Untrusted Project Isolation
// ---------------------------------------------------------------------------

interface PrecedenceHistory {
  readonly slug: string;
  readonly trusted: boolean;
  readonly inProjectPi: boolean;
  readonly inProjectAgents: boolean;
  readonly inGlobalPi: boolean;
  readonly inGlobalAgents: boolean;
}

const precedenceArb: fc.Arbitrary<PrecedenceHistory> = fc.record({
  slug: fc.constantFrom("alpha", "beta", "gamma"),
  trusted: fc.boolean(),
  inProjectPi: fc.boolean(),
  inProjectAgents: fc.boolean(),
  inGlobalPi: fc.boolean(),
  inGlobalAgents: fc.boolean(),
});

function modelPrecedence(h: PrecedenceHistory): {
  readonly expectedMarker: string | null;
  readonly expectedUntrustedDiagCount: number;
} {
  let expectedMarker: string | null = null;
  if (h.trusted && h.inProjectPi) expectedMarker = "project_pi";
  else if (h.trusted && h.inProjectAgents) expectedMarker = "project_agents";
  else if (h.inGlobalPi) expectedMarker = "global_pi";
  else if (h.inGlobalAgents) expectedMarker = "global_agents";

  const expectedUntrustedDiagCount = h.trusted
    ? 0
    : (h.inProjectPi ? 1 : 0) + (h.inProjectAgents ? 1 : 0);

  return { expectedMarker, expectedUntrustedDiagCount };
}

oracleProperty({
  id: "skill-parser:4-tier-precedence-and-trust-isolation",
  owns: [
    "src/skill-parser.ts#listDiscoveredSkills",
    "src/skill-parser.ts#loadSkill",
  ],
  law: {
    statement:
      "listDiscoveredSkills and loadSkill obey project_pi > project_agents > global_pi > global_agents, block untrusted project skills with untrusted_project_skill diagnostics, and fall back to global roots.",
    authority: "specs/harsi-agent-SPEC.md §6.2 and HARS-8 .agents/skills discovery",
    limits: "Standard valid skill slugs in isolated temp directories.",
  },
  histories: {
    arbitrary: precedenceArb,
    runs: 48,
    fixedSeeds: [42],
    states: [
      "project-pi-wins",
      "project-agents-wins",
      "untrusted-falls-back-to-global",
      "untrusted-only-not-found",
    ],
    constructed: [
      {
        name: "trusted-project-pi-overrides-all",
        enters: ["project-pi-wins"],
        build: (): PrecedenceHistory => ({
          slug: "alpha",
          trusted: true,
          inProjectPi: true,
          inProjectAgents: true,
          inGlobalPi: true,
          inGlobalAgents: true,
        }),
      },
      {
        name: "trusted-project-agents-overrides-global",
        enters: ["project-agents-wins"],
        build: (): PrecedenceHistory => ({
          slug: "beta",
          trusted: true,
          inProjectPi: false,
          inProjectAgents: true,
          inGlobalPi: true,
          inGlobalAgents: true,
        }),
      },
      {
        name: "untrusted-project-falls-back-to-global-agents",
        enters: ["untrusted-falls-back-to-global"],
        build: (): PrecedenceHistory => ({
          slug: "gamma",
          trusted: false,
          inProjectPi: true,
          inProjectAgents: true,
          inGlobalPi: false,
          inGlobalAgents: true,
        }),
      },
      {
        name: "untrusted-project-only-throws-not-found",
        enters: ["untrusted-only-not-found"],
        build: (): PrecedenceHistory => ({
          slug: "alpha",
          trusted: false,
          inProjectPi: true,
          inProjectAgents: false,
          inGlobalPi: false,
          inGlobalAgents: false,
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => modelPrecedence(h),
  reached: (h, _trace, expected) => {
    const out: string[] = [];
    if (expected.expectedMarker === "project_pi") out.push("project-pi-wins");
    if (expected.expectedMarker === "project_agents") out.push("project-agents-wins");
    if (!h.trusted && expected.expectedUntrustedDiagCount > 0 && expected.expectedMarker !== null) {
      out.push("untrusted-falls-back-to-global");
    }
    if (!h.trusted && expected.expectedUntrustedDiagCount > 0 && expected.expectedMarker === null) {
      out.push("untrusted-only-not-found");
    }
    return out;
  },
  driver: async (h, observe) => {
    const root = mkdtempSync(path.join(tmpdir(), "harsi-skill-oracle-"));
    try {
      const piHome = path.join(root, "pi-home");
      const repoDir = path.join(root, "repo");
      const agentsHome = path.join(root, "agents-home");
      mkdirSync(piHome, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(agentsHome, { recursive: true });

      if (h.trusted) {
        writeFileSync(
          path.join(piHome, "trusted-projects.json"),
          JSON.stringify([repoDir]),
          "utf8",
        );
      }

      if (h.inProjectPi) writeSkill(path.join(repoDir, ".pi", "harness", "skills"), h.slug, "project_pi");
      if (h.inProjectAgents) writeSkill(path.join(repoDir, ".agents", "skills"), h.slug, "project_agents");
      if (h.inGlobalPi) writeSkill(path.join(piHome, "harness", "skills"), h.slug, "global_pi");
      if (h.inGlobalAgents) writeSkill(path.join(agentsHome, "skills"), h.slug, "global_agents");

      const discovered = await listDiscoveredSkills({ piHome, repoDir, agentsHome });
      const foundSummary = discovered.skills.find((s) => s.slug === h.slug);
      const untrustedDiags = discovered.diagnostics.filter(
        (d) => d.code === "untrusted_project_skill",
      ).length;

      let loadedMarker: string | null = null;
      let loadThrewNotFound = false;
      try {
        const res = await loadSkill(h.slug, { piHome, repoDir, agentsHome });
        loadedMarker = res.skill.body.replace("Body from ", "").trim();
      } catch (err) {
        if (err instanceof SkillNotFoundError) {
          loadThrewNotFound = true;
        } else {
          throw err;
        }
      }

      observe("precedence", {
        discoveredRootKind: foundSummary?.rootKind ?? null,
        loadedMarker,
        loadThrewNotFound,
        untrustedDiags,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "precedence")?.value as
      | {
          discoveredRootKind: string | null;
          loadedMarker: string | null;
          loadThrewNotFound: boolean;
          untrustedDiags: number;
        }
      | undefined;
    if (!obs) return violation("precedence", "missing observation", "4-tier-precedence-and-trust-isolation");
    if (expected.expectedMarker === null && !obs.loadThrewNotFound) {
      return violation("precedence", "expected SkillNotFoundError when no trusted skill exists", "4-tier-precedence-and-trust-isolation");
    }
    return (
      differs(
        "precedence",
        "4-tier-precedence-and-trust-isolation",
        {
          discoveredRootKind: obs.discoveredRootKind,
          loadedMarker: obs.loadedMarker,
          untrustedDiags: obs.untrustedDiags,
        },
        {
          discoveredRootKind: expected.expectedMarker,
          loadedMarker: expected.expectedMarker,
          untrustedDiags: expected.expectedUntrustedDiagCount,
        },
        "skill precedence or trust isolation mismatch",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "untrusted-project-skill-leaking-is-rejected",
      law: "4-tier-precedence-and-trust-isolation",
      history: { constructed: "untrusted-project-falls-back-to-global-agents" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "precedence"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), loadedMarker: "project_pi" } }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: Role Ceiling Enforcement, Deduplication & Pipeline Compilation
// ---------------------------------------------------------------------------

interface ExpandHistory {
  readonly mode: "inline" | "chain";
  readonly slugs: readonly string[];
  readonly allowedSkills: readonly string[];
  readonly deniedSkills: readonly string[];
}

const ALLOW_ALL: readonly string[] = ["*"];
const ALLOW_AB: readonly string[] = ["alpha", "beta"];
const ALLOW_A: readonly string[] = ["alpha"];
const ALLOW_NONE: readonly string[] = [];
const DENY_NONE: readonly string[] = [];
const DENY_GAMMA: readonly string[] = ["gamma"];
const DENY_BETA: readonly string[] = ["beta"];

const expandArb: fc.Arbitrary<ExpandHistory> = fc.record({
  mode: fc.constantFrom<"inline" | "chain">("inline", "chain"),
  slugs: fc.array(fc.constantFrom("alpha", "beta", "gamma"), {
    minLength: 2,
    maxLength: 3,
  }),
  allowedSkills: fc.constantFrom<readonly string[]>(
    ALLOW_ALL,
    ALLOW_AB,
    ALLOW_A,
    ALLOW_NONE,
  ),
  deniedSkills: fc.constantFrom<readonly string[]>(DENY_NONE, DENY_GAMMA, DENY_BETA),
});

function modelExpand(h: ExpandHistory): {
  readonly unauthorized: boolean;
  readonly expectedSlugs: readonly string[];
  readonly expectedKind: "prompt" | "pipeline";
} {
  const uniqueInOrder: string[] = [];
  for (const s of h.slugs) {
    if (!uniqueInOrder.includes(s)) uniqueInOrder.push(s);
  }
  const sequence = h.mode === "chain" ? h.slugs : uniqueInOrder;
  const isAllowed = (slug: string): boolean => {
    if (h.deniedSkills.includes(slug)) return false;
    if (h.allowedSkills.includes("*")) return true;
    return h.allowedSkills.includes(slug);
  };
  const unauthorized = sequence.some((s) => !isAllowed(s));
  return {
    unauthorized,
    expectedSlugs: sequence,
    expectedKind: h.mode === "chain" ? "pipeline" : "prompt",
  };
}

let sharedSkillPiHome: string | null = null;
function getSharedSkillPiHome(): string {
  if (sharedSkillPiHome) return sharedSkillPiHome;
  sharedSkillPiHome = mkdtempSync(path.join(tmpdir(), "harsi-expand-oracle-"));
  const globalDir = path.join(sharedSkillPiHome, "harness", "skills");
  for (const slug of ["alpha", "beta", "gamma"]) {
    writeSkill(globalDir, slug, `global-${slug}`);
  }
  process.once("exit", () => {
    try {
      if (sharedSkillPiHome) rmSync(sharedSkillPiHome, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });
  return sharedSkillPiHome;
}

oracleProperty({
  id: "skill-parser:role-ceiling-and-pipeline-compilation",
  owns: ["src/skill-parser.ts#expandSkillPrompt"],
  law: {
    statement:
      "expandSkillPrompt rejects any skill forbidden by the active role with UnauthorizedSkillError, deduplicates repeated inline skills in order of first appearance, and compiles -> chains into ordered SkillPipelinePlan stages.",
    authority: "specs/harsi-agent-SPEC.md §6.2",
    limits: "Evaluated against valid installed global skills alpha, beta, gamma.",
  },
  histories: {
    arbitrary: expandArb,
    runs: 60,
    fixedSeeds: [42],
    states: ["inline-deduped", "pipeline-compiled", "unauthorized-blocked"],
    constructed: [
      {
        name: "inline-duplicate-slug-deduped",
        enters: ["inline-deduped"],
        build: (): ExpandHistory => ({
          mode: "inline",
          slugs: ["alpha", "beta", "alpha"],
          allowedSkills: ALLOW_ALL,
          deniedSkills: DENY_NONE,
        }),
      },
      {
        name: "chain-compiles-ordered-stages",
        enters: ["pipeline-compiled"],
        build: (): ExpandHistory => ({
          mode: "chain",
          slugs: ["alpha", "beta"],
          allowedSkills: ALLOW_ALL,
          deniedSkills: DENY_NONE,
        }),
      },
      {
        name: "denied-skill-throws-unauthorized",
        enters: ["unauthorized-blocked"],
        build: (): ExpandHistory => ({
          mode: "chain",
          slugs: ["alpha", "gamma"],
          allowedSkills: ALLOW_ALL,
          deniedSkills: DENY_GAMMA,
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => modelExpand(h),
  reached: (h, _trace, expected) => {
    const out: string[] = [];
    if (expected.unauthorized) out.push("unauthorized-blocked");
    else if (h.mode === "chain") out.push("pipeline-compiled");
    else if (h.slugs.length > expected.expectedSlugs.length) out.push("inline-deduped");
    return out;
  },
  driver: async (h, observe) => {
    const piHome = getSharedSkillPiHome();
    const rawInput =
      h.mode === "chain"
        ? `${h.slugs.map((s) => `/skill:${s}`).join(" -> ")} run task`
        : `${h.slugs.map((s) => `/skill:${s}`).join(" ")} run task`;

    try {
      const res = await expandSkillPrompt(rawInput, {
        piHome,
        role: {
          name: "oracle-role",
          allowedSkills: h.allowedSkills,
          deniedSkills: h.deniedSkills,
        },
      });
      const actualSlugs =
        res.kind === "pipeline"
          ? res.stages.map((s) => s.slug)
          : res.skills.map((s) => s.slug);
      observe("expand", {
        unauthorized: false,
        kind: res.kind,
        slugs: actualSlugs,
      });
    } catch (err) {
      if (err instanceof UnauthorizedSkillError) {
        observe("expand", {
          unauthorized: true,
          kind: null,
          slugs: [],
        });
      } else {
        throw err;
      }
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "expand")?.value as
      | {
          unauthorized: boolean;
          kind: string | null;
          slugs: string[];
        }
      | undefined;
    if (!obs) return violation("expand", "missing expand observation", "role-ceiling-and-pipeline-compilation");
    if (expected.unauthorized !== obs.unauthorized) {
      return violation(
        "expand",
        `expected unauthorized=${expected.unauthorized}, got ${obs.unauthorized}`,
        "role-ceiling-and-pipeline-compilation",
      );
    }
    if (expected.unauthorized) return pass;
    return (
      differs(
        "expand",
        "role-ceiling-and-pipeline-compilation",
        { kind: obs.kind, slugs: obs.slugs },
        { kind: expected.expectedKind, slugs: expected.expectedSlugs },
        "expanded skill kind or slug order mismatch",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "unauthorized-skill-allowed-is-rejected",
      law: "role-ceiling-and-pipeline-compilation",
      history: { constructed: "denied-skill-throws-unauthorized" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "expand"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), unauthorized: false } }
            : obs,
        ),
    },
  ],
});
