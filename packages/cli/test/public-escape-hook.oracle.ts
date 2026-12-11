/**
 * Public overlay Escape hooks report whether they handled Escape. This oracle
 * owns those hooks and their close/backtrack effects, observed at the direct
 * hook return and the published checkpoint view.
 *
 * ```ts
 * theme.handleEscape() // → true, closes and cancels the preview
 * checkpoint.handleEscape() // → true, publishes decision view when editing
 * palette.handleEscape() // → false, leaves default handling to its caller
 * ```
 *
 * Returning true is not limited to keeping a surface open: theme/help close,
 * while checkpoint edit returns to decision mode and clears the pending edit.
 * For every public hook call, C1/C3 require its boolean result to agree with
 * that semantic action (owner decision2026-12-09 in specs/hars-28/request.md).
 * The independent model predicts closing, backtracking or default handling
 * from the initial semantic surface; it never reads the component result.
 *
 * Fresh real components receive dummy framed text. The driver records the
 * raw boolean, close receipt, public mode/edit buffer and callback-published
 * render before/after the hook. Corrupted returns and a stale published edit
 * view must fail. Every known surface precedes the retained generated cases.
 * No callback/render counts, post-close hooks or external services are promised.
 */
import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { CheckpointModal, CommandPaletteOverlay, HelpOverlay, ModelSwitcherOverlay, RoleSwitcherOverlay, SessionsOverlay, ThemePickerOverlay, compileTheme, getBuiltinTheme, createDefaultKeymapBindings } from "../src/index.js";

const LAW = "menu-input-paste:public-escape-handled-result";
const surfaces = ["theme", "help", "checkpoint-edit", "checkpoint-decision", "palette", "model", "role", "sessions"] as const;
type Case = { surface: typeof surfaces[number]; payload: string };
type Result = { handled: boolean; closed: boolean; mode: string | undefined; callerHandles: boolean; beforeEdit: boolean | undefined; displayedEdit: boolean | undefined; editBuffer: string | undefined; error?: string };
const word = fc.array(fc.constantFrom(..."dummy-é?"), { maxLength: 16 }).map(a => a.join(""), s => { if (typeof s !== "string") throw new Error("expected dummy text"); return Array.from(s); });
const arbitrary = fc.array(fc.record({ surface: fc.constantFrom(...surfaces), payload: word }), { minLength: 1 });
const expected = (c: Case): Result => {
  const closes = c.surface === "theme" || c.surface === "help";
  const backtracks = c.surface === "checkpoint-edit";
  return { handled: closes || backtracks, closed: closes, mode: c.surface.startsWith("checkpoint-") ? "decision" : undefined, callerHandles: !closes && !backtracks, beforeEdit: c.surface.startsWith("checkpoint-") ? backtracks : undefined, displayedEdit: c.surface.startsWith("checkpoint-") ? false : undefined, editBuffer: c.surface.startsWith("checkpoint-") ? "" : undefined };
};

