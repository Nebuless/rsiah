/**
 * This oracle owns `canonicalJsonStringify`, `computeInputDigest`, and
 * `WorkflowJournal` in `src/journal.ts`, enforcing deterministic input hashing,
 * zero-duplicate replay of completed steps, divergent-replay rejection,
 * checkpoint-pause preservation, and exact cumulative cost/token accounting.
 *
 * ```ts
 * computeInputDigest({ b: 2, a: 1, c: undefined }) === computeInputDigest({ a: 1, b: 2 }) // → true
 * await journal.runStep({ runId, stepKey: "s1", input: { x: 1 }, execute }) // → replayed: false
 * await journal.runStep({ runId, stepKey: "s1", input: { x: 1 }, execute }) // → replayed: true, 0 calls
 * await journal.runStep({ runId, stepKey: "s1", input: { x: 2 }, execute }) // → throws DivergentWorkflowReplayError
 * ```
 *
 * Laws:
 * - For every JSON-like input object, `computeInputDigest` is invariant to
 *   object key order and `undefined` properties, while remaining sensitive to
 *   array order and value changes (`specs/harsi-agent-SPEC.md` §6.1).
 * - For every sequence of step executions, retries, checkpoint pauses, and
 *   replays on a `WorkflowJournal`, completed steps replay with 0 `execute()`
 *   calls, divergent inputs throw `DivergentWorkflowReplayError` with 0
 *   `execute()` calls, `PauseForCheckpointControl` preserves non-failed status,
 *   and `getRun().costUsd` / `tokensUsed` equal the exact sum over all steps
 *   (`specs/harsi-agent-SPEC.md` §6.1).
 *
 * Limits: Runs against in-memory SQLite (`:memory:`) with synchronous step
 * payloads; does not test cross-process file locking.
 */

import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Verdict,
} from "@tanstack/oracles";
import {
  canonicalJsonStringify,
  computeInputDigest,
  WorkflowJournal,
} from "../src/journal.js";
import { DivergentWorkflowReplayError } from "../src/types.js";

// ---------------------------------------------------------------------------
// Law 1: Canonical JSON & Digest Invariance
// ---------------------------------------------------------------------------

interface DigestHistory {
  readonly a: number;
  readonly b: string;
  readonly arr: readonly number[];
  readonly includeUndefined: boolean;
  readonly mutateValue: boolean;
}

const digestHistoryArb: fc.Arbitrary<DigestHistory> = fc.record({
  a: fc.integer({ min: -100, max: 100 }),
  b: fc.constantFrom("alpha", "beta", "", "with spaces"),
  arr: fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 0, maxLength: 4 }),
  includeUndefined: fc.boolean(),
  mutateValue: fc.boolean(),
});

