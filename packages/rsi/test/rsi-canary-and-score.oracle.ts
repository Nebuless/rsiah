/**
 * This oracle owns `computeRsiScoreDelta` in `src/rsi-optimize.ts` and
 * `CanaryMonitor.recordTurn` / `CanaryMonitor.setRsiPaused` / `CanaryMonitor.trackPromotion`
 * in `src/canary.ts`, enforcing the Section 8.2 composite ΔS scoring formula
 * and scoped cross-session canary warning/isolation thresholds.
 *
 * ```ts
 * computeRsiScoreDelta(s, s) // → 0
 * computeRsiScoreDelta(base, betterGate) // → > 0
 * canary.recordTurn({ sessionId: "s1", namespace: "fs", replErrorCount: 10, replCallCount: 10 }) // → "ok" when scoped to ["sh"]
 * ```
 *
 * Laws:
 * - For every baseline and candidate `EvalScorecard`, `computeRsiScoreDelta`
 *   equals `0.45 * ΔGatePass - 0.25 * ΔReplErrorRate - 0.15 * (ΔTurns / max(Turns_base, 1)) - 0.15 * (ΔCost / max(Cost_base, 1e-6))`
 *   (with `0` cost ratio when both costs are `0`), is `0` on identical scorecards,
 *   and is strictly monotonic in each metric (`specs/harsi-agent-SPEC.md` §8.2).
 * - For every sequence of turn observations on a `CanaryMonitor` tracking a
 *   promotion scoped to `targetNamespaces`, paused monitors never mutate the
 *   window or trigger alerts, out-of-scope namespaces never contribute to error
 *   spikes or targeted corrections, spikes below `minTurns` do not trigger, and
 *   single-session breaches emit `"canary_warning"` without reverting or
 *   poisoning `SimStore` (`specs/harsi-agent-SPEC.md` §8.2).
 *
 * Limits: Single-session & out-of-scope canary oracle does not invoke `git revert`;
 * multi-session `git revert` + SIM logging is verified in `packages/rsi/test/rsi-e2e.test.ts`.
 */

import { mkdtempSync, rmSync } from "node:fs";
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
  computeRsiScoreDelta,
  type EvalScorecard,
} from "../src/rsi-optimize.js";
import {
  CanaryMonitor,
  type CanaryEvent,
  type CanaryTurnObservation,
} from "../src/canary.js";

// ---------------------------------------------------------------------------
// Law 1: Composite ΔS Formula & Monotonicity
// ---------------------------------------------------------------------------

interface RawScorecard {
  readonly gatePassPct: number;
  readonly replErrorPct: number;
  readonly turns: number;
  readonly costCents: number;
}

const rawScorecardArb: fc.Arbitrary<RawScorecard> = fc.record({
  gatePassPct: fc.integer({ min: 0, max: 100 }),
  replErrorPct: fc.integer({ min: 0, max: 100 }),
  turns: fc.integer({ min: 0, max: 50 }),
  costCents: fc.integer({ min: 0, max: 500 }),
});

interface ScoreHistory {
  readonly baseline: RawScorecard;
  readonly candidate: RawScorecard;
}

function toScorecard(raw: RawScorecard): EvalScorecard {
  return {
    gatePass: raw.gatePassPct / 100,
    replErrorRate: raw.replErrorPct / 100,
    turns: raw.turns,
    cost: raw.costCents / 100,
  };
}

function modelScoreDelta(baseline: EvalScorecard, candidate: EvalScorecard): number {
  const dGate = candidate.gatePass - baseline.gatePass;
  const dErr = candidate.replErrorRate - baseline.replErrorRate;
  const dTurns = (candidate.turns - baseline.turns) / Math.max(baseline.turns, 1);
  const dCost =
    baseline.cost === 0 && candidate.cost === 0
      ? 0
      : (candidate.cost - baseline.cost) / Math.max(baseline.cost, 1e-6);
  return 0.45 * dGate - 0.25 * dErr - 0.15 * dTurns - 0.15 * dCost;
}

