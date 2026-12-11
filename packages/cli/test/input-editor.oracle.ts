/**
 * Existing C1–C3 editor paste semantics include the published autocomplete view.
 * A direct render after input can hide a missed repaint. Real TuiMainScreen
 * snapshots below record its last published frame and the raw terminal writes.
 * Logical insertion uses the existing independent editor model. Scheduling and
 * callback/render counts are free; finite host work settles before checkpoints.
 */
import { oracleProperty, useOracleClock, type Observation } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { AutocompleteEngine, EditorBar, HARSI_MIDNIGHT_THEME, TuiMainScreen, VirtualTerminal, compileTheme } from "../src/index.js";
import { applyIndependentEditorPaste, stripAnsi } from "./menu-input-paste.support.js";

const LAW = "menu-input-paste:editor-published-autocomplete";
const START = "\x1b[200~", END = "\x1b[201~";
const prefixes = ["/m", "/me", "/mod"] as const;
interface Case { readonly prefix: typeof prefixes[number]; readonly popup: boolean; readonly payload: string; readonly cuts: readonly number[] }
interface Snapshot { readonly text: string; readonly autocomplete: boolean; readonly published: readonly string[]; readonly output: string; readonly submitted: readonly string[] }
interface Result { readonly before: Snapshot; readonly after: Snapshot; readonly chunks: readonly string[]; readonly escapeBefore: Snapshot; readonly escapeAfter: Snapshot; readonly recovery: Snapshot; readonly flushedRecovery: Snapshot; readonly disposalBefore: Snapshot; readonly disposalAfter: Snapshot }
const payload = fc.array(fc.constantFrom(..."aé🙂 /~.qwxz\t\r\n\x03\x13\x7f")).map(chars => chars.join(""), text => {
  if (typeof text !== "string") throw new Error("expected editor payload");
  return Array.from(text);
});
const arbitrary = fc.array(fc.record({ prefix: fc.constantFrom(...prefixes), popup: fc.boolean(), payload, cuts: fc.array(fc.nat()) }), { minLength: 1 });
const popupPublished = (snapshot: Snapshot) => snapshot.published.some(line => stripAnsi(line).includes("Autocomplete ("));

