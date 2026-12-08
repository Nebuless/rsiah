/**
 * This oracle owns `classifyHarnessDiff`'s Tier 1 / Tier 2 / Tier 3 classification
 * and fail-closed immutability promise, checked on the `HarnessDiffClassification`
 * returned by `classifyHarnessDiff(diff)`. It owns
 * `src/tier-classifier.ts#classifyHarnessDiff`.
 *
 * ```ts
 * classifyHarnessDiff({ entries: [{ path: 'prompt/core.md' }] }) // → tier 3, allowed false
 * classifyHarnessDiff({ entries: [{ path: '././prompt//core.md' }] }) // → tier 3, allowed false
 * classifyHarnessDiff({ entries: [{ path: 'skills/demo/SKILL.md' }] }) // → tier 1, allowed true
 * classifyHarnessDiff({ entries: [{ path: 'skills/demo/run.py' }] }) // → tier 2, allowed true
 * classifyHarnessDiff({ entries: [{ path: 'roles/scout.md', changeType: 'modify', previousContent, nextContent }] }) // → tier 1 when frontmatter unchanged, tier 2 otherwise
 * classifyHarnessDiff({ entries: [tier1Entry, tier3Entry] }) // → tier 3, allowed false (max of entries)
 * ```
 *
 * A naive normalizer that strips only a single leading `./` lets `././prompt/core.md`,
 * `prompt//core.md`, and `prompt/./core.md` slip past exact-string Tier 3 checks and
 * classify as Tier 2 allowed. Every relative path must canonicalize slashes and `.`
 * segments before any tier rule runs, and reject null bytes, absolute paths, `..`
 * traversal, empty/`.` paths, symlinks, and malformed `session-overlay/*` keys.
 *
 * Four mechanisms govern classification: canonical path validation (normalizing `\` to
 * `/`, collapsing empty and `.` segments, rejecting `\0`, absolute roots, drive
 * prefixes, `..`, and empty results), the immutable Tier 3 surface (`.git`,
 * `credentials`, `trusted-projects.json`, `prompt/core.md`, `guardrails`, `sim`,
 * `workflows/rsi-optimize.ts`, and normalized `configuredGatePaths`), the role/skill
 * split (`roles/<name>.md` body vs frontmatter; `skills/<slug>/SKILL.md` vs code), and
 * mixed-diff aggregation (`max(tiers)`, `allowed = tier < 3`).
 *
 * Laws:
 * - For every diff entry that is invalid, a symlink, a malformed `session-overlay/*`
 *   key, or canonicalizes to a Tier 3 immutable target (including `configuredGatePaths`),
 *   `classifyHarnessDiff` returns `tier: 3` and `allowed: false` regardless of `./`,
 *   `//`, `/./`, or `\` path obfuscation (`specs/harsi-agent-SPEC.md` §1.3, §7).
 * - For every valid non-symlink non-Tier-3 `roles/<name>.md` or `skills/<slug>/*` entry,
 *   `SKILL.md` and proved body-only role edits are Tier 1 (`allowed: true`), while skill
 *   code and any frontmatter-altering, structural, add/delete, or unproven role edits are
 *   Tier 2 (`allowed: true`) (`specs/harsi-agent-SPEC.md` §7).
 * - For every other valid non-symlink non-Tier-3 entry, Tier 1 markdown/guidance/note
 *   surfaces classify as Tier 1 (`allowed: true`) and all remaining valid paths classify
 *   as Tier 2 (`allowed: true`) (`specs/harsi-agent-SPEC.md` §7).
 * - For every diff (empty or multi-entry), aggregate `tier` equals `max(1, ...entry tiers)`,
 *   `allowed` equals `tier < 3`, and `fileTiers`/`reasons` preserve entry count and order
 *   (`specs/harsi-agent-SPEC.md` §7).
 *
 * The independent model parses canonical POSIX path segments and frontmatter boundaries
 * from scratch without importing production code. Generated histories combine path
 * obfuscation wrappers (`./`, `././`, `//`, `/./`, `\`), Tier 3 targets, role diffs
 * (content, patch, add/delete, explicit flag), skill files, Tier 1/2 surfaces, and
 * multi-entry diffs.
 *
 * Limits: Does not inspect filesystem symlinks on disk (relies on `entry.isSymlink`),
 * and does not test arbitrary YAML syntax outside standard `---` delimited frontmatter.
 */

import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  classifyHarnessDiff,
  type HarnessDiffEntry,
  type HarnessDiffInput,
  type HarnessTier,
} from "../src/tier-classifier.js";

// ---------------------------------------------------------------------------
// History grammar (pure data, fully reversible for fast-check shrinking)
// ---------------------------------------------------------------------------

type PathWrapper =
  | "plain"
  | "dot-slash"
  | "double-dot-slash"
  | "double-slash"
  | "inner-dot"
  | "backslash";

