/**
 * Menu Input & Paste Oracle
 * =========================
 *
 * Harsi's interactive drawers, overlays, dashboards, `EditorBar`, and top-level
 * `HarsiTuiApp` screen listeners process terminal input through `decodePrintableText`,
 * `BracketedPasteBuffer`, and component `handleInput` methods.
 * Terminals may deliver typed keys, Kitty / modifyOtherKeys sequences, plain pastes
 * (including newlines or tabs), or bracketed pastes (`\x1b[200~...\x1b[201~`) split
 * across arbitrary chunk boundaries — including all five partial start-marker offsets
 * (`1+5`, `2+4`, `3+3`, `4+2`, `5+1`), all five partial end-marker offsets, stale CSI
 * prefixes, empty chunks, and embedded control traps (`\x1b`, `\x03`, `\r`, `\n`, `\t`,
 * `\x10`, `\x12`, `\x13`, `\x17`, `\x01`, `\x7f`, `\x1b[A`, `\x9bA`).
 *
 * Contract:
 *   handleInput("\x1b") then handleInput("[200~dummy-key\x1b[201~") // -> paste only, no Esc
 *   decodePrintableText("dummy-key-123\n")                         // -> "dummy-key-123"
 *   decodePrintableText("") / decodePrintableText("\x9bA")         // -> undefined
 *   handleInput("\x1b[2"), handleInput("a")                        // -> stale prefix + "a"
 *   non-text overlay/dashboard paste("\r" / "u" / "k")             // -> ignored
 *
 * Laws enforced:
 * - Law 1 (menu-input-paste:text-and-nontext-components-chunk-invariance):
 *   For every text-entry menu, `EditorBar`, and non-text overlay/dashboard, typed
 *   ASCII/Unicode/Kitty/modifyOtherKeys keys, plain paste (including `\r\n`/`\t`),
 *   single- or multi-chunk bracketed paste across all marker offsets (`1+5`..`5+1`),
 *   stale prefixes, empty chunks, and C1 controls behave identically to their logical
 *   input semantics under controlled clock: text modes insert complete sanitized paste
 *   without firing navigation/save/submit/close actions, secret fields stay
 *   masked in rendered text, empty/C1 chunks never mutate text or reset selection, stale
 *   prefixes do not swallow normal keys or Esc, normal Esc after the ambiguity window
 *   works, post-disposal input/timers are inert, and non-text modes/components ignore
 *   paste payloads.
 *   Authority: Canonical C1, C2, C3, C4, C5 user requirements.
 *
 * - Law 2 (menu-input-paste:stream-protocol-and-timers):
 *   For every logical key, framed insertion, flush, and disposal history, whole and
 *   arbitrarily partitioned transports emit the same logical events and preserve
 *   complete sanitized text; destroyed buffers remain inert. The model contains
 *   logical intent and liveness, without parser classification or timer mechanics.
 *   Authority: Canonical C1, C2, C3, C4, C5 user requirements.
 *
 * - Law 3 (menu-input-paste:app-dispatch-routing):
 *   For every `HarsiTuiApp` screen/surface (`main` editor, text overlays,
 *   `custom-overlay`, `ThemePickerOverlay`, `AgentsDashboard`, `WorkflowDashboard`,
 *   `SimInspectorDashboard`, `ContextInspectorDashboard`, and custom `enterAltScreen({ root })`),
 *   mixed shortcut+paste chunks, split-marker pastes with embedded control traps, screen/
 *   overlay transitions mid-chunk, and arbitrary alt-screen root inputs route only to the
 *   intended target without leaking split markers, firing swallowed shortcuts, dismissing
 *   overlays, switching screens, exiting the app, or dropping custom-root keys, while
 *   post-paste Esc (after the ambiguity window) visibly updates rendered terminal UI
 *   without further typing and global shortcuts continue to work.
 *   Authority: Canonical C1, C2, C3, C4, C5 user requirements.
 *
 * - Law 4 (menu-input-paste:app-lifecycle-and-screen-transitions):
 *   For every sequence of `HarsiTuiApp` overlay, alt-screen (`dashboard`, custom `root`,
 *   default), input, escape, shortcut, and `stop()` lifecycle operations, listener
 *   unsubscriptions, target `dispose()` calls, focus clears, render-state save/restore,
 *   screen start/stop transitions, program status clears, and post-stop timer/input
 *   inertness match the app lifecycle state machine.
 *   Authority: Canonical C1, C2, C3, C4, C5 user requirements.
 *
 * Limits:
 * - Covers `HarsiTuiApp` wired through `VirtualTerminal`; real OS TTY tty-mode / raw
 *   fd chunking via `@earendil-works/pi-tui` `ProcessTerminal` (`StdinBuffer`) is covered
 *   by unit/PTY suites outside this in-process oracle.
 * - The marker-window oracle covers the approved100ms initial-marker boundary and
 *   callback ordering; transport probes cover delayed payload/end fragments.
 * - Unframed keyboard input retains ordinary shortcut semantics; only terminal-marked
 *   bracketed paste has the partition-invariance promise. No cap or internal call-count law.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { setTimeout as realSetTimeout } from "node:timers";
import os from "node:os";
import path from "node:path";
import type {
  AutocompleteIndex,
  ContextPreviewResult,
  ConversationId,
  CustomProviderCommand,
  EntryId,
  HarsiHostClient,
  HostConversationUpdate,
  HostSessionSummary,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  Message,
  SimRecordSummary,
  SkillManagementCommand,
  WatchEnd,
  WatchHandle,
} from "@harsi/core";
import type { Component, OverlayHandle, ProgramStatus } from "@earendil-works/pi-tui";
import type { DashboardComponent } from "../src/dashboards/shared.js";
import { oracleProperty, useOracleClock, type Observation } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";
import { AutocompleteEngine } from "../src/components/autocomplete.js";
import { ContextInspectorDashboard } from "../src/dashboards/context-inspector.js";
import { SimInspectorDashboard } from "../src/dashboards/sim-inspector.js";
import { WorkflowDashboard } from "../src/dashboards/workflow-dashboard.js";
import {
  AgentsDashboard,
  BUILTIN_THEMES,
  CheckpointModal,
  CommandPaletteOverlay,
  CustomProviderDrawer,
  EditorBar,
  HarsiTuiApp,
  HelpOverlay,
  ModelSwitcherOverlay,
  RoleSwitcherOverlay,
  SessionsOverlay,
  SkillsDrawer,
  TuiMainScreen,
  VirtualTerminal,
  compileTheme,
  createDefaultKeymapBindings,
} from "../src/index.js";
import {
  BracketedPasteBuffer,
  decodePrintableText,
} from "../src/overlays/bracketed-paste.js";
import type { OverlayLifecycleComponent } from "../src/overlays/overlay-frame.js";
import { ThemePickerOverlay } from "../src/overlays/theme-picker.js";

export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";
export const ESCAPE_SETTLE_MS = 150;
export const STALE_PREFIX_SETTLE_MS = 150;

export type TextMenuKind =
  | "custom-provider"
  | "skills"
  | "command-palette"
  | "model-switcher"
  | "role-switcher"
  | "checkpoint"
  | "sessions"
  | "help"
  | "agents";

export type NonTextComponentKind =
  | "theme-picker"
  | "workflow-dashboard"
  | "sim-inspector"
  | "context-inspector";

export type ComponentKind = TextMenuKind | "editor-bar" | NonTextComponentKind;

export type TargetMode = "text" | "non-text";

export type CustomProviderTextField =
  | "slug"
  | "baseUrl"
  | "apiKey"
  | "envVar"
  | "models";

export type SkillsTextField = "slug" | "title" | "description" | "content";

export type SplitMode =
  | "whole"
  | "payload-mid"
  | "start-1-5"
  | "start-2-4"
  | "start-3-3"
  | "start-4-2"
  | "start-5-1"
  | "end-1-5"
  | "end-2-4"
  | "end-3-3"
  | "end-4-2"
  | "end-5-1"
  | "both-markers-and-payload"
  | "standalone-control-chunks"
  | "seeded-cuts";

export type StepKind =
  | "type-char"
  | "kitty-char"
  | "modify-other-keys-char"
  | "plain-paste"
  | "c1-control"
  | "empty-chunk"
  | "empty-sanitized-paste"
  | "stale-prefix-then-key"
  | "bracketed-paste"
  | "mixed-key-and-paste"
  | "oversized-paste"
  | "backspace"
  | "nav-down"
  | "nav-tab"
  | "save-ctrl-s"
  | "nav-escape";

export interface RawStep {
  readonly kind: StepKind;
  readonly ch: string;
  readonly kittyCodePoint: number;
  readonly kittyShift: boolean;
  readonly mokCodePoint: number;
  readonly text: string;
  readonly payload: string;
  readonly stalePrefix: "\x1b[" | "\x1b[2" | "\x1b[20" | "\x1b[200";
  readonly staleFollowKey: string;
  readonly staleImmediateAbort: boolean;
  readonly c1Seq: string;
  readonly splitMode: SplitMode;
  readonly cutOffsets: readonly number[];
  readonly flushAfter?: boolean;
  readonly skipClockSettle?: boolean;
}

export interface MenuInputHistory {
  readonly component: ComponentKind;
  readonly targetMode: TargetMode;
  readonly customProviderField: CustomProviderTextField;
  readonly skillsField: SkillsTextField;
  readonly nonTextVariant: "list" | "non-text-field";
  readonly withAutocomplete?: boolean;
  readonly steps: readonly RawStep[];
}

export interface ResolvedStep {
  readonly kind: StepKind;
  readonly chunks: readonly string[];
  readonly chunkSettleMs?: readonly number[];
  readonly logicalText: string;
  readonly needsClockSettle: boolean;
  readonly flushAfter: boolean;
}

export interface MenuInputPlan {
  readonly component: ComponentKind;
  readonly targetMode: TargetMode;
  readonly customProviderField: CustomProviderTextField;
  readonly skillsField: SkillsTextField;
  readonly nonTextVariant: "list" | "non-text-field";
  readonly withAutocomplete: boolean;
  readonly steps: readonly ResolvedStep[];
}

export type PaletteQueryEffect = { readonly kind: "keep" | "delete" | "complete" } | { readonly kind: "append"; readonly text: string };

function modelPaletteQueryEffect(step: ResolvedStep, closed: boolean): PaletteQueryEffect {
  if (closed) return { kind: "keep" };
  if (step.kind === "nav-tab") return { kind: "complete" };
  if (step.kind === "backspace") return { kind: "delete" };
  if (step.kind === "mixed-key-and-paste") return { kind: "append", text: "1" + sanitizeIndependentSingleLine(step.logicalText) + "23zz4" };
  if (["type-char", "kitty-char", "modify-other-keys-char", "plain-paste", "bracketed-paste", "oversized-paste", "empty-sanitized-paste", "c1-control"].includes(step.kind)) return { kind: "append", text: sanitizeIndependentSingleLine(step.logicalText) };
  if (step.kind === "stale-prefix-then-key" && step.logicalText !== "\x1b") return { kind: "append", text: step.logicalText };
  return { kind: "keep" };
}

export interface StepExpectedSnapshot {
  readonly paletteQueryEffect?: PaletteQueryEffect;
  readonly modeLabel: string;
  readonly text: string;
  readonly maskedSecretLength: number | undefined;
  readonly secretValue: string | undefined;
  readonly closed: boolean;
  readonly saveCount: number;
  readonly lastSavedSlug: string | undefined;
  readonly lastSavedApiKey: string | undefined;
  readonly lastSavedContent: string | undefined;
  readonly submittedCount: number;
  readonly selectedIndex: number;
  readonly selectedIndexPreserved: boolean;
  readonly undoCount: number;
  readonly selectedThemeCount: number;
  readonly refreshVersion: number;
  readonly checkpointOpenedCount: number;
  readonly extraMutationCount: number;
  readonly invalidateDelta: number | undefined;
  readonly autocompleteOpen: boolean;
}

export interface MenuExpectedTrace {
  readonly steps: readonly StepExpectedSnapshot[];
  readonly final: StepExpectedSnapshot;
  readonly reachedStates: readonly string[];
}

export interface MenuPostDisposeObservation {
  readonly timersBeforePendingEscape: number;
  readonly timersAfterPendingEscapeBeforeDispose: number;
  readonly timersAfterDispose: number;
  readonly timersAfterPostDisposeWait: number;
  readonly closedBeforeDispose: boolean;
  readonly closedAfterDisposeWait: boolean;
  readonly visibleFieldTextBeforeDispose: string;
  readonly visibleFieldTextAfterPostDisposeInputs: string;
  readonly saveCountBeforeDispose: number;
  readonly saveCountAfterPostDisposeInputs: number;
  readonly submittedCountBeforeDispose: number;
  readonly submittedCountAfterPostDisposeInputs: number;
  readonly selectedThemeCountBeforeDispose: number;
  readonly selectedThemeCountAfterPostDisposeInputs: number;
  readonly selectedRowIndexBeforeDispose: number;
  readonly selectedRowIndexAfterPostDisposeInputs: number;
  readonly undoCountBeforeDispose: number;
  readonly undoCountAfterPostDisposeInputs: number;
  readonly refreshVersionBeforeDispose: number;
  readonly refreshVersionAfterPostDisposeInputs: number;
  readonly checkpointOpenedCountBeforeDispose: number;
  readonly checkpointOpenedCountAfterPostDisposeInputs: number;
  readonly extraMutationCountBeforeDispose: number;
  readonly extraMutationCountAfterPostDisposeInputs: number;
}

export interface MenuStepObservation {
  readonly selectedCompletion?: { readonly value: string; readonly explicit: boolean };
  readonly stepIndex: number;
  readonly kind: StepKind;
  readonly modeLabel: string;
  readonly visibleFieldText: string;
  readonly maskedSecret: string | undefined;
  readonly renderedText: string;
  readonly closed: boolean;
  readonly saveCount: number;
  readonly lastSavedSlug: string | undefined;
  readonly lastSavedApiKey: string | undefined;
  readonly lastSavedContent: string | undefined;
  readonly submittedCount: number;
  readonly selectedRowIndex: number;
  readonly undoCount: number;
  readonly selectedThemeCount: number;
  readonly refreshVersion: number;
  readonly checkpointOpenedCount: number;
  readonly extraMutationCount: number;
  readonly invalidateCount: number;
  readonly autocompleteOpen: boolean;
  readonly error?: string;
}

export const ALL_TEXT_MENUS: readonly TextMenuKind[] = [
  "custom-provider",
  "skills",
  "command-palette",
  "model-switcher",
  "role-switcher",
  "checkpoint",
  "sessions",
  "help",
  "agents",
];

export const NON_TEXT_COMPONENTS: readonly NonTextComponentKind[] = [
  "theme-picker",
  "workflow-dashboard",
  "sim-inspector",
  "context-inspector",
];

export const ALL_COMPONENTS: readonly ComponentKind[] = [
  ...ALL_TEXT_MENUS,
  "editor-bar",
  ...NON_TEXT_COMPONENTS,
];

export const MULTI_MODE_MENUS: readonly ComponentKind[] = [
  "custom-provider",
  "skills",
  "checkpoint",
  "agents",
];

export const OVERSIZED_CAPABLE_MENUS: readonly ComponentKind[] = [
  "custom-provider",
  "command-palette",
  "checkpoint",
];

export const SELECTION_TRACKING_MENUS: readonly ComponentKind[] = [
  "command-palette",
  "model-switcher",
  "role-switcher",
  "sessions",
];

export const SPLIT_MODES: readonly SplitMode[] = [
  "whole",
  "payload-mid",
  "start-1-5",
  "start-2-4",
  "start-3-3",
  "start-4-2",
  "start-5-1",
  "end-1-5",
  "end-2-4",
  "end-3-3",
  "end-4-2",
  "end-5-1",
  "both-markers-and-payload",
  "standalone-control-chunks",
  "seeded-cuts",
];

export function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

export function sanitizeIndependentSingleLine(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

export function sanitizeIndependentEditorPaste(raw: string): string {
  // Invalid controls are absent before the editor interprets line endings/tabs.
  // Removing a control between CR and LF therefore leaves one newline.
  return raw
    .split("")
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return /[\r\n\t]/.test(ch) || (code >= 32 && code !== 127 && (code < 0x80 || code > 0x9f));
    })
    .join("")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "    ");
}

export function applyIndependentEditorPaste(prev: string, raw: string): string {
  const sanitized = sanitizeIndependentEditorPaste(raw);
  // pi-tui Editor.handlePaste inserts a separating space when pasting a path-like token
  // starting with '/', '~', or '.' immediately after a word character.
  if (/^[/~.]/.test(sanitized)) {
    const currentLine = prev.split("\n").at(-1) ?? "";
    const charBefore = currentLine.slice(-1);
    if (charBefore && /\w/.test(charBefore)) {
      return `${prev} ${sanitized}`;
    }
  }
  return `${prev}${sanitized}`;
}

export function isNonTextComponent(kind: ComponentKind): kind is NonTextComponentKind {
  return (NON_TEXT_COMPONENTS as readonly string[]).includes(kind);
}

export function splitFramedPaste(
  payload: string,
  mode: SplitMode,
  cutOffsets: readonly number[],
): readonly string[] {
  const framed = `${PASTE_START}${payload}${PASTE_END}`;
  switch (mode) {
    case "whole":
      return [framed];
    case "payload-mid": {
      const mid = Math.floor(payload.length / 2);
      return [PASTE_START, payload.slice(0, mid), payload.slice(mid), PASTE_END].filter(
        (s) => s.length > 0,
      );
    }
    case "start-1-5":
      return ["\x1b", `[200~${payload}${PASTE_END}`];
    case "start-2-4":
      return ["\x1b[", `200~${payload}${PASTE_END}`];
    case "start-3-3":
      return ["\x1b[2", `00~${payload}${PASTE_END}`];
    case "start-4-2":
      return ["\x1b[20", `0~${payload}${PASTE_END}`];
    case "start-5-1":
      return ["\x1b[200", `~${payload}${PASTE_END}`];
    case "end-1-5":
      return [`${PASTE_START}${payload}\x1b`, "[201~"];
    case "end-2-4":
      return [`${PASTE_START}${payload}\x1b[`, "201~"];
    case "end-3-3":
      return [`${PASTE_START}${payload}\x1b[2`, "01~"];
    case "end-4-2":
      return [`${PASTE_START}${payload}\x1b[20`, "1~"];
    case "end-5-1":
      return [`${PASTE_START}${payload}\x1b[201`, "~"];
    case "both-markers-and-payload": {
      if (payload.length <= 24) {
        return ["\x1b", "[", "200~", ...Array.from(payload), "\x1b[", "20", "1~"].filter(
          (s) => s.length > 0,
        );
      }
      const step = Math.ceil(payload.length / 6);
      const slices: string[] = [];
      for (let i = 0; i < payload.length; i += step) {
        slices.push(payload.slice(i, i + step));
      }
      return ["\x1b", "[", "200~", ...slices, "\x1b[", "20", "1~"];
    }
    case "standalone-control-chunks": {
      const slices =
        payload.length <= 48
          ? Array.from(payload)
          : (() => {
              const step = Math.ceil(payload.length / 6);
              const parts: string[] = [];
              for (let i = 0; i < payload.length; i += step) {
                parts.push(payload.slice(i, i + step));
              }
              return parts;
            })();
      return ["\x1b", "[2", "", "00~", ...slices, "\x1b", "[20", "1~"];
    }
    case "seeded-cuts": {
      // Allow cuts anywhere from index 1..framed.length-1 (including pos=1!).
      const cuts = new Set<number>();
      for (const rawOffset of cutOffsets) {
        if (framed.length > 1) {
          const pos = 1 + (Math.abs(rawOffset) % (framed.length - 1));
          cuts.add(pos);
        }
      }
      const sorted = [...cuts].sort((a, b) => a - b);
      const out: string[] = [];
      let prev = 0;
      for (const cut of sorted) {
        if (cut > prev) {
          out.push(framed.slice(prev, cut));
          prev = cut;
        }
      }
      if (prev < framed.length) {
        out.push(framed.slice(prev));
      }
      return out.length > 0 ? out : [framed];
    }
  }
}

export function hasStartSplit(chunks: readonly string[]): boolean {
  return chunks.length > 1 && chunks[0] !== PASTE_START;
}

export function hasEndSplit(chunks: readonly string[]): boolean {
  return chunks.length > 1 && chunks[chunks.length - 1] !== PASTE_END;
}

export function resolveMenuPlan(history: MenuInputHistory): MenuInputPlan {
  const targetMode: TargetMode = isNonTextComponent(history.component)
    ? "non-text"
    : MULTI_MODE_MENUS.includes(history.component)
      ? history.targetMode
      : "text";

  const steps: ResolvedStep[] = history.steps.map((step) => {
    const flushAfter = step.flushAfter ?? false;
    switch (step.kind) {
      case "type-char":
        return {
          kind: step.kind,
          chunks: [step.ch],
          logicalText: step.ch,
          needsClockSettle: false,
          flushAfter,
        };
      case "kitty-char": {
        const seq = step.kittyShift
          ? `\x1b[${step.kittyCodePoint};2u`
          : `\x1b[${step.kittyCodePoint}u`;
        return {
          kind: step.kind,
          chunks: [seq],
          logicalText: String.fromCodePoint(step.kittyCodePoint),
          needsClockSettle: false,
          flushAfter,
        };
      }
      case "modify-other-keys-char":
        return {
          kind: step.kind,
          chunks: [`\x1b[27;1;${step.mokCodePoint}~`],
          logicalText: String.fromCodePoint(step.mokCodePoint),
          needsClockSettle: false,
          flushAfter,
        };
      case "plain-paste":
        return {
          kind: step.kind,
          chunks: [step.text],
          logicalText: step.text,
          needsClockSettle: false,
          flushAfter,
        };
      case "c1-control": {
        if (step.c1Seq === "\x9b|2|TIMEOUT") {
          return {
            kind: step.kind,
            chunks: ["\x9b", "2"],
            chunkSettleMs: [0, STALE_PREFIX_SETTLE_MS],
            logicalText: "",
            needsClockSettle: false,
            flushAfter,
          };
        }
        if (step.c1Seq === "\x9b2|é") {
          return {
            kind: step.kind,
            chunks: ["\x9b2", "é"],
            logicalText: "é",
            needsClockSettle: false,
            flushAfter,
          };
        }
        if (step.c1Seq === "\x1b[200~|ok|\x1b[201~\x9bA") {
          return {
            kind: step.kind,
            chunks: ["\x1b[200~", "ok", "\x1b[201~\x9bA"],
            logicalText: "ok",
            needsClockSettle: false,
            flushAfter,
          };
        }
        return {
          kind: step.kind,
          chunks: step.c1Seq.split("|"),
          logicalText: "",
          needsClockSettle: false,
          flushAfter,
        };
      }
      case "empty-chunk":
        return {
          kind: step.kind,
          chunks: [""],
          logicalText: "",
          needsClockSettle: false,
          flushAfter,
        };
      case "empty-sanitized-paste":
        return {
          kind: step.kind,
          chunks: splitFramedPaste("\x00\x07", step.splitMode, step.cutOffsets),
          logicalText: "\x00\x07",
          needsClockSettle: false,
          flushAfter,
        };
      case "stale-prefix-then-key": {
        const prefixSettle =
          step.staleFollowKey === "\x1b" && step.staleImmediateAbort
            ? 0
            : STALE_PREFIX_SETTLE_MS;
        const canSkipClock =
          Boolean(step.flushAfter && step.skipClockSettle) &&
          ["command-palette", "model-switcher", "role-switcher", "editor-bar"].includes(
            history.component,
          );
        return {
          kind: step.kind,
          chunks: [step.stalePrefix, step.staleFollowKey],
          chunkSettleMs: [prefixSettle, 0],
          logicalText: step.staleFollowKey,
          needsClockSettle: step.staleFollowKey === "\x1b" && !canSkipClock,
          flushAfter,
        };
      }
      case "bracketed-paste":
        return {
          kind: step.kind,
          chunks: splitFramedPaste(step.payload, step.splitMode, step.cutOffsets),
          logicalText: step.payload,
          needsClockSettle: false,
          flushAfter,
        };
      case "mixed-key-and-paste":
        return {
          kind: step.kind,
          chunks: [
            "1\x1b",
            "[2",
            "",
            `00~${step.payload}${PASTE_END}2`,
            `3${PASTE_START}zz${PASTE_END}4`,
          ],
          logicalText: step.payload,
          needsClockSettle: false,
          flushAfter,
        };
      case "oversized-paste": {
        const prefix = "k".repeat(70_000);
        return {
          kind: step.kind,
          chunks: splitFramedPaste(prefix, step.splitMode, step.cutOffsets),
          logicalText: prefix,
          needsClockSettle: false,
          flushAfter,
        };
      }
      case "backspace":
        return {
          kind: step.kind,
          chunks: ["\x7f"],
          logicalText: "",
          needsClockSettle: false,
          flushAfter,
        };
      case "nav-down":
        return {
          kind: step.kind,
          chunks: ["\x1b[B"],
          logicalText: "",
          needsClockSettle: false,
          flushAfter,
        };
      case "nav-tab":
        return { kind: step.kind, chunks: ["\t"], logicalText: "", needsClockSettle: false, flushAfter };
      case "save-ctrl-s":
        return {
          kind: step.kind,
          chunks: ["\x13"],
          logicalText: "",
          needsClockSettle: false,
          flushAfter,
        };
      case "nav-escape": {
        const canSkipClock =
          Boolean(step.flushAfter && step.skipClockSettle) &&
          ["command-palette", "model-switcher", "role-switcher", "editor-bar"].includes(
            history.component,
          );
        return {
          kind: step.kind,
          chunks: ["\x1b"],
          logicalText: "",
          needsClockSettle: !canSkipClock,
          flushAfter,
        };
      }
    }
  });

  return {
    component: history.component,
    targetMode,
    customProviderField: history.customProviderField,
    skillsField: history.skillsField,
    nonTextVariant: history.nonTextVariant,
    withAutocomplete: history.withAutocomplete ?? false,
    steps,
  };
}

export function isFuzzySubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

export function isHelpAutocompleteOpenForText(text: string, cursor = text.length): boolean {
  const lastLine = text.slice(0, cursor).split("\n").at(-1) ?? "";
  let token = lastLine;
  for (let i = lastLine.length - 1; i >= 0; i -= 1) {
    if (/\s/.test(lastLine[i] ?? "")) {
      token = lastLine.slice(i + 1);
      break;
    }
  }
  return token.startsWith("/") && isFuzzySubsequence(token.toLowerCase(), "/help");
}

export function modelMenuSequence(plan: MenuInputPlan): MenuExpectedTrace {
  let closed = false;
  let modeLabel: string = isNonTextComponent(plan.component)
    ? plan.component
    : plan.targetMode === "non-text"
      ? plan.nonTextVariant === "list" &&
        (plan.component === "custom-provider" || plan.component === "skills")
        ? "list"
        : plan.component === "custom-provider"
          ? "form:protocol"
          : plan.component === "skills"
            ? "create:save"
            : plan.component === "checkpoint"
              ? "decision"
              : "list"
      : plan.component === "custom-provider"
        ? `form:${plan.customProviderField}`
        : plan.component === "skills"
          ? `create:${plan.skillsField}`
          : plan.component === "checkpoint"
            ? "edit"
            : plan.component === "agents"
              ? "steer"
              : plan.component === "editor-bar"
                ? "editor"
                : "text";

  const fieldBuffers: Record<string, string> = {};
  const resetFieldBuffers = (preset: "synthetic" | "blank"): void => {
    if (plan.component === "custom-provider") {
      if (preset === "synthetic") {
        fieldBuffers.slug = "synthetic";
        fieldBuffers.baseUrl = "https://api.synthetic.new/openai/v1";
        fieldBuffers.apiKey = "";
        fieldBuffers.envVar = "SYNTHETIC_API_KEY";
        fieldBuffers.models =
          "syn:large:text, syn:small:text, syn:large:vision, syn:small:vision";
      } else {
        fieldBuffers.slug = "";
        fieldBuffers.baseUrl = "";
        fieldBuffers.apiKey = "";
        fieldBuffers.envVar = "";
        fieldBuffers.models = "";
      }
    } else if (plan.component === "skills") {
      fieldBuffers.slug = "";
      fieldBuffers.title = "";
      fieldBuffers.description = "";
      fieldBuffers.content = "";
    } else {
      fieldBuffers.main = "";
    }
  };

  let saveCount = 0;
  let lastSavedSlug: string | undefined;
  let lastSavedApiKey: string | undefined;
  let lastSavedContent: string | undefined;
  let submittedCount = 0;
  let selectedIndex = 0;
  let undoCount = 0;
  let selectedThemeCount = 0;
  let refreshVersion = 0;
  let checkpointOpenedCount = 0;
  let extraMutationCount = 0;
  let autocompleteOpen = false;
  let editorCursor = 0;
  const insertEditor = (text: string, paste = false): void => {
    const current = fieldBuffers.main ?? "";
    const before = current.slice(0, editorCursor);
    const next = paste ? applyIndependentEditorPaste(before, text) : before + text;
    fieldBuffers.main = next + current.slice(editorCursor);
    editorCursor = next.length;
  };
  const refreshEditorAutocomplete = (): boolean =>
    isHelpAutocompleteOpenForText(fieldBuffers.main ?? "", editorCursor);
  const reached = new Set<string>();

  const customProviderFields: readonly string[] = [
    "slug",
    "baseUrl",
    "protocol",
    "authMode",
    "apiKey",
    "envVar",
    "models",
    "supportsStore",
    "supportsStrictMode",
    "forceAdaptiveThinking",
    "supportsReasoningEffort",
    "save",
  ];
  const skillsFields: readonly string[] = [
    "slug",
    "title",
    "description",
    "content",
    "save",
  ];

  const isPresetApiKey =
    plan.component === "custom-provider" &&
    plan.targetMode === "text" &&
    plan.customProviderField === "apiKey";
  resetFieldBuffers(isPresetApiKey ? "synthetic" : "blank");

  const activeBufferKey = (): string | undefined => {
    if (isNonTextComponent(plan.component)) return undefined;
    if (plan.component === "custom-provider") {
      if (
        modeLabel === "form:slug" ||
        modeLabel === "form:baseUrl" ||
        modeLabel === "form:apiKey" ||
        modeLabel === "form:envVar" ||
        modeLabel === "form:models"
      ) {
        return modeLabel.slice("form:".length);
      }
      return undefined;
    }
    if (plan.component === "skills") {
      if (
        modeLabel === "create:slug" ||
        modeLabel === "create:title" ||
        modeLabel === "create:description" ||
        modeLabel === "create:content"
      ) {
        return modeLabel.slice("create:".length);
      }
      return undefined;
    }
    if (plan.component === "checkpoint") return modeLabel === "edit" ? "main" : undefined;
    if (plan.component === "agents") return modeLabel === "steer" ? "main" : undefined;
    return "main";
  };

  const currentText = (): string => {
    const key = activeBufferKey();
    return key ? (fieldBuffers[key] ?? "") : "";
  };

  const applyEsc = (): void => {
    reached.add("normal-navigation-and-save");
    if (plan.component === "custom-provider") {
      if (modeLabel.startsWith("form:")) {
        fieldBuffers.apiKey = "";
        modeLabel = "list";
      } else {
        closed = true;
      }
    } else if (plan.component === "skills") {
      if (modeLabel.startsWith("create:") || modeLabel === "preview") {
        modeLabel = "list";
      } else {
        closed = true;
      }
    } else if (plan.component === "checkpoint") {
      if (modeLabel === "edit") {
        fieldBuffers.main = "";
        modeLabel = "decision";
      } else {
        closed = true;
      }
    } else if (plan.component === "agents") {
      if (modeLabel === "steer") {
        fieldBuffers.main = "";
        modeLabel = "list";
      }
    } else if (
      plan.component === "editor-bar" ||
      plan.component === "workflow-dashboard" ||
      plan.component === "sim-inspector" ||
      plan.component === "context-inspector"
    ) {
      // EditorBar and dashboards do not have an overlay onClose.
    } else {
      closed = true;
    }
  };

  const stepSnapshots: StepExpectedSnapshot[] = [];

  const captureSnapshot = (
    selectedPreserved: boolean,
    invalidateDelta: number | undefined,
  ): StepExpectedSnapshot => ({
    modeLabel,
    paletteQueryEffect: plan.component === "command-palette" ? modelPaletteQueryEffect(plan.steps[stepSnapshots.length]!, stepSnapshots.at(-1)?.closed ?? false) : undefined,
    text: currentText(),
    maskedSecretLength:
      plan.component === "custom-provider" && modeLabel === "form:apiKey"
        ? (fieldBuffers.apiKey ?? "").length
        : undefined,
    secretValue:
      plan.component === "custom-provider" && modeLabel === "form:apiKey"
        ? fieldBuffers.apiKey ?? ""
        : undefined,
    closed,
    saveCount,
    lastSavedSlug,
    lastSavedApiKey,
    lastSavedContent,
    submittedCount,
    selectedIndex,
    selectedIndexPreserved: selectedPreserved,
    undoCount,
    selectedThemeCount,
    refreshVersion,
    checkpointOpenedCount,
    extraMutationCount,
    invalidateDelta,
    autocompleteOpen,
  });

  const applyNonTextAction = (text: string, version: number): void => {
    if (plan.component === "custom-provider" && modeLabel === "list") {
      if (text === "a") {
        resetFieldBuffers("blank");
        modeLabel = "form:slug";
      } else if (text === "y") {
        resetFieldBuffers("synthetic");
        modeLabel = "form:apiKey";
      }
    } else if (plan.component === "skills" && (modeLabel === "list" || modeLabel === "preview") && (text === "t" || text === "T" || text === " ")) {
      extraMutationCount += 1;
    } else if (plan.component === "skills" && modeLabel === "list" && text === "p") {
      modeLabel = "preview";
      reached.add("skills-preview-active");
    } else if (plan.component === "skills" && modeLabel === "list" && text === "c") {
      resetFieldBuffers("blank");
      modeLabel = "create:slug";
    } else if (plan.component === "agents" && modeLabel === "list" && text === "s") {
      resetFieldBuffers("blank");
      modeLabel = "steer";
    } else if (plan.component === "checkpoint" && modeLabel === "decision") {
      if (text === "e") {
        resetFieldBuffers("blank");
        modeLabel = "edit";
      } else if (text === "a") {
        closed = true;
        submittedCount += 1;
      }
    } else if (plan.component === "sim-inspector") {
      if (text === "u") undoCount += 1;
      if (text === "u" || text === "r") refreshVersion = version;
    } else if (plan.component === "workflow-dashboard") {
      if (text === "k") checkpointOpenedCount += 1;
    } else if (plan.component === "context-inspector") {
      if (text === "r") refreshVersion = version;
    }
  };

  for (const [stepIndex, step] of plan.steps.entries()) {
    if (closed) {
      stepSnapshots.push(captureSnapshot(true, 0));
      continue;
    }

    let selectedPreserved = true;
    let invalidateDelta: number | undefined;

    if (
      step.kind === "bracketed-paste" ||
      step.kind === "oversized-paste" ||
      step.kind === "empty-sanitized-paste"
    ) {
      if (hasStartSplit(step.chunks) || hasEndSplit(step.chunks)) {
        reached.add("split-marker-paste");
      }
      if (step.chunks[0] === "\x1b") {
        reached.add("start-1-5-split-paste");
      }
      if (/[\r\n\t\x1b\x03\x13\x10\x7f\x80-\x9f]/.test(step.logicalText)) {
        reached.add("control-trap-in-paste");
      }
      if (/[^\x00-\x7f]/.test(step.logicalText)) {
        reached.add("unicode-paste-and-typing");
      }
      const key = activeBufferKey();
      if (key !== undefined) {
        if (plan.component === "editor-bar") {
          const hadAutocomplete = autocompleteOpen;
          autocompleteOpen = false;
          const cleanedAdapter = step.logicalText.replace(
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g,
            "",
          );
          if (cleanedAdapter.length > 0) {
            insertEditor(step.logicalText, true);
            invalidateDelta = 1;
          } else {
            invalidateDelta = hadAutocomplete ? 1 : 0;
          }
        } else {
          const sanitized = sanitizeIndependentSingleLine(step.logicalText);
          fieldBuffers[key] = (fieldBuffers[key] ?? "") + sanitized;
          if (sanitized.length > 0 && SELECTION_TRACKING_MENUS.includes(plan.component)) {
            selectedIndex = 0;
          }
          if (step.kind === "empty-sanitized-paste") {
            invalidateDelta = 0;
          } else if (plan.component === "command-palette") {
            invalidateDelta = sanitized.length > 0 ? 1 : 0;
          }
        }
        if (plan.component === "custom-provider" && modeLabel === "form:apiKey") {
          reached.add("custom-provider-api-key-paste");
        }
        if (step.kind === "oversized-paste") {
          reached.add("oversized-paste-inserted");
        }
      } else {
        if (step.kind === "empty-sanitized-paste") {
          invalidateDelta = 0;
        }
        reached.add("non-text-mode-paste-ignored");
      }
    } else if (step.kind === "plain-paste") {
      if (/[^\x00-\x7f]/.test(step.logicalText)) {
        reached.add("unicode-paste-and-typing");
      }
      if (/[\r\n\t]/.test(step.logicalText)) {
        reached.add("plain-paste-with-controls");
      }
      const key = activeBufferKey();
      if (key !== undefined) {
        if (plan.component === "editor-bar") {
          insertEditor(step.logicalText, true);
          if (plan.withAutocomplete) {
            autocompleteOpen = refreshEditorAutocomplete();
          }
        } else {
          const sanitized = sanitizeIndependentSingleLine(step.logicalText);
          fieldBuffers[key] = (fieldBuffers[key] ?? "") + sanitized;
          if (sanitized.length > 0 && SELECTION_TRACKING_MENUS.includes(plan.component)) {
            selectedIndex = 0;
          }
        }
      } else {
        reached.add("non-text-mode-paste-ignored");
      }
    } else if (step.kind === "empty-chunk") {
      reached.add("empty-chunk-noop");
      selectedPreserved = true;
      invalidateDelta = 0;
    } else if (step.kind === "c1-control") {
      reached.add("c1-control-rejected");
      if (step.logicalText.length > 0) {
        if (/[^\x00-\x7f]/.test(step.logicalText)) {
          reached.add("unicode-paste-and-typing");
        }
        const key = activeBufferKey();
        if (key !== undefined) {
          if (plan.component === "editor-bar") insertEditor(step.logicalText);
          else fieldBuffers[key] = (fieldBuffers[key] ?? "") + step.logicalText;
          if (plan.component === "editor-bar") {
            if (plan.withAutocomplete) {
              autocompleteOpen = refreshEditorAutocomplete();
            }
            invalidateDelta = 1;
          } else if (SELECTION_TRACKING_MENUS.includes(plan.component)) {
            selectedIndex = 0;
            selectedPreserved = false;
          }
        }
      } else {
        selectedPreserved = true;
        if (plan.component === "editor-bar") {
          invalidateDelta = 0;
        }
      }
    } else if (step.kind === "stale-prefix-then-key") {
      reached.add("stale-prefix-recovery");
      if (step.logicalText === "\x1b") {
        if (plan.component === "editor-bar" && autocompleteOpen) {
          autocompleteOpen = false;
        } else {
          applyEsc();
          if (plan.component === "editor-bar" && plan.withAutocomplete) {
            autocompleteOpen = refreshEditorAutocomplete();
          }
        }
      } else {
        const key = activeBufferKey();
        if (key !== undefined) {
          if (plan.component === "editor-bar") insertEditor(step.logicalText);
          else fieldBuffers[key] = (fieldBuffers[key] ?? "") + step.logicalText;
          if (plan.component === "editor-bar") {
            if (plan.withAutocomplete) {
              autocompleteOpen = refreshEditorAutocomplete();
            }
          } else if (SELECTION_TRACKING_MENUS.includes(plan.component)) {
            selectedIndex = 0;
          }
        } else {
          applyNonTextAction(step.logicalText, stepIndex + 1);
        }
      }
    } else if (step.kind === "mixed-key-and-paste") {
      reached.add("split-marker-paste");
      if (/[\r\n\t\x1b\x03\x13\x10\x7f\x80-\x9f]/.test(step.logicalText)) {
        reached.add("control-trap-in-paste");
      }
      const key = activeBufferKey();
      if (key !== undefined) {
        if (plan.component === "editor-bar") {
          insertEditor("1");
          insertEditor(step.logicalText, true);
          insertEditor("23zz4");
          if (plan.withAutocomplete) {
            autocompleteOpen = refreshEditorAutocomplete();
          }
        } else {
          const sanitized = sanitizeIndependentSingleLine(step.logicalText);
          fieldBuffers[key] = (fieldBuffers[key] ?? "") + "1" + sanitized + "23zz4";
          if (SELECTION_TRACKING_MENUS.includes(plan.component)) {
            selectedIndex = 0;
          }
          if (plan.component === "custom-provider" && modeLabel === "form:apiKey") {
            reached.add("custom-provider-api-key-paste");
          }
        }
      } else {
        reached.add("non-text-mode-paste-ignored");
      }
    } else if (
      step.kind === "type-char" ||
      step.kind === "kitty-char" ||
      step.kind === "modify-other-keys-char"
    ) {
      if (/[^\x00-\x7f]/.test(step.logicalText)) {
        reached.add("unicode-paste-and-typing");
      }
      const key = activeBufferKey();
      if (key !== undefined) {
        if (plan.component === "editor-bar") insertEditor(step.logicalText);
        else fieldBuffers[key] = (fieldBuffers[key] ?? "") + step.logicalText;
        if (plan.component === "editor-bar") {
          if (plan.withAutocomplete) {
            autocompleteOpen = refreshEditorAutocomplete();
          }
          invalidateDelta = 1;
        } else if (plan.component === "command-palette") {
          invalidateDelta = 1;
        }
        if (SELECTION_TRACKING_MENUS.includes(plan.component)) {
          selectedIndex = 0;
        }
      } else if (step.kind === "type-char") {
        applyNonTextAction(step.logicalText, stepIndex + 1);
      }
    } else if (step.kind === "backspace") {
      const key = activeBufferKey();
      if (key !== undefined && (fieldBuffers[key] ?? "").length > 0) {
        if (plan.component === "editor-bar") {
          const before = Array.from((fieldBuffers[key] ?? "").slice(0, editorCursor));
          before.pop();
          const prefix = before.join("");
          fieldBuffers[key] = prefix + (fieldBuffers[key] ?? "").slice(editorCursor);
          editorCursor = prefix.length;
        } else {
          const chars = Array.from(fieldBuffers[key] ?? "");
          chars.pop();
          fieldBuffers[key] = chars.join("");
        }
        if (SELECTION_TRACKING_MENUS.includes(plan.component)) {
          selectedIndex = 0;
        }
        reached.add("normal-navigation-and-save");
      }
      if (plan.component === "editor-bar") {
        if (plan.withAutocomplete) {
          autocompleteOpen = refreshEditorAutocomplete();
        }
        invalidateDelta = 1;
      }
    } else if (step.kind === "nav-down") {
      if (plan.component === "custom-provider" && modeLabel.startsWith("form:")) {
        const cur = modeLabel.slice("form:".length);
        const idx = customProviderFields.indexOf(cur);
        modeLabel = `form:${customProviderFields[(idx + 1) % customProviderFields.length]!}`;
      } else if (plan.component === "skills" && modeLabel.startsWith("create:")) {
        const cur = modeLabel.slice("create:".length);
        const idx = skillsFields.indexOf(cur);
        modeLabel = `create:${skillsFields[(idx + 1) % skillsFields.length]!}`;
      } else if (plan.component === "workflow-dashboard") {
        selectedIndex = Math.min(1, selectedIndex + 1);
      } else if (plan.component === "editor-bar") {
        if (!autocompleteOpen) {
          const text = fieldBuffers.main ?? "";
          const lineStart = editorCursor === 0 ? 0 : text.lastIndexOf("\n", editorCursor - 1) + 1;
          const lineEnd = text.indexOf("\n", editorCursor);
          if (lineEnd !== -1) {
            const nextEnd = text.indexOf("\n", lineEnd + 1);
            editorCursor = Math.min(lineEnd + 1 + editorCursor - lineStart, nextEnd === -1 ? text.length : nextEnd);
          } else editorCursor = text.length;
          if (plan.withAutocomplete) autocompleteOpen = refreshEditorAutocomplete();
        }
        invalidateDelta = 1;
      } else {
        selectedIndex = (selectedIndex + 1) % 2;
      }
      reached.add("normal-navigation-and-save");
    } else if (step.kind === "nav-tab") {
      if (plan.component === "custom-provider" && modeLabel.startsWith("form:")) {
        const cur = modeLabel.slice("form:".length);
        const idx = customProviderFields.indexOf(cur);
        modeLabel = `form:${customProviderFields[(idx + 1) % customProviderFields.length]!}`;
        reached.add("normal-navigation-and-save");
      } else if (plan.component === "skills" && modeLabel.startsWith("create:")) {
        const cur = modeLabel.slice("create:".length);
        const idx = skillsFields.indexOf(cur);
        modeLabel = `create:${skillsFields[(idx + 1) % skillsFields.length]!}`;
        reached.add("normal-navigation-and-save");
      } else if (plan.component === "editor-bar") {
        if (plan.withAutocomplete) {
          if (autocompleteOpen) {
            const cur = fieldBuffers.main ?? "";
            const before = cur.slice(0, editorCursor);
            const replaced = before.replace(/(^|\s)\S*$/, "$1/help ");
            fieldBuffers.main = replaced + cur.slice(editorCursor);
            editorCursor = replaced.length;
            autocompleteOpen = false;
          } else {
            autocompleteOpen = refreshEditorAutocomplete();
          }
        }
        invalidateDelta = 1;
      }
    } else if (step.kind === "save-ctrl-s") {
      if (plan.component === "custom-provider" && modeLabel.startsWith("form:")) {
        const slug = (fieldBuffers.slug ?? "").trim();
        const baseUrl = (fieldBuffers.baseUrl ?? "").trim();
        if (slug.length > 0 && baseUrl.length > 0) {
          saveCount += 1;
          lastSavedSlug = slug;
          const secret = fieldBuffers.apiKey ?? "";
          lastSavedApiKey = secret.length > 0 ? secret : undefined;
          fieldBuffers.apiKey = "";
          modeLabel = "list";
          reached.add("normal-navigation-and-save");
        }
      } else if (plan.component === "skills" && modeLabel.startsWith("create:")) {
        const slug = (fieldBuffers.slug ?? "").trim();
        const content = (fieldBuffers.content ?? "").trim();
        if (slug.length > 0 && content.length > 0) {
          saveCount += 1;
          lastSavedSlug = slug;
          lastSavedContent = content;
          modeLabel = "list";
          reached.add("normal-navigation-and-save");
        }
      } else if (plan.component === "editor-bar") {
        if (plan.withAutocomplete) {
          autocompleteOpen = refreshEditorAutocomplete();
        }
        invalidateDelta = 1;
      }
    } else if (step.kind === "nav-escape") {
      if (plan.component === "editor-bar") {
        if (autocompleteOpen) {
          autocompleteOpen = false;
          reached.add("normal-navigation-and-save");
        } else {
          applyEsc();
          if (plan.withAutocomplete) {
            autocompleteOpen = refreshEditorAutocomplete();
          }
        }
        invalidateDelta = 1;
      } else {
        applyEsc();
        if (plan.component === "command-palette") {
          invalidateDelta = 0;
        }
      }
    }

    stepSnapshots.push(captureSnapshot(selectedPreserved, invalidateDelta));
  }

  const finalSnapshot =
    stepSnapshots[stepSnapshots.length - 1] ?? captureSnapshot(true, undefined);

  return {
    steps: stepSnapshots,
    final: finalSnapshot,
    reachedStates: [...reached],
  };
}

export function makeStubWatch<T>(value: T, onStop?: () => void): WatchHandle<T> {
  return {
    value,
    closed: Promise.resolve({ kind: "stopped" } satisfies WatchEnd),
    start() {},
    async stop() {
      onStop?.();
      return { kind: "stopped" };
    },
  };
}

export function createSpyHostClient(options?: {
  readonly emptyProviders?: boolean;
}) {
  const providerCommands: CustomProviderCommand[] = [];
  const skillCommands: SkillManagementCommand[] = [];
  const steered: Array<{ id: string; msg: string }> = [];
  const stopped: string[] = [];
  const retried: string[] = [];
  const switchedModels: string[] = [];
  const switchedRoles: string[] = [];
  const thinkingLevels: string[] = [];
  const resolvedCheckpoints: Array<{ runId: string; stepKey: string; decision: string }> = [];
  let undoCount = 0;
  let contextRefreshCount = 0;
  let publishedViewVersion = 0;
  let abortCount = 0;
  const liveWatchLeases = new Set<symbol>();
  const leaseWatch = <T>(value: T, onStop: () => void): WatchHandle<T> => {
    const lease = Symbol();
    liveWatchLeases.add(lease);
    return makeStubWatch(value, () => { liveWatchLeases.delete(lease); onStop(); });
  };
  const watchStops = { conversation: 0, taskGraph: 0, status: 0 };

  const status: HostStatusSnapshot = {
    role: "coder",
    model: "anthropic/claude-sonnet-4",
    modelProfile: "frontier",
    harnessSha: "abc1234",
    sessionOverlayCount: 0,
    sandboxMode: "enforced",
    rsiPaused: false,
    usageUsd: 0.01,
    contextTokens: 1000,
    diagnostics: [],
  };
  const runningGraph: HostTaskGraphSnapshot = {
    nodes: [
      {
        id: "agent-1",
        kind: "subagent",
        label: "worker-1",
        status: "running",
        startedAt: 1,
        metadata: { role: "coder", model: "anthropic/claude-sonnet-4" },
      },
      {
        id: "cp-1",
        kind: "checkpoint",
        label: "Approve Tier-2 tweak",
        status: "waiting_checkpoint",
        startedAt: 2,
        metadata: { runId: "run-1", stepKey: "step-1", tier: 2 },
      },
    ],
  };
  const convId = 1 as ConversationId;
  const msg: Message = { role: "user", content: "hi", timestamp: 1 };
  const conversation: HostConversationUpdate = {
    conversationId: convId,
    entries: [{ id: 1 as EntryId, message: msg }],
    nestedTools: [],
  };

  const client: HarsiHostClient = {
    watchConversation: () =>
      leaseWatch(conversation, () => {
        watchStops.conversation += 1;
      }),
    watchTaskGraph: () =>
      leaseWatch(runningGraph, () => {
        watchStops.taskGraph += 1;
      }),
    watchStatus: () =>
      leaseWatch(status, () => {
        watchStops.status += 1;
      }),
    submitPrompt: async () => {},
    switchModel: async (id) => {
      switchedModels.push(id);
    },
    switchRole: async (name) => {
      switchedRoles.push(name);
    },
    setThinkingLevel: async (level) => {
      thinkingLevels.push(level);
    },
    abortActiveRun: async () => {
      abortCount += 1;
    },
    resolveCheckpoint: async (runId, stepKey, decision) => {
      resolvedCheckpoints.push({ runId, stepKey, decision });
    },
    steerSubagent: async (id, m) => {
      steered.push({ id, msg: m });
    },
    stopSubagent: async (id) => {
      stopped.push(id);
    },
    retrySubagent: async (id) => {
      retried.push(id);
    },
    getHarnessDiff: async () => `diff --git a/x b/x\n+oracle-view-${publishedViewVersion}\n`,
    undoLastHarnessEdit: async () => {
      undoCount += 1;
    },
    setRsiPaused: async () => {},
    previewContext: async (id) => {
      contextRefreshCount += 1;
      return {
        conversationId: id,
        sections: [{ name: `oracle-view-${publishedViewVersion}`, tokens: 100, cacheable: true }],
        cacheBoundarySectionIndex: 0,
        totalTokens: 100,
      };
    },
    listSimRecords: async (): Promise<readonly SimRecordSummary[]> => [],
    getAutocompleteIndex: async (): Promise<AutocompleteIndex> => ({
      commands: ["/model", "/role", "/skills"],
      workflows: ["code-review"],
      skills: ["repo-audit"],
      roles: ["coder", "reviewer"],
      workspaceFiles: ["README.md"],
      engramTopics: ["tui"],
    }),
    manageCustomProviders: async (command) => {
      providerCommands.push(command);
      if (command.action === "list") {
        return {
          providers: options?.emptyProviders
            ? []
            : [
                {
                  slug: "local-gw",
                  name: "Local GW",
                  protocol: "openai-completions",
                  baseUrl: "http://127.0.0.1:4000/v1",
                  authMode: "api_key",
                  models: [{ id: "local-1" }],
                },
              ],
          hasSecretBySlug: { "local-gw": false },
        };
      }
      return { ok: true };
    },
    manageSkills: async (command) => {
      skillCommands.push(command);
      if (command.action === "list") {
        return {
          skills: [
            {
              slug: "repo-audit",
              name: "Repo Audit",
              description: "Audit repo",
              source: "project",
              enabled: true,
            },
          ],
        };
      }
      return { ok: true };
    },
    runOAuthLogin: async () => {},
  };

  return {
    client,
    getLiveWatchCount: () => liveWatchLeases.size,
    providerCommands,
    skillCommands,
    steered,
    stopped,
    retried,
    switchedModels,
    switchedRoles,
    thinkingLevels,
    resolvedCheckpoints,
    status,
    runningGraph,
    baseConversation: conversation,
    getUndoCount: () => undoCount,
    getContextRefreshCount: () => contextRefreshCount,
    publishViewVersion: (version: number) => { publishedViewVersion = version; },
    getAbortCount: () => abortCount,
    watchStops,
  };
}

export function extractLineFieldValue(
  renderedLines: readonly string[],
  labelPrefix: string,
  placeholders: readonly string[],
): string {
  for (let i = renderedLines.length - 1; i >= 0; i--) {
    const clean = stripAnsi(renderedLines[i]!)
      .trim()
      .replace(/^│\s*/, "")
      .replace(/\s*│$/, "")
      .trimEnd();
    const strippedCursor = clean.replace(/^[❯ ]+\s*/, "");
    if (strippedCursor.startsWith(labelPrefix)) {
      const value = strippedCursor.slice(labelPrefix.length).replace(/▌$/, "");
      if (placeholders.includes(value)) {
        return "";
      }
      return value;
    }
  }
  return "";
}