export const publicEscapeHookProperty = oracleProperty({
  id: LAW,
  law: {
    statement: "For every public overlay Escape-hook call, closing/cancelling or inner-mode backtracking reports true and publishes that action; a hook leaving default handling to its caller reports false.",
    authority: "Owner2026-12-09 Keep API; enforce handled result; specs/hars-28/request.md superseding public Escape-hook decision and C1/C3.",
    limits: "Fresh real component per scenario, local callbacks and dummy framed text; no callback/render counts or post-close hook promise.",
  },
  owns: [
    "src/overlays/theme-picker.ts#ThemePickerOverlay.handleEscape",
    "src/overlays/help-overlay.ts#HelpOverlay.handleEscape",
    "src/overlays/checkpoint-modal.ts#CheckpointModal.handleEscape",
    "src/overlays/command-palette.ts#CommandPaletteOverlay.handleEscape",
    "src/overlays/model-switcher.ts#ModelSwitcherOverlay.handleEscape",
    "src/overlays/role-switcher.ts#RoleSwitcherOverlay.handleEscape",
    "src/overlays/sessions-overlay.ts#SessionsOverlay.handleEscape",
  ],
  histories: {
    arbitrary, runs: 40, fixedSeeds: [20261209, 20261210], bases: 1,
    states: ["closing-hook", "backtracking-hook", "default-hook", "active-base"],
    constructed: [{ name: "all-public-hooks-and-active-base", enters: ["closing-hook", "backtracking-hook", "default-hook", "active-base"], build: generated => [...surfaces.map(surface => ({ surface, payload: "dummy" })), ...generated] }],
  },
  model: history => history.map(expected),
  reached: (history, trace) => {
    const results = trace.map(o => o.value as Result);
    return [
      ...(results.some(r => r.handled && r.closed) ? ["closing-hook"] : []),
      ...(results.some(r => r.handled && !r.closed && r.mode === "decision") ? ["backtracking-hook"] : []),
      ...(results.some(r => r.handled === false && r.callerHandles && !r.closed) ? ["default-hook"] : []),
      ...(history.length > surfaces.length && results.length === history.length && results.every(r => !r.error) ? ["active-base"] : []),
    ];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock();
    try {
      for (const [i, c] of history.entries()) {
        let closed = false;
        let displayedEdit: boolean | undefined;
        let publish = () => {};
        const options = { theme: compileTheme(getBuiltinTheme("tokyo-dusk")!), onClose: () => { closed = true; }, onInvalidate: () => publish() };
        const target = c.surface === "theme" ? new ThemePickerOverlay({ ...options, onPreview: () => {}, onSelect: () => {}, onCancel: () => {} })
          : c.surface === "help" ? new HelpOverlay({ ...options, bindings: createDefaultKeymapBindings() })
          : c.surface.startsWith("checkpoint-") ? new CheckpointModal({ ...options, checkpoints: [{ runId: "dummy-run", stepKey: "dummy-step" }] })
          : c.surface === "palette" ? new CommandPaletteOverlay(options)
          : c.surface === "model" ? new ModelSwitcherOverlay({ ...options, models: [] })
          : c.surface === "role" ? new RoleSwitcherOverlay({ ...options, roles: [] })
          : new SessionsOverlay({ ...options, list: async () => [], onSelect: async () => {} });
        publish = () => {
          if (target instanceof CheckpointModal) displayedEdit = target.render(120).join("\n").includes("Edit payload (inline):");
        };
        publish();
        try {
          if (c.surface === "checkpoint-edit") target.handleInput("e");
          target.handleInput(`\x1b[200~${c.payload}\x1b[201~`);
          const beforeEdit = displayedEdit;
          const handled = target.handleEscape();
          observe(`case-${i}`, { handled, closed, mode: target instanceof CheckpointModal ? target.getMode() : undefined, callerHandles: !handled, beforeEdit, displayedEdit, editBuffer: target instanceof CheckpointModal ? target.getEditBuffer() : undefined } satisfies Result);
        } catch (cause) { observe(`case-${i}`, { error: String(cause) }); }
        finally { target.dispose(); }
      }
    } finally { clock.release(); }
  },
  check: (_history, trace, model) => {
    for (const [i, result] of model.entries()) {
      const actual = trace.find(o => o.checkpoint === `case-${i}`)?.value;
      if (JSON.stringify(actual) !== JSON.stringify(result)) return { kind: "violation", checkpoint: `case-${i}`, law: LAW, difference: "public Escape result disagrees with semantic action" };
    }
    return { kind: "pass" };
  },
  calibrations: [
    { name: "backtracking-view-stale", law: LAW, difference: "public Escape result", history: { constructed: "all-public-hooks-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-2" ? { ...o, value: { ...(o.value as Result), displayedEdit: true } } : o) },
    { name: "closing-hook-false", law: LAW, difference: "public Escape result", history: { constructed: "all-public-hooks-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), handled: false, callerHandles: true } } : o) },
    { name: "backtracking-hook-false", law: LAW, difference: "public Escape result", history: { constructed: "all-public-hooks-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-2" ? { ...o, value: { ...(o.value as Result), handled: false, callerHandles: true } } : o) },
    { name: "default-hook-true", law: LAW, difference: "public Escape result", history: { constructed: "all-public-hooks-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-4" ? { ...o, value: { ...(o.value as Result), handled: true, callerHandles: false } } : o) },
  ],
});