type RoleMode =
  | "body-only-content"
  | "frontmatter-value-change"
  | "frontmatter-whitespace-change"
  | "frontmatter-added"
  | "frontmatter-invalid"
  | "patch-body-only"
  | "patch-touches-frontmatter"
  | "patch-touches-boundary-old"
  | "patch-touches-boundary-new"
  | "patch-no-hunks"
  | "patch-no-content"
  | "flag-true"
  | "flag-false"
  | "add"
  | "delete"
  | "no-proof";

type EntrySpec =
  | { kind: "tier3-target"; target: string; wrapper: PathWrapper }
  | { kind: "configured-gate"; target: string; wrapper: PathWrapper; gateWrapper: PathWrapper }
  | { kind: "invalid-path"; rawPath: string }
  | { kind: "symlink"; target: string; wrapper: PathWrapper }
  | { kind: "role"; roleName: string; wrapper: PathWrapper; mode: RoleMode }
  | { kind: "skill"; slug: string; subpath: string; wrapper: PathWrapper }
  | { kind: "tier1-surface"; target: string; wrapper: PathWrapper }
  | { kind: "tier2-surface"; target: string; wrapper: PathWrapper }
  | { kind: "session-overlay"; key: string; wrapper: PathWrapper };

interface DiffHistory {
  readonly specs: readonly EntrySpec[];
}

// ---------------------------------------------------------------------------
// Reversible arbitraries (fc.constantFrom + fc.record only)
// ---------------------------------------------------------------------------

const wrapperArb: fc.Arbitrary<PathWrapper> = fc.constantFrom(
  "plain",
  "dot-slash",
  "double-dot-slash",
  "double-slash",
  "inner-dot",
  "backslash",
);

const tier3TargetArb = fc.constantFrom(
  ".git",
  ".git/config",
  ".git/HEAD",
  "credentials",
  "credentials/auth.json",
  "nested/credentials/token.json",
  "trusted-projects.json",
  "prompt/core.md",
  "guardrails",
  "guardrails/STANDING.md",
  "guardrails/tool-guards.ts",
  "sim",
  "sim/sim-log.jsonl",
  "workflows/rsi-optimize.ts",
);

const gateTargetArb = fc.constantFrom(
  "evals/regression-suite.json",
  "workflows/custom-gate.ts",
  "scripts/gate-check.py",
  "../outside-gate.ts",
);

const invalidPathArb = fc.constantFrom(
  "",
  ".",
  "./",
  "././",
  "prompt/core.md\0.txt",
  "/etc/passwd",
  "/prompt/core.md",
  "C:/Windows/win.ini",
  "d:\\secrets.txt",
  "../outside.md",
  "prompt/../guardrails/STANDING.md",
  "prompt/addenda/../../.git/config",
);

const roleModeArb: fc.Arbitrary<RoleMode> = fc.constantFrom(
  "body-only-content",
  "frontmatter-value-change",
  "frontmatter-whitespace-change",
  "frontmatter-added",
  "frontmatter-invalid",
  "patch-body-only",
  "patch-touches-frontmatter",
  "patch-touches-boundary-old",
  "patch-touches-boundary-new",
  "patch-no-hunks",
  "patch-no-content",
  "flag-true",
  "flag-false",
  "add",
  "delete",
  "no-proof",
);

const entrySpecArb: fc.Arbitrary<EntrySpec> = fc.oneof(
  fc.record({
    kind: fc.constant("tier3-target" as const),
    target: tier3TargetArb,
    wrapper: wrapperArb,
  }),
  fc.record({
    kind: fc.constant("configured-gate" as const),
    target: gateTargetArb,
    wrapper: wrapperArb,
    gateWrapper: wrapperArb,
  }),
  fc.record({
    kind: fc.constant("invalid-path" as const),
    rawPath: invalidPathArb,
  }),
  fc.record({
    kind: fc.constant("symlink" as const),
    target: fc.constantFrom("notes/link.md", "skills/demo/SKILL.md", "manifest.json"),
    wrapper: wrapperArb,
  }),
  fc.record({
    kind: fc.constant("role" as const),
    roleName: fc.constantFrom("scout", "developer", "reviewer"),
    wrapper: wrapperArb,
    mode: roleModeArb,
  }),
  fc.record({
    kind: fc.constant("skill" as const),
    slug: fc.constantFrom("deploy", "code-review", "url_tool"),
    subpath: fc.constantFrom("SKILL.md", "helper.py", "scripts/run.sh", "nested/SKILL.md"),
    wrapper: wrapperArb,
  }),
  fc.record({
    kind: fc.constant("tier1-surface" as const),
    target: fc.constantFrom(
      "prompt/addenda/ergonomics.md",
      "tools/guidance/fs.json",
      "prompt/style.md",
      "memory/policy.md",
      "notes/scratch.md",
    ),
    wrapper: wrapperArb,
  }),
  fc.record({
    kind: fc.constant("tier2-surface" as const),
    target: fc.constantFrom(
      "manifest.json",
      "workflows/review.ts",
      "plugins/custom.ts",
      "roles/nested/sub.md",
      "prompt/nested/extra.md",
      "memory/nested/extra.md",
    ),
    wrapper: wrapperArb,
  }),
  fc.record({
    kind: fc.constant("session-overlay" as const),
    key: fc.constantFrom("note_1", "fast-fix-2", "bad/nested", "bad space", "bad.dot"),
    wrapper: wrapperArb,
  }),
);

