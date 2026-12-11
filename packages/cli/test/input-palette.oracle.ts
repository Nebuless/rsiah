/**
 * For every framed insertion into a command palette, query text, matching rows,
 * row order, selection and command effects agree across partitions of the same
 * bytes. Ordinary arrows, backspace, Enter and Escape retain their meaning.
 * Authority: approved C1–C3, specs/hars-28/request.md; fuzzy filtering/navigation
 * examples in test/overlays.test.ts. Ranking scores are intentionally free:
 * membership is independent; ordering must agree across transport variants.
 * Limits: supplied custom catalog (no command argument stages); virtual host;
 * start-marker timing covered by the approved marker-window oracle.
 */
import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { BUILTIN_THEMES, CommandPaletteOverlay, compileTheme } from "../src/index.js";

const START = "\x1b[200~";
const END = "\x1b[201~";
const LAW = "menu-input-paste:palette-query-results";

type Edit =
  | { readonly kind: "insert"; readonly before: string; readonly payload: string; readonly after: string; readonly cuts: readonly number[] }
  | { readonly kind: "backspace" | "down" | "up" | "enter" | "escape" | "noop" };
interface History { readonly labels: readonly string[]; readonly edits: readonly Edit[] }
interface Snapshot {
  readonly inputError?: string;
  readonly query: string;
  readonly rows: readonly string[];
  readonly selected: string | undefined;
  readonly closed: boolean;
  readonly executed: readonly string[];
  readonly rendered: string;
}
interface Expected { readonly query: string; readonly members: readonly string[]; readonly selectedIndex: number; readonly closed: boolean; readonly executeCount: number }

const word = fc.array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"), { minLength: 1, maxLength: 12 }).map(chars => chars.join(""), value => {
  if (typeof value !== "string") throw new Error("expected label");
  return Array.from(value);
});
const editArb: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({
    kind: fc.constant("insert" as const), before: fc.constantFrom("", "a", "?"), after: fc.constantFrom("", "z", "?"),
    payload: fc.array(fc.constantFrom<string>("a", "b", "z", "?", "é", "🚀", "\t", "\r", "\n", "\x1b[A", "\x9bA", "\x03", "\x13", "\x7f"), { maxLength: 24 }).map(chars => chars.join(""), value => {
      if (typeof value !== "string") throw new Error("expected payload");
      return value.match(/\x1b\[A|\x9bA|[\s\S]/gu) ?? [];
    }),
    cuts: fc.array(fc.nat(), { maxLength: 24 }),
  }),
  fc.record({ kind: fc.constantFrom("backspace", "down", "up", "enter", "escape", "noop") }),
);
const historyArb: fc.Arbitrary<History> = fc.record({ labels: fc.uniqueArray(word, { minLength: 1 }), edits: fc.array(editArb, { minLength: 1 }) });

function insertion(text: string): string {
  return Array.from(text).filter(ch => {
    const code = ch.codePointAt(0)!;
    return code >= 32 && !(code >= 127 && code <= 159);
  }).join("");
}
function matches(query: string, label: string): boolean {
  const needle = Array.from(query.trim().toLowerCase());
  const target = Array.from(`${label} custom`);
  for (const char of target) if (char === needle[0]) needle.shift();
  return needle.length === 0;
}
function model(history: History): readonly Expected[] {
  let query = "", selectedIndex = 0, closed = false, executeCount = 0;
  let members = history.labels;
  return history.edits.map(edit => {
    if (!closed) {
      if (edit.kind === "insert" || edit.kind === "backspace") {
        const next = edit.kind === "insert" ? query + edit.before + insertion(edit.payload) + edit.after : Array.from(query).slice(0, -1).join("");
        if (next !== query) {
          query = next;
          members = history.labels.filter(label => matches(query, label));
          selectedIndex = 0;
        }
      } else if (edit.kind === "down" && members.length) selectedIndex = (selectedIndex + 1) % members.length;
      else if (edit.kind === "up" && members.length) selectedIndex = (selectedIndex + members.length - 1) % members.length;
      else if (edit.kind === "escape" || edit.kind === "enter") {
        closed = true;
        if (edit.kind === "enter" && members.length) executeCount++;
      }
    }
    return { query, members, selectedIndex, closed, executeCount };
  });
}

