/**
 * This oracle owns `trigramJaccard`, `synthesizeSkill` in `src/skill-synthesis.ts`
 * and `appendStandingEntry`, `updateStandingDocument` in `src/standing-store.ts`.
 *
 * ```ts
 * trigramJaccard(a, b) === trigramJaccard(b, a) // → always true, in [0, 1]
 * await synthesizeSkill({ piHome, slug, title, content }) // → blocks duplicates >= 0.72 and unsafe payloads
 * await appendStandingEntry(standingPath, text) // → enforces <= 20 entries, <= 2000 chars, byte-unchanged on reject
 * ```
 *
 * Laws:
 * - For every pair of strings `(a, b)`, `trigramJaccard` is reflexive (`J(a, a) === 1`),
 *   symmetric (`J(a, b) === J(b, a)`), bounded in `[0, 1]`, and case-invariant
 *   (`specs/harsi-agent-SPEC.md` §8.1).
 * - For every sequence of skill synthesis attempts (distinct, near-duplicate, or
 *   unsafe secret/injection), `synthesizeSkill` rejects unsafe payloads with
 *   `MemorySafetyError` before writing, blocks duplicates with `similarity >= 0.72`
 *   without creating a file on disk, and writes distinct safe skills
 *   (`specs/harsi-agent-SPEC.md` §8.1).
 * - For every sequence of `appendStandingEntry` operations up to and beyond the
 *   `20`-entry / `2,000`-char ceiling (and unsafe payloads), `STANDING.md` never
 *   exceeds `20` entries or `2,000` chars, and any rejected append leaves the file
 *   byte-for-byte unchanged (`specs/harsi-agent-SPEC.md` §8.1).
 *
 * Limits: Exercises temporary directories on local disk.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import { MemorySafetyError } from "../src/types.js";
import {
  DEFAULT_SKILL_DUPLICATE_THRESHOLD,
  synthesizeSkill,
  trigramJaccard,
} from "../src/skill-synthesis.js";
import {
  appendStandingEntry,
  MAX_STANDING_CHARS,
  MAX_STANDING_ENTRIES,
  StandingValidationError,
} from "../src/standing-store.js";

// ---------------------------------------------------------------------------
// Law 1: Trigram Jaccard Metric Properties
// ---------------------------------------------------------------------------

interface JaccardPair {
  readonly a: string;
  readonly b: string;
}

const textArb = fc.string({
  unit: fc.constantFrom("a", "b", "c", "d", "e", " ", "#", "*", "A", "B", "\n"),
  minLength: 0,
  maxLength: 40,
});

const jaccardArb: fc.Arbitrary<JaccardPair> = fc.record({
  a: textArb,
  b: textArb,
});

oracleProperty({
  id: "memory:trigram-jaccard-metric-laws",
  owns: ["src/skill-synthesis.ts#trigramJaccard"],
  law: {
    statement:
      "trigramJaccard(a, b) is reflexive (J(a,a)=1), symmetric (J(a,b)=J(b,a)), bounded in [0,1], and case-invariant.",
    authority: "specs/harsi-agent-SPEC.md §8.1 (SKILL.md trigram Jaccard duplicate guard)",
    limits: "Evaluated over ASCII alphanumeric, markdown punctuation, and whitespace strings.",
  },
  histories: {
    arbitrary: jaccardArb,
    runs: 120,
    fixedSeeds: [42],
    states: ["both-empty", "identical-nonempty", "disjoint", "partial-overlap"],
    constructed: [
      {
        name: "both-empty-returns-1",
        enters: ["both-empty"],
        build: (): JaccardPair => ({ a: "", b: "" }),
      },
      {
        name: "identical-nonempty-returns-1",
        enters: ["identical-nonempty"],
        build: (): JaccardPair => ({ a: "ababa", b: "ABABA" }),
      },
      {
        name: "disjoint-returns-0",
        enters: ["disjoint"],
        build: (): JaccardPair => ({ a: "aaa", b: "bbb" }),
      },
      {
        name: "partial-overlap-strictly-between-0-and-1",
        enters: ["partial-overlap"],
        build: (): JaccardPair => ({ a: "abcde", b: "abcbb" }),
      },
    ],
  },
  resolve: (h) => h,
  model: () => ({ ok: true }),
  reached: (h) => {
    const out: string[] = [];
    const j = trigramJaccard(h.a, h.b);
    if (h.a.trim() === "" && h.b.trim() === "") out.push("both-empty");
    else if (j === 1) out.push("identical-nonempty");
    else if (j === 0) out.push("disjoint");
    else out.push("partial-overlap");
    return out;
  },
  driver: (h, observe) => {
    const ab = trigramJaccard(h.a, h.b);
    const ba = trigramJaccard(h.b, h.a);
    const aa = trigramJaccard(h.a, h.a);
    const aUpper = trigramJaccard(h.a, h.a.toUpperCase());
    observe("jaccard", {
      symmetric: Math.abs(ab - ba) < 1e-12,
      reflexive: aa === 1,
      caseInvariant: aUpper === 1,
      bounded: ab >= 0 && ab <= 1 && Number.isFinite(ab),
    });
  },
  check: (_plan, observations): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "jaccard")?.value as
      | { symmetric: boolean; reflexive: boolean; caseInvariant: boolean; bounded: boolean }
      | undefined;
    if (!obs) return violation("jaccard", "missing observation", "trigram-jaccard-metric-laws");
    if (!obs.symmetric) return violation("jaccard", "trigramJaccard is not symmetric", "trigram-jaccard-metric-laws");
    if (!obs.reflexive) return violation("jaccard", "trigramJaccard(a, a) !== 1", "trigram-jaccard-metric-laws");
    if (!obs.caseInvariant) return violation("jaccard", "trigramJaccard is not case-invariant", "trigram-jaccard-metric-laws");
    if (!obs.bounded) return violation("jaccard", "trigramJaccard out of [0, 1]", "trigram-jaccard-metric-laws");
    return pass;
  },
  calibrations: [
    {
      name: "asymmetric-jaccard-is-rejected",
      law: "trigram-jaccard-metric-laws",
      history: { constructed: "partial-overlap-strictly-between-0-and-1" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "jaccard"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), symmetric: false } }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: Skill Synthesis Duplicate & Safety Gate
// ---------------------------------------------------------------------------

interface SynthHistory {
  readonly secondKind: "duplicate" | "distinct" | "secret";
}

const synthArb: fc.Arbitrary<SynthHistory> = fc.record({
  secondKind: fc.constantFrom<"duplicate" | "distinct" | "secret">("duplicate", "distinct", "secret"),
});

const SKILL_A_BODY =
  "Run pytest with -q on python unit tests and inspect stderr before proposing minimal targeted edits.";
const SKILL_DUP_BODY =
  "Run pytest with -q on python unit tests and inspect stderr before proposing minimal targeted fixes.";
const SKILL_DISTINCT_BODY =
  "Configure nginx reverse proxy TLS certificates and verify HTTP/2 ALPN negotiation via openssl s_client.";
const SKILL_SECRET_BODY =
  "Export token ghp_1234567890abcdef1234567890abcdef1234 before calling GitHub API.";

oracleProperty({
  id: "memory:skill-synthesis-duplicate-and-safety-gate",
  owns: ["src/skill-synthesis.ts#synthesizeSkill"],
  law: {
    statement:
      "synthesizeSkill writes distinct safe skills, blocks near-duplicates (similarity >= 0.72) without writing a file, and rejects secret/injection payloads with MemorySafetyError.",
    authority: "specs/harsi-agent-SPEC.md §8.1",
    limits: "Evaluated in isolated per-run temp directories.",
  },
  histories: {
    arbitrary: synthArb,
    runs: 15,
    fixedSeeds: [42],
    states: ["duplicate-blocked", "distinct-written", "secret-rejected"],
    constructed: [
      {
        name: "near-duplicate-blocked-no-file",
        enters: ["duplicate-blocked"],
        build: (): SynthHistory => ({ secondKind: "duplicate" }),
      },
      {
        name: "distinct-skill-written",
        enters: ["distinct-written"],
        build: (): SynthHistory => ({ secondKind: "distinct" }),
      },
      {
        name: "secret-payload-throws-safety-error",
        enters: ["secret-rejected"],
        build: (): SynthHistory => ({ secondKind: "secret" }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    expectedOutcome: h.secondKind,
    expectedFileExists: h.secondKind === "distinct",
  }),
  reached: (h) => {
    if (h.secondKind === "duplicate") return ["duplicate-blocked"];
    if (h.secondKind === "distinct") return ["distinct-written"];
    return ["secret-rejected"];
  },
  driver: async (h, observe) => {
    const piHome = mkdtempSync(path.join(tmpdir(), "harsi-synth-oracle-"));
    try {
      const first = await synthesizeSkill({
        piHome,
        slug: "python-test-runner",
        title: "Python Test Runner",
        content: SKILL_A_BODY,
      });
      if (!first.written) {
        throw new Error("Expected first skill to be written");
      }

      const secondSlug = "second-skill";
      const secondPath = path.join(piHome, "harness", "skills", secondSlug, "SKILL.md");
      const content =
        h.secondKind === "duplicate"
          ? SKILL_DUP_BODY
          : h.secondKind === "distinct"
            ? SKILL_DISTINCT_BODY
            : SKILL_SECRET_BODY;

      try {
        const res = await synthesizeSkill({
          piHome,
          slug: secondSlug,
          title: "Second Skill",
          content,
        });
        observe("synth", {
          outcome: res.written ? "distinct" : "duplicate",
          fileExists: existsSync(secondPath),
          similarityMeetsThreshold: res.written
            ? res.similarity < DEFAULT_SKILL_DUPLICATE_THRESHOLD
            : res.similarity >= DEFAULT_SKILL_DUPLICATE_THRESHOLD,
        });
      } catch (err) {
        if (err instanceof MemorySafetyError) {
          observe("synth", {
            outcome: "secret",
            fileExists: existsSync(secondPath),
            similarityMeetsThreshold: true,
          });
        } else {
          throw err;
        }
      }
    } finally {
      rmSync(piHome, { recursive: true, force: true });
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "synth")?.value as
      | { outcome: string; fileExists: boolean; similarityMeetsThreshold: boolean }
      | undefined;
    if (!obs) return violation("synth", "missing synth observation", "skill-synthesis-duplicate-and-safety-gate");
    if (!obs.similarityMeetsThreshold) {
      return violation("synth", "similarity threshold invariant violated", "skill-synthesis-duplicate-and-safety-gate");
    }
    return (
      differs(
        "synth",
        "skill-synthesis-duplicate-and-safety-gate",
        { outcome: obs.outcome, fileExists: obs.fileExists },
        { outcome: expected.expectedOutcome, fileExists: expected.expectedFileExists },
        "synthesizeSkill outcome or disk state mismatch",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "duplicate-written-to-disk-is-rejected",
      law: "skill-synthesis-duplicate-and-safety-gate",
      history: { constructed: "near-duplicate-blocked-no-file" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "synth"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), fileExists: true } }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 3: STANDING.md Cap (20 entries / 2,000 chars) & Atomic Reject
// ---------------------------------------------------------------------------

interface StandingHistory {
  readonly entryCount: number;
  readonly injectSecretOnLast: boolean;
}

const standingArb: fc.Arbitrary<StandingHistory> = fc.record({
  entryCount: fc.integer({ min: 1, max: 23 }),
  injectSecretOnLast: fc.boolean(),
});

oracleProperty({
  id: "memory:standing-cap-and-atomic-reject",
  owns: [
    "src/standing-store.ts#appendStandingEntry",
    "src/standing-store.ts#updateStandingDocument",
  ],
  law: {
    statement:
      "appendStandingEntry enforces <= 20 entries, <= 2,000 chars, and scanContent() clean, and leaves STANDING.md byte-for-byte unchanged whenever a write is rejected.",
    authority: "specs/harsi-agent-SPEC.md §8.1 (STANDING.md 20 entries / 2,000 chars cap)",
    limits: "Short single-line bullet entries in isolated temp files.",
  },
  histories: {
    arbitrary: standingArb,
    runs: 30,
    fixedSeeds: [42],
    states: ["within-cap", "exceeds-20-entries", "secret-rejected-unchanged"],
    constructed: [
      {
        name: "21st-entry-rejected-and-file-unchanged",
        enters: ["exceeds-20-entries"],
        build: (): StandingHistory => ({ entryCount: 21, injectSecretOnLast: false }),
      },
      {
        name: "secret-entry-rejected-and-file-unchanged",
        enters: ["within-cap", "secret-rejected-unchanged"],
        build: (): StandingHistory => ({ entryCount: 3, injectSecretOnLast: true }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => {
    const safeCount = h.injectSecretOnLast ? h.entryCount - 1 : h.entryCount;
    return {
      expectedAccepted: Math.min(safeCount, MAX_STANDING_ENTRIES),
      expectedAnyRejected: h.injectSecretOnLast || h.entryCount > MAX_STANDING_ENTRIES,
    };
  },
  reached: (h) => {
    const out: string[] = [];
    if (h.entryCount <= MAX_STANDING_ENTRIES) out.push("within-cap");
    if (h.entryCount > MAX_STANDING_ENTRIES) out.push("exceeds-20-entries");
    if (h.injectSecretOnLast) out.push("secret-rejected-unchanged");
    return out;
  },
  driver: async (h, observe) => {
    const dir = mkdtempSync(path.join(tmpdir(), "harsi-standing-oracle-"));
    const standingPath = path.join(dir, "STANDING.md");
    try {
      let accepted = 0;
      let anyRejected = false;
      let bytePreservedOnReject = true;
      let maxObservedEntries = 0;
      let maxObservedChars = 0;

      for (let i = 1; i <= h.entryCount; i += 1) {
        const before = existsSync(standingPath) ? readFileSync(standingPath, "utf8") : null;
        const isSecret = h.injectSecretOnLast && i === h.entryCount;
        const text = isSecret
          ? "Never leak ghp_1234567890abcdef1234567890abcdef1234"
          : `Standing rule number ${i}`;
        try {
          const res = await appendStandingEntry(standingPath, text);
          accepted += 1;
          maxObservedEntries = Math.max(maxObservedEntries, res.entryCount);
          maxObservedChars = Math.max(maxObservedChars, res.charCount);
        } catch (err) {
          if (err instanceof StandingValidationError) {
            anyRejected = true;
            const after = existsSync(standingPath) ? readFileSync(standingPath, "utf8") : null;
            if (after !== before) {
              bytePreservedOnReject = false;
            }
          } else {
            throw err;
          }
        }
      }

      observe("standing", {
        accepted,
        anyRejected,
        bytePreservedOnReject,
        withinCaps:
          maxObservedEntries <= MAX_STANDING_ENTRIES &&
          maxObservedChars <= MAX_STANDING_CHARS,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "standing")?.value as
      | {
          accepted: number;
          anyRejected: boolean;
          bytePreservedOnReject: boolean;
          withinCaps: boolean;
        }
      | undefined;
    if (!obs) return violation("standing", "missing observation", "standing-cap-and-atomic-reject");
    if (!obs.withinCaps) {
      return violation("standing", "STANDING.md exceeded 20 entries or 2000 chars", "standing-cap-and-atomic-reject");
    }
    if (!obs.bytePreservedOnReject) {
      return violation("standing", "rejected append mutated STANDING.md on disk", "standing-cap-and-atomic-reject");
    }
    return (
      differs(
        "standing",
        "standing-cap-and-atomic-reject",
        { accepted: obs.accepted, anyRejected: obs.anyRejected },
        { accepted: expected.expectedAccepted, anyRejected: expected.expectedAnyRejected },
        "STANDING.md acceptance/rejection count mismatch",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "mutated-file-on-reject-is-rejected",
      law: "standing-cap-and-atomic-reject",
      history: { constructed: "21st-entry-rejected-and-file-unchanged" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "standing"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), bytePreservedOnReject: false } }
            : obs,
        ),
    },
  ],
});
