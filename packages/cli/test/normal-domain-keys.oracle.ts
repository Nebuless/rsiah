import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationId, EntryId } from "@harsi/core";
import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { HarsiTuiApp, VirtualTerminal } from "../src/index.js";
import { createSpyHostClient, isFuzzySubsequence, stripAnsi } from "./menu-input-paste.support.js";

const LAW = "menu-input-paste:normal-domain-keys";
const keys = ["role", "reasoning", "editor", "cards", "popup", "autocomplete", "escape", "working", "idle", "python", "enter", "linefeed", "diff", "spillover", "previous", "next", "up", "down", "unbound"] as const;
type Key = typeof keys[number];
interface History { keys: readonly Key[]; reject: boolean; withHost: boolean; withThinking: boolean; cardCount: number; emptySession: boolean }
interface Snapshot {
  inputError?: string;
  output?: string;
  actions?: readonly string[];
  railText?: string;
  editorDrafts: readonly string[];
  role: string; level: string; dockLevel: string; index: number; modes: readonly string[];
  roleRequests: readonly string[]; levelRequests: readonly string[]; aborts: number; notices: readonly string[];
}
const historyArb: fc.Arbitrary<History> = fc.record({ keys: fc.array(fc.constantFrom(...keys), { minLength: 1 }), reject: fc.boolean(), withHost: fc.boolean(), withThinking: fc.boolean(), cardCount: fc.integer({ min: 0, max: 3 }), emptySession: fc.boolean() }).filter(history => !history.emptySession || history.cardCount === 0);
function model(history: History): Snapshot[] {
  let role = "coder", level = "off", scope: "editor" | "cards" = "editor", blocked = false, index = history.cardCount ? 0 : -1, working = false, aborts = 0, popup = false, errorPopup = false, editorText = "", caret = 0, targetColumn: number | null = null, historyIndex = 0, historyDraft = "";
  const submittedHistory: string[] = [];
  const modes: string[] = Array(history.cardCount).fill("collapsed"), roleRequests: string[] = [], levelRequests: string[] = [], notices: string[] = [];
  return history.keys.map(key => {
    if (key === "editor" || key === "cards") { scope = key; blocked = false; popup = false; errorPopup = false; editorText = ""; caret = 0; targetColumn = null; index = key === "cards" && history.cardCount ? 0 : -1; }
    else if (key === "popup" || key === "autocomplete") { scope = "editor"; index = -1; blocked = true; errorPopup = false; popup = key === "popup"; editorText = popup ? "" : "/reas"; caret = editorText.length; targetColumn = null; }
    else if (key === "working" || key === "idle") working = key === "working";
    else if (key === "escape") { if (blocked) { blocked = false; popup = false; errorPopup = false; } else if (scope === "cards") { scope = "editor"; index = -1; } else if (working) { if (history.withHost) aborts++; notices.push("Stopping agent…"); } }
    else if (!blocked && key === "role") {
      const roles = ["developer", "scout", "reviewer"]; role = roles[(roles.indexOf(role) + 1) % roles.length]!;
      notices.push(`Role -> ${role}`); if (history.withHost) { roleRequests.push(role); if (history.reject) notices.push("Failed to switch role: Error: oracle-host-failure"); }
    } else if (!blocked && key === "reasoning") {
      const levels = ["off", "low", "medium", "high", "xhigh"]; level = levels[(levels.indexOf(level) + 1) % levels.length]!;
      notices.push(`Reasoning -> ${level}`); if (history.withHost && history.withThinking) { levelRequests.push(level); if (history.reject) notices.push("Failed to set reasoning: Error: oracle-host-failure"); }
    } else if (!blocked && scope === "cards" && history.cardCount) {
      if (key === "previous" || key === "up") index = (index + history.cardCount - 1) % history.cardCount;
      else if (key === "next" || key === "down") index = (index + 1) % history.cardCount;
      else {
        const target = key === "python" || key === "enter" || key === "linefeed" ? "python" : key === "diff" ? "diff" : key === "spillover" ? "spillover" : undefined;
        if (target) modes[index] = modes[index] === target ? "collapsed" : target;
      }
    }
    if (popup && (key === "enter" || key === "linefeed")) { popup = false; blocked = false; }
    else if (scope === "editor" && !popup && !errorPopup && key !== "escape") {
      const typed = ({ python: "e", diff: "d", spillover: "o", previous: "k", next: "j", unbound: "z", linefeed: "\n" } as Partial<Record<Key, string>>)[key];
      const refresh = () => {
        const prefix = editorText.slice(editorText.lastIndexOf("\n", caret - 1) + 1, caret);
        blocked = prefix.startsWith("/") && isFuzzySubsequence(prefix.slice(1), "reasoning");
      };
      if (typed) {
        editorText = editorText.slice(0, caret) + typed + editorText.slice(caret); caret += typed.length; targetColumn = null; refresh();
      } else if (key === "enter") {
        const submitted = editorText.trim();
        if (editorText && submittedHistory.at(-1) !== editorText) submittedHistory.push(editorText);
        historyIndex = submittedHistory.length;
        errorPopup = submitted.length > 0 && (!history.withHost || submitted.startsWith("/"));
        editorText = ""; caret = 0; targetColumn = null; blocked = errorPopup;
      } else if ((key === "up" || key === "down") && !blocked) {
        const lines = editorText.split("\n");
        const row = editorText.slice(0, caret).split("\n").length - 1;
        const column = caret - (editorText.lastIndexOf("\n", caret - 1) + 1);
        if (key === "up" && row === 0 && submittedHistory.length) {
          if (historyIndex === submittedHistory.length) historyDraft = editorText;
          historyIndex = Math.max(0, historyIndex - 1); editorText = submittedHistory[historyIndex]!; caret = editorText.length; targetColumn = null; blocked = false;
        } else if (key === "down" && row === lines.length - 1 && historyIndex < submittedHistory.length) {
          historyIndex++; editorText = submittedHistory[historyIndex] ?? historyDraft; caret = editorText.length; targetColumn = null; blocked = false;
        } else {
          targetColumn ??= column;
          const nextRow = Math.max(0, Math.min(lines.length - 1, row + (key === "up" ? -1 : 1)));
          caret = lines.slice(0, nextRow).reduce((n, line) => n + line.length + 1, 0) + Math.min(targetColumn, lines[nextRow]!.length); refresh();
        }
      }
    }
    return { editorDrafts: [], role, level, dockLevel: level, index, modes: [...modes], roleRequests: [...roleRequests], levelRequests: [...levelRequests], aborts, notices: [...notices] };
  });
}
export const normalDomainKeys = oracleProperty({
  id: LAW,
  law: { statement: "For every ordinary keyboard history, role and reasoning shortcuts update displayed status and host requests unless a popup or autocomplete consumes them; focused REPL cards navigate and toggle their selected view; Escape on a working editor requests cancellation and reports stopping.", authority: "Approved C1/C3; test/quick-cycle-hotkeys.test.ts; existing REPL/editor key behavior.", limits: "VirtualTerminal with zero to three independently identified REPL cards and optional host methods; no real TTY claim." },
  owns: ["src/app.ts#HarsiTuiApp.handlePreScopeDomainKey", "src/app.ts#HarsiTuiApp.handleReplCardDomainKey", "src/app.ts#HarsiTuiApp.handleEditorDomainKey"],
  histories: { arbitrary: historyArb, runs: 80, fixedSeeds: [20261209, 20261210], bases: 1, states: ["cycle", "card-navigation", "working-cancellation", "blocked-shortcuts", "active-base", "local-shortcuts", "empty-cards", "optional-thinking"], constructed: [
    { name: "normal-domain-prefix-and-active-base", enters: ["cycle", "card-navigation", "working-cancellation", "blocked-shortcuts", "active-base"], build: generated => ({ ...generated, withHost: true, withThinking: true, cardCount: 3, emptySession: false, keys: ["role", "reasoning", "cards", "python", "python", "diff", "spillover", "next", "up", "down", "previous", "enter", "linefeed", "editor", "working", "escape", "popup", "role", "reasoning", "escape", "autocomplete", "role", "reasoning", "escape", "editor", ...generated.keys] }) },
    { name: "local-shortcuts-and-active-base", enters: ["local-shortcuts"], build: generated => ({ ...generated, withHost: false, keys: ["role", "reasoning", ...generated.keys] }) },
    { name: "empty-cards-and-active-base", enters: ["empty-cards"], build: generated => ({ ...generated, cardCount: 0, keys: ["cards", "python", "diff", "spillover", "up", "down", ...generated.keys] }) },
    { name: "optional-thinking-and-active-base", enters: ["optional-thinking"], build: generated => ({ ...generated, withHost: true, withThinking: false, keys: ["role", "reasoning", ...generated.keys] }) },
    { name: "empty-session-and-active-base", enters: [], build: generated => ({ ...generated, emptySession: true, cardCount: 0, keys: ["escape", "cards", "unbound", "editor", ...generated.keys] }) },
  ] },
  model,
  reached: (history, trace) => {
    const actual = history.keys.map((_, i) => trace.find(o => o.checkpoint === `key-${i}`)?.value as Snapshot | undefined);
    return [
      ...(actual.some(s => s && s.roleRequests.length > 0 && s.levelRequests.length > 0) ? ["cycle"] : []),
      ...(actual.some(s => s && s.index > 0 && s.modes.some(mode => mode !== "collapsed")) ? ["card-navigation"] : []),
      ...(actual.some(s => s && s.aborts > 0) ? ["working-cancellation"] : []),
      ...(history.keys.some((key, i) => (key === "popup" || key === "autocomplete") && history.keys[i + 1] === "role" && actual[i] && actual[i + 1]?.role === actual[i]!.role) ? ["blocked-shortcuts"] : []),
      ...(actual.length > 25 && actual.every(Boolean) ? ["active-base"] : []),
      ...(!history.withHost && actual.some(s => s && s.role !== "coder" && s.level !== "off") ? ["local-shortcuts"] : []),
      ...(history.cardCount === 0 && actual.some((s, i) => s && history.keys[i] === "python" && s.index === -1 && s.modes.length === 0) ? ["empty-cards"] : []),
      ...(history.withHost && !history.withThinking && actual.some(s => s && s.level !== "off" && s.levelRequests.length === 0) ? ["optional-thinking"] : []),
    ];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock(); const piHome = mkdtempSync(path.join(os.tmpdir(), "harsi-domain-oracle-"));
    const spy = createSpyHostClient(); const terminal = new VirtualTerminal({ columns: 160, rows: 50 });
    const roleRequests: string[] = [], levelRequests: string[] = [];
    const fail = () => { if (history.reject) throw new Error("oracle-host-failure"); };
    const hostClient = { ...spy.client, switchRole: async (role: string) => { roleRequests.push(role); fail(); }, setThinkingLevel: history.withThinking ? async (level: string) => { levelRequests.push(level); fail(); } : undefined };
    const actions: string[] = [];
    const editorDrafts: string[] = [];
    const app = new HarsiTuiApp({ piHome, terminal, initialStatus: spy.status, hostClient: history.withHost ? hostClient : undefined, conversationId: 1 as ConversationId, watchConfig: false, launchExternalEditor: async draft => { editorDrafts.push(draft); return null; }, onAction: event => { actions.push(event.action); } });
    try {
      app.start(); for (let n = 0; n < 20; n++) await Promise.resolve();
      const fixture = {
                  id: 2 as EntryId,
                  message: {
                    role: "assistant",
                    content: [
                      {
                        type: "toolCall",
                        id: "tc-1",
                        name: "repl_exec",
                        arguments: { code: "print(1)" },
                      },
                    ],
                    api: "anthropic-messages",
                    provider: "anthropic",
                    model: "claude-sonnet-4",
                    usage: {
                      input: 1,
                      output: 1,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 2,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                    stopReason: "toolUse",
                    timestamp: 2,
                  },
                } as const;
      let conversation = { ...spy.baseConversation, isWorking: false, entries: Array.from({ length: history.cardCount }, (_, n) => ({ ...fixture, id: (n + 2) as EntryId, message: { ...fixture.message, content: [{ type: "toolCall" as const, id: `tc-${n}`, name: "repl_exec", arguments: { code: `print(${n + 1})` } }] } })) };
      if (!history.emptySession) app.updateConversation(conversation); app.getTranscript().focusCard(0);
      const raw: Partial<Record<Key, string>> = { role: "\x1b[Z", reasoning: "\x14", escape: "\x1b", python: "e", enter: "\r", linefeed: "\n", diff: "d", spillover: "o", previous: "k", next: "j", up: "\x1b[A", down: "\x1b[B", unbound: "z" };
      for (const [i, key] of history.keys.entries()) {
        actions.length = 0;
        let inputError: string | undefined;
        if (key === "editor" || key === "cards" || key === "autocomplete" || key === "popup") {
          app.hideOverlay(); app.getEditorBar().setText(""); app.setMainScope(key === "cards" ? "replCard" : "editor");
          if (key === "cards") app.getTranscript().focusCard(0);
          if (key === "popup") app.openCommandPalette("zzzzzzzzzzzzzzzz");
          if (key === "autocomplete") { app.getAutocomplete().setIndex({ ...app.getAutocomplete().getIndex(), commands: ["/reasoning"] }); for (const ch of "/reas") terminal.sendInput(ch); }
        } else if (key === "working" || key === "idle") { conversation = { ...conversation, isWorking: key === "working" }; app.updateConversation(conversation); }
        else { try { terminal.sendInput(raw[key]!); if (key === "escape") app.flushPendingInput(); } catch (error) { inputError = String(error); } }
        for (let n = 0; n < 20; n++) await Promise.resolve();
        await vi.advanceTimersByTimeAsync(150);
        observe(`key-${i}`, { ...(inputError ? { inputError } : {}), editorDrafts: [...editorDrafts], output: terminal.getVisibleText(), actions: [...actions], railText: stripAnsi(app.getTelemetryRail().render(40).join("\n")), role: app.getStatus().role, level: app.getStatus().thinkingLevel ?? "off", dockLevel: app.getEditorBar().getDockState().thinkingLevel ?? "off", index: app.getTranscript().getFocusedCardIndex(), modes: app.getTranscript().getCards().map(card => card.getMode()), roleRequests: [...roleRequests], levelRequests: [...levelRequests], aborts: spy.getAbortCount(), notices: app.getTranscript().getItems().flatMap(item => item.kind === "system" && /^(Role -> |Reasoning -> |Failed to |Stopping agent)/.test(item.text) ? [item.text] : []) } satisfies Snapshot);
      }
    } finally { app.stop(); clock.release(); rmSync(piHome, { recursive: true, force: true }); }
  },
  check: (history, trace, expected) => {
    for (const [i, wanted] of expected.entries()) {
      const actual = trace.find(o => o.checkpoint === `key-${i}`)?.value as Snapshot | undefined;
      if (actual?.inputError) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: `keyboard input threw: ${actual.inputError}` };
      if (actual && [...actual.output!.matchAll(/\[role: ([^\]]+)\]/g)].at(-1)?.[1] !== wanted.role) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: `visible role header stale: expected=${wanted.role}` };
      if (actual && [...actual.output!.matchAll(/\[reasoning:([^\]]+)\]/g)].at(-1)?.[1] !== wanted.level) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: `visible reasoning stale: expected=${wanted.level}` };
      if (actual && wanted.notices.some(notice => !actual.output!.includes(notice))) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: "published notice missing from terminal" };
      if (actual && ((wanted.role !== (expected[i - 1]?.role ?? "coder") && actual.actions!.includes("cycleRole")) || (wanted.level !== (expected[i - 1]?.level ?? "off") && actual.actions!.includes("cycleReasoning")))) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: "consumed shortcut leaked to extension" };
      if (actual && !actual.railText!.includes(wanted.level === "off" ? "reasoning:off" : `[reasoning:${wanted.level}]`)) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: "visible telemetry reasoning stale" };
      if (actual && wanted.modes.some((mode, card) => mode !== (expected[i - 1]?.modes[card] ?? "collapsed"))) {
        const rows = [...actual.output!.matchAll(/[^\n]*REPL print\((\d+)\)[^\n]*/g)];
        for (const [card, mode] of wanted.modes.entries()) {
          if (mode === (expected[i - 1]?.modes[card] ?? "collapsed")) continue;
          const row = rows.filter(row => Number(row[1]) === card + 1).at(-1)?.[0];
          const tag = row?.match(/\[(python|diff|spillover)\]/)?.[1] ?? "collapsed";
          if (!row || tag !== mode) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: "visible REPL mode stale" };
        }
      }
      if (actual && ["previous", "next", "up", "down"].includes(history.keys[i]!) && wanted.index >= 0 && wanted.index !== expected[i - 1]?.index) {
        const rows = [...actual.output!.matchAll(/[^\n]*REPL print\((\d+)\)[^\n]*/g)];
        for (const card of wanted.modes.keys()) {
          const row = rows.filter(row => Number(row[1]) === card + 1).at(-1)?.[0];
          if ((row?.includes("[e:py d:diff o:out]") ?? false) !== (card === wanted.index)) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: "visible REPL focus stale" };
        }
      }
      const { output: _output, actions: _actions, railText: _railText, ...effects } = actual ?? {};
      if (JSON.stringify(effects) !== JSON.stringify(wanted)) return { kind: "violation", checkpoint: `key-${i}`, law: LAW, difference: `normal domain effect: actual=${JSON.stringify(actual)} expected=${JSON.stringify(wanted)}` };
    }
    return { kind: "pass" };
  },
  calibrations: [
    { name: "normal-key-launched-editor", law: LAW, difference: "normal domain effect", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-0" ? { ...o, value: { ...(o.value as Snapshot), editorDrafts: ["unexpected"] } } : o) },
    { name: "stale-visible-focus", law: LAW, difference: "visible REPL focus stale", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-7" ? { ...o, value: { ...(o.value as Snapshot), output: (o.value as Snapshot).output!.replaceAll("[e:py d:diff o:out]", "") } } : o) },
    { name: "keyboard-exception", law: LAW, difference: "keyboard input threw", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-0" ? { ...o, value: { ...(o.value as Snapshot), inputError: "Error: corrupt" } } : o) },
    { name: "stale-visible-card", law: LAW, difference: "visible REPL mode stale", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-3" ? { ...o, value: { ...(o.value as Snapshot), output: (o.value as Snapshot).output!.replaceAll("[python]", "") } } : o) },
    { name: "stale-telemetry-reasoning", law: LAW, difference: "visible telemetry reasoning stale", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-1" ? { ...o, value: { ...(o.value as Snapshot), railText: "reasoning:off" } } : o) },
    { name: "stale-visible-reasoning", law: LAW, difference: "visible reasoning stale", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-1" ? { ...o, value: { ...(o.value as Snapshot), output: (o.value as Snapshot).output!.replaceAll("[reasoning:low]", "[reasoning:off]") } } : o) },
    { name: "missing-visible-notice", law: LAW, difference: "published notice missing", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-0" ? { ...o, value: { ...(o.value as Snapshot), output: (o.value as Snapshot).output!.replaceAll("Role -> developer", "") } } : o) },
    { name: "leaked-consumed-shortcut", law: LAW, difference: "consumed shortcut leaked", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-0" ? { ...o, value: { ...(o.value as Snapshot), actions: ["cycleRole"] } } : o) },
    { name: "stale-visible-role", law: LAW, difference: "visible role header stale", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-0" ? { ...o, value: { ...(o.value as Snapshot), output: "[role: coder]" } } : o) },
    { name: "lost-role-effect", law: LAW, difference: "normal domain effect", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-0" ? { ...o, value: { ...(o.value as Snapshot), role: "coder" } } : o) },
    { name: "lost-card-toggle", law: LAW, difference: "normal domain effect", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-3" ? { ...o, value: { ...(o.value as Snapshot), modes: ["collapsed", "collapsed", "collapsed"] } } : o) },
    { name: "lost-cancellation", law: LAW, difference: "normal domain effect", history: { constructed: "normal-domain-prefix-and-active-base" }, corrupt: trace => trace.map(o => o.checkpoint === "key-15" ? { ...o, value: { ...(o.value as Snapshot), aborts: 0 } } : o) },
  ],
});
