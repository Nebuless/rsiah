import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { bootstrapHarsiHome, type ModelProfileTier } from "@harsi/core";
import { WorkflowsEngine } from "@harsi/workflows";
import {
  compareRsiTrials,
  createMeasuredRsiWorkflow,
  createRsiOptimizeWorkflow,
  type RsiOptimizeResult,
  type RsiTrialBatch,
  type RsiTrial,
} from "../src/index.js";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await exec("git", args, { cwd })).stdout.trim();
const trial = (id: string, passed: boolean): RsiTrial => ({
  id,
  passed,
  replCalls: 0,
  replErrors: 0,
  turns: 0,
  costUsd: 0,
  tokens: 0,
});
const reference: RsiTrialBatch = {
  suiteRevision: "lookup-v1",
  model: "fixture/no-inference",
  profile: "small",
  harnessHead: "1".repeat(40),
  workspaceHead: "2".repeat(40),
  trials: [trial("a", true), trial("b", false)],
};

it("pairs outcomes by ID, not order; uses per-task costs and call-weighted error rate", () => {
  const base = {
    ...reference,
    trials: [
      {
        ...trial("a", true),
        turns: 2,
        replErrors: 1,
        replCalls: 2,
        costUsd: 2,
        tokens: 30,
      },
      { ...trial("b", false), turns: 6, replCalls: 8, tokens: 70 },
    ],
  };
  const changed = {
    ...base,
    trials: [
      { ...base.trials[1]!, passed: true },
      { ...base.trials[0]!, passed: false },
    ],
  };
  const r = compareRsiTrials(base, changed);
  expect(r.baseline).toEqual({
    gatePass: 0.5,
    replErrorRate: 0.1,
    turns: 4,
    cost: 1,
    tokensPerTask: 50,
  });
  expect(r).toMatchObject({
    scoreDelta: 0,
    passed: 1,
    total: 2,
    fixed: ["b"],
    regressed: ["a"],
  });
  expect(
    compareRsiTrials(base, {
      ...changed,
      trials: [...changed.trials].reverse(),
    }),
  ).toEqual(r);
});

it("does not score empty, duplicate, unpaired, cross-model, or invalid measurements", () => {
  for (const delta of [
    { trials: [] },
    { trials: [trial("a", true)] },
    { trials: [trial("a", true), trial("a", false)] },
    { trials: [trial("a", true), trial("c", true)] },
    { suiteRevision: "other" },
    { model: "other" },
    { profile: "frontier" as const },
    { workspaceHead: "0".repeat(40) },
    { harnessHead: "3".repeat(40) },
    ...[
      { costUsd: -1 },
      { tokens: NaN },
      { turns: 0.5 },
      { replErrors: 2, replCalls: 1 },
    ].map((fields) => ({
      trials: [trial("a", true), { ...trial("b", true), ...fields }],
    })),
  ]) {
    expect(() =>
      compareRsiTrials(reference, { ...reference, ...delta }),
    ).toThrow();
  }
});