export function findSelectedCursorRow(renderedLines: readonly string[]): number {
  let rowIdx = -1;
  for (const rawLine of renderedLines) {
    const clean = stripAnsi(rawLine).trim().replace(/^│\s*/, "").replace(/\s*│$/, "");
    if (/^[❯ ] /.test(clean) && !clean.trimStart().startsWith("Filter:") && !clean.trimStart().startsWith("Search:")) {
      rowIdx += 1;
      if (clean.startsWith("❯")) {
        return rowIdx;
      }
    }
  }
  return 0;
}

export async function advanceControlledClock(ms = ESCAPE_SETTLE_MS): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

export async function runMenuDriver(
  plan: MenuInputPlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const clock = useOracleClock({ maxTimers: 1000 });
  vi.setSystemTime(1_765_000_000_000);
  const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  const terminal = new VirtualTerminal({ columns: 120, rows: 36 });
  const tui = new TuiMainScreen(terminal);
  let disposeTarget: (() => void) | undefined;
  let postDisposeHook: (() => Promise<void>) | undefined;

  try {
    const theme = compileTheme(BUILTIN_THEMES["tokyo-dusk"], "truecolor");
    const spy = createSpyHostClient();
    let closed = false;
    let submittedCount = 0;
    let selectedThemeCount = 0;
    let checkpointOpenedCount = 0;
    let invalidateCount = 0;

    let handleInput: (data: string) => void;
    let flushPendingInput: (() => void) | undefined;
    let renderLines: () => string[];
    let readSnapshot: (stepIndex: number, kind: StepKind) => MenuStepObservation;
    const oversizedCount = plan.steps.filter((s) => s.kind === "oversized-paste").length;
    const renderWidth = oversizedCount > 0 ? oversizedCount * 70_000 + 4_000 : 240;

    if (plan.component === "custom-provider") {
      const drawer = new CustomProviderDrawer({
        theme,
        hostClient: spy.client,
        initialData: {
          providers: [
            {
              slug: "local-gw",
              name: "Local GW",
              protocol: "openai-completions",
              baseUrl: "http://127.0.0.1:4000/v1",
              authMode: "api_key",
              models: [{ id: "local-1" }],
            },
          ],
          hasSecretBySlug: { "local-gw": false },
        },
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => (drawer as { dispose?: () => void }).dispose?.();
      if (plan.targetMode === "text") {
        if (plan.customProviderField === "apiKey") {
          drawer.handleInput("y");
        } else {
          drawer.handleInput("a");
          let guard = 0;
          while (drawer.getFormField() !== plan.customProviderField && guard++ < 16) {
            drawer.handleInput("\t");
          }
        }
      } else if (plan.nonTextVariant === "non-text-field") {
        drawer.handleInput("a");
        let guard = 0;
        while (drawer.getFormField() !== "protocol" && guard++ < 16) {
          drawer.handleInput("\t");
        }
      }

      handleInput = (data) => drawer.handleInput(data);
      renderLines = () => drawer.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const lines = renderLines();
        const field = drawer.getFormField();
        const labelMap: Record<string, { label: string; placeholders: string[] }> = {
          slug: { label: "Slug: ", placeholders: ["<slug>"] },
          baseUrl: { label: "Base URL: ", placeholders: ["http://127.0.0.1:11434/v1"] },
          apiKey: { label: "API Key: ", placeholders: ["(empty)", "(stored key kept; type to replace)"] },
          envVar: { label: "Env Var: ", placeholders: ["(optional)"] },
          models: { label: "Models: ", placeholders: ["qwen3-8b, llama3.3-70b"] },
        };
        const meta = labelMap[field];
        const visibleFieldText =
          drawer.getMode() === "form" && meta
            ? extractLineFieldValue(lines, meta.label, meta.placeholders)
            : "";
        const addCmd = [...spy.providerCommands].reverse().find((c) => c.action === "upsert");
        return {
          stepIndex,
          kind,
          modeLabel:
            drawer.getMode() === "form" ? `form:${drawer.getFormField()}` : "list",
          visibleFieldText,
          maskedSecret:
            drawer.getMode() === "form" && drawer.getFormField() === "apiKey"
              ? drawer.getMaskedSecret()
              : undefined,
          renderedText: stripAnsi(lines.join("\n")),
          closed,
          saveCount: spy.providerCommands.filter((c) => c.action === "upsert").length,
          lastSavedSlug: addCmd?.slug,
          lastSavedApiKey:
            addCmd?.payload && typeof addCmd.payload.apiKey === "string"
              ? addCmd.payload.apiKey
              : undefined,
          lastSavedContent: undefined,
          submittedCount,
          selectedRowIndex: 0,
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: spy.providerCommands.filter(
            (c) => c.action === "remove" || c.action === "test",
          ).length,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "skills") {
      const drawer = new SkillsDrawer({
        theme,
        hostClient: spy.client,
        initialData: {
          skills: [
            {
              slug: "repo-audit",
              name: "Repo Audit",
              description: "Audit repo",
              source: "project",
              enabled: true,
            },
          ],
        },
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => (drawer as { dispose?: () => void }).dispose?.();
      if (plan.targetMode === "text") {
        drawer.handleInput("c");
        let guard = 0;
        while (drawer.getCreateField() !== plan.skillsField && guard++ < 10) {
          drawer.handleInput("\t");
        }
      } else if (plan.nonTextVariant === "non-text-field") {
        drawer.handleInput("c");
        let guard = 0;
        while (drawer.getCreateField() !== "save" && guard++ < 10) {
          drawer.handleInput("\t");
        }
      }
      handleInput = (data) => drawer.handleInput(data);
      renderLines = () => drawer.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const lines = renderLines();
        const field = drawer.getCreateField();
        const labelMap: Record<string, { label: string; placeholders: string[] }> = {
          slug: { label: "Slug: ", placeholders: ["<slug>"] },
          title: { label: "Title: ", placeholders: ["(optional)"] },
          description: { label: "Description: ", placeholders: ["(optional)"] },
          content: { label: "Content: ", placeholders: ["# Instructions..."] },
        };
        const meta = labelMap[field];
        const visibleFieldText =
          drawer.getMode() === "create" && meta
            ? extractLineFieldValue(lines, meta.label, meta.placeholders)
            : "";
        const createCmd = [...spy.skillCommands].reverse().find((c) => c.action === "create");
        return {
          stepIndex,
          kind,
          modeLabel:
            drawer.getMode() === "create" ? `create:${drawer.getCreateField()}` : drawer.getMode(),
          visibleFieldText,
          maskedSecret: undefined,
          renderedText: stripAnsi(lines.join("\n")),
          closed,
          saveCount: spy.skillCommands.filter((c) => c.action === "create").length,
          lastSavedSlug: createCmd?.slug,
          lastSavedApiKey: undefined,
          lastSavedContent: createCmd?.source,
          submittedCount,
          selectedRowIndex: 0,
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: spy.skillCommands.filter((c) => c.action === "toggle").length,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "command-palette") {
      const overlay = new CommandPaletteOverlay({
        theme,
        models: ["anthropic/claude-sonnet-4", "openai/gpt-4.1"],
        onExecute: () => {
          submittedCount += 1;
        },
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => (overlay as { dispose?: () => void }).dispose?.();
      flushPendingInput = () => overlay.flushPendingInput();
      handleInput = (data) => overlay.handleInput(data);
      renderLines = () => overlay.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const items = overlay.getFilteredItems();
        const selectedItem = overlay.getSelectedItem();
        const idx = selectedItem ? items.indexOf(selectedItem) : 0;
        return {
          stepIndex,
          kind,
          modeLabel: "text",
          visibleFieldText: overlay.getQuery(),
          selectedCompletion: selectedItem ? { value: selectedItem.tabCompleteValue ?? selectedItem.executeValue, explicit: selectedItem.tabCompleteValue !== undefined } : undefined,
          maskedSecret: undefined,
          renderedText: stripAnsi(renderLines().join("\n")),
          closed,
          saveCount: 0,
          lastSavedSlug: undefined,
          lastSavedApiKey: undefined,
          lastSavedContent: undefined,
          submittedCount,
          selectedRowIndex: Math.max(0, idx),
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: 0,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "model-switcher") {
      const overlay = new ModelSwitcherOverlay({
        theme,
        models: [
          {
            id: "anthropic/claude-sonnet-4",
            provider: "anthropic",
            profile: "frontier",
          },
          {
            id: "openai/gpt-4.1",
            provider: "openai",
            profile: "frontier",
          },
        ],
        onSelect: () => {
          submittedCount += 1;
        },
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => (overlay as { dispose?: () => void }).dispose?.();
      flushPendingInput = () => overlay.flushPendingInput();
      handleInput = (data) => overlay.handleInput(data);
      renderLines = () => overlay.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const lines = renderLines();
        const entries = overlay.getFilteredEntries();
        const selectedEntry = overlay.getSelectedEntry();
        const idx = selectedEntry ? entries.indexOf(selectedEntry) : 0;
        return {
          stepIndex,
          kind,
          modeLabel: "text",
          visibleFieldText: extractLineFieldValue(lines, "Filter: ", []),
          maskedSecret: undefined,
          renderedText: stripAnsi(lines.join("\n")),
          closed,
          saveCount: 0,
          lastSavedSlug: undefined,
          lastSavedApiKey: undefined,
          lastSavedContent: undefined,
          submittedCount,
          selectedRowIndex: Math.max(0, idx),
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: 0,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "role-switcher") {
      const overlay = new RoleSwitcherOverlay({
        theme,
        onSelect: () => {
          submittedCount += 1;
        },
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => (overlay as { dispose?: () => void }).dispose?.();
      flushPendingInput = () => overlay.flushPendingInput();
      handleInput = (data) => overlay.handleInput(data);
      renderLines = () => overlay.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const lines = renderLines();
        const roles = overlay.getFilteredRoles();
        const selectedRole = overlay.getSelectedRole();
        const idx = selectedRole ? roles.indexOf(selectedRole) : 0;
        return {
          stepIndex,
          kind,
          modeLabel: "text",
          visibleFieldText: extractLineFieldValue(lines, "Filter: ", []),
          maskedSecret: undefined,
          renderedText: stripAnsi(lines.join("\n")),
          closed,
          saveCount: 0,
          lastSavedSlug: undefined,
          lastSavedApiKey: undefined,
          lastSavedContent: undefined,
          submittedCount,
          selectedRowIndex: Math.max(0, idx),
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: 0,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "checkpoint") {
      const modal = new CheckpointModal({
        theme,
        checkpoints: [
          {
            runId: "run-1",
            stepKey: "step-1",
            label: "Approve Tier-2 tweak",
            tier: 2,
          },
        ],
        onResolve: () => {
          submittedCount += 1;
        },
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => (modal as { dispose?: () => void }).dispose?.();
      if (plan.targetMode === "text") {
        modal.handleInput("e");
      }
      handleInput = (data) => modal.handleInput(data);
      renderLines = () => modal.render(renderWidth);
      readSnapshot = (stepIndex, kind) => ({
        stepIndex,
        kind,
        modeLabel: modal.getMode(),
        visibleFieldText: modal.getEditBuffer(),
        maskedSecret: undefined,
        renderedText: stripAnsi(renderLines().join("\n")),
        closed,
        saveCount: 0,
        lastSavedSlug: undefined,
        lastSavedApiKey: undefined,
        lastSavedContent: undefined,
        submittedCount,
        selectedRowIndex: 0,
        undoCount: 0,
        selectedThemeCount: 0,
        refreshVersion: 0,
        checkpointOpenedCount: 0,
        extraMutationCount: 0,
        invalidateCount,
        autocompleteOpen: false,
      });
    } else if (plan.component === "sessions") {
      const overlay = new SessionsOverlay({
        theme,
        list: async (): Promise<readonly HostSessionSummary[]> => [
          {
            id: 1 as ConversationId,
            active: true,
            preview: "alpha",
            updatedAt: "2026-12-09T00:00:00Z",
            messageCount: 2,
          },
          {
            id: 2 as ConversationId,
            active: false,
            preview: "beta",
            updatedAt: "2026-12-09T00:01:00Z",
            messageCount: 3,
          },
        ],
        onSelect: async () => {
          submittedCount += 1;
        },
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => (overlay as { dispose?: () => void }).dispose?.();
      await overlay.refresh();
      handleInput = (data) => overlay.handleInput(data);
      renderLines = () => overlay.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const lines = renderLines();
        return {
          stepIndex,
          kind,
          modeLabel: "text",
          visibleFieldText: extractLineFieldValue(lines, "Filter: ", []),
          maskedSecret: undefined,
          renderedText: stripAnsi(lines.join("\n")),
          closed,
          saveCount: 0,
          lastSavedSlug: undefined,
          lastSavedApiKey: undefined,
          lastSavedContent: undefined,
          submittedCount,
          selectedRowIndex: findSelectedCursorRow(lines),
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: 0,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "help") {
      const overlay = new HelpOverlay({
        theme,
        bindings: createDefaultKeymapBindings(),
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => (overlay as { dispose?: () => void }).dispose?.();
      handleInput = (data) => overlay.handleInput(data);
      renderLines = () => overlay.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const lines = renderLines();
        return {
          stepIndex,
          kind,
          modeLabel: "text",
          visibleFieldText: extractLineFieldValue(lines, "Search: ", []),
          maskedSecret: undefined,
          renderedText: stripAnsi(lines.join("\n")),
          closed,
          saveCount: 0,
          lastSavedSlug: undefined,
          lastSavedApiKey: undefined,
          lastSavedContent: undefined,
          submittedCount,
          selectedRowIndex: 0,
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: 0,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "agents") {
      const dashboard = new AgentsDashboard({
        hostClient: spy.client,
        initialStatus: spy.status,
        initialTaskGraph: spy.runningGraph,
        initialTheme: theme,
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => dashboard.dispose();
      if (plan.targetMode === "text") {
        dashboard.handleInput("s");
      }
      handleInput = (data) => dashboard.handleInput(data);
      renderLines = () => dashboard.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const lines = renderLines();
        const text = stripAnsi(lines.join("\n"));
        const isSteer = text.includes("Steer message>");
        return {
          stepIndex,
          kind,
          modeLabel: isSteer ? "steer" : "list",
          visibleFieldText: isSteer
            ? extractLineFieldValue(lines, "Steer message> ", []).replace(/_$/, "")
            : "",
          maskedSecret: undefined,
          renderedText: text,
          closed,
          saveCount: 0,
          lastSavedSlug: undefined,
          lastSavedApiKey: undefined,
          lastSavedContent: undefined,
          submittedCount: spy.steered.length,
          selectedRowIndex: 0,
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: spy.stopped.length + spy.retried.length,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "editor-bar") {
      const origRequestRender = tui.requestRender.bind(tui);
      tui.requestRender = () => {
        invalidateCount += 1;
        origRequestRender();
      };
      const editorBar = new EditorBar({
        tui,
        theme,
        ...(plan.withAutocomplete
          ? {
              autocomplete: new AutocompleteEngine({
                index: {
                  commands: ["/help"],
                  workflows: [],
                  skills: [],
                  roles: [],
                  workspaceFiles: [],
                  engramTopics: [],
                },
              }),
            }
          : {}),
        onSubmit: () => {
          submittedCount += 1;
        },
      });
      editorBar.focused = true;
      disposeTarget = () => editorBar.dispose();
      flushPendingInput = () => editorBar.flushPendingInput();
      handleInput = (data) => editorBar.handleInput(data);
      renderLines = () => editorBar.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const rendered = stripAnsi(renderLines().join("\n"));
        return {
          stepIndex,
          kind,
          modeLabel: "editor",
          visibleFieldText: editorBar.getText(),
          maskedSecret: undefined,
          renderedText: rendered,
          closed,
          saveCount: 0,
          lastSavedSlug: undefined,
          lastSavedApiKey: undefined,
          lastSavedContent: undefined,
          submittedCount,
          selectedRowIndex: 0,
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount: 0,
          extraMutationCount: 0,
          invalidateCount,
          autocompleteOpen: rendered.includes("Autocomplete ("),
        };
      };
    } else if (plan.component === "theme-picker") {
      const picker = new ThemePickerOverlay({
        theme,
        onPreview: () => {},
        onCancel: () => {},
        onSelect: () => {
          selectedThemeCount += 1;
        },
        onClose: () => {
          closed = true;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => picker.dispose?.();
      handleInput = (data) => picker.handleInput(data);
      renderLines = () => picker.render(renderWidth);
      readSnapshot = (stepIndex, kind) => ({
        stepIndex,
        kind,
        modeLabel: "theme-picker",
        visibleFieldText: "",
        maskedSecret: undefined,
        renderedText: stripAnsi(renderLines().join("\n")),
        closed,
        saveCount: 0,
        lastSavedSlug: undefined,
        lastSavedApiKey: undefined,
        lastSavedContent: undefined,
        submittedCount,
        selectedRowIndex: 0,
        undoCount: 0,
        selectedThemeCount,
        refreshVersion: 0,
        checkpointOpenedCount: 0,
        extraMutationCount: 0,
        invalidateCount,
        autocompleteOpen: false,
      });
    } else if (plan.component === "workflow-dashboard") {
      const dashboard = new WorkflowDashboard({
        hostClient: spy.client,
        initialStatus: spy.status,
        initialTaskGraph: spy.runningGraph,
        initialTheme: theme,
        onOpenCheckpoint: () => {
          checkpointOpenedCount += 1;
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => dashboard.dispose();
      handleInput = (data) => dashboard.handleInput(data);
      renderLines = () => dashboard.render(renderWidth);
      readSnapshot = (stepIndex, kind) => {
        const rendered = stripAnsi(renderLines().join("\n"));
        const rowLines = rendered
          .split("\n")
          .filter((line) => line.startsWith("▸ ") || /^  \[/.test(line));
        const selectedIdx = Math.max(0, rowLines.findIndex((line) => line.startsWith("▸ ")));
        return {
          stepIndex,
          kind,
          modeLabel: "workflow-dashboard",
          visibleFieldText: "",
          maskedSecret: undefined,
          renderedText: rendered,
          closed,
          saveCount: 0,
          lastSavedSlug: undefined,
          lastSavedApiKey: undefined,
          lastSavedContent: undefined,
          submittedCount,
          selectedRowIndex: selectedIdx,
          undoCount: 0,
          selectedThemeCount: 0,
          refreshVersion: 0,
          checkpointOpenedCount,
          extraMutationCount: 0,
          invalidateCount,
          autocompleteOpen: false,
        };
      };
    } else if (plan.component === "sim-inspector") {
      const dashboard = new SimInspectorDashboard({
        hostClient: spy.client,
        initialStatus: spy.status,
        initialTheme: theme,
        initialRecords: [],
        initialDiff: "+ok",
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => dashboard.dispose();
      handleInput = (data) => dashboard.handleInput(data);
      renderLines = () => dashboard.render(renderWidth);
      readSnapshot = (stepIndex, kind) => ({
        stepIndex,
        kind,
        modeLabel: "sim-inspector",
        visibleFieldText: "",
        maskedSecret: undefined,
        renderedText: stripAnsi(renderLines().join("\n")),
        closed,
        saveCount: 0,
        lastSavedSlug: undefined,
        lastSavedApiKey: undefined,
        lastSavedContent: undefined,
        submittedCount,
        selectedRowIndex: 0,
        undoCount: spy.getUndoCount(),
        selectedThemeCount: 0,
        refreshVersion: Number(stripAnsi(renderLines().join("\n")).match(/oracle-view-(\d+)/)?.[1] ?? 0),
        checkpointOpenedCount: 0,
        extraMutationCount: 0,
        invalidateCount,
        autocompleteOpen: false,
      });
    } else {
      const sections = Array.from({ length: 20 }, (_, idx) => ({
        name: `Section-${idx}`,
        tokens: 100 + idx,
        cacheable: idx === 0,
      }));
      const dashboard = new ContextInspectorDashboard({
        hostClient: spy.client,
        conversationId: 1 as ConversationId,
        initialStatus: spy.status,
        initialTheme: theme,
        initialPreview: {
          conversationId: 1 as ConversationId,
          sections,
          cacheBoundarySectionIndex: 0,
          totalTokens: sections.reduce((sum, s) => sum + s.tokens, 0),
        },
        onInvalidate: () => {
          invalidateCount += 1;
        },
      });
      disposeTarget = () => dashboard.dispose();
      postDisposeHook = async () => {
        await dashboard.refresh();
      };
      handleInput = (data) => dashboard.handleInput(data);
      renderLines = () => dashboard.render(renderWidth);
      readSnapshot = (stepIndex, kind) => ({
        stepIndex,
        kind,
        modeLabel: "context-inspector",
        visibleFieldText: "",
        maskedSecret: undefined,
        renderedText: stripAnsi(renderLines().join("\n")),
        closed,
        saveCount: 0,
        lastSavedSlug: undefined,
        lastSavedApiKey: undefined,
        lastSavedContent: undefined,
        submittedCount,
        selectedRowIndex: 0,
        undoCount: 0,
        selectedThemeCount: 0,
        refreshVersion: Number(stripAnsi(renderLines().join("\n")).match(/oracle-view-(\d+)/)?.[1] ?? 0),
        checkpointOpenedCount: 0,
        extraMutationCount: 0,
        invalidateCount,
        autocompleteOpen: false,
      });
    }

    invalidateCount = 0;
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i]!;
      observe(`before-step-${i}`, readSnapshot(i, step.kind));
      spy.publishViewVersion(i + 1);
      if (closed) {
        observe(`step-${i}`, readSnapshot(i, step.kind));
        continue;
      }
      for (let c = 0; c < step.chunks.length; c++) {
        handleInput(step.chunks[c]!);
        const settleMs = step.chunkSettleMs?.[c] ?? 0;
        if (settleMs > 0) {
          await advanceControlledClock(settleMs);
        }
      }
      if (step.flushAfter) {
        flushPendingInput?.();
      }
      if (step.needsClockSettle) {
        await advanceControlledClock();
      }
      for (let microtask = 0; microtask < 20; microtask += 1) {
        await Promise.resolve();
      }
      observe(`step-${i}`, readSnapshot(i, step.kind));
    }
    const finalSnap = readSnapshot(
      plan.steps.length - 1,
      plan.steps[plan.steps.length - 1]?.kind ?? "empty-chunk",
    );
    observe("final", finalSnap);

    const beforePendingDisposeSnap = readSnapshot(
      plan.steps.length - 1,
      plan.steps[plan.steps.length - 1]?.kind ?? "empty-chunk",
    );
    const timersBeforePendingEscape = vi.getTimerCount();
    handleInput("\x1b");
    const timersAfterPendingEscapeBeforeDispose = vi.getTimerCount();
    disposeTarget?.();
    disposeTarget = undefined;
    const timersAfterDispose = vi.getTimerCount();
    await postDisposeHook?.();
    await advanceControlledClock(STALE_PREFIX_SETTLE_MS);
    const disposedSnap = readSnapshot(
      plan.steps.length - 1,
      plan.steps[plan.steps.length - 1]?.kind ?? "empty-chunk",
    );
    handleInput("\x1b[B");
    handleInput("u");
    handleInput("r");
    handleInput("\r");
    handleInput("x");
    await advanceControlledClock(STALE_PREFIX_SETTLE_MS);
    const timersAfterPostDisposeWait = vi.getTimerCount();
    const afterDisposeSnap = readSnapshot(
      plan.steps.length - 1,
      plan.steps[plan.steps.length - 1]?.kind ?? "empty-chunk",
    );
    observe("post-dispose", {
      timersBeforePendingEscape,
      timersAfterPendingEscapeBeforeDispose,
      timersAfterDispose,
      timersAfterPostDisposeWait,
      closedBeforeDispose: beforePendingDisposeSnap.closed,
      closedAfterDisposeWait: afterDisposeSnap.closed,
      visibleFieldTextBeforeDispose: disposedSnap.visibleFieldText,
      visibleFieldTextAfterPostDisposeInputs: afterDisposeSnap.visibleFieldText,
      saveCountBeforeDispose: disposedSnap.saveCount,
      saveCountAfterPostDisposeInputs: afterDisposeSnap.saveCount,
      submittedCountBeforeDispose: disposedSnap.submittedCount,
      submittedCountAfterPostDisposeInputs: afterDisposeSnap.submittedCount,
      selectedThemeCountBeforeDispose: disposedSnap.selectedThemeCount,
      selectedThemeCountAfterPostDisposeInputs: afterDisposeSnap.selectedThemeCount,
      selectedRowIndexBeforeDispose: disposedSnap.selectedRowIndex,
      selectedRowIndexAfterPostDisposeInputs: afterDisposeSnap.selectedRowIndex,
      undoCountBeforeDispose: disposedSnap.undoCount,
      undoCountAfterPostDisposeInputs: afterDisposeSnap.undoCount,
      refreshVersionBeforeDispose: disposedSnap.refreshVersion,
      refreshVersionAfterPostDisposeInputs: afterDisposeSnap.refreshVersion,
      checkpointOpenedCountBeforeDispose: disposedSnap.checkpointOpenedCount,
      checkpointOpenedCountAfterPostDisposeInputs: afterDisposeSnap.checkpointOpenedCount,
      extraMutationCountBeforeDispose: disposedSnap.extraMutationCount,
      extraMutationCountAfterPostDisposeInputs: afterDisposeSnap.extraMutationCount,
    } satisfies MenuPostDisposeObservation);
  } catch (error) {
    observe("final", {
      stepIndex: -1,
      kind: "empty-chunk",
      modeLabel: "error",
      visibleFieldText: "",
      maskedSecret: undefined,
      renderedText: "",
      closed: false,
      saveCount: 0,
      lastSavedSlug: undefined,
      lastSavedApiKey: undefined,
      lastSavedContent: undefined,
      submittedCount: 0,
      selectedRowIndex: 0,
      undoCount: 0,
      selectedThemeCount: 0,
      refreshVersion: 0,
      checkpointOpenedCount: 0,
      extraMutationCount: 0,
      invalidateCount: 0,
      autocompleteOpen: false,
      error: error instanceof Error ? error.message : String(error),
    } satisfies MenuStepObservation);
  } finally {
    disposeTarget?.();
    perfNowSpy.mockRestore();
    clock.release();
  }
}

export const SAFE_TYPE_CODEPOINTS = fc.constantFrom(
  " ",
  "a",
  "p",
  "r",
  "u",
  "z",
  "1",
  "-",
  "/",
  ".",
  "é",
  "€",
  "日",
  "🚀",
);

export const unmapAsciiPrintable = (s: unknown): number => {
  if (typeof s !== "string") throw new Error("expected string");
  const cp = s.codePointAt(0);
  if (cp === undefined || String.fromCodePoint(cp) !== s || cp < 0x20 || cp > 0x7e) {
    throw new Error("out of printable ascii range");
  }
  return cp;
};

export const printableAsciiOrUnicodeUnit = fc.oneof(
  fc.integer({ min: 0x20, max: 0x7e }).map((cp) => String.fromCodePoint(cp), unmapAsciiPrintable),
  fc.constantFrom("é", "ñ", "€", "α", "日", "本", "🚀", "🧪"),
);

export const controlTrapUnit = fc.constantFrom(
  "\r",
  "\n",
  "\t",
  "\x1b",
  "\x03",
  "\x10",
  "\x12",
  "\x13",
  "\x17",
  "\x01",
  "\x7f",
  "\x1b[A",
  "\x1b[B",
  "\x1b[Z",
  "\x9bA",
);

export const unmapBracketedTokens = (s: unknown): string[] => {
  if (typeof s !== "string") throw new Error("expected string");
  return s.match(/\x1b\[[ABZ]|\x9b[AB]|[\s\S]/gu) ?? [];
};

export const unmapPlainTokens = (s: unknown): string[] => {
  if (typeof s !== "string") throw new Error("expected string");
  return s.match(/\r\n|[\s\S]/gu) ?? [];
};

export const bracketedPayloadArb = fc
  .array(
    fc.oneof(
      { arbitrary: printableAsciiOrUnicodeUnit, weight: 4 },
      { arbitrary: controlTrapUnit, weight: 2 },
    ),
    { minLength: 0, maxLength: 40 },
  )
  .map((parts) => parts.join(""), unmapBracketedTokens);

export const plainPasteArb = fc
  .array(
    fc.oneof(
      { arbitrary: printableAsciiOrUnicodeUnit, weight: 5 },
      { arbitrary: fc.constantFrom("\n", "\r\n", "\t"), weight: 2 },
    ),
    { minLength: 2, maxLength: 32 },
  )
  .map((parts) => parts.join(""), unmapPlainTokens);

export const kittyPrintableCpArb = fc.oneof(
  { arbitrary: fc.constantFrom(0x61, 0x7a, 0x20ac, 0x65e5, 0x1f680), weight: 3 },
  { arbitrary: fc.integer({ min: 0x20, max: 0x7e }), weight: 2 },
  { arbitrary: fc.integer({ min: 0xa0, max: 0x2ff }), weight: 1 },
);

export const rawStepArb: fc.Arbitrary<RawStep> = fc.record({
  kind: fc.constantFrom<StepKind>(
    "type-char",
    "kitty-char",
    "modify-other-keys-char",
    "plain-paste",
    "c1-control",
    "empty-chunk",
    "empty-sanitized-paste",
    "stale-prefix-then-key",
    "bracketed-paste",
    "mixed-key-and-paste",
    "oversized-paste",
    "backspace",
    "nav-down",
    "nav-tab",
    "save-ctrl-s",
    "nav-escape",
  ),
  ch: SAFE_TYPE_CODEPOINTS,
  kittyCodePoint: kittyPrintableCpArb,
  kittyShift: fc.boolean(),
  mokCodePoint: fc.integer({ min: 0x20, max: 0x7e }),
  text: plainPasteArb,
  payload: bracketedPayloadArb,
  stalePrefix: fc.constantFrom<RawStep["stalePrefix"]>(
    "\x1b[",
    "\x1b[2",
    "\x1b[20",
    "\x1b[200",
  ),
  staleFollowKey: fc.constantFrom("a", "z", "\x1b"),
  staleImmediateAbort: fc.boolean(),
  c1Seq: fc.constantFrom(
    "\x80",
    "\x85",
    "\x9bA",
    "\x9bB",
    "\x9d",
    "\x9b|2|A",
    "\x9b| |@",
    "\x9b|?|~",
    "\x9b|2|TIMEOUT",
    "\x9b2|\x80",
    "\x9b2|é",
    "\x1b[2|\x9bA",
    "\x1b[200~|ok|\x1b[201~\x9bA",
  ),
  splitMode: fc.constantFrom<SplitMode>(...SPLIT_MODES),
  cutOffsets: fc.array(fc.nat({ max: 200 }), { minLength: 1, maxLength: 6 }),
  flushAfter: fc.boolean(),
  skipClockSettle: fc.boolean(),
});

export const menuHistoryArb: fc.Arbitrary<MenuInputHistory> = fc.record({
  component: fc.constantFrom<ComponentKind>(...ALL_COMPONENTS),
  targetMode: fc.constantFrom<TargetMode>("text", "text", "non-text"),
  customProviderField: fc.constantFrom<CustomProviderTextField>(
    "slug",
    "baseUrl",
    "apiKey",
    "envVar",
    "models",
  ),
  skillsField: fc.constantFrom<SkillsTextField>(
    "slug",
    "title",
    "description",
    "content",
  ),
  nonTextVariant: fc.constantFrom<"list" | "non-text-field">(
    "list",
    "non-text-field",
  ),
  withAutocomplete: fc.boolean(),
  steps: fc.array(rawStepArb, { minLength: 1, maxLength: 512 }),
});

export function makeConstructedStep(overrides: Partial<RawStep> & { readonly kind: StepKind }): RawStep {
  return {
    ch: "z",
    kittyCodePoint: 97,
    kittyShift: false,
    mokCodePoint: 97,
    text: "abc",
    payload: "abc",
    stalePrefix: "\x1b[2",
    staleFollowKey: "a",
    staleImmediateAbort: false,
    c1Seq: "\x9bA",
    splitMode: "whole",
    cutOffsets: [1, 4],
    flushAfter: false,
    skipClockSettle: false,
    ...overrides,
  };
}

export function appendStepsPreservingBase(
  generated: MenuInputHistory,
  component: ComponentKind,
  targetMode: TargetMode,
  extraSteps: readonly RawStep[],
  overrides?: Partial<
    Pick<MenuInputHistory, "customProviderField" | "skillsField" | "nonTextVariant" | "withAutocomplete">
  >,
): MenuInputHistory {
  const baseSteps = generated.steps;
  return {
    ...generated,
    component,
    targetMode,
    customProviderField: overrides?.customProviderField ?? generated.customProviderField,
    skillsField: overrides?.skillsField ?? generated.skillsField,
    nonTextVariant: overrides?.nonTextVariant ?? generated.nonTextVariant,
    withAutocomplete: overrides?.withAutocomplete ?? false,
    steps: [...extraSteps, ...baseSteps],
  };
}

export function appendCustomProviderApiKeySteps(
  generated: MenuInputHistory,
  extraSteps: readonly RawStep[],
): MenuInputHistory {
  return {
    ...generated,
    component: "custom-provider",
    targetMode: "text",
    customProviderField: "apiKey",
    steps: [...extraSteps, ...generated.steps],
  };
}
