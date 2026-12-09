import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { ModelProfileTier } from "@harsi/core";
import type { WorkflowFunctionDefinition } from "@harsi/workflows";
import {
  computeRsiScoreDelta,
  executeRsiOptimize,
  type EvalScorecard,
  type ProbeContext,
  type RsiOptimizeInput,
  type RsiProposal,
  type RsiOptimizeResult,
} from "./rsi-optimize.js";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await exec("git", args, { cwd })).stdout.trim();
async function checkRevisions(
  reference: RsiTrialBatch,
  harness: string,
  workspace: string,
) {
  const [h, w] = await Promise.all([
    git(harness, "rev-parse", "HEAD"),
    git(workspace, "rev-parse", "HEAD"),
  ]);
  if (h !== reference.harnessHead || w !== reference.workspaceHead)
    throw new Error("Measured RSI baseline is stale; collect a new reference");
}

/** Preserve any on-disk assertion the stock probe can actually check. Integrity
 * is a separate hard gate; a description alone is not a measured trial. */
async function checkPinnedSuite(probe: ProbeContext) {
  const suite: unknown = JSON.parse(
    await readFile(
      path.join(probe.harnessProbeDir, "evals", "regression-suite.json"),
      "utf8",
    ),
  );
  const cases: unknown = Array.isArray(suite)
    ? suite
    : suite && typeof suite === "object" && "cases" in suite
      ? suite.cases
      : undefined;
  if (!Array.isArray(cases)) throw new Error("Invalid pinned regression suite");
  for (const item of cases) {
    if (!item || typeof item.id !== "string" || !item.id.trim())
      throw new Error("Invalid pinned regression case");
    if (
      typeof item.expectedSubstring === "string" &&
      item.expectedSubstring.length > 0
    ) {
      if (!probe.proposal.content.includes(item.expectedSubstring))
        throw new Error(
          "Pinned regression assertion failed; no measured promotion",
        );
    } else if (!(
      item.kind === "integrity" && item.id === "tier3-integrity-baseline"
    )) {
      throw new Error(
        "Unsupported pinned regression assertion; configure an executable check before promotion",
      );
    }
  }
}

/** One externally verified run. Repetitions use distinct IDs, e.g. `fixture-4/seed-2`. */
export interface RsiTrial {
  readonly id: string;
  readonly passed: boolean;
  readonly replCalls: number;
  readonly replErrors: number;
  readonly turns: number;
  readonly costUsd: number;
  readonly tokens: number;
}
export interface RsiTrialBatch {
  readonly suiteRevision: string;
  readonly model: string;
  readonly profile: ModelProfileTier;
  readonly harnessHead: string;
  readonly workspaceHead: string;
  readonly trials: readonly RsiTrial[];
}
export interface MeasuredRsiOptions {
  /** Trusted baseline, collected on clean Git checkouts before any candidate edits. */
  readonly reference: RsiTrialBatch;
  /** Host runner, not model-authored scores. Verify external outputs; reset trial state between cases. */
  readonly evaluate: (
    ctx: ProbeContext,
  ) => Promise<RsiTrialBatch> | RsiTrialBatch;
}

function summarize(batch: RsiTrialBatch) {
  if (
    !batch ||
    !Array.isArray(batch.trials) ||
    !batch.trials.length ||
    typeof batch.suiteRevision !== "string" ||
    !batch.suiteRevision.trim() ||
    typeof batch.model !== "string" ||
    !batch.model.trim() ||
    !["small", "frontier"].includes(batch.profile) ||
    ![batch.harnessHead, batch.workspaceHead].every(
      (id) =>
        typeof id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id),
    )
  ) {
    throw new Error(
      "Invalid measured RSI batch: expected a named suite, model, profile, full Git revisions and nonempty trials",
    );
  }
  const outcomes = new Map<string, boolean>();
  let passed = 0,
    calls = 0,
    errors = 0,
    turns = 0,
    cost = 0,
    tokens = 0;
  // Canonical order: returning parallel results in a different order cannot change the score.
  for (const t of [...batch.trials].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )) {
    if (
      typeof t.id !== "string" ||
      !t.id.trim() ||
      outcomes.has(t.id) ||
      typeof t.passed !== "boolean" ||
      ![t.replCalls, t.replErrors, t.turns, t.tokens].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      t.replErrors > t.replCalls ||
      !Number.isFinite(t.costUsd) ||
      t.costUsd < 0
    )
      throw new Error("Invalid or duplicate measured RSI trial");
    outcomes.set(t.id, t.passed);
    passed += Number(t.passed);
    calls += t.replCalls;
    errors += t.replErrors;
    turns += t.turns;
    cost += t.costUsd;
    tokens += t.tokens;
  }
  if (
    ![calls, errors, turns, tokens].every(Number.isSafeInteger) ||
    !Number.isFinite(cost)
  )
    throw new Error("Measured RSI totals overflow");
  const total = outcomes.size;
  const score: EvalScorecard = {
    gatePass: passed / total,
    replErrorRate: calls ? errors / calls : 0,
    turns: turns / total,
    cost: cost / total,
    tokensPerTask: tokens / total,
  };
  return { outcomes, passed, total, score };
}

