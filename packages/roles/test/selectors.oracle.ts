/**
 * This oracle owns the role capability selector algebra and Python REPL
 * permission derivation in `src/selectors.ts` (`evaluateCapabilitySelectors`,
 * `collectExplicitDenials`, `deriveReplPermissions`).
 *
 * ```ts
 * evaluateCapabilitySelectors(["!*", "read", "write"], ["read", "grep"]) // → ["read"] (never escalates)
 * evaluateCapabilitySelectors(["*", "!bash"], ["read", "bash"])          // → ["read"]
 * collectExplicitDenials(["!deploy", "deploy", "!prod"])                 // → ["prod"]
 * deriveReplPermissions(["read", "grep"], ["!*", "fs", "media"])         // → { allowedNamespaces: ["fs", "media"], allowedReplTools: ["fs.read", "fs.grep", "media.*"] }
 * ```
 *
 * Role capability selectors are the security boundary that keeps read-only roles
 * like `scout` from escalating into `write`, `edit`, `bash`, or `sh.*`. A
 * selector list must be evaluated strictly left-to-right against the parent
 * ceiling, never escalating beyond `parentCeiling`, and `deriveReplPermissions`
 * must produce deduplicated REPL tool bindings consistent with the resolved
 * tool and namespace ceilings.
 *
 * Laws:
 * - For every selector sequence and parent ceiling, `evaluateCapabilitySelectors`
 *   evaluates left-to-right (`!*` clear, `*` reset to ceiling, `!x` remove, `x`
 *   add only if in ceiling), ignores blank tokens, and returns a duplicate-free
 *   subset of `parentCeiling` (`specs/harsi-agent-SPEC.md` §6.2).
 * - For every selector sequence, `collectExplicitDenials` tracks active `!x`
 *   denials left-to-right, resetting on `*` or `!*` and clearing `x` on positive
 *   re-inclusion (`specs/harsi-agent-SPEC.md` §6.2).
 * - For every `allowedTools`, `namespaceSelectors`, and `parentNamespaceCeiling`,
 *   `deriveReplPermissions` exposes `fs` iff an FS tool is allowed, `media` iff
 *   `read` is allowed, `sh` iff `bash` is allowed, respects `parentNamespaceCeiling`
 *   and `namespaceSelectors`, and emits deduplicated `allowedReplTools`
 *   (`specs/harsi-agent-SPEC.md` §6.2; `specs/harsi-code-mode-efficiency-SPEC.md` §1).
 *
 * Limits: Evaluates pure selector algebra and REPL permission mapping; does not
 * exercise OS-level `bwrap`/`sandbox-exec` enforcement (covered in integration tests).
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
  collectExplicitDenials,
  DEFAULT_ORCHESTRATION_NAMESPACES,
  DEFAULT_PARENT_TOOL_CEILING,
  deriveReplPermissions,
  evaluateCapabilitySelectors,
} from "../src/selectors.js";

// ---------------------------------------------------------------------------
// Law 1: evaluateCapabilitySelectors
// ---------------------------------------------------------------------------

interface SelectorHistory {
  readonly hasSelectors: boolean;
  readonly selectors: readonly string[];
  readonly parentCeiling: readonly string[];
}

const toolAtomArb = fc.constantFrom(
  "read",
  "write",
  "edit",
  "bash",
  "glob",
  "find",
  "grep",
  "ls",
  "sudo",
);

const selectorTokenArb = fc.constantFrom(
  "*",
  "!*",
  "read",
  "write",
  "edit",
  "bash",
  "glob",
  "find",
  "grep",
  "ls",
  "sudo",
  "!read",
  "!write",
  "!edit",
  "!bash",
  "!sudo",
  "  read  ",
  "   ",
  "",
);

const selectorHistoryArb: fc.Arbitrary<SelectorHistory> = fc.record({
  hasSelectors: fc.boolean(),
  selectors: fc.array(selectorTokenArb, { minLength: 0, maxLength: 6 }),
  parentCeiling: fc.array(toolAtomArb, { minLength: 0, maxLength: 6 }),
});

function modelEvalSelectors(
  selectors: readonly string[] | undefined,
  parentCeiling: readonly string[],
): string[] {
  const ceiling = new Set(parentCeiling);
  const ops = selectors === undefined ? ["*"] : selectors;
  const acc = new Set<string>();
  for (const raw of ops) {
    const tok = raw.trim();
    if (!tok) continue;
    if (tok === "!*") {
      acc.clear();
    } else if (tok === "*") {
      acc.clear();
      for (const c of ceiling) acc.add(c);
    } else if (tok.startsWith("!")) {
      acc.delete(tok.slice(1));
    } else if (ceiling.has(tok)) {
      acc.add(tok);
    }
  }
  return [...acc];
}

oracleProperty({
  id: "selectors:monotonic-algebra",
  owns: ["src/selectors.ts#evaluateCapabilitySelectors"],
  law: {
    statement:
      "evaluateCapabilitySelectors evaluates selectors left-to-right against parentCeiling (undefined defaults to ['*'], '!*' clears, '*' resets to ceiling, '!x' removes, 'x' adds only if in parentCeiling, blank tokens ignored) and never escalates beyond parentCeiling.",
    authority: "specs/harsi-agent-SPEC.md §6.2 (Selector Algebra)",
    limits: "Operates on flat string capability tokens.",
  },
  histories: {
    arbitrary: selectorHistoryArb,
    runs: 100,
    fixedSeeds: [42, 2026],
    states: [
      "default-undefined-selectors",
      "clear-and-whitelist",
      "escalation-blocked",
      "wildcard-reset",
      "blank-token-ignored",
    ],
    constructed: [
      {
        name: "undefined-selectors-inherits-ceiling",
        enters: ["default-undefined-selectors"],
        build: (): SelectorHistory => ({
          hasSelectors: false,
          selectors: [],
          parentCeiling: ["read", "grep", "ls"],
        }),
      },
      {
        name: "scout-clear-whitelist-and-escalation-attempt",
        enters: ["clear-and-whitelist", "escalation-blocked"],
        build: (): SelectorHistory => ({
          hasSelectors: true,
          selectors: ["!*", "read", "write", "sudo", "grep"],
          parentCeiling: ["read", "grep", "ls"],
        }),
      },
      {
        name: "wildcard-reset-then-deny-with-blanks",
        enters: ["wildcard-reset", "blank-token-ignored"],
        build: (): SelectorHistory => ({
          hasSelectors: true,
          selectors: ["!*", "   ", "*", "!bash", "  read  "],
          parentCeiling: ["read", "write", "bash"],
        }),
      },
    ],
  },
  resolve: (h) => ({
    selectors: h.hasSelectors ? h.selectors : undefined,
    parentCeiling: h.parentCeiling,
  }),
  model: (plan) => modelEvalSelectors(plan.selectors, plan.parentCeiling),
  reached: (plan) => {
    const out: string[] = [];
    if (plan.selectors === undefined) {
      out.push("default-undefined-selectors");
      return out;
    }
    const ceiling = new Set(plan.parentCeiling);
    if (plan.selectors.includes("!*")) out.push("clear-and-whitelist");
    if (plan.selectors.includes("*")) out.push("wildcard-reset");
    if (plan.selectors.some((s) => s.trim() === "")) out.push("blank-token-ignored");
    if (
      plan.selectors.some((s) => {
        const t = s.trim();
        return t !== "" && t !== "*" && !t.startsWith("!") && !ceiling.has(t);
      })
    ) {
      out.push("escalation-blocked");
    }
    return out;
  },
  driver: (plan, observe) => {
    try {
      const actual = evaluateCapabilitySelectors(plan.selectors, plan.parentCeiling);
      observe("resolved", { threw: false, value: actual });
    } catch (err) {
      observe("resolved", { threw: true, error: String(err), value: null });
    }
  },
  check: (plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "resolved")?.value as
      | { threw: boolean; error?: string; value: string[] | null }
      | undefined;
    if (!obs) return violation("resolved", "missing resolved observation", "monotonic-algebra");
    if (obs.threw || !obs.value) return violation("resolved", `threw: ${obs.error}`, "monotonic-algebra");
    const actual = obs.value;
    const ceiling = new Set(plan.parentCeiling);
    const escalated = actual.filter((item) => !ceiling.has(item));
    if (escalated.length > 0) {
      return violation("resolved", `escalated beyond parentCeiling: ${escalated.join(", ")}`, "monotonic-algebra");
    }
    return differs("resolved", "monotonic-algebra", actual, expected, "selector algebra result mismatch") ?? pass;
  },
  calibrations: [
    {
      name: "escalation-beyond-parent-ceiling-is-rejected",
      law: "monotonic-algebra",
      history: { constructed: "scout-clear-whitelist-and-escalation-attempt" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "resolved"
            ? {
                ...obs,
                value: {
                  threw: false,
                  value: [...((obs.value as { value: string[] }).value), "write"],
                },
              }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 2: collectExplicitDenials
// ---------------------------------------------------------------------------

interface DenialHistory {
  readonly hasSelectors: boolean;
  readonly selectors: readonly string[];
}

const denialHistoryArb: fc.Arbitrary<DenialHistory> = fc.record({
  hasSelectors: fc.boolean(),
  selectors: fc.array(selectorTokenArb, { minLength: 0, maxLength: 6 }),
});

function modelCollectDenials(selectors: readonly string[] | undefined): string[] {
  if (!selectors) return [];
  const denied = new Set<string>();
  for (const raw of selectors) {
    const tok = raw.trim();
    if (!tok) continue;
    if (tok === "!*" || tok === "*") {
      denied.clear();
    } else if (tok.startsWith("!")) {
      denied.add(tok.slice(1));
    } else {
      denied.delete(tok);
    }
  }
  return [...denied];
}

oracleProperty({
  id: "selectors:explicit-denials",
  owns: ["src/selectors.ts#collectExplicitDenials"],
  law: {
    statement:
      "collectExplicitDenials returns the active explicitly-denied tokens after left-to-right evaluation, clearing denials on '*' or '!*' and removing a denial when re-enabled by a positive token.",
    authority: "specs/harsi-agent-SPEC.md §6.2 (Selector Algebra)",
    limits: "Tracks explicit '!x' tokens; wildcard '!*' clears the explicit denial list.",
  },
  histories: {
    arbitrary: denialHistoryArb,
    runs: 100,
    fixedSeeds: [42],
    states: ["undefined-denials", "deny-and-reallow", "wildcard-clears-denials"],
    constructed: [
      {
        name: "undefined-selectors-no-denials",
        enters: ["undefined-denials"],
        build: (): DenialHistory => ({ hasSelectors: false, selectors: [] }),
      },
      {
        name: "deny-then-reallow",
        enters: ["deny-and-reallow"],
        build: (): DenialHistory => ({
          hasSelectors: true,
          selectors: ["!write", "!bash", "write"],
        }),
      },
      {
        name: "wildcard-resets-prior-denials",
        enters: ["wildcard-clears-denials"],
        build: (): DenialHistory => ({
          hasSelectors: true,
          selectors: ["!write", "*", "!bash"],
        }),
      },
    ],
  },
  resolve: (h) => ({ selectors: h.hasSelectors ? h.selectors : undefined }),
  model: (plan) => modelCollectDenials(plan.selectors),
  reached: (plan) => {
    if (!plan.selectors) return ["undefined-denials"];
    const out: string[] = [];
    if (plan.selectors.includes("*") || plan.selectors.includes("!*")) {
      out.push("wildcard-clears-denials");
    }
    if (plan.selectors.some((s) => s.trim().startsWith("!") && s.trim() !== "!*")) {
      out.push("deny-and-reallow");
    }
    return out;
  },
  driver: (plan, observe) => {
    try {
      observe("denials", { threw: false, value: collectExplicitDenials(plan.selectors) });
    } catch (err) {
      observe("denials", { threw: true, error: String(err), value: null });
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "denials")?.value as
      | { threw: boolean; error?: string; value: string[] | null }
      | undefined;
    if (!obs) return violation("denials", "missing denials observation", "explicit-denials");
    if (obs.threw || !obs.value) return violation("denials", `threw: ${obs.error}`, "explicit-denials");
    return differs("denials", "explicit-denials", obs.value, expected, "explicit denials mismatch") ?? pass;
  },
  calibrations: [
    {
      name: "reallowed-token-still-denied-is-rejected",
      law: "explicit-denials",
      history: { constructed: "deny-then-reallow" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "denials"
            ? {
                ...obs,
                value: {
                  threw: false,
                  value: [...((obs.value as { value: string[] }).value), "write"],
                },
              }
            : obs,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// Law 3: deriveReplPermissions
// ---------------------------------------------------------------------------

interface ReplPermHistory {
  readonly allowedTools: readonly string[];
  readonly hasNamespaceSelectors: boolean;
  readonly namespaceSelectors: readonly string[];
  readonly hasParentNamespaceCeiling: boolean;
  readonly parentNamespaceCeiling: readonly string[];
}

const nsAtomArb = fc.constantFrom(
  "fs",
  "sh",
  "media",
  "tools",
  "mcp",
  "goal",
  "mem",
  "roles",
  "wf",
  "subagents",
  "harness",
  "refine",
  "compact",
);

const nsSelectorArb = fc.constantFrom(
  "*",
  "!*",
  "fs",
  "sh",
  "media",
  "tools",
  "mem",
  "wf",
  "!fs",
  "!sh",
  "!media",
  "!wf",
  "!refine",
);

const replPermHistoryArb: fc.Arbitrary<ReplPermHistory> = fc.record({
  allowedTools: fc.array(
    fc.constantFrom(...DEFAULT_PARENT_TOOL_CEILING),
    { minLength: 0, maxLength: 6 },
  ),
  hasNamespaceSelectors: fc.boolean(),
  namespaceSelectors: fc.array(nsSelectorArb, { minLength: 0, maxLength: 5 }),
  hasParentNamespaceCeiling: fc.boolean(),
  parentNamespaceCeiling: fc.array(nsAtomArb, { minLength: 0, maxLength: 6 }),
});

const MODEL_FS_MAP: Readonly<Record<string, string>> = {
  read: "fs.read",
  write: "fs.write",
  edit: "fs.edit",
  glob: "fs.glob",
  grep: "fs.grep",
  ls: "fs.ls",
};

const MODEL_FS_SET = new Set(["read", "write", "edit", "glob", "find", "grep", "ls"]);

function modelDeriveReplPermissions(
  allowedTools: readonly string[],
  namespaceSelectors: readonly string[] | undefined,
  parentNamespaceCeiling: readonly string[] | undefined,
): { readonly allowedNamespaces: string[]; readonly allowedReplTools: string[] } {
  const hasFs = allowedTools.some((t) => MODEL_FS_SET.has(t));
  const hasRead = allowedTools.includes("read");
  const hasBash = allowedTools.includes("bash");

  const maxNs: string[] = [...DEFAULT_ORCHESTRATION_NAMESPACES];
  if (hasFs) {
    maxNs.unshift("fs");
    if (hasRead) maxNs.push("media");
  }
  if (hasBash) {
    maxNs.push("sh");
  }

  const effectiveCeiling = parentNamespaceCeiling
    ? maxNs.filter((ns) => parentNamespaceCeiling.includes(ns))
    : maxNs;

  const allowedNamespaces = modelEvalSelectors(namespaceSelectors, effectiveCeiling);
  const toolSet = new Set<string>();

  if (allowedNamespaces.includes("fs")) {
    for (const t of allowedTools) {
      const mapped = MODEL_FS_MAP[t];
      if (mapped) toolSet.add(mapped);
    }
  }
  if (allowedNamespaces.includes("sh") && hasBash) {
    toolSet.add("sh.run");
    toolSet.add("sh.spawn_bg");
  }
  for (const ns of allowedNamespaces) {
    if (ns !== "fs" && ns !== "sh") {
      toolSet.add(`${ns}.*`);
    }
  }

  return {
    allowedNamespaces,
    allowedReplTools: [...toolSet],
  };
}

oracleProperty({
  id: "selectors:repl-permission-derivation",
  owns: ["src/selectors.ts#deriveReplPermissions"],
  law: {
    statement:
      "deriveReplPermissions derives fs/media/sh/orchestration namespaces strictly from allowedTools intersected with parentNamespaceCeiling and namespaceSelectors, and returns deduplicated allowedReplTools matching those namespaces.",
    authority: "specs/harsi-agent-SPEC.md §6.2 & specs/harsi-code-mode-efficiency-SPEC.md §1",
    limits: "Checks namespace and REPL tool mapping; does not invoke the Python kernel.",
  },
  histories: {
    arbitrary: replPermHistoryArb,
    runs: 100,
    fixedSeeds: [42],
    states: [
      "scout-read-only-with-media",
      "developer-with-sh",
      "parent-ceiling-narrowed",
      "duplicate-allowed-tools-deduped",
      "no-fs-no-sh",
    ],
    constructed: [
      {
        name: "scout-read-only-media-no-sh",
        enters: ["scout-read-only-with-media"],
        build: (): ReplPermHistory => ({
          allowedTools: ["read", "glob", "grep", "ls", "find"],
          hasNamespaceSelectors: false,
          namespaceSelectors: [],
          hasParentNamespaceCeiling: false,
          parentNamespaceCeiling: [],
        }),
      },
      {
        name: "developer-full-with-sh",
        enters: ["developer-with-sh"],
        build: (): ReplPermHistory => ({
          allowedTools: ["read", "write", "edit", "bash"],
          hasNamespaceSelectors: true,
          namespaceSelectors: ["*", "!refine"],
          hasParentNamespaceCeiling: false,
          parentNamespaceCeiling: [],
        }),
      },
      {
        name: "parent-ceiling-blocks-sh-and-media",
        enters: ["parent-ceiling-narrowed"],
        build: (): ReplPermHistory => ({
          allowedTools: ["read", "bash"],
          hasNamespaceSelectors: false,
          namespaceSelectors: [],
          hasParentNamespaceCeiling: true,
          parentNamespaceCeiling: ["fs", "tools", "mem"],
        }),
      },
      {
        name: "duplicate-tools-produce-unique-repl-tools",
        enters: ["duplicate-allowed-tools-deduped"],
        build: (): ReplPermHistory => ({
          allowedTools: ["read", "read", "grep"],
          hasNamespaceSelectors: false,
          namespaceSelectors: [],
          hasParentNamespaceCeiling: false,
          parentNamespaceCeiling: [],
        }),
      },
      {
        name: "empty-tools-orchestration-only",
        enters: ["no-fs-no-sh"],
        build: (): ReplPermHistory => ({
          allowedTools: [],
          hasNamespaceSelectors: false,
          namespaceSelectors: [],
          hasParentNamespaceCeiling: false,
          parentNamespaceCeiling: [],
        }),
      },
    ],
  },
  resolve: (h) => ({
    allowedTools: h.allowedTools,
    namespaceSelectors: h.hasNamespaceSelectors ? h.namespaceSelectors : undefined,
    parentNamespaceCeiling: h.hasParentNamespaceCeiling ? h.parentNamespaceCeiling : undefined,
  }),
  model: (plan) =>
    modelDeriveReplPermissions(
      plan.allowedTools,
      plan.namespaceSelectors,
      plan.parentNamespaceCeiling,
    ),
  reached: (plan, _trace, expected) => {
    const out: string[] = [];
    if (expected.allowedNamespaces.includes("media") && !expected.allowedNamespaces.includes("sh")) {
      out.push("scout-read-only-with-media");
    }
    if (expected.allowedNamespaces.includes("sh")) out.push("developer-with-sh");
    if (plan.parentNamespaceCeiling !== undefined) out.push("parent-ceiling-narrowed");
    if (new Set(plan.allowedTools).size < plan.allowedTools.length) {
      out.push("duplicate-allowed-tools-deduped");
    }
    if (!expected.allowedNamespaces.includes("fs") && !expected.allowedNamespaces.includes("sh")) {
      out.push("no-fs-no-sh");
    }
    return out;
  },
  driver: (plan, observe) => {
    try {
      const actual = deriveReplPermissions(
        plan.allowedTools,
        plan.namespaceSelectors,
        plan.parentNamespaceCeiling,
      );
      observe("permissions", { threw: false, value: actual });
    } catch (err) {
      observe("permissions", { threw: true, error: String(err), value: null });
    }
  },
  check: (_plan, observations, expected): Verdict => {
    const obs = observations.find((o) => o.checkpoint === "permissions")?.value as
      | { threw: boolean; error?: string; value: { allowedNamespaces: string[]; allowedReplTools: string[] } | null }
      | undefined;
    if (!obs) return violation("permissions", "missing permissions observation", "repl-permission-derivation");
    if (obs.threw || !obs.value) return violation("permissions", `threw: ${obs.error}`, "repl-permission-derivation");
    return (
      differs(
        "permissions",
        "repl-permission-derivation",
        obs.value,
        expected,
        "derived REPL permissions disagree with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "leaking-sh-to-read-only-scout-is-rejected",
      law: "repl-permission-derivation",
      history: { constructed: "scout-read-only-media-no-sh" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "permissions"
            ? {
                ...obs,
                value: {
                  threw: false,
                  value: {
                    allowedNamespaces: [
                      ...(obs.value as { value: { allowedNamespaces: string[] } }).value.allowedNamespaces,
                      "sh",
                    ],
                    allowedReplTools: [
                      ...(obs.value as { value: { allowedReplTools: string[] } }).value.allowedReplTools,
                      "sh.run",
                    ],
                  },
                },
              }
            : obs,
        ),
    },
  ],
});