oracleProperty({
  id: "rsi:composite-score-delta-formula",
  owns: ["src/rsi-optimize.ts#computeRsiScoreDelta"],
  law: {
    statement:
      "computeRsiScoreDelta matches the exact Section 8.2 weighted formula, returns 0 on identical scorecards (including 0-cost/0-turn edge cases), and is strictly monotonic in gatePass, replErrorRate, turns, and cost.",
    authority: "specs/harsi-agent-SPEC.md §8.2 (compose_and_gate ΔS)",
    limits: "Finite non-negative scorecards.",
  },
  histories: {
    arbitrary: fc.record({ baseline: rawScorecardArb, candidate: rawScorecardArb }),
    runs: 100,
    fixedSeeds: [42, 1337],
    states: ["identical-zero", "zero-cost-both", "positive-improvement", "regression-negative"],
    constructed: [
      {
        name: "identical-zero-cost-scorecards",
        enters: ["identical-zero", "zero-cost-both"],
        build: (): ScoreHistory => ({
          baseline: { gatePassPct: 80, replErrorPct: 10, turns: 5, costCents: 0 },
          candidate: { gatePassPct: 80, replErrorPct: 10, turns: 5, costCents: 0 },
        }),
      },
      {
        name: "strict-improvement-positive",
        enters: ["positive-improvement"],
        build: (): ScoreHistory => ({
          baseline: { gatePassPct: 50, replErrorPct: 30, turns: 10, costCents: 100 },
          candidate: { gatePassPct: 100, replErrorPct: 5, turns: 6, costCents: 50 },
        }),
      },
      {
        name: "regression-negative",
        enters: ["regression-negative"],
        build: (): ScoreHistory => ({
          baseline: { gatePassPct: 100, replErrorPct: 0, turns: 4, costCents: 50 },
          candidate: { gatePassPct: 50, replErrorPct: 40, turns: 8, costCents: 100 },
        }),
      },
    ],
  },
  resolve: (h) => ({
    baseline: toScorecard(h.baseline),
    candidate: toScorecard(h.candidate),
  }),
  model: (h) => ({
    delta: modelScoreDelta(h.baseline, h.candidate),
    identityZero: 0,
  }),
  reached: (h, _trace, expected) => {
    const out: string[] = [];
    if (
      h.baseline.gatePass === h.candidate.gatePass &&
      h.baseline.replErrorRate === h.candidate.replErrorRate &&
      h.baseline.turns === h.candidate.turns &&
      h.baseline.cost === h.candidate.cost
    ) {
      out.push("identical-zero");
    }
    if (h.baseline.cost === 0 && h.candidate.cost === 0) out.push("zero-cost-both");
    if (expected.delta > 1e-9) out.push("positive-improvement");
    if (expected.delta < -1e-9) out.push("regression-negative");
    return out;
  },
  driver: (h, observe) => {
    const delta = computeRsiScoreDelta(h.baseline, h.candidate);
    const identityZero = computeRsiScoreDelta(h.baseline, h.baseline);
    observe("score", { delta, identityZero });
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "score")?.value as
      | { delta: number; identityZero: number }
      | undefined;
    if (!obs) return violation("score", "missing score observation", "composite-score-delta-formula");
    if (!Number.isFinite(obs.delta)) {
      return violation("score", `non-finite delta: ${obs.delta}`, "composite-score-delta-formula");
    }
    if (Math.abs(obs.identityZero) > 1e-12) {
      return violation("score", `identity delta not 0: ${obs.identityZero}`, "composite-score-delta-formula");
    }
    if (Math.abs(obs.delta - expected.delta) > 1e-9) {
      return violation(
        "score",
        `delta ${obs.delta} !== expected ${expected.delta}`,
        "composite-score-delta-formula",
      );
    }
    return pass;
  },
  calibrations: [
    {
      name: "wrong-weight-on-gate-pass-is-rejected",
      law: "composite-score-delta-formula",
      history: { constructed: "strict-improvement-positive" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "score"
            ? { ...obs, value: { ...(obs.value as { delta: number; identityZero: number }), delta: -0.5 } }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: Scoped Canary Thresholds, Pause Guard & Single-Session Warning
// ---------------------------------------------------------------------------

interface CanaryScenario {
  readonly paused: boolean;
  readonly targetNamespace: "sh" | "fs";
  readonly turns: readonly {
    readonly namespace: "sh" | "fs" | "mem";
    readonly errors: number;
    readonly calls: number;
    readonly targetedCorrection: boolean;
  }[];
}

const canaryTurnArb = fc.record({
  namespace: fc.constantFrom("sh" as const, "fs" as const, "mem" as const),
  errors: fc.integer({ min: 0, max: 3 }),
  calls: fc.integer({ min: 1, max: 4 }),
  targetedCorrection: fc.boolean(),
});

const canaryScenarioArb: fc.Arbitrary<CanaryScenario> = fc.record({
  paused: fc.boolean(),
  targetNamespace: fc.constantFrom("sh" as const, "fs" as const),
  turns: fc.array(canaryTurnArb, { minLength: 1, maxLength: 8 }),
});

function modelSingleSessionCanary(s: CanaryScenario): {
  readonly finalStatus: "paused" | "ok" | "canary_warning";
  readonly windowSize: number;
  readonly scopedTurns: number;
  readonly targetedCorrections: number;
  readonly simRecordsCount: number;
} {
  if (s.paused) {
    return {
      finalStatus: "paused",
      windowSize: 0,
      scopedTurns: 0,
      targetedCorrections: 0,
      simRecordsCount: 0,
    };
  }

  const windowTurns = 6;
  const minTurns = 4;
  const errorSpikeThreshold = 0.15;
  const correctionThreshold = 3;
  const baselineErrorRate = 0.05;

  const window = s.turns.slice(-windowTurns);
  const scoped = window.filter((t) => t.namespace === s.targetNamespace);
  let calls = 0;
  let errors = 0;
  for (const t of scoped) {
    calls += t.calls;
    errors += t.errors;
  }
  const targetedCorrections = window.filter(
    (t) => t.targetedCorrection && t.namespace === s.targetNamespace,
  ).length;
  const errorRate = calls > 0 ? errors / calls : 0;
  const errorDelta = errorRate - baselineErrorRate;

  const triggered =
    (scoped.length >= minTurns && errorDelta >= errorSpikeThreshold) ||
    targetedCorrections >= correctionThreshold;

  return {
    finalStatus: triggered ? "canary_warning" : "ok",
    windowSize: window.length,
    scopedTurns: scoped.length,
    targetedCorrections,
    simRecordsCount: 0, // single-session must NEVER poison SIM
  };
}

oracleProperty({
  id: "rsi:scoped-canary-single-session-isolation",
  owns: [
    "src/canary.ts#CanaryMonitor.recordTurn",
    "src/canary.ts#CanaryMonitor.setRsiPaused",
    "src/canary.ts#CanaryMonitor.trackPromotion",
  ],
  law: {
    statement:
      "A paused CanaryMonitor returns 'paused' without mutating its window; an active monitor scopes error spikes and targeted corrections strictly to targetNamespaces, respects minTurns, and emits 'canary_warning' on single-session breaches without poisoning SimStore.",
    authority: "specs/harsi-agent-SPEC.md §8.2 (Scoped Cross-Session Canary Rollback)",
    limits: "Single-session window evaluation (minSessions=2, windowTurns=6, minTurns=4).",
  },
  histories: {
    arbitrary: canaryScenarioArb,
    runs: 60,
    fixedSeeds: [42],
    states: ["paused-noop", "out-of-scope-ignored", "single-session-warning", "healthy-ok"],
    constructed: [
      {
        name: "paused-monitor-never-mutates-window",
        enters: ["paused-noop"],
        build: (): CanaryScenario => ({
          paused: true,
          targetNamespace: "sh",
          turns: [
            { namespace: "sh", errors: 3, calls: 3, targetedCorrection: true },
            { namespace: "sh", errors: 3, calls: 3, targetedCorrection: true },
          ],
        }),
      },
      {
        name: "out-of-scope-errors-ignored",
        enters: ["out-of-scope-ignored", "healthy-ok"],
        build: (): CanaryScenario => ({
          paused: false,
          targetNamespace: "sh",
          turns: [
            { namespace: "fs", errors: 3, calls: 3, targetedCorrection: true },
            { namespace: "fs", errors: 3, calls: 3, targetedCorrection: true },
            { namespace: "fs", errors: 3, calls: 3, targetedCorrection: true },
            { namespace: "mem", errors: 3, calls: 3, targetedCorrection: true },
          ],
        }),
      },
      {
        name: "single-session-spike-warns-without-sim-poisoning",
        enters: ["single-session-warning"],
        build: (): CanaryScenario => ({
          paused: false,
          targetNamespace: "sh",
          turns: [
            { namespace: "sh", errors: 2, calls: 2, targetedCorrection: false },
            { namespace: "sh", errors: 2, calls: 2, targetedCorrection: false },
            { namespace: "sh", errors: 2, calls: 2, targetedCorrection: false },
            { namespace: "sh", errors: 2, calls: 2, targetedCorrection: false },
          ],
        }),
      },
    ],
  },
  resolve: (s) => s,
  model: (s) => modelSingleSessionCanary(s),
  reached: (s, _trace, expected) => {
    const out: string[] = [];
    if (s.paused) out.push("paused-noop");
    if (!s.paused && s.turns.some((t) => t.namespace !== s.targetNamespace) && expected.finalStatus === "ok") {
      out.push("out-of-scope-ignored");
    }
    if (expected.finalStatus === "canary_warning") out.push("single-session-warning");
    if (expected.finalStatus === "ok") out.push("healthy-ok");
    return out;
  },
  driver: async (s, observe) => {
    const piHome = mkdtempSync(path.join(tmpdir(), "harsi-canary-oracle-"));
    try {
      const events: CanaryEvent[] = [];
      const monitor = new CanaryMonitor({
        piHome,
        windowTurns: 6,
        minTurns: 4,
        minSessions: 2,
        errorSpikeThreshold: 0.15,
        targetedCorrectionThreshold: 3,
        onEvent: (e) => events.push(e),
      });
      monitor.trackPromotion({
        commitSha: "deadbeef12345678",
        rootCauseId: "rc_test",
        tier: 1,
        targetNamespaces: [s.targetNamespace],
        baselineErrorRate: 0.05,
        promotedAt: Date.now(),
      });
      if (s.paused) {
        monitor.setRsiPaused(true);
      }

      let lastResult = await monitor.recordTurn({
        sessionId: "sess-1",
        namespace: s.turns[0]!.namespace,
        replErrorCount: s.turns[0]!.errors,
        replCallCount: s.turns[0]!.calls,
        targetedCorrection: s.turns[0]!.targetedCorrection,
      });

      for (let i = 1; i < s.turns.length; i += 1) {
        const t = s.turns[i]!;
        const obs: CanaryTurnObservation = {
          sessionId: "sess-1",
          namespace: t.namespace,
          replErrorCount: t.errors,
          replCallCount: t.calls,
          targetedCorrection: t.targetedCorrection,
        };
        lastResult = await monitor.recordTurn(obs);
      }

      const simRecords = await monitor.simStore.listRecords();

      observe("canary", {
        finalStatus: lastResult.status,
        windowSize: monitor.getWindowSnapshot().length,
        scopedTurns: lastResult.windowTurnsObserved,
        targetedCorrections: lastResult.targetedCorrections,
        simRecordsCount: simRecords.length,
      });
    } finally {
      rmSync(piHome, { recursive: true, force: true });
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const actual = observations.find((o) => o.checkpoint === "canary")?.value;
    if (!actual) return violation("canary", "missing canary observation", "scoped-canary-single-session-isolation");
    return (
      differs(
        "canary",
        "scoped-canary-single-session-isolation",
        actual,
        expected,
        "CanaryMonitor evaluation disagrees with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "poisoning-sim-on-single-session-spike-is-rejected",
      law: "scoped-canary-single-session-isolation",
      history: { constructed: "single-session-spike-warns-without-sim-poisoning" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "canary"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), simRecordsCount: 1 } }
            : obs,
        ),
    },
  ],
});