export const paletteQueryProperty = oracleProperty({
  id: LAW,
  law: {
    statement: "For every framed palette insertion, the logical query and fuzzy membership update without commands; row order and selected command are partition invariant, and ordinary navigation selects the displayed row.",
    authority: "Approved revised C1–C3; test/overlays.test.ts CommandPaletteOverlay fuzzy-filter/navigation examples.",
    limits: "Supplied generated catalog, no command argument stages; start-marker deadlines covered separately by the approved marker-window oracle. Numeric ranking policy is free.",
  },
  owns: ["src/overlays/command-palette.ts", "src/overlays/menu-input-adapter.ts"],
  histories: {
    arbitrary: historyArb, runs: 60, fixedSeeds: [20261209, 20261210], bases: 1,
    states: ["query-results-changed", "selection-moved", "terminal-followup", "base-starts-active", "empty-paste-preserved-selection"],
    constructed: [
      {
        name: "query-refilter-before-active-base", enters: ["query-results-changed", "base-starts-active"],
        build: generated => ({ ...generated, edits: [
          { kind: "insert" as const, before: "", payload: "zzzzzzzzzzzzzzzz", after: "", cuts: [1, 2, 5, 12] },
          ...Array.from({ length: 16 }, () => ({ kind: "backspace" as const })),
          ...generated.edits,
        ] }),
      },
      {
        name: "empty-framed-paste-after-selection-and-active-base", enters: ["empty-paste-preserved-selection"],
        build: generated => ({ ...generated, labels: [...new Set(["alpha", "beta", ...generated.labels])], edits: [
          { kind: "down" as const },
          { kind: "insert" as const, before: "", payload: "\x03\x13\x7f", after: "", cuts: [1, 3, 5, 8] },
          ...generated.edits,
        ] }),
      },
      {
        name: "normal-navigation-and-terminal-neighbor", enters: ["selection-moved", "terminal-followup"],
        build: generated => ({ ...generated, labels: [...new Set(["alpha", "beta", ...generated.labels])], edits: [
          { kind: "down" as const }, { kind: "up" as const }, { kind: "down" as const },
          ...generated.edits, { kind: "enter" as const }, { kind: "noop" as const },
        ] }),
      },
    ],
  },
  model,
  reached: (_history, trace) => {
    const states = new Set<string>();
    let previous: Snapshot | undefined;
    for (const observation of trace.filter(o => /^whole-\d+$/.test(o.checkpoint))) {
      const raw = observation.value as Snapshot;
      if (raw.query && (!previous || raw.query !== previous.query || JSON.stringify(raw.rows) !== JSON.stringify(previous.rows))) states.add("query-results-changed");
      if (raw.selected !== undefined && raw.rows.indexOf(raw.selected) > 0) states.add("selection-moved");
      const edit = _history.edits[Number(observation.checkpoint.slice("whole-".length))];
      if (edit?.kind === "insert" && !edit.before && !edit.after && !insertion(edit.payload) && previous &&
        previous.selected !== undefined && previous.rows.indexOf(previous.selected) > 0 &&
        raw.query === previous.query && raw.selected === previous.selected && JSON.stringify(raw.rows) === JSON.stringify(previous.rows)) {
        states.add("empty-paste-preserved-selection");
      }
      if (previous?.closed && raw.closed) states.add("terminal-followup");
      if (observation.checkpoint === "whole-17" && previous && !previous.closed) states.add("base-starts-active");
      previous = raw;
    }
    return [...states];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock({ maxTimers: 1000 });
    try {
      for (const variant of ["whole", "partitioned", "singletons"] as const) {
        let closed = false;
        let inputError: string | undefined;
        const executed: string[] = [];
        const overlay = new CommandPaletteOverlay({
          theme: compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor"),
          items: history.labels.map(label => ({ id: label, label, category: "custom", executeValue: label })),
          onClose: () => { closed = true; }, onExecute: item => { executed.push(item.id); },
        });
        try {
          for (let i = 0; i < history.edits.length; i++) {
            const edit = history.edits[i]!;
            try {
              if (!closed && !inputError) {
                if (edit.kind === "insert") {
                  const bytes = edit.before + START + edit.payload + END + edit.after;
                  const cuts = variant === "whole" ? [] : variant === "singletons" ? Array.from({ length: bytes.length - 1 }, (_, n) => n + 1)
                    : [...new Set(edit.cuts.map(c => 1 + c % (bytes.length - 1)))].sort((a, b) => a - b);
                  let previous = 0;
                  for (const end of [...cuts, bytes.length]) { overlay.handleInput(bytes.slice(previous, end)); previous = end; }
                } else {
                  const key = { backspace: "\x7f", down: "\x1b[B", up: "\x1b[A", enter: "\r", escape: "\x1b", noop: "" }[edit.kind];
                  overlay.handleInput(key);
                  if (edit.kind === "escape") overlay.flushPendingInput();
                }
              }
            } catch (error) {
              inputError = String(error);
            }
            await vi.advanceTimersByTimeAsync(0);
            observe(`${variant}-${i}`, {
              inputError,
              query: overlay.getQuery(), rows: overlay.getFilteredItems().map(item => item.id), selected: overlay.getSelectedItem()?.id,
              closed, executed: [...executed], rendered: overlay.render(240).join("\n"),
            } satisfies Snapshot);
          }
        } finally { overlay.dispose(); }
      }
    } finally { clock.release(); }
  },
  check: (_history, observations, expected) => {
    for (let i = 0; i < expected.length; i++) {
      const whole = observations.find(o => o.checkpoint === `whole-${i}`)?.value as Snapshot | undefined;
      for (const variant of ["whole", "partitioned", "singletons"]) {
        const checkpoint = `${variant}-${i}`;
        const actual = observations.find(o => o.checkpoint === checkpoint)?.value as Snapshot | undefined;
        const exp = expected[i]!;
        let difference: string | undefined;
        if (!actual) difference = "missing raw query checkpoint";
        else if (actual.inputError) difference = "input threw an error";
        else if (actual.query !== exp.query) difference = "logical query lost";
        else if (JSON.stringify([...actual.rows].sort()) !== JSON.stringify([...exp.members].sort())) difference = "filtered result membership";
        else if (actual.selected !== actual.rows[exp.selectedIndex]) difference = "selected row after normal navigation";
        else if (actual.closed !== exp.closed || actual.executed.length !== exp.executeCount) difference = "unexpected command/close effect";
        else if (i > 0 && actual.executed.length > expected[i - 1]!.executeCount && actual.executed.at(-1) !== (observations.find(o => o.checkpoint === `${variant}-${i - 1}`)?.value as Snapshot | undefined)?.selected) difference = "executed command differs from displayed selection";
        else if (whole && (JSON.stringify(actual.rows) !== JSON.stringify(whole.rows) || actual.selected !== whole.selected || JSON.stringify(actual.executed) !== JSON.stringify(whole.executed))) difference = "partition changes row order/selection/command";
        if (difference) return { kind: "violation", checkpoint, law: LAW, difference };
      }
    }
    return { kind: "pass" };
  },
  calibrations: [
    {
      name: "raw-input-error", law: LAW, difference: "input threw an error", history: { constructed: "query-refilter-before-active-base" },
      corrupt: trace => trace.map(o => o.checkpoint === "whole-0" ? { ...o, value: { ...(o.value as Snapshot), inputError: "TypeError" } } : o),
    },
    {
      name: "raw-query-refilter-removed", law: LAW, difference: "filtered result membership", history: { constructed: "query-refilter-before-active-base" },
      corrupt: (trace, history) => trace.map(o => o.checkpoint === "whole-0" ? { ...o, value: { ...(o.value as Snapshot), rows: [...history.labels] } } : o),
    },
    {
      name: "raw-selection-did-not-move", law: LAW, difference: "selected row", history: { constructed: "normal-navigation-and-terminal-neighbor" },
      corrupt: (trace, history) => trace.map(o => o.checkpoint === "whole-0" ? { ...o, value: { ...(o.value as Snapshot), selected: history.labels[0] } } : o),
    },
    {
      name: "raw-empty-paste-reset-selection", law: LAW, difference: "selected row after normal navigation", history: { constructed: "empty-framed-paste-after-selection-and-active-base" },
      corrupt: trace => trace.map(o => o.checkpoint === "whole-1" ? { ...o, value: { ...(o.value as Snapshot), selected: (o.value as Snapshot).rows[0] } } : o),
    },
    {
      name: "raw-payload-dispatched-command", law: LAW, difference: "unexpected command/close effect", history: { constructed: "query-refilter-before-active-base" },
      corrupt: trace => trace.map(o => o.checkpoint === "whole-0" ? { ...o, value: { ...(o.value as Snapshot), executed: ["dummy-command"] } } : o),
    },
  ],
});