oracleProperty({
  id: "journal:canonical-digest-invariance",
  owns: ["src/journal.ts#canonicalJsonStringify", "src/journal.ts#computeInputDigest"],
  law: {
    statement:
      "computeInputDigest is invariant under object key permutation and undefined-valued properties, and changes whenever an actual value changes.",
    authority: "specs/harsi-agent-SPEC.md §6.1 (SQLite Journal input_digest)",
    limits: "Evaluates nested JSON objects with primitives and arrays.",
  },
  histories: {
    arbitrary: digestHistoryArb,
    runs: 80,
    fixedSeeds: [42],
    states: ["reordered-equal", "undefined-stripped-equal", "mutated-different"],
    constructed: [
      {
        name: "reordered-keys-and-undefined-equal",
        enters: ["reordered-equal", "undefined-stripped-equal"],
        build: (): DigestHistory => ({
          a: 7,
          b: "alpha",
          arr: [1, 2],
          includeUndefined: true,
          mutateValue: false,
        }),
      },
      {
        name: "mutated-value-differs",
        enters: ["mutated-different"],
        build: (): DigestHistory => ({
          a: 7,
          b: "alpha",
          arr: [1, 2],
          includeUndefined: false,
          mutateValue: true,
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    samePermutedDigest: true,
    sameMutatedDigest: !h.mutateValue,
  }),
  reached: (h) => {
    const out: string[] = ["reordered-equal"];
    if (h.includeUndefined) out.push("undefined-stripped-equal");
    if (h.mutateValue) out.push("mutated-different");
    return out;
  },
  driver: (h, observe) => {
    const left: Record<string, unknown> = { a: h.a, b: h.b, nested: { arr: h.arr, flag: true } };
    const right: Record<string, unknown> = { nested: { flag: true, arr: h.arr }, b: h.b, a: h.a };
    if (h.includeUndefined) {
      right.extra = undefined;
    }
    const mutated: Record<string, unknown> = {
      a: h.mutateValue ? h.a + 1 : h.a,
      b: h.b,
      nested: { arr: h.arr, flag: true },
    };

    const dLeft = computeInputDigest(left);
    const dRight = computeInputDigest(right);
    const dMut = computeInputDigest(mutated);
    const sLeft = canonicalJsonStringify(left);
    const sRight = canonicalJsonStringify(right);

    observe("digests", {
      samePermutedDigest: dLeft === dRight && sLeft === sRight,
      sameMutatedDigest: dLeft === dMut,
      validHex: /^[0-9a-f]{64}$/.test(dLeft),
    });
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "digests")?.value as
      | { samePermutedDigest: boolean; sameMutatedDigest: boolean; validHex: boolean }
      | undefined;
    if (!obs) return violation("digests", "missing digests observation", "canonical-digest-invariance");
    if (!obs.validHex) return violation("digests", "digest is not 64-char hex sha256", "canonical-digest-invariance");
    return (
      differs(
        "digests",
        "canonical-digest-invariance",
        {
          samePermutedDigest: obs.samePermutedDigest,
          sameMutatedDigest: obs.sameMutatedDigest,
        },
        expected,
        "canonical digest invariance violated",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "key-order-sensitivity-is-rejected",
      law: "canonical-digest-invariance",
      history: { constructed: "reordered-keys-and-undefined-equal" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "digests"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), samePermutedDigest: false } }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: Stateful WorkflowJournal Replay, Divergence & Accounting
// ---------------------------------------------------------------------------

type StepOp =
  | { readonly type: "run-ok"; readonly stepKey: string; readonly inputVal: number; readonly outVal: string; readonly costCents: number; readonly tokens: number }
  | { readonly type: "run-fail"; readonly stepKey: string; readonly inputVal: number }
  | { readonly type: "pause-checkpoint"; readonly stepKey: string; readonly inputVal: number }
  | { readonly type: "replay-reordered"; readonly stepKey: string; readonly inputVal: number };

const stepKeyArb = fc.constantFrom("s1", "s2", "s3");

const stepOpArb: fc.Arbitrary<StepOp> = fc.oneof(
  fc.record({
    type: fc.constant("run-ok" as const),
    stepKey: stepKeyArb,
    inputVal: fc.integer({ min: 1, max: 3 }),
    outVal: fc.constantFrom("ok-a", "ok-b", "ok-c"),
    costCents: fc.integer({ min: 0, max: 50 }),
    tokens: fc.integer({ min: 0, max: 500 }),
  }),
  fc.record({
    type: fc.constant("run-fail" as const),
    stepKey: stepKeyArb,
    inputVal: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({
    type: fc.constant("pause-checkpoint" as const),
    stepKey: stepKeyArb,
    inputVal: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({
    type: fc.constant("replay-reordered" as const),
    stepKey: stepKeyArb,
    inputVal: fc.integer({ min: 1, max: 3 }),
  }),
);

interface JournalModelStep {
  inputVal: number;
  status: "running" | "completed" | "failed";
  output: string | null;
  costCents: number;
  tokens: number;
}

interface StepOutcomeSummary {
  readonly kind: "completed" | "divergent" | "failed" | "paused";
  readonly replayed: boolean;
  readonly executedCalls: number;
  readonly value?: string | null;
}

function modelJournalSequence(ops: readonly StepOp[]): {
  readonly outcomes: readonly StepOutcomeSummary[];
  readonly totalCostCents: number;
  readonly totalTokens: number;
  readonly statuses: Record<string, string>;
} {
  const steps = new Map<string, JournalModelStep>();
  const outcomes: StepOutcomeSummary[] = [];

  for (const op of ops) {
    const existing = steps.get(op.stepKey);
    if (existing && existing.inputVal !== op.inputVal) {
      outcomes.push({ kind: "divergent", replayed: false, executedCalls: 0 });
      continue;
    }
    if (existing && existing.status === "completed") {
      outcomes.push({
        kind: "completed",
        replayed: true,
        executedCalls: 0,
        value: existing.output,
      });
      continue;
    }

    if (!existing) {
      steps.set(op.stepKey, {
        inputVal: op.inputVal,
        status: "running",
        output: null,
        costCents: 0,
        tokens: 0,
      });
    }

    if (op.type === "run-ok" || op.type === "replay-reordered") {
      const outVal = op.type === "run-ok" ? op.outVal : "reordered-fresh";
      const costCents = op.type === "run-ok" ? op.costCents : 10;
      const tokens = op.type === "run-ok" ? op.tokens : 25;
      steps.set(op.stepKey, {
        inputVal: op.inputVal,
        status: "completed",
        output: outVal,
        costCents,
        tokens,
      });
      outcomes.push({
        kind: "completed",
        replayed: false,
        executedCalls: 1,
        value: outVal,
      });
    } else if (op.type === "run-fail") {
      const prev = steps.get(op.stepKey)!;
      steps.set(op.stepKey, {
        ...prev,
        status: "failed",
      });
      outcomes.push({ kind: "failed", replayed: false, executedCalls: 1 });
    } else {
      // pause-checkpoint: keeps non-failed status
      outcomes.push({ kind: "paused", replayed: false, executedCalls: 1 });
    }
  }

  let totalCostCents = 0;
  let totalTokens = 0;
  const statuses: Record<string, string> = {};
  for (const [k, s] of [...steps.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    totalCostCents += s.costCents;
    totalTokens += s.tokens;
    statuses[k] = s.status;
  }

  return { outcomes, totalCostCents, totalTokens, statuses };
}

oracleProperty({
  id: "journal:zero-duplicate-replay-and-accounting",
  owns: [
    "src/journal.ts#WorkflowJournal.runStep",
    "src/journal.ts#WorkflowJournal.upsertStepState",
    "src/journal.ts#WorkflowJournal.recomputeRunTotals",
    "src/journal.ts#WorkflowJournal.createOrResumeRun",
    "src/journal.ts#WorkflowJournal.getRun",
    "src/journal.ts#WorkflowJournal.getStep",
    "src/journal.ts#WorkflowJournal.listSteps",
  ],
  law: {
    statement:
      "For every sequence of workflow step runs, retries, checkpoint pauses, and replays, completed steps replay with 0 execute() calls, divergent inputs throw DivergentWorkflowReplayError with 0 execute() calls, checkpoint pauses preserve status, and run totals equal exact sums over steps.",
    authority: "specs/harsi-agent-SPEC.md §6.1 (Workflow Engine SQLite Journal)",
    limits: "Uses in-memory SQLite (:memory:) with integer cent costs to avoid FP drift.",
  },
  histories: {
    arbitrary: fc.array(stepOpArb, { minLength: 1, maxLength: 8 }),
    runs: 80,
    fixedSeeds: [42, 777],
    states: ["replayed-zero-calls", "divergent-rejected", "failed-then-retried", "checkpoint-preserved"],
    constructed: [
      {
        name: "complete-then-replay-reordered-and-diverge",
        enters: ["replayed-zero-calls", "divergent-rejected"],
        build: (): StepOp[] => [
          { type: "run-ok", stepKey: "s1", inputVal: 1, outVal: "ok-a", costCents: 15, tokens: 120 },
          { type: "replay-reordered", stepKey: "s1", inputVal: 1 },
          { type: "run-ok", stepKey: "s1", inputVal: 2, outVal: "ok-b", costCents: 5, tokens: 50 },
        ],
      },
      {
        name: "fail-then-retry-succeeds",
        enters: ["failed-then-retried"],
        build: (): StepOp[] => [
          { type: "run-fail", stepKey: "s2", inputVal: 1 },
          { type: "run-ok", stepKey: "s2", inputVal: 1, outVal: "ok-c", costCents: 20, tokens: 200 },
        ],
      },
      {
        name: "checkpoint-pause-stays-running",
        enters: ["checkpoint-preserved"],
        build: (): StepOp[] => [
          { type: "pause-checkpoint", stepKey: "s3", inputVal: 1 },
        ],
      },
    ],
  },
  resolve: (ops) => ops,
  model: (ops) => modelJournalSequence(ops),
  reached: (_ops, _trace, expected) => {
    const out: string[] = [];
    if (expected.outcomes.some((o) => o.replayed)) out.push("replayed-zero-calls");
    if (expected.outcomes.some((o) => o.kind === "divergent")) out.push("divergent-rejected");
    if (
      expected.outcomes.some((o) => o.kind === "failed") &&
      expected.outcomes.some((o) => o.kind === "completed" && !o.replayed)
    ) {
      out.push("failed-then-retried");
    }
    if (expected.outcomes.some((o) => o.kind === "paused")) out.push("checkpoint-preserved");
    return out;
  },
  driver: async (ops, observe) => {
    const journal = new WorkflowJournal(":memory:");
    try {
      journal.createOrResumeRun({ runId: "run-1", workflowName: "oracle-wf" });
      const outcomes: StepOutcomeSummary[] = [];

      for (const op of ops) {
        let calls = 0;
        const input =
          op.type === "replay-reordered"
            ? { tag: "fixed", v: op.inputVal, extra: undefined }
            : { v: op.inputVal, tag: "fixed" };

        try {
          const res = await journal.runStep<string>({
            runId: "run-1",
            stepKey: op.stepKey,
            kind: "agent",
            input,
            execute: async () => {
              calls += 1;
              if (op.type === "run-fail") {
                throw new Error("boom");
              }
              if (op.type === "pause-checkpoint") {
                const err = new Error("paused");
                err.name = "PauseForCheckpointControl";
                throw err;
              }
              return {
                value: op.type === "run-ok" ? op.outVal : "reordered-fresh",
                costUsd: (op.type === "run-ok" ? op.costCents : 10) / 100,
                tokensUsed: op.type === "run-ok" ? op.tokens : 25,
              };
            },
          });
          outcomes.push({
            kind: "completed",
            replayed: res.replayed,
            executedCalls: calls,
            value: res.value,
          });
        } catch (err) {
          if (err instanceof DivergentWorkflowReplayError) {
            outcomes.push({ kind: "divergent", replayed: false, executedCalls: calls });
          } else if (err instanceof Error && err.name === "PauseForCheckpointControl") {
            outcomes.push({ kind: "paused", replayed: false, executedCalls: calls });
          } else {
            outcomes.push({ kind: "failed", replayed: false, executedCalls: calls });
          }
        }
      }

      const run = journal.getRun("run-1")!;
      const statuses: Record<string, string> = {};
      for (const step of journal.listSteps("run-1").sort((a, b) => a.stepKey.localeCompare(b.stepKey))) {
        statuses[step.stepKey] = step.status;
      }

      observe("journal", {
        outcomes,
        totalCostCents: Math.round(run.costUsd * 100),
        totalTokens: run.tokensUsed,
        statuses,
      });
    } finally {
      journal.close();
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const actual = observations.find((o) => o.checkpoint === "journal")?.value;
    if (!actual) return violation("journal", "missing journal observation", "zero-duplicate-replay-and-accounting");
    return (
      differs(
        "journal",
        "zero-duplicate-replay-and-accounting",
        actual,
        expected,
        "WorkflowJournal state/replay disagrees with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "duplicate-execute-call-on-replay-is-rejected",
      law: "zero-duplicate-replay-and-accounting",
      history: { constructed: "complete-then-replay-reordered-and-diverge" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "journal") return obs;
          const val = obs.value as {
            outcomes: StepOutcomeSummary[];
            totalCostCents: number;
            totalTokens: number;
            statuses: Record<string, string>;
          };
          return {
            ...obs,
            value: {
              ...val,
              outcomes: val.outcomes.map((o, idx) =>
                idx === 1 ? { ...o, executedCalls: 1 } : o,
              ),
            },
          };
        }),
    },
  ],
});