// An external structural check on the artifact shipped to the worker, not the proposal's self-description.
// No sampled LLM output and no inference charges. Repeating profile labels is a portability check, not independent statistical evidence.
const card = "tools/guidance/fs.json";
const valid = {
  namespace: "fs",
  summary: "Read files",
  tools: {
    "fs.read": {
      signature: "fs.read(path: str)",
      description: "Read a file",
      example: 'fs.read("notes.md")',
    },
  },
};
const broken = {
  ...valid,
  tools: {
    "fs.read": { ...valid.tools["fs.read"], example: 'fs.missing("notes.md")' },
  },
};
async function observe(dir: string) {
  const c = JSON.parse(await readFile(path.join(dir, card), "utf8"));
  return [
    trial(
      "read-signature",
      c.tools["fs.read"].signature === valid.tools["fs.read"].signature,
    ),
    trial(
      "read-example",
      c.tools["fs.read"].example === valid.tools["fs.read"].example,
    ),
  ];
}
async function fixture(
  profile: ModelProfileTier,
  scenario: "neutral" | "harmful" | "repair",
  strategy:
    "fallback" | "measured" | "stale" | "override" | "during" | "pinned",
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "harsi-calibrate-"));
  let wf: WorkflowsEngine | undefined;
  try {
    const piHome = path.join(root, "home");
    const workspaceDir = path.join(root, "workspace");
    await mkdir(workspaceDir);
    await git(workspaceDir, "init", "-q");
    await git(
      workspaceDir,
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "--allow-empty",
      "-qm",
      "seed",
    );
    const { harnessDir } = await bootstrapHarsiHome(piHome);
    if (strategy === "pinned") {
      await writeFile(
        path.join(harnessDir, "evals/regression-suite.json"),
        JSON.stringify({
          cases: [{ id: "keep-notice", expectedSubstring: "Required notice" }],
        }),
      );
      await git(harnessDir, "add", "evals/regression-suite.json");
    }
    const before = scenario === "repair" ? broken : valid;
    const after =
      scenario === "harmful"
        ? broken
        : { ...valid, summary: "Read workspace files" };
    await mkdir(path.dirname(path.join(harnessDir, card)), { recursive: true });
    await writeFile(path.join(harnessDir, card), JSON.stringify(before));
    await git(harnessDir, "add", card);
    await git(harnessDir, "commit", "-qm", "baseline card");
    const batch = {
      ...reference,
      profile,
      harnessHead: await git(harnessDir, "rev-parse", "HEAD"),
      workspaceHead: await git(workspaceDir, "rev-parse", "HEAD"),
      trials: await observe(harnessDir),
    };
    wf = new WorkflowsEngine({
      piHome,
      repoDir: workspaceDir,
      defaultModel: { provider: "faux", modelId: "unused" },
    });
    const defaults = {
      piHome,
      workspaceDir,
      mode: "sequential" as const,
      candidateCount: 1,
      enablePruning: false,
      proposer: () => ({
        id: "rewrite",
        rootCauseId: "lookup",
        summary: "Update guidance",
        rationale: "Fixture",
        predictedOutcome: "Improved lookup",
        targetPath: card,
        content: JSON.stringify(after),
      }),
    };
    let evalCalls = 0;
    const fn =
      strategy === "fallback"
        ? createRsiOptimizeWorkflow(defaults)
        : createMeasuredRsiWorkflow(defaults, {
            reference:
              strategy === "stale"
                ? { ...batch, harnessHead: "0".repeat(40) }
                : batch,
            evaluate: async (ctx) => {
              evalCalls++;
              if (strategy === "during")
                await git(
                  workspaceDir,
                  "-c",
                  "user.name=fixture",
                  "-c",
                  "user.email=fixture@example.invalid",
                  "commit",
                  "--allow-empty",
                  "-qm",
                  "changed since probe",
                );
              return { ...batch, trials: await observe(ctx.harnessProbeDir) };
            },
          });
    wf.defineWorkflowFunction(fn);
    const run = () =>
      wf!.executeDirect<RsiOptimizeResult>({
        runId: "calibrate",
        workflowName: fn.name,
        input:
          strategy === "override"
            ? { baseline: { gatePass: 0 } }
            : { rootCauseId: "lookup" },
      });
    if (
      strategy === "stale" ||
      strategy === "override" ||
      strategy === "during" ||
      strategy === "pinned"
    ) {
      await expect(run()).rejects.toThrow(
        strategy === "override"
          ? "rootCauseId"
          : strategy === "pinned"
            ? "Pinned regression"
            : "stale",
      );
      expect(evalCalls).toBe(strategy === "during" ? 1 : 0);
    } else {
      const result = await run();
      if (strategy === "fallback") expect(result.simRecords[0]?.observedOutcome).toContain("Fallback estimate");
      if (strategy === "measured") {
        expect(evalCalls).toBe(1);
        expect(result.simRecords[0]?.observedOutcome).toContain("Measured");
        expect(result.candidates[0]?.regressionTotal).toBe(2);
      }
      if (strategy === "measured")
        expect(result.status).toBe(
          scenario === "repair" ? "promoted" : "rejected",
        );
      if (result.status === "promoted") {
        expect(
          JSON.parse(await readFile(path.join(harnessDir, card), "utf8")),
        ).toEqual(after);
        return {
          strategy,
          profile,
          scenario,
          status: result.status,
          delta: result.scoreDelta,
        };
      }
      if (strategy === "measured")
        expect(result.reason).toContain(
          scenario === "harmful"
            ? "REGRESSION_FAILED"
            : "NON_POSITIVE_SCORE_DELTA",
        );
    }
    expect(await git(harnessDir, "rev-parse", "HEAD")).toBe(batch.harnessHead);
    expect(
      JSON.parse(await readFile(path.join(harnessDir, card), "utf8")),
    ).toEqual(before);
    return { strategy, profile, scenario, status: "rejected" };
  } finally {
    await wf?.close();
    await rm(root, { recursive: true, force: true });
  }
}
it("calibrates unchanged, broken and repaired guidance in temporary Git repos for both profiles", async () => {
  const rows = [];
  for (const profile of ["small", "frontier"] as const)
    for (const scenario of ["neutral", "harmful", "repair"] as const)
      for (const mode of ["fallback", "measured"] as const)
        rows.push(await fixture(profile, scenario, mode));
  console.table(rows);
}, 30_000);
it("rejects stale references and runtime replacement of trusted evidence before evaluation", async () => {
  await fixture("small", "repair", "stale");
  await fixture("small", "repair", "override");
});

it("preserves pinned assertions and detects revision changes after successful trials", async () => {
  await fixture("small", "repair", "pinned");
  await fixture("small", "repair", "during");
});
