/** Real app main/alt routing of framed insertion and ordinary keys. Authority: approved C1–C5 in specs/hars-28/request.md. */
import { mkdtempSync, rmSync } from "node:fs";

import os from "node:os";
import path from "node:path";
import type { ConversationId } from "@harsi/core";
import type { Component } from "@earendil-works/pi-tui";

import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";

import { BUILTIN_THEMES, HarsiTuiApp, VirtualTerminal, compileTheme } from "../src/index.js";

import type { OverlayLifecycleComponent } from "../src/overlays/overlay-frame.js";

import {
  PASTE_START,
  PASTE_END,
  type SplitMode,
  SPLIT_MODES,
  stripAnsi,
  sanitizeIndependentSingleLine,
  applyIndependentEditorPaste,
  splitFramedPaste,
  createSpyHostClient,
  extractLineFieldValue,
  advanceControlledClock,
  printableAsciiOrUnicodeUnit,
  controlTrapUnit,
  unmapBracketedTokens
} from "./menu-input-paste.support.js";

type AppSurfaceKind =
  | "custom-provider"
  | "skills"
  | "command-palette"
  | "model-switcher"
  | "role-switcher"
  | "checkpoint"
  | "sessions"
  | "help"
  | "agents"
  | "editor"
  | "custom-overlay"
  | "custom-alt-root"
  | "theme-picker"
  | "workflow-dashboard"
  | "sim-inspector"
  | "context-inspector";

interface AppDispatchHistory {
  readonly surface: AppSurfaceKind;
  readonly payload: string;
  readonly splitMode: SplitMode;
  readonly cutOffsets: readonly number[];
  readonly prefixKind: "none" | "shortcut-role" | "shortcut-workflow" | "typing-1";
  readonly trailingText: string;
  readonly dismissAfterPaste: boolean;
  readonly altRootProbeKey: string;
}

interface AppDispatchExpected {
  readonly activeOverlayAfterPaste: string | undefined;
  readonly screenModeAfterPaste: "main" | "alt";
  readonly expectedTextAfterPaste: string;
  readonly editorTextAfterShortcut: string;
  readonly emptyKeyDispatched: boolean;
  readonly exitCount: number;
  readonly undoCount: number;
  readonly selectedThemeCount: number;
  readonly refreshVersion: number;
  readonly altRootKeys: readonly string[];
  readonly activeOverlayAfterEsc: string | undefined;
  readonly screenModeAfterEsc: "main" | "alt";
  readonly dismissedSurfaceMarker: string | undefined;
  readonly activeOverlayAfterShortcut: string | undefined;
  readonly screenModeAfterShortcut: "main" | "alt";
}

interface AppDispatchObservation {
  readonly activeOverlayAfterPaste: string | undefined;
  readonly screenModeAfterPaste: "main" | "alt";
  readonly focusedTextAfterPaste: string;
  readonly editorTextAfterShortcut: string;
  readonly maskedSecretLengthAfterPaste: number | undefined;
  readonly renderedVisibleTextAfterPaste: string;
  readonly emptyKeyDispatched: boolean;
  readonly exitCount: number;
  readonly undoCount: number;
  readonly selectedThemeCount: number;
  readonly refreshVersion: number;
  readonly altRootKeys: readonly string[];
  readonly activeOverlayAfterEsc: string | undefined;
  readonly screenModeAfterEsc: "main" | "alt";
  readonly rawEscOutputDelta: string;
  readonly escOutputDelta: string;
  readonly terminalFramesAfterEsc: readonly string[];
  readonly activeOverlayAfterShortcut: string | undefined;
  readonly screenModeAfterShortcut: "main" | "alt";
  readonly editorDrafts: readonly string[];
  readonly error?: string;
}

const APP_SURFACES: readonly AppSurfaceKind[] = [
  "custom-provider",
  "skills",
  "command-palette",
  "model-switcher",
  "role-switcher",
  "checkpoint",
  "sessions",
  "help",
  "agents",
  "editor",
  "custom-overlay",
  "custom-alt-root",
  "theme-picker",
  "workflow-dashboard",
  "sim-inspector",
  "context-inspector",
];

function isAltSurface(surface: AppSurfaceKind): boolean {
  return (
    surface === "agents" ||
    surface === "custom-alt-root" ||
    surface === "workflow-dashboard" ||
    surface === "sim-inspector" ||
    surface === "context-inspector"
  );
}

function isNonTextAppSurface(surface: AppSurfaceKind): boolean {
  return (
    surface === "theme-picker" ||
    surface === "workflow-dashboard" ||
    surface === "sim-inspector" ||
    surface === "context-inspector"
  );
}

const nonEmptyBracketedPayloadArb = fc
  .array(
    fc.oneof(
      { arbitrary: printableAsciiOrUnicodeUnit, weight: 4 },
      { arbitrary: controlTrapUnit, weight: 2 },
    ),
    { minLength: 1, maxLength: 512 },
  )
  .map((parts) => parts.join(""), unmapBracketedTokens);

const appDispatchHistoryArb: fc.Arbitrary<AppDispatchHistory> = fc.record({
  surface: fc.constantFrom<AppSurfaceKind>(...APP_SURFACES),
  payload: nonEmptyBracketedPayloadArb,
  splitMode: fc.constantFrom<SplitMode>(...SPLIT_MODES),
  cutOffsets: fc.array(fc.nat({ max: 120 }), { minLength: 1, maxLength: 6 }),
  prefixKind: fc.constantFrom<AppDispatchHistory["prefixKind"]>(
    "none",
    "shortcut-role",
    "shortcut-workflow",
    "typing-1",
  ),
  trailingText: fc.constantFrom("", "2"),
  dismissAfterPaste: fc.boolean(),
  altRootProbeKey: fc.constantFrom("x", "k", "z"),
});