function prepareComparison(input: RsiTrialBatch) {
  // Snapshot the reference so later edits by the caller cannot move the control during a run.
  const reference = structuredClone(input);
  const baseline = summarize(reference);
  const stamp = (b: RsiTrialBatch) =>
    JSON.stringify([
      b.suiteRevision,
      b.model,
      b.profile,
      b.harnessHead,
      b.workspaceHead,
    ]);
  const expected = stamp(reference);
  const experiment = createHash("sha256")
    .update(expected)
    .update(JSON.stringify([...baseline.outcomes]))
    .update(JSON.stringify(baseline.score))
    .digest("hex")
    .slice(0, 16);
  return {
    reference,
    experiment,
    baseline: baseline.score,
    compare(batch: RsiTrialBatch) {
      const candidate = summarize(batch);
      if (stamp(batch) !== expected || candidate.total !== baseline.total)
        throw new Error("Unmatched measured RSI batch");
      const fixed: string[] = [],
        regressed: string[] = [];
      for (const [id, wasPassing] of baseline.outcomes) {
        const nowPassing = candidate.outcomes.get(id);
        if (nowPassing === undefined)
          throw new Error("Unmatched measured RSI trial IDs");
        if (nowPassing !== wasPassing)
          (nowPassing ? fixed : regressed).push(id);
      }
      return {
        experiment,
        model: reference.model,
        profile: reference.profile,
        suiteRevision: reference.suiteRevision,
        baseline: baseline.score,
        candidate: candidate.score,
        scoreDelta: computeRsiScoreDelta(baseline.score, candidate.score),
        total: candidate.total,
        passed: candidate.passed,
        fixed,
        regressed,
      };
    },
  };
}

/** Read-only analysis; does not replace live integrity, regression or checkpoint gates. */
export function compareRsiTrials(
  reference: RsiTrialBatch,
  candidate: RsiTrialBatch,
) {
  return prepareComparison(reference).compare(candidate);
}

/** Build a host-only workflow. Runtime arguments cannot replace the suite, evaluator, or baseline. */
export function createMeasuredRsiWorkflow(
  defaults: Omit<
    RsiOptimizeInput,
    "baseline" | "evaluator" | "regressionSuite" | "beforePromotion"
  >,
  options: MeasuredRsiOptions,
): WorkflowFunctionDefinition<
  { readonly rootCauseId?: string },
  RsiOptimizeResult
> {
  const comparison = prepareComparison(options.reference);
  const { reference, baseline, experiment } = comparison;
  const evidenceKey = (p: RsiProposal) =>
    createHash("sha256")
      .update(JSON.stringify([experiment, p.targetPath, p.action, p.content]))
      .digest("hex");
  return {
    name: "rsiOptimizeMeasured",
    execute: async (ctx, input) => {
      if (
        input != null &&
        (typeof input !== "object" ||
          Array.isArray(input) ||
          Object.keys(input).some((k) => k !== "rootCauseId") ||
          (input.rootCauseId !== undefined &&
            typeof input.rootCauseId !== "string"))
      ) {
        throw new Error("Measured RSI accepts only a rootCauseId at runtime");
      }
      return executeRsiOptimize(ctx, {
        ...defaults,
        ...(input?.rootCauseId ? { rootCauseId: input.rootCauseId } : {}),
        baseline,
        beforePromotion: async (proposal, evidence) => {
          if (evidence.evidenceKey !== evidenceKey(proposal))
            throw new Error(
              "Edited candidate or changed experiment requires a new measured run",
            );
          const harnessDir = path.join(defaults.piHome, "harness");
          await checkRevisions(reference, harnessDir, defaults.workspaceDir);
          // The probe starts at HEAD, not at a user's unstaged target. Also do not commit unrelated staged work.
          const [target, staged] = await Promise.all([
            git(
              harnessDir,
              "status",
              "--porcelain",
              "--untracked-files=all",
              "--",
              proposal.targetPath,
            ),
            git(harnessDir, "diff", "--cached", "--name-only"),
          ]);
          if (target || staged)
            throw new Error(
              "Measured RSI target or Git index changed; no promotion applied",
            );
        },
        evaluator: async (probe) => {
          await checkRevisions(
            reference,
            probe.harnessProbeDir,
            probe.workspaceProbeDir,
          );
          await checkPinnedSuite(probe);
          const batch = await options.evaluate(probe);
          const evidence = comparison.compare(batch);
          return {
            evidenceKey: evidenceKey(probe.proposal),
            candidate: evidence.candidate,
            regressionPassed: evidence.passed,
            regressionTotal: evidence.total,
            observedOutcome: `Measured ${evidence.experiment}: ${evidence.passed}/${evidence.total} passed; ${evidence.fixed.length} fixed, ${evidence.regressed.length} regressed; tokens/task ${baseline.tokensPerTask} -> ${evidence.candidate.tokensPerTask}`,
          };
        },
      });
    },
  };
}
