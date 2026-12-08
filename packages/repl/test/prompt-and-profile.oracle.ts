/**
 * This oracle owns `buildReplPrimer` and `previewContext` in `src/prompt-assembly.ts`
 * and `resolveModelProfile`, `computeAutoCompactThresholdTokens`, `shouldAutoCompact`,
 * and `getModelProfileConfig` in `src/model-profile.ts`.
 *
 * ```ts
 * buildReplPrimer("small", ["sh", "fs"]) === buildReplPrimer("small", ["fs", "sh"]) // → true
 * previewContext({ piHome, conversationId, modelProfile: "small" }) // → Section 4.1 order, deterministic
 * computeAutoCompactThresholdTokens(32_000, 0.75) // → 24_000
 * ```
 *
 * Laws:
 * - For every `ModelProfile` and permutation of `allowedNamespaces`,
 *   `buildReplPrimer` is invariant to namespace input order, includes all
 *   active namespaces, and emits a larger few-shot primer for `"small"` than
 *   for `"frontier"` (`specs/harsi-agent-SPEC.md` §4.1–4.2).
 * - For every `PreviewContextInput`, `previewContext` returns sections in exact
 *   Section 4.1 order (`core`, `repl-primer`, `memory-policy`,
 *   `standing-instructions`, `role`, optional `prompt-addenda`, optional
 *   `goal-state`, optional `instructions`), is 100% deterministic across calls,
 *   computes `totalTokens` as the exact sum of section tokens, and sets
 *   `cacheBoundaryIndex` to the exact count of leading cacheable sections
 *   (`specs/harsi-agent-SPEC.md` §1.3 Invariant 4, §4.1).
 * - For every `(contextWindow, thresholdRatio, estimatedTokens)` and
 *   `ModelProfileOverrides`, `computeAutoCompactThresholdTokens` rejects
 *   non-positive/non-finite/`> 1` parameters with `undefined`, `shouldAutoCompact`
 *   is monotonic in `estimatedTokens`, and explicit `null` overrides disable
 *   `maxCellsSoftWarning` and `autoCompactThresholdRatio` (`specs/harsi-agent-SPEC.md` §4.2).
 *
 * Limits: Uses a clean temporary `piHome` directory without disk harness files
 * (exercising fallback defaults and dynamic sections).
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
  buildReplPrimer,
  previewContext,
  SECTION_4_1_ORDER,
} from "../src/prompt-assembly.js";
import {
  computeAutoCompactThresholdTokens,
  getModelProfileConfig,
  resolveModelProfile,
  shouldAutoCompact,
  type ModelProfile,
} from "../src/model-profile.js";

let cachedPiHome: string | null = null;
function getPiHome(): string {
  if (cachedPiHome) return cachedPiHome;
  cachedPiHome = mkdtempSync(path.join(tmpdir(), "harsi-prompt-oracle-"));
  process.once("exit", () => {
    try {
      if (cachedPiHome) rmSync(cachedPiHome, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });
  return cachedPiHome;
}

// ---------------------------------------------------------------------------
// Law 1: Cache-Stable Prompt Assembly & Section 4.1 Ordering
// ---------------------------------------------------------------------------

interface PromptHistory {
  readonly modelProfile: ModelProfile;
  readonly namespaces: readonly string[];
  readonly notes: readonly string[];
  readonly goalStatus: "idle" | "active" | "completed" | "stopped";
  readonly activeGoal: string | null;
  readonly instructions: string | undefined;
}

const promptHistoryArb: fc.Arbitrary<PromptHistory> = fc.record({
  modelProfile: fc.constantFrom<ModelProfile>("small", "frontier"),
  namespaces: fc.uniqueArray(
    fc.constantFrom("fs", "sh", "mem", "wf", "roles", "tools", "media", "refine"),
    { minLength: 0, maxLength: 6 },
  ),
  notes: fc.array(fc.constantFrom("", "   ", "Prefer fs.grep over raw open()", "Always verify tests"), {
    minLength: 0,
    maxLength: 3,
  }),
  goalStatus: fc.constantFrom("idle" as const, "active" as const, "completed" as const, "stopped" as const),
  activeGoal: fc.constantFrom(null, "", "   ", "Ship phase 5 with green tests"),
  instructions: fc.constantFrom(undefined, "", "   ", "Keep replies concise."),
});

function modelPreview(h: PromptHistory): {
  readonly sectionNames: readonly string[];
  readonly cacheBoundarySectionIndex: number;
} {
  const names: string[] = [
    "core",
    "repl-primer",
    "memory-policy",
    "standing-instructions",
    "role",
  ];
  const hasNotes = h.notes.some((n) => n.trim().length > 0);
  if (hasNotes) names.push("prompt-addenda");
  const hasActiveGoal =
    h.goalStatus === "active" &&
    h.activeGoal !== null &&
    h.activeGoal.trim().length > 0;
  if (hasActiveGoal) names.push("goal-state");
  const hasInstructions =
    h.instructions !== undefined && h.instructions.trim().length > 0;
  if (hasInstructions) names.push("instructions");

  return { sectionNames: names, cacheBoundarySectionIndex: 4 };
}

oracleProperty({
  id: "prompt-assembly:section-order-and-cache-determinism",
  owns: [
    "src/prompt-assembly.ts#buildReplPrimer",
    "src/prompt-assembly.ts#previewContext",
  ],
  law: {
    statement:
      "buildReplPrimer is invariant to allowedNamespaces order and fuller for small vs frontier; previewContext emits exact Section 4.1 order, is deterministic across repeated calls, sums totalTokens accurately, and preserves cacheBoundaryIndex = 5.",
    authority: "specs/harsi-agent-SPEC.md §1.3 (Invariant 4) and §4.1–4.2",
    limits: "Evaluated against fallback core/memory/standing defaults.",
  },
  histories: {
    arbitrary: promptHistoryArb,
    runs: 80,
    fixedSeeds: [42, 99],
    states: ["all-8-sections", "minimal-5-sections", "small-profile", "frontier-profile"],
    constructed: [
      {
        name: "all-8-sections-small-profile",
        enters: ["all-8-sections", "small-profile"],
        build: (): PromptHistory => ({
          modelProfile: "small",
          namespaces: ["sh", "fs", "tools"],
          notes: ["Prefer fs.grep over raw open()"],
          goalStatus: "active",
          activeGoal: "Ship phase 5 with green tests",
          instructions: "Keep replies concise.",
        }),
      },
      {
        name: "minimal-5-sections-frontier-profile",
        enters: ["minimal-5-sections", "frontier-profile"],
        build: (): PromptHistory => ({
          modelProfile: "frontier",
          namespaces: [],
          notes: ["   "],
          goalStatus: "completed",
          activeGoal: "Ship phase 5 with green tests",
          instructions: "   ",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => modelPreview(h),
  reached: (h, _trace, expected) => {
    const out: string[] = [];
    if (expected.sectionNames.length === 8) out.push("all-8-sections");
    if (expected.sectionNames.length === 5) out.push("minimal-5-sections");
    if (h.modelProfile === "small") out.push("small-profile");
    if (h.modelProfile === "frontier") out.push("frontier-profile");
    return out;
  },
  driver: async (h, observe) => {
    const piHome = getPiHome();
    const primerA = buildReplPrimer(h.modelProfile, h.namespaces);
    const primerB = buildReplPrimer(h.modelProfile, [...h.namespaces].reverse());
    const smallPrimer = buildReplPrimer("small", h.namespaces);
    const frontierPrimer = buildReplPrimer("frontier", h.namespaces);

    const preview1 = await previewContext({
      piHome,
      conversationId: "conv-oracle" as never,
      modelProfile: h.modelProfile,
      allowedNamespaces: h.namespaces,
      tier1OverlayNotes: h.notes,
      activeGoal: h.activeGoal,
      goalStatus: h.goalStatus,
      instructions: h.instructions,
    });
    const preview2 = await previewContext({
      piHome,
      conversationId: "conv-oracle" as never,
      modelProfile: h.modelProfile,
      allowedNamespaces: [...h.namespaces].reverse(),
      tier1OverlayNotes: h.notes,
      activeGoal: h.activeGoal,
      goalStatus: h.goalStatus,
      instructions: h.instructions,
    });

    const sumTokens = preview1.sections.reduce((acc, s) => acc + s.tokens, 0);
    const orderIndices = preview1.sections.map((s) =>
      SECTION_4_1_ORDER.indexOf(s.name as (typeof SECTION_4_1_ORDER)[number]),
    );
    const strictlyOrdered = orderIndices.every(
      (idx, i) => idx >= 0 && (i === 0 || idx > orderIndices[i - 1]!),
    );

    observe("prompt", {
      primerOrderInvariant: primerA === primerB,
      smallLongerThanFrontier: smallPrimer.length > frontierPrimer.length,
      deterministic: JSON.stringify(preview1) === JSON.stringify(preview2),
      strictlyOrdered,
      sumMatchesTotal: sumTokens === preview1.totalTokens,
      sectionNames: preview1.sections.map((s) => s.name),
      cacheBoundarySectionIndex: preview1.cacheBoundarySectionIndex,
    });
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "prompt")?.value as
      | {
          primerOrderInvariant: boolean;
          smallLongerThanFrontier: boolean;
          deterministic: boolean;
          strictlyOrdered: boolean;
          sumMatchesTotal: boolean;
          sectionNames: string[];
          cacheBoundarySectionIndex: number;
        }
      | undefined;
    if (!obs) return violation("prompt", "missing prompt observation", "section-order-and-cache-determinism");
    if (!obs.primerOrderInvariant) {
      return violation("prompt", "buildReplPrimer changed under namespace permutation", "section-order-and-cache-determinism");
    }
    if (!obs.smallLongerThanFrontier) {
      return violation("prompt", "small primer is not richer than frontier primer", "section-order-and-cache-determinism");
    }
    if (!obs.deterministic) {
      return violation("prompt", "previewContext was non-deterministic across calls", "section-order-and-cache-determinism");
    }
    if (!obs.strictlyOrdered) {
      return violation("prompt", "sections are not in strict Section 4.1 order", "section-order-and-cache-determinism");
    }
    if (!obs.sumMatchesTotal) {
      return violation("prompt", "totalTokens does not equal sum of section tokens", "section-order-and-cache-determinism");
    }
    return (
      differs(
        "prompt",
        "section-order-and-cache-determinism",
        { sectionNames: obs.sectionNames, cacheBoundarySectionIndex: obs.cacheBoundarySectionIndex },
        expected,
        "previewContext sections/cache boundary mismatch",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "non-deterministic-preview-is-rejected",
      law: "section-order-and-cache-determinism",
      history: { constructed: "all-8-sections-small-profile" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "prompt"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), deterministic: false } }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: Model Profile & Auto-Compaction Threshold Monotonicity
// ---------------------------------------------------------------------------

interface CompactHistory {
  readonly contextWindow: number;
  readonly ratioPct: number; // 0..120 (allows testing invalid 0 and >100)
  readonly tokensA: number;
  readonly tokensB: number;
  readonly modelId: string;
  readonly disableOverrides: boolean;
}

const compactHistoryArb: fc.Arbitrary<CompactHistory> = fc.record({
  contextWindow: fc.constantFrom(-100, 0, 8192, 32768, 65536, 128000),
  ratioPct: fc.integer({ min: 0, max: 120 }),
  tokensA: fc.integer({ min: 0, max: 150000 }),
  tokensB: fc.integer({ min: 0, max: 150000 }),
  modelId: fc.constantFrom(
    "qwen2.5-coder-14b",
    "llama-3.1-8b",
    "claude-sonnet-4",
    "gpt-5.2",
    "custom-unknown-model",
  ),
  disableOverrides: fc.boolean(),
});

function modelCompact(h: CompactHistory) {
  const ratio = h.ratioPct / 100;
  const valid = h.contextWindow > 0 && ratio > 0 && ratio <= 1;
  const threshold = valid ? Math.floor(h.contextWindow * ratio) : undefined;
  const low = Math.min(h.tokensA, h.tokensB);
  const high = Math.max(h.tokensA, h.tokensB);
  return {
    threshold,
    compactLow: threshold !== undefined && low >= threshold,
    compactHigh: threshold !== undefined && high >= threshold,
  };
}

oracleProperty({
  id: "model-profile:compaction-threshold-and-overrides",
  owns: [
    "src/model-profile.ts#computeAutoCompactThresholdTokens",
    "src/model-profile.ts#shouldAutoCompact",
    "src/model-profile.ts#getModelProfileConfig",
    "src/model-profile.ts#resolveModelProfile",
  ],
  law: {
    statement:
      "computeAutoCompactThresholdTokens returns floor(contextWindow * ratio) iff contextWindow > 0 and 0 < ratio <= 1 (else undefined); shouldAutoCompact is monotonic in estimatedTokens; explicit null overrides disable small-profile guardrails.",
    authority: "specs/harsi-agent-SPEC.md §4.2 and HARS-4 small-model guardrails",
    limits: "Evaluated over finite integer context windows and percentage ratios.",
  },
  histories: {
    arbitrary: compactHistoryArb,
    runs: 100,
    fixedSeeds: [42],
    states: ["invalid-params-undefined", "triggers-compaction", "below-threshold", "null-override-disables"],
    constructed: [
      {
        name: "invalid-ratio-above-1-returns-undefined",
        enters: ["invalid-params-undefined"],
        build: (): CompactHistory => ({
          contextWindow: 32768,
          ratioPct: 110,
          tokensA: 25000,
          tokensB: 30000,
          modelId: "qwen2.5-coder-14b",
          disableOverrides: false,
        }),
      },
      {
        name: "triggers-at-75-percent-and-null-override-disables",
        enters: ["triggers-compaction", "below-threshold", "null-override-disables"],
        build: (): CompactHistory => ({
          contextWindow: 32768,
          ratioPct: 75,
          tokensA: 10000,
          tokensB: 25000,
          modelId: "qwen2.5-coder-14b",
          disableOverrides: true,
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => modelCompact(h),
  reached: (h, _trace, expected) => {
    const out: string[] = [];
    if (expected.threshold === undefined) out.push("invalid-params-undefined");
    if (expected.compactHigh) out.push("triggers-compaction");
    if (expected.threshold !== undefined && !expected.compactLow) out.push("below-threshold");
    if (h.disableOverrides) out.push("null-override-disables");
    return out;
  },
  driver: (h, observe) => {
    const ratio = h.ratioPct / 100;
    const low = Math.min(h.tokensA, h.tokensB);
    const high = Math.max(h.tokensA, h.tokensB);
    const threshold = computeAutoCompactThresholdTokens(h.contextWindow, ratio);
    const compactLow = shouldAutoCompact(low, h.contextWindow, ratio);
    const compactHigh = shouldAutoCompact(high, h.contextWindow, ratio);

    const resolved = resolveModelProfile(
      { id: h.modelId, contextWindow: h.contextWindow > 0 ? h.contextWindow : undefined },
      undefined,
      h.disableOverrides
        ? { maxCellsSoftWarning: null, autoCompactThresholdRatio: null }
        : undefined,
    );
    const smallDisabled = getModelProfileConfig("small", {
      maxCellsSoftWarning: null,
      autoCompactThresholdRatio: null,
    });

    observe("compact", {
      threshold,
      compactLow,
      compactHigh,
      monotonic: !compactLow || compactHigh,
      nullOverrideWorked:
        smallDisabled.maxCellsSoftWarning === undefined &&
        smallDisabled.autoCompactThresholdRatio === undefined &&
        (!h.disableOverrides ||
          (resolved.maxCellsSoftWarning === undefined &&
            resolved.autoCompactThresholdRatio === undefined)),
    });
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "compact")?.value as
      | {
          threshold: number | undefined;
          compactLow: boolean;
          compactHigh: boolean;
          monotonic: boolean;
          nullOverrideWorked: boolean;
        }
      | undefined;
    if (!obs) return violation("compact", "missing compact observation", "compaction-threshold-and-overrides");
    if (!obs.monotonic) {
      return violation("compact", "shouldAutoCompact is not monotonic in estimatedTokens", "compaction-threshold-and-overrides");
    }
    if (!obs.nullOverrideWorked) {
      return violation("compact", "explicit null override failed to disable guardrails", "compaction-threshold-and-overrides");
    }
    return (
      differs(
        "compact",
        "compaction-threshold-and-overrides",
        {
          threshold: obs.threshold,
          compactLow: obs.compactLow,
          compactHigh: obs.compactHigh,
        },
        expected,
        "compaction threshold calculation disagrees with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "non-monotonic-compaction-is-rejected",
      law: "compaction-threshold-and-overrides",
      history: { constructed: "triggers-at-75-percent-and-null-override-disables" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "compact"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), monotonic: false } }
            : obs,
        ),
    },
  ],
});
