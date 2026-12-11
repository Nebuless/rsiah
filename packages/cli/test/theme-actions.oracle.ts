/** C1/C3 ordinary theme navigation; raw public preview/selection/cancel and displayed rows. */
import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { BUILTIN_THEME_NAMES, getBuiltinTheme, compileTheme } from "../src/index.js";
import { ThemePickerOverlay } from "../src/overlays/theme-picker.js";
import { stripAnsi } from "./menu-input-paste.support.js";

const LAW = "menu-input-paste:theme-actions";
const keys = ["up", "down", "unknown", "paste"] as const;
type Key = typeof keys[number];
type Case = {
  initial: typeof BUILTIN_THEME_NAMES[number];
  keys: Key[];
  finish: "select" | "escape" | "dispose";
  failure: "none" | "error" | "string";
  commitKey: "\r" | "\n";
  invalidator: boolean;
};
type History = { cases: Case[] };
type Result = { events: string[][]; selected: string | null; displayed: string | null; errorVisible: boolean; closed: boolean; inputError?: string };
const arbitrary = fc.record({ cases: fc.array(fc.record({
  initial: fc.constantFrom(...BUILTIN_THEME_NAMES),
  keys: fc.array(fc.constantFrom(...keys), { maxLength: 12 }),
  finish: fc.constantFrom("select" as const, "escape" as const, "dispose" as const),
  failure: fc.constantFrom("none" as const, "error" as const, "string" as const),
  commitKey: fc.constantFrom("\r" as const, "\n" as const),
  invalidator: fc.boolean(),
}), { minLength: 1 }) });
const examples: Case[] = [
  { initial: "tokyo-dusk", keys: ["up", "unknown", "paste"], finish: "select", failure: "none", commitKey: "\r", invalidator: true },
  { initial: "rose-pine", keys: ["down"], finish: "escape", failure: "none", commitKey: "\r", invalidator: true },
  { initial: "nord", keys: ["down", "up"], finish: "dispose", failure: "none", commitKey: "\r", invalidator: true },
  { initial: "tokyo-dusk", keys: ["down"], finish: "select", failure: "error", commitKey: "\r", invalidator: true },
  { initial: "gruvbox-dark", keys: ["up"], finish: "select", failure: "string", commitKey: "\n", invalidator: true },
  { initial: "catppuccin-mocha", keys: ["down", "unknown", "paste"], finish: "select", failure: "none", commitKey: "\n", invalidator: false },
];
const model = (history: History): Result[] => history.cases.map(c => {
  const ring: string[] = [...BUILTIN_THEME_NAMES];
  while (ring[0] !== c.initial) ring.push(ring.shift()!);
  const events: string[][] = [];
  for (const key of c.keys) {
    if (key === "up") ring.unshift(ring.pop()!);
    if (key === "down") ring.push(ring.shift()!);
    if (key === "up" || key === "down") events.push(["preview", ring[0]!, "truecolor"]);
  }
  const selected = ring[0]!;
  if (c.finish === "select") events.push(["select", selected]);
  const committed = c.finish === "select" && c.failure === "none";
  const closed = committed || c.finish === "escape";
  if (closed) events.push(["close"]);
  if (!committed) events.push(["cancel", c.initial]);
  return { events, selected, displayed: c.invalidator ? selected : c.initial, errorVisible: c.finish === "select" && c.failure !== "none", closed };
});