export const editorPublishedAutocompleteProperty = oracleProperty({
  id: LAW,
  law: {
    statement: "For every framed EditorBar paste, logical insertion preserves editor text semantics, closes autocomplete in both public state and the published view, and never submits; those effects agree across legal chunk partitions. Ordinary Escape closes that view without changing text, and subsequent fresh input retains its meaning. Pending input does not change the editor after normal disposal.",
    authority: "Existing approved C1–C3 component paste and input cleanup contract; test/editor-bar.test.ts bracketed paste and autocomplete examples; independent menu model already closes autocomplete on paste.",
    limits: "Real EditorBar and virtual-terminal TuiMainScreen with finite host tasks settled; no exact scheduling, render/callback count, ranking or raw terminal byte layout promise.",
  },
  owns: ["src/overlays/menu-input-adapter.ts", "src/components/editor-bar.ts#hasAutocomplete", "src/components/editor-bar.ts#closeAutocomplete", "src/components/editor-bar.ts#forwardWrappedPaste", "src/components/editor-bar.ts#requestRender"],
  histories: {
    arbitrary, runs: 40, fixedSeeds: [20261209, 20261210], bases: 1,
    states: ["popup-published", "empty-paste-popup-cleared", "plain-empty-neighbor", "nonempty-paste", "control-joined-line-ending", "escape-popup-and-fresh-key", "flushed-c1-and-fresh-key", "pending-escape-disposal", "active-base"],
    constructed: [{
      name: "popup-and-empty-frame-before-active-base", enters: ["popup-published", "empty-paste-popup-cleared", "plain-empty-neighbor", "nonempty-paste", "control-joined-line-ending", "escape-popup-and-fresh-key", "flushed-c1-and-fresh-key", "pending-escape-disposal", "active-base"],
      build: generated => [
        { prefix: "/m" as const, popup: true, payload: "\x03\x13\x7f", cuts: [1, 2, 5, 11] },
        { prefix: "/me" as const, popup: false, payload: "\x03\x13\x7f", cuts: [1, 3, 5] },
        { prefix: "/mod" as const, popup: true, payload: "a🙂\nq\tw\r\nz", cuts: [1, 2, 7, 13] },
        { prefix: "/m" as const, popup: false, payload: "é\nx", cuts: [2, 5, 8] },
        { prefix: "/m" as const, popup: true, payload: "\r\x03\n", cuts: [1, 3, 7, 10] },
        ...generated,
      ],
    }],
  },
  model: history => history.map(c => ({ before: c.prefix, popup: c.popup, after: applyIndependentEditorPaste(c.prefix, c.payload) })),
  reached: (history, trace) => {
    const states = new Set<string>();
    for (const observation of trace.filter(o => /^case-\d+-whole$/.test(o.checkpoint))) {
      const raw = observation.value as Result;
      if (raw.before.autocomplete && popupPublished(raw.before)) states.add("popup-published");
      if (raw.before.autocomplete && popupPublished(raw.before) && !raw.after.autocomplete && !popupPublished(raw.after) && raw.before.text === raw.after.text) states.add("empty-paste-popup-cleared");
      if (!raw.before.autocomplete && !popupPublished(raw.before) && !raw.after.autocomplete && !popupPublished(raw.after) && raw.before.text === raw.after.text && !raw.after.submitted.length) states.add("plain-empty-neighbor");
      if (raw.before.text !== raw.after.text && !raw.after.autocomplete && !popupPublished(raw.after)) states.add("nonempty-paste");
      if (raw.chunks.join("").includes("\r\x03\n") && raw.after.text === raw.before.text + "\n" && !raw.after.autocomplete && !popupPublished(raw.after)) states.add("control-joined-line-ending");
      if (raw.escapeBefore.autocomplete && popupPublished(raw.escapeBefore) && !raw.escapeAfter.autocomplete && !popupPublished(raw.escapeAfter) && raw.escapeBefore.text === raw.escapeAfter.text && raw.recovery.text === raw.escapeAfter.text + "a") states.add("escape-popup-and-fresh-key");
      if (raw.flushedRecovery.text === raw.recovery.text + "a" && !raw.flushedRecovery.submitted.length) states.add("flushed-c1-and-fresh-key");
      if (raw.disposalBefore.autocomplete && popupPublished(raw.disposalBefore) && raw.disposalAfter.autocomplete && popupPublished(raw.disposalAfter)) states.add("pending-escape-disposal");
      if (history.length > 5 && Number(observation.checkpoint.split("-")[1]) >= 5 && raw.before.text && raw.after.published.length) states.add("active-base");
    }
    return [...states];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock();
    try {
      for (const [i, c] of history.entries()) for (const variant of ["whole", "partitioned", "singletons"] as const) {
        const terminal = new VirtualTerminal({ columns: 160, rows: 50 });
        const tui = new TuiMainScreen(terminal);
        const submitted: string[] = [];
        const autocomplete = new AutocompleteEngine({ index: { commands: ["/model", "/memory"], workflows: [], skills: [], roles: [], workspaceFiles: [], engramTopics: [] } });
        const bar = new EditorBar({ tui, theme: compileTheme(HARSI_MIDNIGHT_THEME), autocomplete, onSubmit: text => { submitted.push(text); } });
        const snapshot = (): Snapshot => ({ text: bar.getText(), autocomplete: bar.isAutocompleteOpen(), published: [...tui.captureRenderState().previousLines], output: terminal.getOutput(), submitted: [...submitted] });
        const input = (action: () => void): boolean => {
          try { action(); return true; }
          catch (error) { observe(`input-error-${i}-${variant}`, { error: String(error) }); return false; }
        };
        let disposed = false;
        try {
          tui.addChild(bar); tui.setFocus(bar); tui.start();
          if (!input(() => { if (c.popup) { bar.setText("/"); for (const key of c.prefix.slice(1)) bar.handleInput(key); } else bar.setText(c.prefix); })) return;
          await vi.runAllTimersAsync();
          const before = snapshot();
          terminal.clearOutput();
          const frame = START + c.payload + END;
          const cuts = [...new Set(c.cuts.map(cut => 1 + cut % (frame.length - 1)))].sort((a, b) => a - b);
          const points = [0, ...cuts, frame.length];
          const chunks = variant === "whole" ? [frame] : variant === "singletons" ? frame.split("") : points.slice(1).map((end, index) => frame.slice(points[index], end));
          if (!input(() => { for (const chunk of chunks) bar.handleInput(chunk); })) return;
          await vi.runAllTimersAsync();
          const after = snapshot();
          if (!input(() => { bar.setText("/"); for (const key of c.prefix.slice(1)) bar.handleInput(key); })) return;
          await vi.runAllTimersAsync();
          const escapeBefore = snapshot();
          if (!input(() => bar.handleInput("\x1b"))) return;
          await vi.runAllTimersAsync();
          const escapeAfter = snapshot();
          if (!input(() => bar.handleInput("a"))) return;
          await vi.runAllTimersAsync();
          const recovery = snapshot();
          if (!input(() => { bar.handleInput("\x9b1"); bar.flushPendingInput(); bar.handleInput("a"); })) return;
          await vi.runAllTimersAsync();
          const flushedRecovery = snapshot();
          if (!input(() => { bar.setText("/"); for (const key of c.prefix.slice(1)) bar.handleInput(key); })) return;
          await vi.runAllTimersAsync();
          const disposalBefore = snapshot();
          if (!input(() => bar.handleInput("\x1b"))) return;
          bar.dispose(); disposed = true;
          await vi.runAllTimersAsync();
          observe(`case-${i}-${variant}`, { before, after, chunks, escapeBefore, escapeAfter, recovery, flushedRecovery, disposalBefore, disposalAfter: snapshot() } satisfies Result);
        } finally { if (!disposed) bar.dispose(); tui.stop(); }
      }
    } finally { clock.release(); }
  },
  check: (_history, trace, expected) => {
    const failure = trace.find(o => o.checkpoint.startsWith("input-error-") && typeof (o.value as { error?: unknown })?.error === "string");
    if (failure) return { kind: "violation", checkpoint: failure.checkpoint, law: LAW, difference: "editor input failed" };
    for (const [i, wanted] of expected.entries()) for (const variant of ["whole", "partitioned", "singletons"]) {
      const checkpoint = `case-${i}-${variant}`;
      const raw = trace.find(o => o.checkpoint === checkpoint)?.value as Result | undefined;
      let difference: string | undefined;
      if (!raw) difference = "missing raw editor frame";
      else if (raw.before.text !== wanted.before || raw.after.text !== wanted.after) difference = "logical editor text";
      else if (raw.before.autocomplete !== wanted.popup || popupPublished(raw.before) !== wanted.popup) difference = "initial autocomplete was not published";
      else if (raw.after.autocomplete) difference = "paste left autocomplete open";
      else if (popupPublished(raw.after)) difference = "published autocomplete stayed open";
      else if (raw.after.submitted.length) difference = "paste submitted text";
      else if (raw.escapeBefore.text !== wanted.before || !raw.escapeBefore.autocomplete || !popupPublished(raw.escapeBefore)) difference = "Escape initial autocomplete was not published";
      else if (raw.escapeAfter.text !== wanted.before || raw.escapeAfter.autocomplete || popupPublished(raw.escapeAfter)) difference = "Escape left autocomplete open";
      else if (raw.recovery.text !== wanted.before + "a") difference = "Escape swallowed fresh input";
      else if (raw.flushedRecovery.text !== wanted.before + "aa") difference = "flushed C1 prefix swallowed fresh input";
      else if (raw.flushedRecovery.submitted.length) difference = "flushed C1 recovery submitted text";
      else if (raw.disposalBefore.text !== wanted.before || !raw.disposalBefore.autocomplete || !popupPublished(raw.disposalBefore)) difference = "disposal initial autocomplete was not published";
      else if (raw.disposalAfter.text !== wanted.before || !raw.disposalAfter.autocomplete || !popupPublished(raw.disposalAfter) || raw.disposalAfter.submitted.length) difference = "pending input changed disposed editor";
      if (difference) return { kind: "violation", checkpoint, law: LAW, difference };
    }
    return { kind: "pass" };
  },
  calibrations: [
    {
      name: "raw-disposed-editor-changed", law: LAW, difference: "pending input changed disposed editor", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-0-whole" ? { ...o, value: { ...raw, disposalAfter: { ...raw.disposalAfter, autocomplete: false } } } : o; }),
    },
    {
      name: "raw-flushed-c1-submitted", law: LAW, difference: "flushed C1 recovery submitted text", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-0-whole" ? { ...o, value: { ...raw, flushedRecovery: { ...raw.flushedRecovery, submitted: ["unexpected"] } } } : o; }),
    },
    {
      name: "raw-flushed-c1-swallowed-fresh-input", law: LAW, difference: "flushed C1 prefix swallowed fresh input", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-0-whole" ? { ...o, value: { ...raw, flushedRecovery: raw.recovery } } : o; }),
    },
    ...(["state", "published", "fresh"] as const).map(part => ({
      name: `raw-escape-${part}-corruption`, law: LAW, difference: part === "fresh" ? "Escape swallowed fresh input" : "Escape left autocomplete open", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: (trace: readonly Observation[]) => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-0-whole" ? { ...o, value: { ...raw, ...(part === "fresh" ? { recovery: { ...raw.recovery, text: raw.escapeAfter.text } } : { escapeAfter: { ...raw.escapeAfter, ...(part === "state" ? { autocomplete: true } : { published: raw.escapeBefore.published }) } }) } } : o; }),
    })),
    {
      name: "raw-valid-editor-input-threw", law: LAW, difference: "editor input failed", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => o.checkpoint === "case-1-whole" ? { ...o, checkpoint: "input-error-1-whole", value: { error: "Error: valid-input-rejected" } } : o),
    },
    {
      name: "raw-control-joined-newline-duplicated", law: LAW, difference: "logical editor text", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-4-whole" ? { ...o, value: { ...raw, after: { ...raw.after, text: raw.before.text + "\n\n" } } } : o; }),
    },
    {
      name: "raw-published-popup-stale", law: LAW, difference: "published autocomplete stayed open", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-0-whole" ? { ...o, value: { ...raw, after: { ...raw.after, published: raw.before.published } } } : o; }),
    },
    {
      name: "raw-autocomplete-not-closed", law: LAW, difference: "paste left autocomplete open", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-0-whole" ? { ...o, value: { ...raw, after: { ...raw.after, autocomplete: true } } } : o; }),
    },
    {
      name: "raw-editor-text-lost", law: LAW, difference: "logical editor text", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-2-whole" ? { ...o, value: { ...raw, after: { ...raw.after, text: raw.before.text } } } : o; }),
    },
    {
      name: "raw-paste-submitted", law: LAW, difference: "paste submitted text", history: { constructed: "popup-and-empty-frame-before-active-base" },
      corrupt: trace => trace.map(o => { const raw = o.value as Result; return o.checkpoint === "case-0-whole" ? { ...o, value: { ...raw, after: { ...raw.after, submitted: ["unexpected"] } } } : o; }),
    },
  ],
});