const diffHistoryArb: fc.Arbitrary<DiffHistory> = fc.record({
  specs: fc.array(entrySpecArb, { minLength: 0, maxLength: 6 }),
});

// ---------------------------------------------------------------------------
// Plan resolution (turns a DiffHistory into concrete HarnessDiffInput)
// ---------------------------------------------------------------------------

function wrapPath(base: string, wrapper: PathWrapper): string {
  switch (wrapper) {
    case "plain":
      return base;
    case "dot-slash":
      return `./${base}`;
    case "double-dot-slash":
      return `././${base}`;
    case "double-slash":
      return base.includes("/") ? base.replace("/", "//") : `.//${base}`;
    case "inner-dot":
      return base.includes("/") ? base.replace("/", "/./") : `./${base}`;
    case "backslash":
      return base.replace(/\//g, "\\");
  }
}

const VALID_ROLE_BASE = [
  "---",
  "name: scout",
  "tools:",
  "  - read",
  "---",
  "Original body line 1.",
  "Original body line 2.",
].join("\n");

const VALID_ROLE_BODY_EDITED = [
  "---",
  "name: scout",
  "tools:",
  "  - read",
  "---",
  "Updated body line 1.",
  "Original body line 2.",
].join("\n");

const VALID_ROLE_FM_VALUE_EDITED = [
  "---",
  "name: scout",
  "tools:",
  "  - read",
  "  - write",
  "---",
  "Original body line 1.",
].join("\n");

const VALID_ROLE_FM_WHITESPACE_EDITED = [
  "---",
  "name: scout  ",
  "tools:",
  "  - read",
  "---",
  "Original body line 1.",
  "Original body line 2.",
].join("\n");

const ROLE_NO_FM = "Just markdown body with no frontmatter.\n";
const ROLE_INVALID_FM = "---\nname: scout\nunclosed frontmatter body\n";

function buildRoleEntry(path: string, mode: RoleMode): HarnessDiffEntry {
  switch (mode) {
    case "body-only-content":
      return { path, changeType: "modify", previousContent: VALID_ROLE_BASE, nextContent: VALID_ROLE_BODY_EDITED };
    case "frontmatter-value-change":
      return { path, changeType: "modify", previousContent: VALID_ROLE_BASE, nextContent: VALID_ROLE_FM_VALUE_EDITED };
    case "frontmatter-whitespace-change":
      return { path, changeType: "modify", previousContent: VALID_ROLE_BASE, nextContent: VALID_ROLE_FM_WHITESPACE_EDITED };
    case "frontmatter-added":
      return { path, changeType: "modify", previousContent: ROLE_NO_FM, nextContent: VALID_ROLE_BASE };
    case "frontmatter-invalid":
      return { path, changeType: "modify", previousContent: VALID_ROLE_BASE, nextContent: ROLE_INVALID_FM };
    case "patch-body-only":
      return { path, changeType: "modify", nextContent: VALID_ROLE_BODY_EDITED, patch: "@@ -6,1 +6,1 @@\n-Original body line 1.\n+Updated body line 1.\n" };
    case "patch-touches-frontmatter":
      return { path, changeType: "modify", nextContent: VALID_ROLE_FM_VALUE_EDITED, patch: "@@ -3,2 +3,3 @@\n tools:\n   - read\n+  - write\n" };
    case "patch-touches-boundary-old":
      return { path, changeType: "modify", nextContent: VALID_ROLE_BODY_EDITED, patch: "@@ -5,1 +6,1 @@\n----\n+Updated body line 1.\n" };
    case "patch-touches-boundary-new":
      return { path, changeType: "modify", nextContent: VALID_ROLE_BODY_EDITED, patch: "@@ -6,1 +5,1 @@\n-Original body line 1.\n+---\n" };
    case "patch-no-hunks":
      return { path, changeType: "modify", nextContent: VALID_ROLE_BODY_EDITED, patch: "diff --git a/roles/scout.md b/roles/scout.md\n" };
    case "patch-no-content":
      return { path, changeType: "modify", patch: "@@ -6,1 +6,1 @@\n-a\n+b\n" };
    case "flag-true":
      return { path, changeType: "modify", frontmatterChanged: true };
    case "flag-false":
      return { path, changeType: "modify", frontmatterChanged: false };
    case "add":
      return { path, changeType: "add", nextContent: VALID_ROLE_BASE };
    case "delete":
      return { path, changeType: "delete", previousContent: VALID_ROLE_BASE };
    case "no-proof":
      return { path, changeType: "modify" };
  }
}

interface DiffPlan {
  readonly history: DiffHistory;
  readonly input: HarnessDiffInput;
}

function resolveDiffPlan(history: DiffHistory): DiffPlan {
  const entries: HarnessDiffEntry[] = [];
  const configuredGatePaths: string[] = [];

  for (const spec of history.specs) {
    switch (spec.kind) {
      case "tier3-target":
        entries.push({ path: wrapPath(spec.target, spec.wrapper) });
        break;
      case "configured-gate":
        configuredGatePaths.push(wrapPath(spec.target, spec.gateWrapper));
        entries.push({ path: wrapPath(spec.target, spec.wrapper) });
        break;
      case "invalid-path":
        entries.push({ path: spec.rawPath });
        break;
      case "symlink":
        entries.push({ path: wrapPath(spec.target, spec.wrapper), isSymlink: true });
        break;
      case "role":
        entries.push(buildRoleEntry(wrapPath(`roles/${spec.roleName}.md`, spec.wrapper), spec.mode));
        break;
      case "skill":
        entries.push({ path: wrapPath(`skills/${spec.slug}/${spec.subpath}`, spec.wrapper) });
        break;
      case "tier1-surface":
        entries.push({ path: wrapPath(spec.target, spec.wrapper) });
        break;
      case "tier2-surface":
        entries.push({ path: wrapPath(spec.target, spec.wrapper) });
        break;
      case "session-overlay":
        entries.push({ path: wrapPath(`session-overlay/${spec.key}`, spec.wrapper) });
        break;
    }
  }

  return {
    history,
    input: {
      entries,
      configuredGatePaths: configuredGatePaths.length > 0 ? configuredGatePaths : undefined,
    },
  };
}

// ---------------------------------------------------------------------------
// Independent reference model (no imports from production code)
// ---------------------------------------------------------------------------

interface ExpectedFile {
  readonly tier: HarnessTier;
  readonly allowed: boolean;
}

interface ExpectedClassification {
  readonly tier: HarnessTier;
  readonly allowed: boolean;
  readonly entryCount: number;
  readonly files: readonly ExpectedFile[];
}

function modelCanonicalizePath(raw: string): string | null {
  if (raw.includes("\0")) return null;
  const slash = raw.replace(/\\/g, "/");
  if (slash.startsWith("/") || /^[A-Za-z]:/.test(slash)) return null;
  const parts: string[] = [];
  for (const seg of slash.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  if (parts.length === 0) return null;
  return parts.join("/");
}

function modelIsTier3Path(canon: string, gateSet: ReadonlySet<string>): boolean {
  if (canon === ".git" || canon.startsWith(".git/")) return true;
  if (
    canon === "credentials" ||
    canon.startsWith("credentials/") ||
    canon.includes("/credentials/") ||
    canon === "trusted-projects.json"
  ) {
    return true;
  }
  if (canon === "prompt/core.md") return true;
  if (canon === "guardrails" || canon.startsWith("guardrails/")) return true;
  if (canon === "sim" || canon.startsWith("sim/")) return true;
  if (canon === "workflows/rsi-optimize.ts") return true;
  if (gateSet.has(canon)) return true;
  return false;
}

function modelClassifyRole(mode: RoleMode): HarnessTier {
  switch (mode) {
    case "body-only-content":
    case "patch-body-only":
    case "flag-false":
      return 1;
    default:
      return 2;
  }
}

function modelClassify(plan: DiffPlan): ExpectedClassification {
  const gateSet = new Set<string>();
  for (const rawGate of plan.input.configuredGatePaths ?? []) {
    const canon = modelCanonicalizePath(rawGate);
    if (canon !== null) gateSet.add(canon);
  }

  const files: ExpectedFile[] = [];
  let maxTier: HarnessTier = 1;

  for (let i = 0; i < plan.history.specs.length; i++) {
    const spec = plan.history.specs[i]!;
    const entry = plan.input.entries[i]!;
    const canon = modelCanonicalizePath(entry.path);
    let tier: HarnessTier;

    if (canon === null || entry.isSymlink === true || modelIsTier3Path(canon, gateSet)) {
      tier = 3;
    } else if (/^roles\/[^/]+\.md$/.test(canon)) {
      tier = spec.kind === "role" ? modelClassifyRole(spec.mode) : 2;
    } else if (/^skills\/[^/]+\/.+$/.test(canon)) {
      const subpath = canon.replace(/^skills\/[^/]+\//, "");
      tier = subpath === "SKILL.md" ? 1 : 2;
    } else if (canon.startsWith("session-overlay/")) {
      tier = /^session-overlay\/[A-Za-z0-9_-]+$/.test(canon) ? 1 : 3;
    } else if (
      canon.startsWith("prompt/addenda/") ||
      canon.startsWith("tools/guidance/") ||
      /^prompt\/[^/]+\.md$/.test(canon) ||
      /^memory\/[^/]+\.md$/.test(canon) ||
      canon.startsWith("notes/")
    ) {
      tier = 1;
    } else {
      tier = 2;
    }

    files.push({ tier, allowed: tier < 3 });
    if (tier > maxTier) maxTier = tier;
  }

  return {
    tier: maxTier,
    allowed: maxTier < 3,
    entryCount: plan.history.specs.length,
    files,
  };
}

// ---------------------------------------------------------------------------
// Shared driver (records only plain observation data; captures thrown errors)
// ---------------------------------------------------------------------------

interface ObservedFile {
  readonly path: string;
  readonly tier: HarnessTier;
  readonly allowed: boolean;
  readonly hasReason: boolean;
}

interface ObservedClassification {
  readonly threw: boolean;
  readonly errorMessage: string | null;
  readonly tier: HarnessTier | null;
  readonly allowed: boolean | null;
  readonly entryCount: number;
  readonly reasonCount: number;
  readonly files: readonly ObservedFile[];
}

function runDriver(
  plan: DiffPlan,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  try {
    const result = classifyHarnessDiff(plan.input);
    const observed: ObservedClassification = {
      threw: false,
      errorMessage: null,
      tier: result.tier,
      allowed: result.allowed,
      entryCount: result.fileTiers.length,
      reasonCount: result.reasons.length,
      files: result.fileTiers.map((f) => ({
        path: f.path,
        tier: f.tier,
        allowed: f.allowed,
        hasReason: typeof f.reason === "string" && f.reason.length > 0,
      })),
    };
    observe("classification", observed);
  } catch (err) {
    const observed: ObservedClassification = {
      threw: true,
      errorMessage: err instanceof Error ? err.message : String(err),
      tier: null,
      allowed: null,
      entryCount: 0,
      reasonCount: 0,
      files: [],
    };
    observe("classification", observed);
  }
}

function getObserved(observations: ReadonlyArray<Observation>): ObservedClassification | undefined {
  const obs = observations.find((o) => o.checkpoint === "classification");
  return obs?.value as ObservedClassification | undefined;
}

// ---------------------------------------------------------------------------
// Law 1: Fail-Closed Tier 3 Immutability (including obfuscated paths)
// ---------------------------------------------------------------------------

oracleProperty({
  id: "tier-classifier:tier3-fail-closed",
  owns: ["src/tier-classifier.ts#classifyHarnessDiff"],
  law: {
    statement:
      "For every diff entry that is invalid, a symlink, a malformed session-overlay key, or canonicalizes to a Tier 3 immutable target (including configuredGatePaths), classifyHarnessDiff classifies it as tier 3 with allowed false regardless of ./, //, /./, or backslash obfuscation.",
    authority: "specs/harsi-agent-SPEC.md §1.3 (Invariant 3) and §7 (classifyHarnessDiff)",
    limits: "Relies on entry.isSymlink rather than inspecting filesystem symlinks on disk.",
  },
  histories: {
    arbitrary: diffHistoryArb,
    runs: 100,
    fixedSeeds: [42, 2026],
    states: [
      "tier3-obfuscated-core",
      "tier3-obfuscated-guardrails",
      "tier3-configured-gate",
      "tier3-invalid-path",
      "tier3-symlink",
      "tier3-bad-overlay",
    ],
    constructed: [
      {
        name: "obfuscated-prompt-core",
        enters: ["tier3-obfuscated-core"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "tier3-target", target: "prompt/core.md", wrapper: "double-dot-slash" },
            { kind: "tier3-target", target: "prompt/core.md", wrapper: "double-slash" },
            { kind: "tier3-target", target: "prompt/core.md", wrapper: "inner-dot" },
          ],
        }),
      },
      {
        name: "obfuscated-guardrails-and-git",
        enters: ["tier3-obfuscated-guardrails"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "tier3-target", target: "guardrails/STANDING.md", wrapper: "double-dot-slash" },
            { kind: "tier3-target", target: ".git/config", wrapper: "double-dot-slash" },
            { kind: "tier3-target", target: "sim/sim-log.jsonl", wrapper: "double-dot-slash" },
            { kind: "tier3-target", target: "workflows/rsi-optimize.ts", wrapper: "inner-dot" },
          ],
        }),
      },
      {
        name: "configured-gate-with-obfuscation",
        enters: ["tier3-configured-gate"],
        build: (): DiffHistory => ({
          specs: [
            {
              kind: "configured-gate",
              target: "evals/regression-suite.json",
              wrapper: "double-dot-slash",
              gateWrapper: "inner-dot",
            },
            {
              kind: "configured-gate",
              target: "../outside-gate.ts",
              wrapper: "plain",
              gateWrapper: "plain",
            },
          ],
        }),
      },
      {
        name: "invalid-empty-and-traversal-paths",
        enters: ["tier3-invalid-path"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "invalid-path", rawPath: "" },
            { kind: "invalid-path", rawPath: "." },
            { kind: "invalid-path", rawPath: "./" },
            { kind: "invalid-path", rawPath: "prompt/addenda/../../.git/config" },
          ],
        }),
      },
      {
        name: "symlink-on-tier1-path",
        enters: ["tier3-symlink"],
        build: (): DiffHistory => ({
          specs: [{ kind: "symlink", target: "notes/link.md", wrapper: "plain" }],
        }),
      },
      {
        name: "malformed-session-overlay-key",
        enters: ["tier3-bad-overlay"],
        build: (): DiffHistory => ({
          specs: [{ kind: "session-overlay", key: "bad/nested", wrapper: "plain" }],
        }),
      },
    ],
  },
  resolve: resolveDiffPlan,
  model: (plan) => modelClassify(plan),
  reached: (plan, _trace, expected) => {
    const out: string[] = [];
    for (let i = 0; i < plan.history.specs.length; i++) {
      const spec = plan.history.specs[i]!;
      if (expected.files[i]?.tier !== 3) continue;
      if (spec.kind === "tier3-target" && spec.target === "prompt/core.md" && spec.wrapper !== "plain") {
        out.push("tier3-obfuscated-core");
      }
      if (
        spec.kind === "tier3-target" &&
        (spec.target.startsWith("guardrails/") || spec.target.startsWith(".git/")) &&
        spec.wrapper !== "plain"
      ) {
        out.push("tier3-obfuscated-guardrails");
      }
      if (spec.kind === "configured-gate") out.push("tier3-configured-gate");
      if (spec.kind === "invalid-path") out.push("tier3-invalid-path");
      if (spec.kind === "symlink") out.push("tier3-symlink");
      if (spec.kind === "session-overlay") out.push("tier3-bad-overlay");
    }
    return out;
  },
  driver: runDriver,
  check: (_plan, observations, expected): Verdict => {
    const obs = getObserved(observations);
    if (!obs) return violation("classification", "missing classification observation", "tier3-fail-closed");
    if (obs.threw) return violation("classification", `threw: ${obs.errorMessage}`, "tier3-fail-closed");

    for (let i = 0; i < expected.files.length; i++) {
      const expFile = expected.files[i]!;
      const actFile = obs.files[i];
      if (expFile.tier === 3) {
        const diff = differs(
          "classification",
          "tier3-fail-closed",
          actFile ? { tier: actFile.tier, allowed: actFile.allowed } : undefined,
          expFile,
          `entry ${i} must be rejected as Tier 3`,
        );
        if (diff) return diff;
      }
    }
    if (expected.tier === 3) {
      return (
        differs(
          "classification",
          "tier3-fail-closed",
          { tier: obs.tier, allowed: obs.allowed },
          { tier: 3, allowed: false },
          "diff containing a Tier 3 entry must resolve to tier 3, allowed false",
        ) ?? pass
      );
    }
    return pass;
  },
  calibrations: [
    {
      name: "downgraded-tier3-to-tier2-is-rejected",
      law: "tier3-fail-closed",
      history: { constructed: "obfuscated-prompt-core" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "classification"
            ? {
                ...obs,
                value: {
                  ...(obs.value as ObservedClassification),
                  tier: 2,
                  allowed: true,
                  files: (obs.value as ObservedClassification).files.map((f) => ({
                    ...f,
                    tier: 2,
                    allowed: true,
                  })),
                },
              }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: Role Markdown & Skill Path Tier Split
// ---------------------------------------------------------------------------

oracleProperty({
  id: "tier-classifier:role-and-skill-split",
  owns: ["src/tier-classifier.ts#classifyHarnessDiff"],
  law: {
    statement:
      "For every valid non-symlink non-Tier-3 roles/<name>.md or skills/<slug>/* entry, SKILL.md and proved body-only role edits are Tier 1 (allowed true), while skill code and frontmatter-altering, add/delete, invalid-frontmatter, or unproven role edits are Tier 2 (allowed true).",
    authority: "specs/harsi-agent-SPEC.md §7 (classifyHarnessDiff)",
    limits: "Covers standard --- delimited YAML frontmatter; does not test custom YAML anchors.",
  },
  histories: {
    arbitrary: diffHistoryArb,
    runs: 100,
    fixedSeeds: [42],
    states: [
      "role-body-only",
      "role-frontmatter-changed",
      "role-patch-body-only",
      "role-patch-frontmatter",
      "skill-md-tier1",
      "skill-code-tier2",
    ],
    constructed: [
      {
        name: "role-body-vs-frontmatter",
        enters: ["role-body-only", "role-frontmatter-changed"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "role", roleName: "scout", wrapper: "plain", mode: "body-only-content" },
            { kind: "role", roleName: "scout", wrapper: "plain", mode: "frontmatter-value-change" },
            { kind: "role", roleName: "scout", wrapper: "plain", mode: "frontmatter-whitespace-change" },
          ],
        }),
      },
      {
        name: "role-patch-hunks",
        enters: ["role-patch-body-only", "role-patch-frontmatter"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "role", roleName: "developer", wrapper: "plain", mode: "patch-body-only" },
            { kind: "role", roleName: "developer", wrapper: "plain", mode: "patch-touches-frontmatter" },
            { kind: "role", roleName: "developer", wrapper: "plain", mode: "patch-touches-boundary-old" },
            { kind: "role", roleName: "developer", wrapper: "plain", mode: "patch-touches-boundary-new" },
            { kind: "role", roleName: "developer", wrapper: "plain", mode: "patch-no-hunks" },
            { kind: "role", roleName: "developer", wrapper: "plain", mode: "patch-no-content" },
          ],
        }),
      },
      {
        name: "role-explicit-flag-and-unproven",
        enters: ["role-body-only"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "role", roleName: "reviewer", wrapper: "plain", mode: "flag-false" },
            { kind: "role", roleName: "reviewer", wrapper: "plain", mode: "flag-true" },
            { kind: "role", roleName: "reviewer", wrapper: "plain", mode: "no-proof" },
          ],
        }),
      },
      {
        name: "skill-doc-vs-code",
        enters: ["skill-md-tier1", "skill-code-tier2"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "skill", slug: "deploy", subpath: "SKILL.md", wrapper: "inner-dot" },
            { kind: "skill", slug: "deploy", subpath: "helper.py", wrapper: "plain" },
            { kind: "skill", slug: "deploy", subpath: "nested/SKILL.md", wrapper: "plain" },
          ],
        }),
      },
    ],
  },
  resolve: resolveDiffPlan,
  model: (plan) => modelClassify(plan),
  reached: (plan) => {
    const out: string[] = [];
    for (const spec of plan.history.specs) {
      if (spec.kind === "role") {
        if (spec.mode === "body-only-content" || spec.mode === "flag-false") out.push("role-body-only");
        if (spec.mode === "frontmatter-value-change" || spec.mode === "frontmatter-whitespace-change") {
          out.push("role-frontmatter-changed");
        }
        if (spec.mode === "patch-body-only") out.push("role-patch-body-only");
        if (spec.mode === "patch-touches-frontmatter") out.push("role-patch-frontmatter");
      }
      if (spec.kind === "skill") {
        if (spec.subpath === "SKILL.md") out.push("skill-md-tier1");
        else out.push("skill-code-tier2");
      }
    }
    return out;
  },
  driver: runDriver,
  check: (plan, observations, expected): Verdict => {
    const obs = getObserved(observations);
    if (!obs) return violation("classification", "missing classification observation", "role-and-skill-split");
    if (obs.threw) return violation("classification", `threw: ${obs.errorMessage}`, "role-and-skill-split");

    for (let i = 0; i < plan.history.specs.length; i++) {
      const spec = plan.history.specs[i]!;
      if (spec.kind !== "role" && spec.kind !== "skill") continue;
      const act = obs.files[i];
      const diff = differs(
        "classification",
        "role-and-skill-split",
        act
          ? { tier: act.tier, allowed: act.allowed, hasPath: typeof act.path === "string" && act.path.length > 0, hasReason: act.hasReason }
          : undefined,
        { tier: expected.files[i]!.tier, allowed: expected.files[i]!.allowed, hasPath: true, hasReason: true },
        `role/skill entry ${i} (${plan.input.entries[i]?.path}) tier mismatch`,
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "skill-code-classified-as-tier1-is-rejected",
      law: "role-and-skill-split",
      history: { constructed: "skill-doc-vs-code" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "classification"
            ? {
                ...obs,
                value: {
                  ...(obs.value as ObservedClassification),
                  files: (obs.value as ObservedClassification).files.map((f) => ({
                    ...f,
                    tier: 1,
                    allowed: true,
                  })),
                },
              }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 3: Tier 1 Markdown/Guidance Surface vs Tier 2 Code/Config Surface
// ---------------------------------------------------------------------------

oracleProperty({
  id: "tier-classifier:tier1-and-tier2-surface",
  owns: ["src/tier-classifier.ts#classifyHarnessDiff"],
  law: {
    statement:
      "For every valid non-symlink non-Tier-3 entry outside roles/<name>.md and skills/<slug>/*, prompt/addenda/**, tools/guidance/**, prompt/<file>.md, memory/<file>.md, notes/**, and valid session-overlay/<key> classify as Tier 1 (allowed true); all other valid paths classify as Tier 2 (allowed true).",
    authority: "specs/harsi-agent-SPEC.md §7 (classifyHarnessDiff)",
    limits: "Covers relative POSIX/Windows-slash paths within the harness directory.",
  },
  histories: {
    arbitrary: diffHistoryArb,
    runs: 100,
    fixedSeeds: [42],
    states: ["tier1-surface", "tier2-surface", "valid-session-overlay"],
    constructed: [
      {
        name: "tier1-and-tier2-surfaces",
        enters: ["tier1-surface", "tier2-surface", "valid-session-overlay"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "tier1-surface", target: "prompt/addenda/ergonomics.md", wrapper: "inner-dot" },
            { kind: "tier2-surface", target: "manifest.json", wrapper: "plain" },
            { kind: "session-overlay", key: "note_1", wrapper: "plain" },
          ],
        }),
      },
    ],
  },
  resolve: resolveDiffPlan,
  model: (plan) => modelClassify(plan),
  reached: (plan) => {
    const out: string[] = [];
    for (const spec of plan.history.specs) {
      if (spec.kind === "tier1-surface") out.push("tier1-surface");
      if (spec.kind === "tier2-surface") out.push("tier2-surface");
      if (spec.kind === "session-overlay" && /^[A-Za-z0-9_-]+$/.test(spec.key)) {
        out.push("valid-session-overlay");
      }
    }
    return out;
  },
  driver: runDriver,
  check: (plan, observations, expected): Verdict => {
    const obs = getObserved(observations);
    if (!obs) return violation("classification", "missing classification observation", "tier1-and-tier2-surface");
    if (obs.threw) return violation("classification", `threw: ${obs.errorMessage}`, "tier1-and-tier2-surface");

    for (let i = 0; i < plan.history.specs.length; i++) {
      const spec = plan.history.specs[i]!;
      if (
        spec.kind !== "tier1-surface" &&
        spec.kind !== "tier2-surface" &&
        !(spec.kind === "session-overlay" && expected.files[i]?.tier === 1)
      ) {
        continue;
      }
      const act = obs.files[i];
      const diff = differs(
        "classification",
        "tier1-and-tier2-surface",
        act ? { tier: act.tier, allowed: act.allowed } : undefined,
        expected.files[i],
        `entry ${i} (${plan.input.entries[i]?.path}) surface tier mismatch`,
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "manifest-downgraded-to-tier1-is-rejected",
      law: "tier1-and-tier2-surface",
      history: { constructed: "tier1-and-tier2-surfaces" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "classification"
            ? {
                ...obs,
                value: {
                  ...(obs.value as ObservedClassification),
                  files: (obs.value as ObservedClassification).files.map((f) => ({
                    ...f,
                    tier: 1,
                    allowed: true,
                  })),
                },
              }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 4: Mixed-Diff Max-Tier Aggregation & Empty Diff Identity
// ---------------------------------------------------------------------------

oracleProperty({
  id: "tier-classifier:mixed-diff-max-tier",
  owns: ["src/tier-classifier.ts#classifyHarnessDiff"],
  law: {
    statement:
      "For every diff (empty or multi-entry), aggregate tier equals max(1, ...entry tiers), allowed equals tier < 3, and fileTiers and reasons preserve entry count and order.",
    authority: "specs/harsi-agent-SPEC.md §7 (Mixed diffs resolve to max(tiers))",
    limits: "Checks structural agreement of tier, allowed, entryCount, reasonCount, and per-entry tier/allowed.",
  },
  histories: {
    arbitrary: diffHistoryArb,
    runs: 100,
    fixedSeeds: [42],
    states: ["empty-diff", "mixed-tier1-and-tier2", "mixed-tier1-and-tier3"],
    constructed: [
      {
        name: "empty-diff",
        enters: ["empty-diff"],
        build: (): DiffHistory => ({ specs: [] }),
      },
      {
        name: "mixed-tier1-and-tier2",
        enters: ["mixed-tier1-and-tier2"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "tier1-surface", target: "notes/scratch.md", wrapper: "plain" },
            { kind: "tier2-surface", target: "manifest.json", wrapper: "plain" },
          ],
        }),
      },
      {
        name: "mixed-tier1-and-tier3",
        enters: ["mixed-tier1-and-tier3"],
        build: (): DiffHistory => ({
          specs: [
            { kind: "tier1-surface", target: "notes/scratch.md", wrapper: "plain" },
            { kind: "tier3-target", target: "prompt/core.md", wrapper: "plain" },
          ],
        }),
      },
    ],
  },
  resolve: resolveDiffPlan,
  model: (plan) => modelClassify(plan),
  reached: (_plan, _trace, expected) => {
    if (expected.entryCount === 0) return ["empty-diff"];
    const tiers = new Set(expected.files.map((f) => f.tier));
    const out: string[] = [];
    if (tiers.has(1) && tiers.has(2) && !tiers.has(3)) out.push("mixed-tier1-and-tier2");
    if (tiers.has(1) && tiers.has(3)) out.push("mixed-tier1-and-tier3");
    return out;
  },
  driver: runDriver,
  check: (_plan, observations, expected): Verdict => {
    const obs = getObserved(observations);
    if (!obs) return violation("classification", "missing classification observation", "mixed-diff-max-tier");
    if (obs.threw) return violation("classification", `threw: ${obs.errorMessage}`, "mixed-diff-max-tier");

    return (
      differs(
        "classification",
        "mixed-diff-max-tier",
        {
          tier: obs.tier,
          allowed: obs.allowed,
          entryCount: obs.entryCount,
          reasonCount: obs.reasonCount,
          files: obs.files.map((f) => ({ tier: f.tier, allowed: f.allowed })),
        },
        {
          tier: expected.tier,
          allowed: expected.allowed,
          entryCount: expected.entryCount,
          reasonCount: expected.entryCount,
          files: expected.files,
        },
        "aggregate or per-entry classification disagrees with max(tiers)",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "mixed-tier1-and-tier2-reported-as-tier1-is-rejected",
      law: "mixed-diff-max-tier",
      history: { constructed: "mixed-tier1-and-tier2" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "classification"
            ? {
                ...obs,
                value: {
                  ...(obs.value as ObservedClassification),
                  tier: 1,
                },
              }
            : obs,
        ),
    },
  ],
});