export const themeActionsProperty = oracleProperty({
  id: LAW,
  law: {
    statement: "For every ordinary theme-menu key history, displayed selection and previews agree; selecting closes on success, cancellation restores the initial theme, and framed payloads cannot navigate, select or close the menu.",
    authority: "Approved C1/C3/C4 in specs/hars-28/request.md; themes-and-help-overlays.test.ts preview/cancel/select example and public ThemePickerOptions callbacks. Approved public Escape handled result is enforced separately in public-escape-hook.oracle.ts.",
    limits: "Direct keyboard input and component consumer publishing render on invalidation; failure callbacks are local Error/string neighbors. No callback-count or redraw-count promise.",
  },
  owns: ["src/overlays/theme-picker.ts#ThemePickerOverlay.handleKeyInput", "src/overlays/theme-picker.ts#ThemePickerOverlay.dispose", "src/overlays/theme-picker.ts#ThemePickerOverlay.invalidate"],
  histories: {
    arbitrary, runs: 40, fixedSeeds: [20261209, 20261210], bases: 1,
    states: ["preview", "selected", "cancelled", "failure-visible", "active-base"],
    constructed: [{ name: "theme-actions-and-active-base", enters: ["preview", "selected", "cancelled", "failure-visible", "active-base"], build: generated => ({ cases: [...examples, ...generated.cases] }) }],
  },
  resolve: history => history,
  model,
  reached: (history, trace) => {
    const actual = trace.filter(o => o.checkpoint.startsWith("case-")).map(o => o.value as Result);
    return [
      ...(actual.some(r => r.events.some(e => e[0] === "preview")) ? ["preview"] : []),
      ...(actual.some(r => r.events.some(e => e[0] === "select") && r.closed) ? ["selected"] : []),
      ...(actual.some(r => r.events.some(e => e[0] === "cancel")) ? ["cancelled"] : []),
      ...(actual.some(r => r.errorVisible && !r.closed) ? ["failure-visible"] : []),
      ...(history.cases.length > examples.length && actual.length === history.cases.length ? ["active-base"] : []),
    ];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock();
    try {
      for (const [i, c] of history.cases.entries()) {
        const events: string[][] = [];
        let displayed = "";
        let closed = false;
        let overlay: ThemePickerOverlay;
        const draw = () => { displayed = stripAnsi(overlay.render(100).join("\n")); };
        overlay = new ThemePickerOverlay({
          theme: compileTheme(getBuiltinTheme(c.initial)!),
          onPreview: t => { events.push(["preview", t.name, t.colorMode]); },
          onCancel: t => { events.push(["cancel", t.name]); },
          onSelect: name => { events.push(["select", name]); if (c.failure === "error") throw new Error("theme-save-failed"); if (c.failure === "string") throw "theme-save-failed"; },
          onClose: () => { events.push(["close"]); closed = true; },
          ...(c.invalidator ? { onInvalidate: draw } : {}),
        });
        let inputError: string | undefined;
        let fresh = "";
        let disposed = false;
        try {
          draw();
          for (const key of c.keys) {
            const chunks = key === "paste" ? ["\x1b[2", "00~\x1b[A\r\x1b[Bz", "\x1b[20", "1~"] : [key === "up" ? "\x1b[A" : key === "down" ? "\x1b[B" : "z"];
            for (const chunk of chunks) overlay.handleInput(chunk);
          }
          if (c.finish === "select") overlay.handleInput(c.commitKey);
          if (c.finish === "escape") { overlay.handleInput("\x1b"); await vi.advanceTimersByTimeAsync(150); }
          fresh = stripAnsi(overlay.render(100).join("\n"));
          overlay.dispose(); disposed = true;
          for (const input of ["\x1b[B", "\r", "\x1b"]) overlay.handleInput(input);
          await vi.advanceTimersByTimeAsync(150);
        } catch (cause) { inputError = String(cause); }
        finally { if (!disposed) overlay.dispose(); }
        const selected = (text: string) => text.match(/❯ ([^│\n]+)/)?.[1]?.trim() ?? null;
        observe(`case-${i}`, { events, selected: selected(fresh), displayed: selected(displayed), errorVisible: (c.invalidator ? displayed : fresh).includes("theme-save-failed"), closed, ...(inputError ? { inputError } : {}) } satisfies Result);
      }
    } finally { clock.release(); }
  },
  check: (_history, trace, expected) => {
    for (const [i, result] of expected.entries()) {
      const actual = trace.find(o => o.checkpoint === `case-${i}`)?.value;
      if (JSON.stringify(actual) !== JSON.stringify(result)) return { kind: "violation", checkpoint: `case-${i}`, law: LAW, difference: `theme action result: ${JSON.stringify(actual)} expected=${JSON.stringify(result)}` };
    }
    return { kind: "pass" };
  },
  calibrations: [
    { name: "missing-preview", law: LAW, difference: "theme action result", history: { constructed: "theme-actions-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), events: [] } } : o) },
    { name: "stale-display", law: LAW, difference: "theme action result", history: { constructed: "theme-actions-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), displayed: "tokyo-dusk" } } : o) },
    { name: "missing-cancel", law: LAW, difference: "theme action result", history: { constructed: "theme-actions-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-1" ? { ...o, value: { ...(o.value as Result), events: [] } } : o) },
    { name: "hidden-failure", law: LAW, difference: "theme action result", history: { constructed: "theme-actions-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-3" ? { ...o, value: { ...(o.value as Result), errorVisible: false } } : o) },
  ],
});