async function runAppDispatchDriver(history: AppDispatchHistory, observe: (checkpoint: string, value: unknown) => void, transport: "original" | "whole" | "singletons"): Promise<void> {
    const clock = useOracleClock({ maxTimers: 1000 });
    vi.setSystemTime(1_765_000_000_000);
    const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const piHome = mkdtempSync(path.join(os.tmpdir(), "harsi-app-paste-oracle-"));
    const terminal = new VirtualTerminal({ columns: 120, rows: 36 });
    const spy = createSpyHostClient();
    const convId = 1 as ConversationId;
    let exitCount = 0;
    const editorDrafts: string[] = [];
    let selectedThemeCount = 0;
    const altRootKeys: string[] = [];
    let altRootPaste = "";

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient: spy.client,
      conversationId: convId,
      watchConfig: false,
      launchExternalEditor: async draft => { editorDrafts.push(draft); return null; },
      onExit: () => {
        exitCount += 1;
      },
    });
    app.start();
    try {
      await Promise.resolve();
      let getFocusedText: () => string = () => "";
      let getMaskedLen: () => number | undefined = () => undefined;
      let emptyKeyDispatched = false;

      const theme = compileTheme(BUILTIN_THEMES["tokyo-dusk"], "truecolor");

      if (history.surface === "custom-provider") {
        const drawer = app.openCustomProviderDrawer({
          providers: [],
          hasSecretBySlug: {},
        });
        terminal.sendInput("y");
        getFocusedText = () => drawer.getMaskedSecret();
        getMaskedLen = () => drawer.getMaskedSecret().length;
      } else if (history.surface === "skills") {
        const drawer = app.openSkillsDrawer({ skills: [] });
        terminal.sendInput("c");
        getFocusedText = () =>
          extractLineFieldValue(drawer.render(120), "Slug: ", ["<slug>"]);
      } else if (history.surface === "command-palette") {
        const palette = app.openCommandPalette();
        getFocusedText = () => palette.getQuery();
      } else if (history.surface === "model-switcher") {
        const switcher = app.openModelSwitcher();
        getFocusedText = () =>
          extractLineFieldValue(switcher.render(120), "Filter: ", []);
      } else if (history.surface === "role-switcher") {
        const switcher = app.openRoleSwitcher();
        getFocusedText = () =>
          extractLineFieldValue(switcher.render(120), "Filter: ", []);
      } else if (history.surface === "checkpoint") {
        app.updateTaskGraph(spy.runningGraph);
        const modal = app.openCheckpointModal();
        terminal.sendInput("e");
        getFocusedText = () => modal.getEditBuffer();
      } else if (history.surface === "sessions") {
        const sessions = app.openSessionsOverlay();
        getFocusedText = () =>
          extractLineFieldValue(sessions.render(120), "Filter: ", []);
      } else if (history.surface === "help") {
        const help = app.openHelp();
        getFocusedText = () =>
          extractLineFieldValue(help.render(120), "Search: ", []);
      } else if (history.surface === "editor") {
        if (history.prefixKind === "shortcut-workflow") {
          terminal.sendInput("keep");
        }
        getFocusedText = () => app.getEditorBar().getText();
      } else if (history.surface === "theme-picker") {
        app.openThemePicker();
        getFocusedText = () => "";
      } else if (history.surface === "custom-overlay") {
        let buffer = "";
        const customOverlay: OverlayLifecycleComponent = {
          handleInput: (data: string) => {
            if (data.startsWith(PASTE_START) && data.endsWith(PASTE_END)) {
              buffer += sanitizeIndependentSingleLine(
                data.slice(PASTE_START.length, -PASTE_END.length),
              );
            } else if (data === "") {
              emptyKeyDispatched = true;
            } else if (data === "1" || data === "2") {
              buffer += data;
            }
          },
          handleEscape: () => {
            app.hideOverlay();
            return true;
          },
          invalidate: () => {},
          render: () => [`Custom: ${buffer}`],
        };
        app.showOverlay(customOverlay, { width: "60%" });
        getFocusedText = () => buffer;
      } else if (history.surface === "custom-alt-root") {
        const customRoot: Component = {
          handleInput: (data: string) => {
            if (data.startsWith(PASTE_START) && data.endsWith(PASTE_END)) {
              altRootPaste += sanitizeIndependentSingleLine(
                data.slice(PASTE_START.length, -PASTE_END.length),
              );
            } else if (data === "") {
              emptyKeyDispatched = true;
            } else {
              altRootKeys.push(data);
            }
          },
          invalidate: () => {},
          render: () => [`AltRoot: ${altRootKeys.join(",")} | ${altRootPaste}`],
        };
        app.enterAltScreen({ title: "Custom Alt Root", root: customRoot });
        terminal.sendInput(history.altRootProbeKey);
        getFocusedText = () => altRootPaste;
      } else if (history.surface === "workflow-dashboard") {
        app.updateTaskGraph(spy.runningGraph);
        app.openWorkflowDashboard();
        getFocusedText = () => "";
      } else if (history.surface === "sim-inspector") {
        app.openSimInspector({ initialRecords: [], initialDiff: "+ok" });
        getFocusedText = () => "";
      } else if (history.surface === "context-inspector") {
        app.openContextInspector({
          conversationId: convId,
          sections: [{ name: "System", tokens: 100, cacheable: true }],
          cacheBoundarySectionIndex: 0,
          totalTokens: 100,
        });
        getFocusedText = () => "";
      } else {
        app.updateTaskGraph(spy.runningGraph);
        const agents = app.openAgentsDashboard();
        terminal.sendInput("s");
        getFocusedText = () =>
          extractLineFieldValue(agents.render(120), "Steer message> ", []).replace(/_$/, "");
      }

      const originalChunks = splitFramedPaste(
        history.payload,
        history.splitMode,
        history.cutOffsets,
      );
      const bytes = originalChunks.join("");
      const chunks = transport === "whole" ? [bytes] : transport === "singletons" ? bytes.split("") : originalChunks;
      const prefixStr =
        history.prefixKind === "shortcut-role"
          ? "\x12"
          : history.prefixKind === "shortcut-workflow"
            ? "\x17"
            : history.prefixKind === "typing-1"
              ? "1"
              : "";

      const firstChunk = `${prefixStr}${chunks[0]!}`;
      const middleChunks = chunks.slice(1, -1);
      const lastChunk =
        chunks.length > 1
          ? `${chunks[chunks.length - 1]!}${history.trailingText}`
          : `${firstChunk}${history.trailingText}`;

      if (chunks.length === 1) {
        terminal.sendInput(lastChunk);
      } else {
        terminal.sendInput(firstChunk);
        for (const mid of middleChunks) {
          terminal.sendInput(mid);
        }
        terminal.sendInput(lastChunk);
      }
      terminal.sendInput("");
      await Promise.resolve();

      // If shortcut-role switched active overlay to role-switcher, read role-switcher's filter.
      if (history.prefixKind === "shortcut-role" && !isAltSurface(history.surface)) {
        getFocusedText = () =>
          extractLineFieldValue(
            app.getActiveOverlayComponent()?.render(120) ?? [],
            "Filter: ",
            [],
          );
        getMaskedLen = () => undefined;
      }

      const afterPaste = {
        activeOverlayAfterPaste: app.getActiveOverlayKind(),
        screenModeAfterPaste: app.getMode(),
        focusedTextAfterPaste: getFocusedText(),
        editorTextAfterShortcut:
          history.prefixKind === "shortcut-workflow" && history.surface === "editor"
            ? app.getEditorBar().getText()
            : "",
        maskedSecretLengthAfterPaste: getMaskedLen(),
        renderedVisibleTextAfterPaste: terminal.getVisibleText(),
        emptyKeyDispatched,
        editorDrafts: [...editorDrafts],
        exitCount,
        undoCount: spy.getUndoCount(),
        selectedThemeCount:
          history.surface === "theme-picker" &&
          /Theme -> /.test(terminal.getVisibleText())
            ? 1
            : selectedThemeCount,
        refreshVersion: spy.getContextRefreshCount(),
        altRootKeys: [...altRootKeys],
      };
      observe("after-paste", afterPaste);

      let activeOverlayAfterEsc = afterPaste.activeOverlayAfterPaste;
      let screenModeAfterEsc = afterPaste.screenModeAfterPaste;
      let rawEscOutputDelta = "";
      let escOutputDelta = "";
      let terminalFramesAfterEsc: readonly string[] = [];
      let activeOverlayAfterShortcut = afterPaste.activeOverlayAfterPaste;
      let screenModeAfterShortcut = afterPaste.screenModeAfterPaste;

      if (history.dismissAfterPaste) {
        const outLenBeforeEsc = terminal.getOutput().length;
        const frameCountBeforeEsc = terminal.getSynchronizedFrames().length;
        if (history.surface === "custom-provider" || history.surface === "skills") {
          terminal.sendInput("\x1b");
          await advanceControlledClock();
        } else if (history.surface === "checkpoint" || history.surface === "agents") {
          terminal.sendInput("\x1b");
          await advanceControlledClock();
        }
        terminal.sendInput("\x1b");
        await advanceControlledClock();
        activeOverlayAfterEsc = app.getActiveOverlayKind();
        screenModeAfterEsc = app.getMode();
        rawEscOutputDelta = terminal.getOutput().slice(outLenBeforeEsc);
        escOutputDelta = stripAnsi(rawEscOutputDelta);
        terminalFramesAfterEsc = terminal.getSynchronizedFrames().slice(frameCountBeforeEsc);
        observe("after-esc", {
          activeOverlayAfterEsc,
          screenModeAfterEsc,
          rawEscOutputDelta,
          escOutputDelta,
          terminalFramesAfterEsc,
        });

        const reopenShortcut =
          afterPaste.activeOverlayAfterPaste === "command-palette" ? "\x12" : "\x10";
        terminal.sendInput(reopenShortcut);
        await Promise.resolve();
        activeOverlayAfterShortcut = app.getActiveOverlayKind();
        screenModeAfterShortcut = app.getMode();
        observe("after-shortcut", { activeOverlayAfterShortcut, screenModeAfterShortcut });
      } else {
        observe("after-esc", {
          activeOverlayAfterEsc,
          screenModeAfterEsc,
          rawEscOutputDelta,
          escOutputDelta,
          terminalFramesAfterEsc,
        });
        observe("after-shortcut", { activeOverlayAfterShortcut, screenModeAfterShortcut });
      }

      observe("final", {
        ...afterPaste,
        editorDrafts: [...editorDrafts],
        activeOverlayAfterEsc,
        screenModeAfterEsc,
        rawEscOutputDelta,
        escOutputDelta,
        terminalFramesAfterEsc,
        activeOverlayAfterShortcut,
        screenModeAfterShortcut,
      } satisfies AppDispatchObservation);
    } catch (error) {
      observe("final", {
        activeOverlayAfterPaste: undefined,
        screenModeAfterPaste: "main",
        focusedTextAfterPaste: "",
        editorTextAfterShortcut: "",
        maskedSecretLengthAfterPaste: undefined,
        renderedVisibleTextAfterPaste: "",
        emptyKeyDispatched: false,
        editorDrafts: [...editorDrafts],
        exitCount,
        undoCount: 0,
        selectedThemeCount: 0,
        refreshVersion: 0,
        altRootKeys: [],
        activeOverlayAfterEsc: undefined,
        screenModeAfterEsc: "main",
        rawEscOutputDelta: "",
        escOutputDelta: "",
        terminalFramesAfterEsc: [],
        activeOverlayAfterShortcut: undefined,
        screenModeAfterShortcut: "main",
        error: error instanceof Error ? error.message : String(error),
      } satisfies AppDispatchObservation);
    } finally {
      app.stop();
      perfNowSpy.mockRestore();
      clock.release();
      rmSync(piHome, { recursive: true, force: true });
    }
}

