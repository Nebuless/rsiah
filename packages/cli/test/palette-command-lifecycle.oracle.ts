import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { CommandPaletteOverlay, HarsiTuiApp, VirtualTerminal } from "../src/index.js";

const LAW = "menu-input-paste:default-palette-command-lifecycle";
interface Case { draft: string; replacement: string; result: "replace" | "cancel" | "fail"; tab: boolean; enter: "\r" | "\n" }
interface History { cases: readonly Case[] }
interface Result { selected: string | undefined; completed: string | undefined; drafts: readonly string[]; closed: boolean; suspendedText: string; returnedText: string; receipts: number; notices: readonly string[]; postStopText: string }
const word = fc.array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"), { maxLength: 12 }).map(a => a.join(""), s => { if (typeof s !== "string") throw new Error("word"); return Array.from(s); });
const caseArb: fc.Arbitrary<Case> = fc.record({ draft: word, replacement: word, result: fc.constantFrom("replace", "cancel", "fail"), tab: fc.boolean(), enter: fc.constantFrom("\r", "\n") });
export const paletteCommandLifecycle = oracleProperty({
  id: LAW,
  law: {
    statement: "For every default-catalog /editor selection, Enter or LF executes the displayed command and closes the palette; Tab completes that selection. Input stays suspended while the external editor is pending, then resumes with its returned text or original draft after cancellation/failure. Stopped input remains inert.",
    authority: "Approved C1/C3 ordinary shortcuts/navigation; test/prompt-history-and-editor.test.ts; coordinator's explicit default palette endpoint obligation.",
    limits: "Real HarsiTuiApp and default CommandPaletteOverlay; existing injected launchExternalEditor dependency is controlled. No real external editor or OS TTY claim.",
  },
  owns: ["src/app-input-lifecycle.ts", "src/overlays/command-palette.ts#CommandPaletteOverlay.handleKeyInput", "src/overlays/command-palette.ts#CommandPaletteOverlay.applyTabCompletion"],
  histories: { arbitrary: fc.record({ cases: fc.array(caseArb, { minLength: 1 }) }), runs: 40, fixedSeeds: [20261209, 20261210], bases: 1, states: ["command-pending", "input-resumed", "active-base"], constructed: [{
    name: "all-commit-keys-and-active-base", enters: ["command-pending", "input-resumed", "active-base"], build: generated => ({ cases: [
      ...(["\r", "\n"] as const).flatMap(enter => ([false, true] as const).flatMap(tab => (["replace", "cancel", "fail"] as const).map(result => ({ draft: "draft", replacement: "edited", result, tab, enter })))), ...generated.cases,
    ] }),
  }] },
  model: history => history.cases.map(c => ({ selected: "/editor", completed: c.tab ? "/editor" : undefined, drafts: [c.draft], closed: true, suspendedText: c.draft, returnedText: `${c.result === "replace" && c.replacement.trim() ? c.replacement : c.draft}z`, receipts: 1, notices: c.result === "fail" ? ["External editor unavailable: oracle-editor-failure"] : c.result === "cancel" || !c.replacement.trim() ? ["External editor cancelled or returned empty text."] : [], postStopText: `${c.result === "replace" && c.replacement.trim() ? c.replacement : c.draft}z` })),
  reached: (history, trace) => {
    const results = trace.filter(o => o.checkpoint.startsWith("case-")).map(o => o.value as Result);
    return [
      ...(trace.some(o => o.checkpoint.startsWith("pending-") && (o.value as { drafts: readonly string[] }).drafts.length === 1) ? ["command-pending"] : []),
      ...(results.some((r, i) => r.receipts === 1 && r.returnedText === `${history.cases[i]!.result === "replace" && history.cases[i]!.replacement.trim() ? history.cases[i]!.replacement : history.cases[i]!.draft}z`) ? ["input-resumed"] : []),
      ...(history.cases.length > 12 && results.length === history.cases.length ? ["active-base"] : []),
    ];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock({ maxTimers: 1000 });
    try {
      for (const [i, c] of history.cases.entries()) {
        const piHome = mkdtempSync(path.join(os.tmpdir(), "harsi-palette-command-"));
        const terminal = new VirtualTerminal({ columns: 120, rows: 40 });
        const drafts: string[] = [], releases: Array<() => void> = []; let receipts = 0;
        const app = new HarsiTuiApp({ piHome, workspaceRoot: piHome, terminal, watchConfig: false,
          launchExternalEditor: text => { drafts.push(text); return new Promise<string | null>((resolve, reject) => releases.push(() => c.result === "fail" ? reject(new Error("oracle-editor-failure")) : resolve(c.result === "cancel" ? null : c.replacement))); },
          onCommandResult: () => { receipts++; },
        });
        try {
          app.start(); app.getEditorBar().setText(c.draft); app.openCommandPalette("/editor");
          const palette = app.getActiveOverlayComponent();
          const selected = palette instanceof CommandPaletteOverlay ? palette.getSelectedItem()?.executeValue : undefined;
          if (c.tab) terminal.sendInput("\t");
          const completed = c.tab && palette instanceof CommandPaletteOverlay ? palette.getQuery() : undefined;
          terminal.sendInput(c.enter);
          for (let n = 0; n < 20; n++) await Promise.resolve();
          const closed = app.getActiveOverlayKind() === undefined;
          terminal.sendInput("x");
          const suspendedText = app.getEditorBar().getText();
          observe(`pending-${i}`, { drafts: [...drafts], suspendedText, closed });
          releases.forEach(release => release());
          for (let n = 0; n < 20; n++) await Promise.resolve();
          terminal.sendInput("z");
          await vi.advanceTimersByTimeAsync(150);
          const returnedText = app.getEditorBar().getText();
          const notices = app.getTranscript().getItems().flatMap(item => item.kind === "system" && item.text.startsWith("External editor ") ? [item.text] : []);
          app.stop(); terminal.sendInput("q");
          observe(`case-${i}`, { selected, completed, drafts: [...drafts], closed, suspendedText, returnedText, receipts, notices, postStopText: app.getEditorBar().getText() } satisfies Result);
        } finally { app.stop(); releases.forEach(release => release()); await Promise.resolve(); rmSync(piHome, { recursive: true, force: true }); }
      }
    } finally { clock.release(); }
  },
  check: (_history, trace, expected) => {
    for (const [i, wanted] of expected.entries()) {
      const actual = trace.find(o => o.checkpoint === `case-${i}`)?.value;
      if (JSON.stringify(actual) !== JSON.stringify(wanted)) return { kind: "violation", checkpoint: `case-${i}`, law: LAW, difference: `command lifecycle: actual=${JSON.stringify(actual)} expected=${JSON.stringify(wanted)}` };
    }
    return { kind: "pass" };
  },
  calibrations: [
    { name: "pending-input-leaked", law: LAW, difference: "command lifecycle", history: { constructed: "all-commit-keys-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), suspendedText: "draftx" } } : o) },
    { name: "command-not-executed", law: LAW, difference: "command lifecycle", history: { constructed: "all-commit-keys-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), drafts: [] } } : o) },
    { name: "returned-input-lost", law: LAW, difference: "command lifecycle", history: { constructed: "all-commit-keys-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), returnedText: "edited" } } : o) },
  ],
});
