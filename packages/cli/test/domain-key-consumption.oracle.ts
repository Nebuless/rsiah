/*
Ordinary card and cancellation keys consume their input before another view can
open. This oracle exercises that C1/C3 promise through HarsiTuiApp and temporary,
conflict-free keybindings, observing overlays, focused cards and host effects.
It owns the card/editor domain handlers, alongside the broader normal-key oracle.

terminal.sendInput(scopedCardKey) // → selected card changes, overlay stays closed
terminal.sendInput(cardNavigation) // → focused card changes, overlay stays closed
terminal.sendInput(workingEscape) // → stopping notice and optional host cancellation

Each case gets a fresh public app with two identified cards. Scoped card bindings
overlap the shared raw control shortcuts; global palette bindings overlap card
navigation and Escape. Existing scoped behavior must finish before fallthrough.
Idle Escape is the neighboring case where the palette binding remains available.
No private consumed return, render count or timer count is part of the check.
Constructed cases precede every generated base without replacing its keys.
*/
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationId, EntryId } from "@harsi/core";
import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { HarsiTuiApp, VirtualTerminal } from "../src/index.js";
import { createSpyHostClient } from "./menu-input-paste.support.js";

const LAW = "menu-input-paste:domain-key-consumption";
const commands = ["python", "diff", "spillover", "previous", "next", "unknown", "working-escape", "idle-escape"] as const;
type Command = typeof commands[number];
interface History { commands: readonly Command[]; withHost: boolean }
interface Result { editorDrafts: readonly string[]; screen: string; overlay: string | null; index: number; modes: readonly string[]; aborts: number; stopping: boolean; error?: string }
const raw: Record<Command, string> = { python: "\x12", diff: "\x17", spillover: "\x01", previous: "k", next: "j", unknown: "z", "working-escape": "\x1b", "idle-escape": "\x1b" };
function model(history: History): Result[] {
  return history.commands.map(command => {
    const editor = command.endsWith("escape");
    const mode = command === "python" || command === "diff" || command === "spillover" ? command : "collapsed";
    return { editorDrafts: [], screen: "main", overlay: command === "idle-escape" ? "command-palette" : null, index: editor ? -1 : command === "previous" || command === "next" ? 1 : 0, modes: [mode, "collapsed"], aborts: command === "working-escape" && history.withHost ? 1 : 0, stopping: command === "working-escape" };
  });
}
export const domainKeyConsumption = oracleProperty({
  id: LAW,
  law: { statement: "For every ordinary scoped card or working-editor cancellation key, its documented action completes without falling through into another view; an idle editor keeps its ordinary configured shortcuts.", authority: "Approved C1/C3; test/keymap.test.ts scoped-before-global bindings; test/quick-cycle-hotkeys.test.ts; normal card/cancellation behavior.", limits: "VirtualTerminal; isolated conflict-free fixture bindings, two identified cards and optional host; no private return/count promise." },
  owns: ["src/app.ts#HarsiTuiApp.handleReplCardDomainKey", "src/app.ts#HarsiTuiApp.handleEditorDomainKey"],
  histories: {
    arbitrary: fc.record({ commands: fc.array(fc.constantFrom(...commands), { minLength: 1 }), withHost: fc.boolean() }),
    runs: 40, fixedSeeds: [20261209, 20261210], bases: 1,
    states: ["scoped-card", "navigation", "working-cancellation", "idle-neighbor", "active-base"],
    constructed: [{ name: "scoped-keys-and-active-base", enters: ["scoped-card", "navigation", "working-cancellation", "idle-neighbor", "active-base"], build: generated => ({ ...generated, commands: [...commands, ...generated.commands] }) }],
  },
  model,
  reached: (history, trace) => {
    const results = history.commands.map((_, i) => trace.find(o => o.checkpoint === `case-${i}`)?.value as Result | undefined);
    return [
      ...(results.some(r => r?.modes[0] === "python" && r.overlay === null) ? ["scoped-card"] : []),
      ...(results.some(r => r?.index === 1 && r.overlay === null) ? ["navigation"] : []),
      ...(results.some(r => r?.stopping && r.overlay === null) ? ["working-cancellation"] : []),
      ...(results.some(r => r?.overlay === "command-palette" && !r.stopping) ? ["idle-neighbor"] : []),
      ...(results.length > commands.length && results.every(Boolean) ? ["active-base"] : []),
    ];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock();
    try {
      for (const [i, command] of history.commands.entries()) {
        const piHome = mkdtempSync(path.join(os.tmpdir(), "harsi-consumed-key-"));
        const bindingPath = path.join(piHome, "harness", "tui", "keybindings.json");
        mkdirSync(path.dirname(bindingPath), { recursive: true });
        writeFileSync(bindingPath, JSON.stringify({ "repl.togglePython": ["e", "ctrl+r"], "repl.toggleDiff": ["d", "ctrl+w"], "repl.toggleSpillover": ["o", "ctrl+a"], "palette.open": ["ctrl+p", "k", "j", "escape"] }));
        const terminal = new VirtualTerminal({ columns: 160, rows: 50 });
        const spy = createSpyHostClient();
        const editorDrafts: string[] = [];
        const app = new HarsiTuiApp({ piHome, terminal, watchConfig: false, launchExternalEditor: async draft => { editorDrafts.push(draft); return null; }, conversationId: 1 as ConversationId, initialStatus: spy.status, hostClient: history.withHost ? spy.client : undefined });
        try {
          app.start();
          const entries = [1, 2].map(n => ({ id: (n + 1) as EntryId, message: { role: "assistant" as const, content: [{ type: "toolCall" as const, id: `tc-${n}`, name: "repl_exec", arguments: { code: `print(${n})` } }], api: "anthropic-messages" as const, provider: "anthropic", model: "claude-sonnet-4", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse" as const, timestamp: n } }));
          app.updateConversation({ ...spy.baseConversation, entries, isWorking: command === "working-escape" });
          app.setMainScope(command.endsWith("escape") ? "editor" : "replCard");
          if (!command.endsWith("escape")) app.getTranscript().focusCard(0);
          let error: string | undefined;
          try { terminal.sendInput(raw[command]); if (command.endsWith("escape")) app.flushPendingInput(); } catch (cause) { error = String(cause); }
          for (let n = 0; n < 20; n++) await Promise.resolve();
          await vi.advanceTimersByTimeAsync(150);
          observe(`case-${i}`, { ...(error ? { error } : {}), editorDrafts: [...editorDrafts], screen: app.getMode(), overlay: app.getActiveOverlayKind() ?? null, index: app.getTranscript().getFocusedCardIndex(), modes: app.getTranscript().getCards().map(c => c.getMode()), aborts: spy.getAbortCount(), stopping: app.getTranscript().getItems().some(item => item.kind === "system" && item.text === "Stopping agent…") } satisfies Result);
        } finally { app.stop(); rmSync(piHome, { recursive: true, force: true }); }
      }
    } finally { clock.release(); }
  },
  check: (_history, trace, expected) => {
    for (const [i, result] of expected.entries()) {
      const actual = trace.find(o => o.checkpoint === `case-${i}`)?.value;
      if (JSON.stringify(actual) !== JSON.stringify(result)) return { kind: "violation", checkpoint: `case-${i}`, law: LAW, difference: `scoped keyboard result: ${JSON.stringify(actual)} expected=${JSON.stringify(result)}` };
    }
    return { kind: "pass" };
  },
  calibrations: [
    { name: "scoped-key-launched-editor", law: LAW, difference: "scoped keyboard result", history: { constructed: "scoped-keys-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), editorDrafts: ["unexpected"] } } : o) },
    { name: "alternate-screen-fallthrough", law: LAW, difference: "scoped keyboard result", history: { constructed: "scoped-keys-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-1" ? { ...o, value: { ...(o.value as Result), screen: "alt" } } : o) },
    { name: "shared-shortcut-fallthrough", law: LAW, difference: "scoped keyboard result", history: { constructed: "scoped-keys-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-0" ? { ...o, value: { ...(o.value as Result), overlay: "role-switcher" } } : o) },
    { name: "navigation-fallthrough", law: LAW, difference: "scoped keyboard result", history: { constructed: "scoped-keys-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-3" ? { ...o, value: { ...(o.value as Result), overlay: "command-palette" } } : o) },
    { name: "cancel-fallthrough", law: LAW, difference: "scoped keyboard result", history: { constructed: "scoped-keys-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "case-6" ? { ...o, value: { ...(o.value as Result), overlay: "command-palette" } } : o) },
  ],
});