export const appDispatchPasteProperty = oracleProperty({
  id: "menu-input-paste:app-dispatch-routing",
  law: {
    statement:
      "For every HarsiTuiApp surface (main editor, text overlays, non-text overlays/dashboards, custom-overlay, and custom enterAltScreen root), mixed shortcut+paste chunks, split-marker pastes with embedded control traps, mid-chunk overlay/screen transitions, and custom alt-screen root inputs route strictly to the active target without leaking markers, firing non-text actions, dismissing overlays, switching screens unexpectedly, or exiting, while post-paste Esc and global shortcuts work.",
    authority: "Canonical C1, C2, C3, C4, C5 user requirements.",
    limits:
      "Uses VirtualTerminal with useOracleClock() (maintainer-approved100ms initial-marker window); real TTY ProcessTerminal raw stdin buffering is covered in PTY/unit suites.",
  },
  owns: [
    "src/app.ts#HarsiTuiApp.handlePreScopeDomainKey",
    "src/app.ts#HarsiTuiApp.handleReplCardDomainKey",
    "src/app.ts#HarsiTuiApp.handleEditorDomainKey",
    "src/app.ts#isRunning",
    "src/app.ts#getMainScope",
    "src/app.ts#renderNow",
    "src/app.ts#resolveAction",
    "src/app.ts#onAction",
    "src/app.ts#onPreScopeKey",
    "src/app.ts#onReplCardKey",
    "src/app.ts#onEditorKey",
    "src/app.ts#toggleTelemetryRail",
    "src/app.ts#focusEditor",
    "src/app.ts#openHelp",
    "src/app.ts#openCommandPalette",
    "src/app.ts#openCheckpointModal",
    "src/app.ts#openModelSwitcher",
    "src/app.ts#openRoleSwitcher",
    "src/app.ts#openWorkflowDashboard",
    "src/app.ts#openAgentsDashboard",
    "src/app-input-lifecycle.ts",
    "src/app.ts#HarsiTuiApp.start",
    "src/app.ts#HarsiTuiApp.flushPendingInput",
    "src/app.ts#HarsiTuiApp.openManagedOverlay",
    "src/app.ts#HarsiTuiApp.showOverlay",
    "src/app.ts#HarsiTuiApp.hideOverlay",
    "src/app.ts#HarsiTuiApp.enterAltScreen",
    "src/app.ts#HarsiTuiApp.exitAltScreen",
    "src/app.ts#HarsiTuiApp.stop",
    "src/components/editor-bar.ts#EditorBar.handleInput",
    "src/components/editor-bar.ts#EditorBar.hasAutocompleteOpen",
    "src/components/editor-bar.ts#EditorBar.closeAutocomplete",
    "src/components/editor-bar.ts#EditorBar.forwardWrappedEditorPaste",
    "src/components/editor-bar.ts#EditorBar.requestEditorRender",
    "src/components/editor-bar.ts#EditorBar.flushPendingInput",
    "src/overlays/menu-input-adapter.ts",
    "src/overlays/bracketed-paste.ts",
  ],
  histories: {
    arbitrary: appDispatchHistoryArb,
    runs: 50,
    fixedSeeds: [20261209, 20261210],
    bases: 1,
    states: [
      "overlay-split-paste-no-dismiss",
      "alt-screen-agents-paste-no-exit",
      "mid-loop-shortcut-paste-isolation",
      "custom-alt-root-receives-input",
      "non-text-surface-paste-ignored",
      "post-paste-global-shortcut-works",
    ],
    constructed: [
      {
        name: "mid-loop-shortcut-then-split-paste-with-esc-trap",
        enters: ["mid-loop-shortcut-paste-isolation", "overlay-split-paste-no-dismiss", "post-paste-global-shortcut-works"],
        build: (generated) => ({
          ...generated,
          surface: "command-palette",
          payload: `${generated.payload}\x1b\x03\x10\r`,
          splitMode: "end-1-5",
          prefixKind: "shortcut-role",
          dismissAfterPaste: true,
        }),
      },
      {
        name: "mid-loop-shortcut-whole-neighbor",
        enters: ["mid-loop-shortcut-paste-isolation", "overlay-split-paste-no-dismiss", "post-paste-global-shortcut-works"],
        build: (generated) => ({
          ...generated,
          surface: "command-palette",
          payload: `${generated.payload}\x1b\x03`,
          splitMode: "whole",
          prefixKind: "shortcut-role",
          dismissAfterPaste: true,
        }),
      },
      {
        name: "app-1-5-split-start-on-custom-provider",
        enters: ["overlay-split-paste-no-dismiss", "post-paste-global-shortcut-works"],
        build: (generated) => ({
          ...generated,
          surface: "custom-provider",
          payload: `dummy-key-app-${generated.payload}\x1b\x03`,
          splitMode: "start-1-5",
          prefixKind: "none",
          dismissAfterPaste: true,
        }),
      },
      {
        name: "app-editor-2-4-split-paste",
        enters: ["overlay-split-paste-no-dismiss", "post-paste-global-shortcut-works"],
        build: (generated) => ({
          ...generated,
          surface: "editor",
          payload: `${generated.payload}hello\x03\x10\x12world`,
          splitMode: "start-2-4",
          prefixKind: generated.prefixKind === "typing-1" ? "typing-1" : "none",
          dismissAfterPaste: true,
        }),
      },
      {
        name: "app-custom-alt-root-receives-keys-and-paste",
        enters: ["custom-alt-root-receives-input", "post-paste-global-shortcut-works"],
        build: (generated) => ({
          ...generated,
          surface: "custom-alt-root",
          payload: `alt-${generated.payload}\x1b\x03`,
          splitMode: "start-1-5",
          prefixKind: "none",
          dismissAfterPaste: true,
          altRootProbeKey: "x",
        }),
      },
      {
        name: "app-alt-screen-agents-paste-no-exit",
        enters: ["alt-screen-agents-paste-no-exit", "post-paste-global-shortcut-works"],
        build: (generated) => ({
          ...generated,
          surface: "agents",
          payload: `steer-${generated.payload}\x1b\x03`,
          splitMode: "end-1-5",
          prefixKind: "none",
          dismissAfterPaste: true,
        }),
      },
      {
        name: "app-non-text-sim-inspector-ignores-paste",
        enters: ["non-text-surface-paste-ignored"],
        build: (generated) => ({
          ...generated,
          surface: "sim-inspector",
          payload: `${generated.payload}urp\r\n\x1b`,
          splitMode: "both-markers-and-payload",
          prefixKind: "none",
        }),
      },
      {
        name: "app-shortcut-switches-main-to-alt-mid-chunk",
        enters: ["mid-loop-shortcut-paste-isolation", "non-text-surface-paste-ignored"],
        build: (generated) => ({
          ...generated,
          surface: "editor",
          payload: `${generated.payload}u\x1b\x03`,
          splitMode: "both-markers-and-payload",
          prefixKind: "shortcut-workflow",
        }),
      },
    ],
  },
  resolve: (history) => history,
  model: (history) => {
    const switchesToRole =
      history.prefixKind === "shortcut-role" && !isAltSurface(history.surface);
    const switchesToWorkflow =
      history.prefixKind === "shortcut-workflow";

    const screenModeAfterPaste: "main" | "alt" = switchesToWorkflow
      ? "alt"
      : isAltSurface(history.surface)
        ? "alt"
        : "main";

    const overlayName = (s: AppSurfaceKind): string | undefined => {
      if (isAltSurface(s) || s === "editor") return undefined;
      if (s === "checkpoint") return "checkpoint-modal";
      if (s === "custom-overlay") return "custom";
      return s;
    };

    const activeOverlayAfterPaste = switchesToWorkflow
      ? undefined
      : switchesToRole
        ? "role-switcher"
        : overlayName(history.surface);

    let expectedTextAfterPaste = "";
    if (switchesToWorkflow) {
      expectedTextAfterPaste = history.surface === "editor" ? "keep" : "";
    } else if (isNonTextAppSurface(history.surface) && !switchesToRole) {
      expectedTextAfterPaste = "";
    } else if (history.surface === "editor" && !switchesToRole) {
      expectedTextAfterPaste =
        applyIndependentEditorPaste(
          history.prefixKind === "typing-1" ? "1" : "",
          history.payload,
        ) + history.trailingText;
    } else if (history.surface === "help" && history.prefixKind === "typing-1" && !switchesToRole) {
      // Typing "1" in HelpOverlay starts search; trailing "2" also enters search.
      expectedTextAfterPaste =
        "1" + sanitizeIndependentSingleLine(history.payload) + history.trailingText;
    } else if (history.surface === "custom-alt-root") {
      expectedTextAfterPaste = sanitizeIndependentSingleLine(history.payload);
    } else {
      expectedTextAfterPaste =
        (history.prefixKind === "typing-1" && !switchesToRole ? "1" : "") +
        sanitizeIndependentSingleLine(history.payload) +
        history.trailingText;
    }

    const screenModeAfterEsc: "main" | "alt" = history.dismissAfterPaste
      ? "main"
      : screenModeAfterPaste;
    const activeOverlayAfterEsc: string | undefined = history.dismissAfterPaste
      ? undefined
      : activeOverlayAfterPaste;

    const shortcutTarget =
      activeOverlayAfterPaste === "command-palette" ? "role-switcher" : "command-palette";
    const activeOverlayAfterShortcut = history.dismissAfterPaste
      ? shortcutTarget
      : activeOverlayAfterPaste;
    const screenModeAfterShortcut: "main" | "alt" = history.dismissAfterPaste
      ? "main"
      : screenModeAfterPaste;

    const surfaceBannerMap: Record<AppSurfaceKind, string | undefined> = {
      "custom-provider": "Custom Providers [/custom-provider]",
      skills: "Skills Manager [/skills]",
      "command-palette": "Command Palette [Ctrl+P]",
      "model-switcher": "Switch Model [Ctrl+M]",
      "role-switcher": "Switch Role [Ctrl+R]",
      checkpoint: "Checkpoint Review [Ctrl+K]",
      sessions: "Type to filter",
      help: "Type to search",
      "theme-picker": "Enter Select · Esc Cancel",
      "custom-overlay": "Custom: ",
      agents: "Subagents Inspector",
      "workflow-dashboard": "Workflow & Task Graph",
      "sim-inspector": "SIM & Harness Diff Inspector",
      "context-inspector": "Context Inspector",
      "custom-alt-root": "AltRoot: ",
      editor: undefined,
    };
    const dismissedSurfaceMarker = history.dismissAfterPaste
      ? switchesToWorkflow
        ? "Workflow & Task Graph"
        : switchesToRole
          ? "Switch Role [Ctrl+R]"
          : surfaceBannerMap[history.surface]
      : undefined;

    return {
      activeOverlayAfterPaste,
      screenModeAfterPaste,
      expectedTextAfterPaste,
      editorTextAfterShortcut: switchesToWorkflow && history.surface === "editor" ? "keep" : "",
      emptyKeyDispatched: false,
      exitCount: 0,
      undoCount: 0,
      selectedThemeCount: 0,
      refreshVersion: 0,
      altRootKeys:
        history.surface === "custom-alt-root"
          ? [
              history.altRootProbeKey,
              ...(history.prefixKind === "typing-1"
                ? ["1"]
                : history.prefixKind === "shortcut-role"
                  ? ["\x12"]
                  : []),
              ...(history.trailingText.length > 0 && !switchesToWorkflow ? [history.trailingText] : []),
            ]
          : [],
      activeOverlayAfterEsc,
      screenModeAfterEsc,
      dismissedSurfaceMarker,
      activeOverlayAfterShortcut,
      screenModeAfterShortcut,
    };
  },
  reached: (history, trace) => {
    const raw = trace.find(o => o.checkpoint === "final")?.value as AppDispatchObservation | undefined;
    if (!raw || raw.error !== undefined) return [];
    const states: string[] = [];
    if ((history.prefixKind === "shortcut-role" && raw.activeOverlayAfterPaste === "role-switcher") ||
        (history.prefixKind === "shortcut-workflow" && raw.screenModeAfterPaste === "alt")) states.push("mid-loop-shortcut-paste-isolation");
    if (history.surface === "agents" && raw.screenModeAfterPaste === "alt" && raw.exitCount === 0) states.push("alt-screen-agents-paste-no-exit");
    else if (history.surface === "custom-alt-root" && raw.screenModeAfterPaste === "alt" && raw.altRootKeys.length > 0) states.push("custom-alt-root-receives-input");
    else if ((isNonTextAppSurface(history.surface) || history.prefixKind === "shortcut-workflow") && raw.exitCount === 0 && raw.undoCount === 0 && raw.selectedThemeCount === 0) states.push("non-text-surface-paste-ignored");
    else if (raw.activeOverlayAfterPaste !== undefined || history.surface === "editor" && raw.screenModeAfterPaste === "main") states.push("overlay-split-paste-no-dismiss");
    if (history.dismissAfterPaste && raw.activeOverlayAfterEsc === undefined && raw.screenModeAfterEsc === "main" && raw.activeOverlayAfterShortcut !== undefined) states.push("post-paste-global-shortcut-works");
    return states;
  },
  driver: async (history, observe) => {
    await runAppDispatchDriver(history, observe, "original");
    for (const transport of ["whole", "singletons"] as const) {
      await runAppDispatchDriver(history, (checkpoint, value) => observe(`${transport}-${checkpoint}`, value), transport);
    }
  },
  check: (history, observations, expected) => {
    const obs = observations.find((o) => o.checkpoint === "final")?.value as
      | AppDispatchObservation
      | undefined;
    if (!obs) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:app-dispatch-routing",
        difference: "missing final observation",
      };
    }
    if (obs.error !== undefined) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:app-dispatch-routing",
        difference: `unexpected error: ${obs.error}`,
      };
    }

    const afterPasteObs = observations.find((o) => o.checkpoint === "after-paste")?.value as
      | Partial<AppDispatchObservation>
      | undefined;
    const afterEscObs = observations.find((o) => o.checkpoint === "after-esc")?.value as
      | {
          activeOverlayAfterEsc: string | undefined;
          screenModeAfterEsc: "main" | "alt";
          rawEscOutputDelta: string;
          escOutputDelta: string;
          terminalFramesAfterEsc: readonly string[];
        }
      | undefined;
    const afterShortcutObs = observations.find((o) => o.checkpoint === "after-shortcut")?.value as
      | { activeOverlayAfterShortcut: string | undefined; screenModeAfterShortcut: "main" | "alt" }
      | undefined;
    if (!afterPasteObs || !afterEscObs || !afterShortcutObs) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:app-dispatch-routing",
        difference: "missing intermediate observation",
      };
    }

    const diffs: string[] = [];
    if (obs.editorDrafts.length) diffs.push("input launched external editor");
    if (afterPasteObs.activeOverlayAfterPaste !== expected.activeOverlayAfterPaste) {
      diffs.push(
        `activeOverlayAfterPaste=${String(afterPasteObs.activeOverlayAfterPaste)} expected=${String(expected.activeOverlayAfterPaste)}`,
      );
    }
    if (afterPasteObs.screenModeAfterPaste !== expected.screenModeAfterPaste) {
      diffs.push(
        `screenModeAfterPaste=${String(afterPasteObs.screenModeAfterPaste)} expected=${expected.screenModeAfterPaste}`,
      );
    }
    if (
      history.surface === "custom-provider" &&
      history.prefixKind !== "shortcut-role" &&
      history.prefixKind !== "shortcut-workflow"
    ) {
      const bullets = "•".repeat(expected.expectedTextAfterPaste.length);
      if (afterPasteObs.focusedTextAfterPaste !== bullets) {
        diffs.push(
          `maskedLength=${afterPasteObs.maskedSecretLengthAfterPaste ?? -1} expected=${expected.expectedTextAfterPaste.length}`,
        );
      }
      if (
        expected.expectedTextAfterPaste.length >= 3 &&
        (afterPasteObs.renderedVisibleTextAfterPaste ?? "").includes(
          expected.expectedTextAfterPaste,
        )
      ) {
        diffs.push("raw apiKey leaked into VirtualTerminal");
      }
    } else if (afterPasteObs.focusedTextAfterPaste !== expected.expectedTextAfterPaste) {
      diffs.push(
        `focusedText=${JSON.stringify(afterPasteObs.focusedTextAfterPaste)} expected=${JSON.stringify(expected.expectedTextAfterPaste)}`,
      );
    }
    if (
      history.prefixKind === "shortcut-workflow" &&
      history.surface === "editor" &&
      afterPasteObs.editorTextAfterShortcut !== expected.editorTextAfterShortcut
    ) {
      diffs.push(
        `editorTextAfterShortcut=${JSON.stringify(afterPasteObs.editorTextAfterShortcut)} expected=${JSON.stringify(expected.editorTextAfterShortcut)}`,
      );
    }
    if (
      history.surface === "custom-alt-root" && history.prefixKind !== "shortcut-workflow" &&
      !(afterPasteObs.renderedVisibleTextAfterPaste ?? "").includes(
        `AltRoot: ${expected.altRootKeys.join(",")} | ${expected.expectedTextAfterPaste}`,
      )
    ) {
      diffs.push("custom-alt-root output not rendered after paste/key");
    }
    if (
      history.surface === "editor" &&
      history.prefixKind === "none" &&
      expected.expectedTextAfterPaste.length > 0 &&
      !/[\r\n\t]/.test(expected.expectedTextAfterPaste) &&
      expected.expectedTextAfterPaste.length <= 30 &&
      !(afterPasteObs.renderedVisibleTextAfterPaste ?? "").includes(
        expected.expectedTextAfterPaste,
      )
    ) {
      diffs.push("editor output not rendered after paste/key");
    }
    if (
      history.surface === "command-palette" &&
      history.prefixKind === "none" &&
      expected.expectedTextAfterPaste.length > 0 &&
      expected.expectedTextAfterPaste.length <= 24 &&
      !(afterPasteObs.renderedVisibleTextAfterPaste ?? "").includes(
        expected.expectedTextAfterPaste,
      )
    ) {
      diffs.push("command-palette output not rendered after paste/key");
    }
    if (afterPasteObs.emptyKeyDispatched !== expected.emptyKeyDispatched) {
      diffs.push(
        `emptyKeyDispatched=${String(afterPasteObs.emptyKeyDispatched)} expected=${String(expected.emptyKeyDispatched)}`,
      );
    }
    if (afterPasteObs.exitCount !== expected.exitCount) {
      diffs.push(`exitCount=${String(afterPasteObs.exitCount)} expected=${expected.exitCount}`);
    }
    if (afterPasteObs.undoCount !== expected.undoCount) {
      diffs.push(`undoCount=${String(afterPasteObs.undoCount)} expected=${expected.undoCount}`);
    }
    if (afterPasteObs.selectedThemeCount !== expected.selectedThemeCount) {
      diffs.push(
        `selectedThemeCount=${String(afterPasteObs.selectedThemeCount)} expected=${expected.selectedThemeCount}`,
      );
    }
    if (afterPasteObs.refreshVersion !== expected.refreshVersion) {
      diffs.push(
        `refreshVersion=${String(afterPasteObs.refreshVersion)} expected=${expected.refreshVersion}`,
      );
    }
    if (
      JSON.stringify(afterPasteObs.altRootKeys ?? []) !==
      JSON.stringify(expected.altRootKeys)
    ) {
      diffs.push(
        `altRootKeys=${JSON.stringify(afterPasteObs.altRootKeys)} expected=${JSON.stringify(expected.altRootKeys)}`,
      );
    }
    if (afterEscObs.activeOverlayAfterEsc !== expected.activeOverlayAfterEsc) {
      diffs.push(
        `activeOverlayAfterEsc=${String(afterEscObs.activeOverlayAfterEsc)} expected=${String(expected.activeOverlayAfterEsc)}`,
      );
    }
    if (afterEscObs.screenModeAfterEsc !== expected.screenModeAfterEsc) {
      diffs.push(
        `screenModeAfterEsc=${afterEscObs.screenModeAfterEsc} expected=${expected.screenModeAfterEsc}`,
      );
    }
    if (history.dismissAfterPaste) {
      if (expected.dismissedSurfaceMarker !== undefined) {
        if (afterEscObs.rawEscOutputDelta.length === 0) {
          diffs.push("rawEscOutputDelta empty after standalone Esc");
        }
        if (afterEscObs.terminalFramesAfterEsc.length === 0 || stripAnsi(afterEscObs.terminalFramesAfterEsc.at(-1)!).includes(expected.dismissedSurfaceMarker)) {
          diffs.push(
            `terminalFramesAfterEsc missing or still shows dismissed surface marker ${JSON.stringify(expected.dismissedSurfaceMarker)}`,
          );
        }
      }
    } else if (afterEscObs.rawEscOutputDelta.length > 0) {
      diffs.push("rawEscOutputDelta non-empty without Esc");
    }
    if (afterShortcutObs.activeOverlayAfterShortcut !== expected.activeOverlayAfterShortcut) {
      diffs.push(
        `activeOverlayAfterShortcut=${String(afterShortcutObs.activeOverlayAfterShortcut)} expected=${String(expected.activeOverlayAfterShortcut)}`,
      );
    }
    if (afterShortcutObs.screenModeAfterShortcut !== expected.screenModeAfterShortcut) {
      diffs.push(
        `screenModeAfterShortcut=${afterShortcutObs.screenModeAfterShortcut} expected=${expected.screenModeAfterShortcut}`,
      );
    }

    for (const transport of ["whole", "singletons"] as const) {
      for (const checkpoint of ["after-paste", "after-esc", "after-shortcut", "final"]) {
        const original = observations.find(o => o.checkpoint === checkpoint)?.value as Partial<AppDispatchObservation> | undefined;
        const other = observations.find(o => o.checkpoint === `${transport}-${checkpoint}`)?.value as Partial<AppDispatchObservation> | undefined;
        const visible = (value: Partial<AppDispatchObservation>) => {
          const { rawEscOutputDelta: _raw, escOutputDelta: _output, terminalFramesAfterEsc: _frames, ...publicState } = value;
          return publicState;
        };
        if (!original || !other || JSON.stringify(visible(original)) !== JSON.stringify(visible(other))) {
          diffs.push(`${transport} transport changed ${checkpoint} focus, text, visible rows/selection or actions`);
        }
      }
    }
    return diffs.length === 0
      ? { kind: "pass" }
      : {
          kind: "violation",
          checkpoint: "final",
          law: "menu-input-paste:app-dispatch-routing",
          difference: diffs.join("; "),
        };
  },
  calibrations: [
    { name: "framed-paste-launched-editor", law: "menu-input-paste:app-dispatch-routing", difference: "input launched external editor", history: { constructed: "app-editor-2-4-split-paste" }, corrupt: trace => trace.map(o => o.checkpoint === "final" ? { ...o, value: { ...(o.value as AppDispatchObservation), editorDrafts: ["unexpected"] } } : o) },
    {
      name: "app-partition-lost-visible-results",
      law: "menu-input-paste:app-dispatch-routing",
      difference: "transport changed",
      history: { constructed: "app-editor-2-4-split-paste" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "whole-after-paste" ? {
        ...obs, value: { ...(obs.value as AppDispatchObservation), renderedVisibleTextAfterPaste: "lost visible results" },
      } : obs),
    },
    {
      name: "app-dismissed-overlay-on-paste",
      law: "menu-input-paste:app-dispatch-routing",
      difference: "activeOverlayAfterPaste",
      history: { constructed: "app-1-5-split-start-on-custom-provider" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "after-paste"
            ? {
                ...obs,
                value: {
                  ...(obs.value as AppDispatchObservation),
                  activeOverlayAfterPaste: undefined,
                },
              }
            : obs,
        ),
    },
    {
      name: "app-exited-alt-screen-on-paste",
      law: "menu-input-paste:app-dispatch-routing",
      difference: "screenModeAfterPaste",
      history: { constructed: "app-alt-screen-agents-paste-no-exit" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "after-paste"
            ? {
                ...obs,
                value: {
                  ...(obs.value as AppDispatchObservation),
                  screenModeAfterPaste: "main",
                },
              }
            : obs,
        ),
    },
    {
      name: "post-paste-esc-failed-to-dismiss",
      law: "menu-input-paste:app-dispatch-routing",
      difference: "activeOverlayAfterEsc",
      history: { constructed: "mid-loop-shortcut-then-split-paste-with-esc-trap" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "after-esc"
            ? {
                ...obs,
                value: {
                  ...(obs.value as {
                    activeOverlayAfterEsc: string | undefined;
                    screenModeAfterEsc: "main" | "alt";
                    escOutputDelta: string;
                    terminalFramesAfterEsc: readonly string[];
                  }),
                  activeOverlayAfterEsc: "role-switcher",
                },
              }
            : obs,
        ),
    },
      {
      name: "esc-dismiss-did-not-rerender-ui",
      law: "menu-input-paste:app-dispatch-routing",
      difference: "rawEscOutputDelta",
      history: { constructed: "app-1-5-split-start-on-custom-provider" },
      corrupt: (trace) => {
        const marker = "Custom Providers [/custom-provider]";
        return trace.map((obs) =>
          obs.checkpoint === "after-esc"
            ? {
                ...obs,
                value: {
                  ...(obs.value as {
                    activeOverlayAfterEsc: string | undefined;
                    screenModeAfterEsc: "main" | "alt";
                    rawEscOutputDelta: string;
                    escOutputDelta: string;
                    terminalFramesAfterEsc: readonly string[];
                  }),
                  rawEscOutputDelta: "",
                  escOutputDelta: marker,
                  terminalFramesAfterEsc: [marker],
                },
              }
            : obs,
        );
      },
    },
    {
      name: "esc-terminal-frame-still-shows-dismissed-surface",
      law: "menu-input-paste:app-dispatch-routing",
      difference: "terminalFramesAfterEsc",
      history: { constructed: "app-1-5-split-start-on-custom-provider" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "after-esc" ? {
        ...obs, value: { ...(obs.value as Record<string, unknown>), terminalFramesAfterEsc: ["Custom Providers [/custom-provider]"] },
      } : obs),
    },
    {
      name: "alt-root-dropped-key",
      law: "menu-input-paste:app-dispatch-routing",
      difference: "altRootKeys",
      history: { constructed: "app-custom-alt-root-receives-keys-and-paste" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "after-paste"
            ? {
                ...obs,
                value: {
                  ...(obs.value as AppDispatchObservation),
                  altRootKeys: [],
                },
              }
            : obs,
        ),
    },
  ],
});
