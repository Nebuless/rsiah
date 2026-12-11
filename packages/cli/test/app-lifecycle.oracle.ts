/** Real app input/lifecycle consequences across overlay and screen transitions. Authority: approved C1–C5 in specs/hars-28/request.md. */
import { mkdtempSync, rmSync } from "node:fs";

import os from "node:os";
import path from "node:path";
import type { ConversationId, EntryId } from "@harsi/core";
import type { Component, OverlayHandle } from "@earendil-works/pi-tui";
import type { DashboardComponent } from "../src/dashboards/shared.js";
import { WorkflowDashboard } from "../src/dashboards/workflow-dashboard.js";
import { AgentsDashboard } from "../src/dashboards/agents-dashboard.js";
import { oracleProperty, useOracleClock } from "@tanstack/oracles";
import fc from "fast-check";
import { vi } from "vitest";

import { HarsiTuiApp, RoleSwitcherOverlay, VirtualTerminal } from "../src/index.js";

import type { OverlayLifecycleComponent } from "../src/overlays/overlay-frame.js";

import {
  PASTE_START,
  PASTE_END,
  STALE_PREFIX_SETTLE_MS,
  createSpyHostClient,
  advanceControlledClock
} from "./menu-input-paste.support.js";

type PreStartLifecycleOp =
  | { readonly kind: "open-overlay"; readonly target: "command-palette" | "custom-spy" }
  | { readonly kind: "close-overlay" }
  | { readonly kind: "enter-alt"; readonly target: "custom-close" | "default" }
  | { readonly kind: "exit-alt" };

type LifecycleOp =
  | { readonly kind: "start-app" }
  | { readonly kind: "open-overlay"; readonly target: "command-palette" | "model-switcher" | "custom-spy" }
  | { readonly kind: "close-overlay" }
  | { readonly kind: "hide-overlay-handle" }
  | { readonly kind: "show-raw-screen-overlay" }
  | {
      readonly kind: "enter-alt";
      readonly target: "custom-stay" | "custom-close" | "custom-dashboard" | "custom-readonly" | "workflow" | "default";
    }
  | { readonly kind: "exit-alt" }
  | { readonly kind: "update-status" }
  | { readonly kind: "seed-repl-card" }
  | { readonly kind: "set-working"; readonly working: boolean }
  | {
      readonly kind: "send-input";
      readonly chunk:
        | "\x1b"
        | "\x1b[27u"
        | "\x03"
        | "\x1b[99;5u"
        | "\x10"
        | "\x0b"
        | "\x1b[107;5u"
        | "\x02"
        | "\x1b[98;5u"
        | "\x12"
        | "\x1b[114;5u"
        | "\x1b[109;5u"
        | "\x17"
        | "\x1b[119;5u"
        | "\x01"
        | "\x1b[97;5u"
        | "\x1b[Z"
        | "\x14"
        | "\t"
        | "\r"
        | "\n"
        | "?"
        | "e"
        | "d"
        | "o"
        | "j"
        | "k"
        | "s"
        | "x"
        | "r"
        | "z"
        | "\x1b[200~ok\x1b[201~"
        | "/";
    }
  | { readonly kind: "flush-app" }
  | { readonly kind: "advance"; readonly ms: number }
  | { readonly kind: "set-scope"; readonly scope: "editor" | "replCard" }
  | { readonly kind: "stop-app" }
  | { readonly kind: "direct-screen-input"; readonly screen: "main" | "alt"; readonly chunk: string };

const encodedShortcutKeys = ["\x1b[109;5u", "\x1b[114;5u", "\x1b[119;5u", "\x1b[97;5u"] as const;

interface AppLifecycleHistory {
  readonly preStartOps: readonly PreStartLifecycleOp[];
  readonly runningOps: readonly LifecycleOp[];
  readonly includeStop: boolean;
  readonly postStopOps: readonly LifecycleOp[];
}

function getLifecycleOps(history: AppLifecycleHistory): readonly LifecycleOp[] {
  const pre: LifecycleOp[] = history.preStartOps.map((op) => op);
  const startOp: LifecycleOp = { kind: "start-app" };
  return history.includeStop
    ? [...pre, startOp, ...history.runningOps, { kind: "stop-app" }, ...history.postStopOps]
    : [...pre, startOp, ...history.runningOps];
}

interface AppActionEvent {
  readonly action: string;
  readonly mode: "main" | "alt";
  readonly scope: string;
  readonly rawInput: string;
}

interface AppLifecycleSnapshot {
  readonly running: boolean;
  readonly mode: "main" | "alt";
  readonly activeOverlayKind: string | undefined;
  readonly mainScreenHasOverlay: boolean;
  readonly mainScopeFocusedEditor: boolean;
  readonly telemetryRailOpen: boolean;
  readonly role: string;
  readonly thinkingLevel: string;
  readonly abortCount: number;
  readonly disposedIds: readonly string[];
  readonly exitCount: number;
  readonly altRootKeys: readonly string[];
  readonly altRootEscapes: number;
  readonly altFocusKind: "none" | "root" | "dashboard";
  readonly altDashboardKind: "workflow" | "agents" | undefined;
  readonly statusCleared: boolean;
  readonly dashboardRole: string | undefined;
  readonly nonDashboardRole: string | undefined;
  readonly actionEvents: readonly AppActionEvent[];
  readonly errors: readonly string[];
}

interface AppLifecycleExpected {
  readonly steps: readonly AppLifecycleSnapshot[];
  readonly reachedStates: readonly string[];
}

const preStartLifecycleOpArb: fc.Arbitrary<PreStartLifecycleOp> = fc.oneof(
  fc.record({
    kind: fc.constant("open-overlay" as const),
    target: fc.constantFrom<"command-palette" | "custom-spy">("command-palette", "custom-spy"),
  }),
  fc.record({ kind: fc.constant("close-overlay" as const) }),
  fc.record({
    kind: fc.constant("enter-alt" as const),
    target: fc.constantFrom<"custom-close" | "default">("custom-close", "default"),
  }),
  fc.record({ kind: fc.constant("exit-alt" as const) }),
);

const runningLifecycleOpArb: fc.Arbitrary<LifecycleOp> = fc.oneof(
  fc.record({
    kind: fc.constant("open-overlay" as const),
    target: fc.constantFrom<"command-palette" | "model-switcher" | "custom-spy">(
      "command-palette",
      "model-switcher",
      "custom-spy",
    ),
  }),
  fc.record({ kind: fc.constant("close-overlay" as const) }),
  fc.record({ kind: fc.constant("hide-overlay-handle" as const) }),
  fc.record({ kind: fc.constant("show-raw-screen-overlay" as const) }),
  fc.record({
    kind: fc.constant("enter-alt" as const),
    target: fc.constantFrom<"custom-stay" | "custom-close" | "custom-dashboard" | "custom-readonly" | "workflow" | "default">(
      "custom-stay",
      "custom-close",
      "custom-dashboard",
      "custom-readonly",
      "workflow",
      "default",
    ),
  }),
  fc.record({ kind: fc.constant("exit-alt" as const) }),
  fc.record({ kind: fc.constant("update-status" as const) }),
  fc.record({ kind: fc.constant("seed-repl-card" as const) }),
  fc.record({ kind: fc.constant("set-working" as const), working: fc.boolean() }),
  fc.record({
    kind: fc.constant("send-input" as const),
    chunk: fc.constantFrom<Extract<LifecycleOp, { kind: "send-input" }>["chunk"]>(
      "\x1b",
      "\x1b[27u",
      "\x03",
      "\x1b[99;5u",
      "\x10",
      "\x0b",
      "\x1b[107;5u",
      "\x02",
      "\x1b[98;5u",
      "\x12",
      "\x1b[114;5u",
      "\x1b[109;5u",
      "\x17",
      "\x1b[119;5u",
      "\x01",
      "\x1b[97;5u",
      "\x1b[Z",
      "\x14",
      "\t",
      "?",
      "e",
      "d",
      "o",
      "j",
      "k",
      "s",
      "x",
      "r",
      "z",
      "\x1b[200~ok\x1b[201~",
      "\n",
    ),
  }),
  fc.record({ kind: fc.constant("flush-app" as const) }),
  fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 0, max: 250 }) }),
  fc.record({ kind: fc.constant("set-scope" as const), scope: fc.constantFrom<"editor" | "replCard">("editor", "replCard") }),
);

const postStopLifecycleOpArb: fc.Arbitrary<LifecycleOp> = fc.oneof(
  fc.record({
    kind: fc.constant("send-input" as const),
    chunk: fc.constantFrom<Extract<LifecycleOp, { kind: "send-input" }>["chunk"]>(
      "\x1b",
      "\x03",
      "\x17",
      "\x01",
      "x",
      "\x1b[200~ok\x1b[201~",
    ),
  }),
  fc.record({
    kind: fc.constant("direct-screen-input" as const),
    screen: fc.constantFrom<"main" | "alt">("main", "alt"),
    chunk: fc.constant("z"),
  }),
  fc.record({ kind: fc.constant("flush-app" as const) }),
  fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 0, max: 250 }) }),
  fc.record({ kind: fc.constant("stop-app" as const) }),
);

const appLifecycleHistoryArb: fc.Arbitrary<AppLifecycleHistory> = fc.record({
  preStartOps: fc.array(preStartLifecycleOpArb, { minLength: 0 }),
  runningOps: fc.array(runningLifecycleOpArb, { minLength: 1 }),
  includeStop: fc.boolean(),
  postStopOps: fc.array(postStopLifecycleOpArb, { minLength: 0 }),
});

function modelAppLifecycle(history: AppLifecycleHistory, focusedRoles: readonly (string | null)[] = []): AppLifecycleExpected {
  const st: {
    running: boolean;
    startedOnce: boolean;
    mode: "main" | "alt";
    mainScope: "editor" | "replCard";
    telemetryRailOpen: boolean;
    role: string;
    thinkingLevel: string;
    working: boolean;
    hasReplCards: boolean;
    hasTaskGraphNodes: boolean;
    workflowIndex: number;
    abortCount: number;
    activeOverlayKind: string | undefined;
    overlayStack: Array<{ isCustomSpy: boolean; id?: string; preFocus: "editor" | "none" | "overlay" }>;
    mainFocusedTarget: "editor" | "none" | "overlay";
    mainFocusedSpy: boolean;
    overlayIdCounter: number;
    activeOverlaySpyId: string | undefined;
    lastCustomHandleId: string | undefined;
    altIdCounter: number;
    activeAltKind:
      | "none"
      | "custom-stay"
      | "custom-close"
      | "custom-dashboard"
      | "custom-readonly"
      | "workflow"
      | "agents"
      | "default";
    activeAltStayPending: boolean;
    activeAltSpyId: string | undefined;
    altFocusKind: "none" | "root" | "dashboard";
    pendingAppEsc: boolean;
    pendingAppEscDeadline?: number;
    nowMs: number;
    editorText: string;
    autocompleteOpen: boolean;
    exitCount: number;
    statusCleared: boolean;
    altRootEscapes: number;
    dashboardRole: string | undefined;
    nonDashboardRole: string | undefined;
  } = {
    running: false,
    startedOnce: false,
    mode: "main",
    mainScope: "editor",
    telemetryRailOpen: false,
    role: "default",
    thinkingLevel: "off",
    working: false,
    hasReplCards: false,
    hasTaskGraphNodes: false,
    workflowIndex: 0,
    abortCount: 0,
    activeOverlayKind: undefined,
    overlayStack: [],
    mainFocusedTarget: "editor",
    mainFocusedSpy: false,
    overlayIdCounter: 0,
    activeOverlaySpyId: undefined,
    lastCustomHandleId: undefined,
    altIdCounter: 0,
    activeAltKind: "none",
    activeAltStayPending: false,
    activeAltSpyId: undefined,
    altFocusKind: "none",
    pendingAppEsc: false,
    nowMs: 0,
    editorText: "",
    autocompleteOpen: false,
    exitCount: 0,
    statusCleared: false,
    altRootEscapes: 0,
    dashboardRole: undefined,
    nonDashboardRole: undefined,
  };
  const disposedIds: string[] = [];
  const altRootKeys: string[] = [];
  const actionEvents: AppActionEvent[] = [];
  const reached = new Set<string>();
  const steps: AppLifecycleSnapshot[] = [];

  const ROLES = ["developer", "scout", "reviewer"];
  const REASONING_LEVELS = ["off", "low", "medium", "high", "xhigh"];

  const recordSyncComponents = (): void => {
    if (st.activeAltKind === "custom-dashboard") st.dashboardRole = st.role;
  };

  const hasMainOverlay = (): boolean => st.overlayStack.length > 0;

  const pushOverlayToStack = (isCustomSpy: boolean): void => {
    st.overlayStack.push({ isCustomSpy, id: isCustomSpy ? st.activeOverlaySpyId : undefined, preFocus: st.mainFocusedTarget });
    st.mainFocusedTarget = "overlay";
    st.mainFocusedSpy = isCustomSpy;
  };

  const closeOverlayInternal = (shouldRender: boolean): void => {
    const hadSpy = st.activeOverlaySpyId !== undefined;
    if (hadSpy) {
      disposedIds.push(st.activeOverlaySpyId!);
      st.activeOverlaySpyId = undefined;
    }
    st.activeOverlayKind = undefined;
    if (st.overlayStack.length > 0) {
      const popped = st.overlayStack.pop()!;
      if (st.mainFocusedTarget === "overlay") {
        st.mainFocusedTarget = st.overlayStack.length > 0 ? "overlay" : popped.preFocus;
        st.mainFocusedSpy =
          st.overlayStack.length > 0 && st.overlayStack[st.overlayStack.length - 1]!.isCustomSpy;
      }
    }
    if (shouldRender && st.running && st.mode === "main") {
    }
  };

  const disposeCurrentAlt = (): void => {
    if (st.activeAltSpyId !== undefined) {
      disposedIds.push(st.activeAltSpyId);
      st.activeAltSpyId = undefined;
    }
    if (st.activeAltKind === "workflow" || st.activeAltKind === "agents") {
    }
    st.activeAltKind = "none";
    st.activeAltStayPending = false;
  };

  const openAlt = (
    target: "custom-stay" | "custom-close" | "custom-dashboard" | "custom-readonly" | "workflow" | "agents" | "default",
  ): void => {
    disposeCurrentAlt();
    st.activeAltKind = target;
    if (target === "custom-stay" || target === "custom-close" || target === "custom-dashboard") {
      st.altIdCounter += 1;
      st.activeAltSpyId = `alt-${st.altIdCounter}`;
      st.activeAltStayPending = target === "custom-stay";
      st.altFocusKind = target === "custom-dashboard" ? "dashboard" : "root";
    } else if (target === "custom-readonly") {
      st.altFocusKind = "root";
    } else if (target === "workflow" || target === "agents") {
      st.altFocusKind = "dashboard";
      if (target === "workflow") {
        st.workflowIndex = 0;
        reached.add("alt-dashboard-lifecycle");
      }
    } else {
      st.altFocusKind = "none";
    }

    if (st.mode === "alt") {
      if (st.running) {
      }
      reached.add("alt-screen-transition");
      return;
    }

    if (st.running) {
    }
    st.mode = "alt";
    if (st.running) {
    }
    reached.add("alt-screen-transition");
  };

  const exitAlt = (): void => {
    if (st.mode !== "alt") return;
    disposeCurrentAlt();
    st.altFocusKind = "none";
    if (st.running) {
    }
    st.mode = "main";
    if (st.running) {
      if (
        st.activeOverlayKind === "command-palette" ||
        st.activeOverlayKind === "model-switcher" ||
        st.activeOverlayKind === "role-switcher" ||
        st.activeOverlayKind === "checkpoint-modal" ||
        st.activeOverlayKind === "help"
      ) {
      }
    }
    reached.add("alt-exit-disposed");
  };

  const openManagedOverlay = (
    kind: string,
    target: "command-palette" | "model-switcher" | "role-switcher" | "checkpoint-modal" | "help" | "custom-spy",
  ): void => {
    if (st.activeOverlayKind !== undefined || hasMainOverlay()) {
      closeOverlayInternal(false);
    }
    if (target === "custom-spy") {
      st.overlayIdCounter += 1;
      st.activeOverlaySpyId = `ov-${st.overlayIdCounter}`;
      st.lastCustomHandleId = st.activeOverlaySpyId;
      st.activeOverlayKind = "custom";
    } else {
        st.activeOverlayKind = kind;
    }
    pushOverlayToStack(target === "custom-spy");
    if (st.running && st.mode === "main") {
    }
    reached.add("overlay-lifecycle");
  };

  const resolveKeyAction = (
    data: string,
    scope: "overlay" | "replCard" | "editor" | "dashboard",
  ): string | undefined => {
    if (data === "\x10") return "palette.open";
    if (data === "\x0b" || data === "\x1b[107;5u") return "checkpoint.open";
    if (data === "\x02" || data === "\x1b[98;5u") return "toggleTelemetryRail";
    if (data === "\x1b[Z") return "cycleRole";
    if (data === "\x14") return "cycleReasoning";
    if (scope === "overlay" || scope === "dashboard") {
      if (data === "\x1b" || data === "\x1b[27u") return "overlay.dismiss";
    }
    if (scope === "replCard") {
      if (data === "e") return "repl.togglePython";
      if (data === "d") return "repl.toggleDiff";
      if (data === "o") return "repl.toggleSpillover";
    }
    if (scope === "editor") {
      if (data === "\t") return "autocomplete.accept";
    }
    if (scope === "dashboard") {
      if (data === "s") return "agent.steer";
      if (data === "x") return "agent.stop";
      if (data === "r") return "agent.retry";
    }
    return undefined;
  };

  const handleActionCallback = (
    action: string,
    mode: "main" | "alt",
    scope: string,
    rawInput: string,
  ): boolean => {
    actionEvents.push({ action, mode, scope, rawInput });
    if (mode === "alt" && action === "agent.steer") return true;
    if (mode === "main" && scope === "overlay" && action === "cycleRole") return true;
    if (mode === "main" && scope === "replCard" && action === "cycleRole") return true;
    return false;
  };

  const openRoleSwitcherOverlay = (): void => {
    openManagedOverlay("role-switcher", "role-switcher");
  };

  const openModelSwitcherOverlay = (): void => {
    openManagedOverlay("model-switcher", "model-switcher");
  };

  const handleSharedMainShortcut = (
    data: string,
    scope: "overlay" | "replCard" | "editor",
    action: string | undefined,
  ): boolean => {
    if (action === "palette.open") {
      openManagedOverlay("command-palette", "command-palette");
      return true;
    }
    if (action === "checkpoint.open") {
      openManagedOverlay("checkpoint-modal", "checkpoint-modal");
      return true;
    }
    if (scope !== "overlay" && action === "toggleTelemetryRail") {
      st.telemetryRailOpen = !st.telemetryRailOpen;
      recordSyncComponents();
      return true;
    }
    if (data === "\x1b[109;5u") {
      openModelSwitcherOverlay();
      return true;
    }
    if (data === "\x12" || data === "\x1b[114;5u") {
      openRoleSwitcherOverlay();
      return true;
    }
    if (data === "\x17" || data === "\x1b[119;5u") {
      if (scope === "overlay") {
        closeOverlayInternal(true);
      }
      openAlt("workflow");
      return true;
    }
    if (data === "\x01" || data === "\x1b[97;5u") {
      if (scope === "overlay") {
        closeOverlayInternal(true);
      }
      openAlt("agents");
      return true;
    }
    return false;
  };

  let currentOpIndex = 0;
  const handleResolvedKey = (key: string): void => {
    if (st.mode === "alt") {
      if (key === "\x03" || key === "\x1b[99;5u") {
        st.exitCount += 1;
        reached.add("ctrl-c-exit");
        return;
      }
      const action = resolveKeyAction(key, "dashboard");
      if (action === "overlay.dismiss" || key === "\x1b" || key === "\x1b[27u") {
        if (st.activeAltKind === "custom-stay" || st.activeAltKind === "custom-close" || st.activeAltKind === "custom-dashboard") {
          st.altRootEscapes += 1;
          if (st.activeAltStayPending) {
            st.activeAltStayPending = false;
            return;
          }
        }
        exitAlt();
        return;
      }
      if (key === "\x17" || key === "\x1b[119;5u") {
        openAlt("workflow");
        return;
      }
      if (key === "\x01" || key === "\x1b[97;5u") {
        openAlt("agents");
        return;
      }
      if (action && handleActionCallback(action, "alt", "dashboard", key)) {
        return;
      }
      if (st.activeAltKind === "custom-stay" || st.activeAltKind === "custom-close" || st.activeAltKind === "custom-dashboard") {
        altRootKeys.push(key);
      } else if (st.activeAltKind === "workflow") {
        if (key === "\x1b[B" && st.hasTaskGraphNodes && st.workflowIndex === 0) {
          st.workflowIndex = 1;
        } else if (key === "\x1b[A" && st.hasTaskGraphNodes && st.workflowIndex === 1) {
          st.workflowIndex = 0;
        } else if (key === "k" || key === "\r" || key === "\n") {
          if (
            st.hasTaskGraphNodes &&
            (key === "k" || st.workflowIndex === 1)
          ) {
            exitAlt();
            openManagedOverlay("checkpoint-modal", "checkpoint-modal");
          } else {
          }
        }
      } else if (st.activeAltKind === "agents") {
        if ((key === "x" || key === "r") && st.hasTaskGraphNodes) {
        }
      }
      return;
    }

    const scope: "overlay" | "replCard" | "editor" = hasMainOverlay() ? "overlay" : st.mainScope;
    if (key === "\x03" || key === "\x1b[99;5u") {
      st.exitCount += 1;
      reached.add("ctrl-c-exit");
      return;
    }
    const action = resolveKeyAction(key, scope);

    if (scope === "overlay") {
      if (action === "overlay.dismiss" || key === "\x1b" || key === "\x1b[27u") {
        if (st.activeOverlayKind === "help") {
          closeOverlayInternal(true);
          return;
        }
        closeOverlayInternal(true);
        return;
      }
      if (st.activeOverlayKind === "role-switcher" && (key === "\r" || key === "\n")) {
        const selected = focusedRoles[currentOpIndex];
        if (selected != null) {
          st.role = selected;
          recordSyncComponents();
        }
        closeOverlayInternal(true);
        return;
      }
      if (action && handleActionCallback(action, "main", scope, key)) {
        return;
      }
      if (handleSharedMainShortcut(key, scope, action)) {
        return;
      }
      if (
        st.activeOverlayKind === "help" ||
        ((st.activeOverlayKind === "command-palette" ||
          st.activeOverlayKind === "model-switcher" ||
          st.activeOverlayKind === "role-switcher") &&
          key.length === 1 &&
          key >= " " &&
          key !== "\x7f")
      ) {
      }
      return;
    }

    if (scope === "editor" && key === "?" && st.editorText === "" && !st.autocompleteOpen) {
      openManagedOverlay("help", "help");
      return;
    }

    if (!st.autocompleteOpen && action === "cycleRole") {
      st.role = ROLES[(ROLES.indexOf(st.role) + 1) % ROLES.length]!;
      recordSyncComponents();
      return;
    }
    if (!st.autocompleteOpen && action === "cycleReasoning") {
      st.thinkingLevel = REASONING_LEVELS[(REASONING_LEVELS.indexOf(st.thinkingLevel) + 1) % REASONING_LEVELS.length]!;
      recordSyncComponents();
      return;
    }

    if (scope === "replCard") {
      if (action && handleActionCallback(action, "main", scope, key)) {
        return;
      }
      if (key === "\x1b" || key === "\x1b[27u") {
        st.mainScope = "editor";
        st.mainFocusedTarget = "editor";
        st.mainFocusedSpy = false;
        return;
      }
      if (action === "repl.togglePython" || key === "\r" || key === "\n" || action === "repl.toggleDiff" || action === "repl.toggleSpillover") {
        if (st.hasReplCards) {
        }
        return;
      }
      if (key === "\x1b[A" || key === "k" || key === "\x1b[B" || key === "j") {
        return;
      }
      if (handleSharedMainShortcut(key, scope, action)) {
        return;
      }
      return;
    }

    if ((key === "\x1b" || key === "\x1b[27u") && !st.autocompleteOpen && st.working) {
      st.abortCount += 1;
      return;
    }

    if (action && handleActionCallback(action, "main", scope, key)) {
      return;
    }

    if (handleSharedMainShortcut(key, scope, action)) {
      return;
    }

    if (st.mainScope === "editor") {
      if (key === "\x1b" || key === "\x1b[27u") {
        if (st.autocompleteOpen) {
          st.autocompleteOpen = false;
        }
      } else if (key === "\t") {
        // Empty/plain text Tab does not open autocomplete when queryInput returns null.
      } else if (key === "/") {
        st.editorText += "/";
        st.autocompleteOpen = true;
      } else if (key.length === 1 && key >= " " && key !== "\x7f") {
        st.editorText += key;
        st.autocompleteOpen = false;
      }
    }
  };

  for (const [opIndex, op] of getLifecycleOps(history).entries()) {
    currentOpIndex = opIndex;

    if (op.kind === "start-app") {
      if (st.mode === "alt") {
        exitAlt();
      }
      st.running = true;
      st.startedOnce = true;
      st.role = "coder";
      st.hasTaskGraphNodes = true;
      recordSyncComponents();
      st.mode = "main";
      // Settled refreshAutocompleteIndex() renderNow() after app.start().
    } else if (!st.running && st.startedOnce) {
    } else if (op.kind === "open-overlay") {
      if (op.target === "model-switcher") {
        openModelSwitcherOverlay();
      } else {
        openManagedOverlay(op.target, op.target);
      }
    } else if (op.kind === "close-overlay") {
      closeOverlayInternal(true);
    } else if (op.kind === "hide-overlay-handle") {
      if (st.lastCustomHandleId !== undefined) {
            const idx = st.overlayStack.findIndex((entry) => entry.id === st.lastCustomHandleId);
        if (idx >= 0) {
          const [removed] = st.overlayStack.splice(idx, 1);
          // A hidden ancestor cannot remain the destination of a later focus restore.
          const next = st.overlayStack[idx];
          if (next?.preFocus === "overlay" && removed) next.preFocus = removed.preFocus;
          if (st.mainFocusedSpy && removed) {
            st.mainFocusedTarget =
              st.overlayStack.length > 0 ? "overlay" : removed.preFocus;
            st.mainFocusedSpy =
              st.overlayStack.length > 0 && st.overlayStack[st.overlayStack.length - 1]!.isCustomSpy;
          }
        }
      }
    } else if (op.kind === "show-raw-screen-overlay") {
      pushOverlayToStack(false);
    } else if (op.kind === "enter-alt") {
      if (op.target === "workflow") {
        st.hasTaskGraphNodes = true;
        recordSyncComponents();
      }
      openAlt(op.target);
    } else if (op.kind === "exit-alt") {
      exitAlt();
    } else if (op.kind === "update-status") {
      recordSyncComponents();
    } else if (op.kind === "seed-repl-card") {
      st.hasReplCards = true;
      recordSyncComponents();
    } else if (op.kind === "set-working") {
      st.working = op.working;
      recordSyncComponents();
    } else if (op.kind === "set-scope") {
      st.mainScope = op.scope;
      st.mainFocusedTarget = op.scope === "editor" ? "editor" : "none";
      st.mainFocusedSpy = false;
      reached.add("scope-switched");
    } else if (op.kind === "flush-app") {
      if (st.pendingAppEsc) {
        st.pendingAppEsc = false;
        handleResolvedKey("\x1b");
      }
    } else if (op.kind === "advance") {
      st.nowMs += op.ms;
      if (st.pendingAppEsc && st.nowMs >= st.pendingAppEscDeadline!) {
        st.pendingAppEsc = false;
        handleResolvedKey("\x1b");
      }
    } else if (op.kind === "send-input") {
      if (st.pendingAppEsc && !op.chunk.startsWith("\x1b")) {
        st.pendingAppEsc = false;
        handleResolvedKey(`\x1b${op.chunk}`);
      } else {
        if (st.pendingAppEsc) {
          st.pendingAppEsc = false;
          handleResolvedKey("\x1b");
        }
        if (op.chunk === "\x1b") {
          st.pendingAppEsc = true;
          st.pendingAppEscDeadline = st.nowMs + 100;
        } else if (op.chunk === "\x1b[200~ok\x1b[201~") {
          if (st.mode === "alt") {
          } else if (hasMainOverlay()) {
            if (
              st.activeOverlayKind === "help" ||
              st.activeOverlayKind === "command-palette" ||
              st.activeOverlayKind === "model-switcher" ||
              st.activeOverlayKind === "role-switcher"
            ) {
            }
          } else if (st.mainScope === "editor") {
            st.editorText += "ok";
            st.autocompleteOpen = false;
          }
        } else {
          handleResolvedKey(op.chunk);
        }
      }
    } else if (op.kind === "stop-app") {
      st.running = false;
      if (st.activeOverlayKind !== undefined || hasMainOverlay()) {
        closeOverlayInternal(false);
      }
      if (st.mode === "alt") {
        disposeCurrentAlt();
        st.altFocusKind = "none";
        st.mode = "main";
      } else {
      }
      st.pendingAppEsc = false;
      st.statusCleared = true;
      reached.add("app-stopped-cleanly");
    }

    steps.push({
      running: st.running,
      mode: st.mode,
      activeOverlayKind: st.activeOverlayKind,
      mainScreenHasOverlay: hasMainOverlay(),
      mainScopeFocusedEditor: st.mainFocusedTarget === "editor",
      telemetryRailOpen: st.telemetryRailOpen,
      role: st.role,
      thinkingLevel: st.thinkingLevel,
      abortCount: st.abortCount,
      disposedIds: [...new Set(disposedIds)].sort(),
      exitCount: st.exitCount,
      altRootKeys: [...altRootKeys],
      altRootEscapes: st.altRootEscapes,
      altFocusKind: st.altFocusKind,
      altDashboardKind: st.mode === "alt" && (st.activeAltKind === "workflow" || st.activeAltKind === "agents") ? st.activeAltKind : undefined,
      statusCleared: st.statusCleared,
      dashboardRole: st.activeAltKind === "custom-dashboard" ? st.dashboardRole : undefined,
      nonDashboardRole: st.nonDashboardRole,
      actionEvents: actionEvents.map((e) => ({ ...e })),
      errors: [],
    });
  }

  return {
    steps,
    reachedStates: [...reached],
  };
}

export const appLifecycleRoutingProperty = oracleProperty({
  id: "menu-input-paste:app-lifecycle-and-screen-transitions",
  law: {
    statement:
      "For every sequence of HarsiTuiApp pre-start, overlay, alt-screen, input, escape, shortcut, scope, and stop operations, released targets, focus, visible status, keyboard actions, cleared terminal status and post-stop input inertness match the logical lifecycle.",
    authority: "Canonical C1, C2, C3, C4, C5 user requirements.",
    limits:
      "Uses VirtualTerminal and spy hostClient with useOracleClock() (maintainer-approved100ms initial-marker window).",
  },
  owns: [
    "src/app-input-lifecycle.ts",
    "src/app.ts#HarsiTuiApp.start",
    "src/app.ts#HarsiTuiApp.flushPendingInput",
    "src/app.ts#HarsiTuiApp.openManagedOverlay",
    "src/app.ts#HarsiTuiApp.showOverlay",
    "src/app.ts#HarsiTuiApp.hideOverlay",
    "src/app.ts#HarsiTuiApp.enterAltScreen",
    "src/app.ts#HarsiTuiApp.exitAltScreen",
    "src/app.ts#HarsiTuiApp.stop",
    "src/overlays/menu-input-adapter.ts",
    "src/overlays/bracketed-paste.ts",
  ],
  histories: {
    arbitrary: appLifecycleHistoryArb,
    runs: 40,
    fixedSeeds: [20261209, 20261210],
    bases: 1,
    states: [
      "overlay-lifecycle",
      "alt-screen-transition",
      "alt-dashboard-lifecycle",
      "alt-exit-disposed",
      "ctrl-c-exit",
      "scope-switched",
      "app-stopped-cleanly",
      "encoded-shortcut-from-main",
      "encoded-dashboard-switch",
    ],
    fixed: [{
      name: "archived-encoded-role-enter-escape",
      history: { preStartOps: [], runningOps: [
        { kind: "send-input", chunk: "\x1b[114;5u" }, { kind: "send-input", chunk: "\n" },
        { kind: "send-input", chunk: "\x1b" }, { kind: "exit-alt" }, { kind: "close-overlay" },
        { kind: "set-scope", scope: "editor" }, { kind: "set-working", working: true },
        { kind: "send-input", chunk: "\x1b" },
      ], includeStop: true, postStopOps: [{ kind: "advance", ms: 150 }] },
    }],
    constructed: [
      {
        name: "stop-with-pending-escape-and-active-base",
        enters: ["app-stopped-cleanly"],
        build: generated => ({ ...generated, runningOps: [
          ...generated.runningOps,
          { kind: "exit-alt" }, { kind: "close-overlay" },
          { kind: "set-scope", scope: "editor" }, { kind: "set-working", working: true },
          { kind: "send-input", chunk: "\x1b" },
        ], includeStop: true, postStopOps: [{ kind: "advance", ms: 150 }, ...generated.postStopOps] }),
      },
      {
        name: "replace-custom-dashboard-with-workflow-and-active-base",
        enters: ["alt-screen-transition", "alt-dashboard-lifecycle", "scope-switched"],
        build: generated => ({ ...generated, runningOps: [
          { kind: "enter-alt", target: "custom-dashboard" },
          { kind: "enter-alt", target: "workflow" },
          { kind: "set-scope", scope: "editor" },
          ...generated.runningOps,
        ] }),
      },
      {
        name: "encoded-shortcuts-and-active-base",
        enters: ["encoded-shortcut-from-main", "encoded-dashboard-switch"],
        build: generated => ({
          ...generated,
          runningOps: [
            { kind: "advance", ms: 20 },
            { kind: "exit-alt" },
            { kind: "close-overlay" },
            { kind: "set-scope", scope: "editor" },
            ...encodedShortcutKeys.flatMap<LifecycleOp>(chunk => [
              { kind: "exit-alt" }, { kind: "close-overlay" }, { kind: "send-input", chunk },
            ]),
            ...encodedShortcutKeys.flatMap<LifecycleOp>(chunk => [
              { kind: "exit-alt" }, { kind: "close-overlay" },
              { kind: "open-overlay", target: "custom-spy" }, { kind: "send-input", chunk },
            ]),
            { kind: "exit-alt" },
            { kind: "close-overlay" },
            { kind: "send-input", chunk: "\x1b[97;5u" },
            { kind: "send-input", chunk: "\x1b[119;5u" },
            { kind: "send-input", chunk: "\x1b[97;5u" },
            ...generated.runningOps,
          ],
        }),
      },
      {
        name: "alt-root-replace-escape-and-stop",
        enters: ["alt-screen-transition", "alt-exit-disposed", "ctrl-c-exit", "app-stopped-cleanly"],
        build: (generated) => ({
          preStartOps: [...generated.preStartOps],
          runningOps: [
            { kind: "exit-alt" },
            { kind: "close-overlay" },
            { kind: "enter-alt", target: "custom-stay" },
            { kind: "send-input", chunk: "\x1b" },
            { kind: "advance", ms: 150 },
            { kind: "send-input", chunk: "x" },
            { kind: "enter-alt", target: "custom-close" },
            { kind: "update-status" },
            { kind: "send-input", chunk: "\x03" },
            { kind: "send-input", chunk: "\x1b" },
            { kind: "advance", ms: 150 },
            { kind: "enter-alt", target: "default" },
            { kind: "send-input", chunk: "x" },
            { kind: "send-input", chunk: "\x1b[200~ok\x1b[201~" },
            { kind: "send-input", chunk: "\x1b" },
            { kind: "advance", ms: 150 },
            { kind: "enter-alt", target: "custom-readonly" },
            { kind: "send-input", chunk: "x" },
            { kind: "send-input", chunk: "\x1b[200~ok\x1b[201~" },
            ...generated.runningOps,
          ],
          includeStop: true,
          postStopOps: [
            ...generated.postStopOps,
            { kind: "send-input", chunk: "x" },
            { kind: "direct-screen-input", screen: "main", chunk: "z" },
            { kind: "direct-screen-input", screen: "alt", chunk: "z" },
          ],
        }),
      },
      {
        name: "overlay-replace-flush-and-stop-in-alt",
        enters: ["overlay-lifecycle", "alt-screen-transition", "alt-dashboard-lifecycle", "scope-switched", "app-stopped-cleanly"],
        build: (generated) => ({
          preStartOps: [...generated.preStartOps],
          runningOps: [
            { kind: "advance", ms: 20 },
            { kind: "exit-alt" },
            { kind: "open-overlay", target: "custom-spy" },
            { kind: "open-overlay", target: "command-palette" },
            { kind: "send-input", chunk: "\x1b" },
            { kind: "flush-app" },
            { kind: "set-scope", scope: "editor" },
            { kind: "send-input", chunk: "\x1b" },
            { kind: "set-scope", scope: "replCard" },
            { kind: "send-input", chunk: "\x1b" },
            { kind: "advance", ms: 20 },
            { kind: "enter-alt", target: "workflow" },
            { kind: "send-input", chunk: "\x1b" },
            ...generated.runningOps,
          ],
          includeStop: true,
          postStopOps: [...generated.postStopOps],
        }),
      },
      {
        name: "prestart-and-replcard-lifecycle",
        enters: ["overlay-lifecycle", "alt-screen-transition", "alt-exit-disposed", "scope-switched", "app-stopped-cleanly"],
        build: (generated) => ({
          preStartOps: [
            ...generated.preStartOps,
            { kind: "enter-alt", target: "default" },
            { kind: "enter-alt", target: "custom-close" },
            { kind: "exit-alt" },
            { kind: "open-overlay", target: "custom-spy" },
            { kind: "open-overlay", target: "command-palette" },
            { kind: "close-overlay" },
          ],
          runningOps: [
            { kind: "advance", ms: 20 },
            { kind: "exit-alt" },
            { kind: "close-overlay" },
            { kind: "set-scope", scope: "editor" },
            { kind: "seed-repl-card" },
            { kind: "set-working", working: true },
            { kind: "send-input", chunk: "\t" },
            { kind: "send-input", chunk: "?" },
            { kind: "close-overlay" },
            { kind: "send-input", chunk: "\x1b[Z" },
            { kind: "set-scope", scope: "replCard" },
            { kind: "send-input", chunk: "\x1b[Z" },
            { kind: "send-input", chunk: "\x14" },
            { kind: "send-input", chunk: "e" },
            { kind: "send-input", chunk: "d" },
            { kind: "send-input", chunk: "o" },
            { kind: "send-input", chunk: "k" },
            { kind: "send-input", chunk: "j" },
            { kind: "send-input", chunk: "\n" },
            { kind: "send-input", chunk: "z" },
            { kind: "send-input", chunk: "\x1b" },
            { kind: "advance", ms: 20 },
            { kind: "send-input", chunk: "\x1b" },
            { kind: "advance", ms: 20 },
            ...generated.runningOps,
          ],
          includeStop: true,
          postStopOps: [...generated.postStopOps],
        }),
      },
      {
        name: "shortcuts-dashboards-handles-lifecycle",
        enters: ["overlay-lifecycle", "alt-screen-transition", "alt-dashboard-lifecycle", "alt-exit-disposed", "ctrl-c-exit", "app-stopped-cleanly"],
        build: (generated) => ({
          preStartOps: [...generated.preStartOps],
          runningOps: [
            { kind: "advance", ms: 20 },
            { kind: "exit-alt" },
            { kind: "close-overlay" },
            { kind: "set-scope", scope: "editor" },
            { kind: "send-input", chunk: "\n" },
            { kind: "send-input", chunk: "\x1b[Z" },
            { kind: "send-input", chunk: "\x14" },
            { kind: "send-input", chunk: "\x02" },
            { kind: "send-input", chunk: "\x0b" },
            { kind: "send-input", chunk: "\x02" },
            { kind: "send-input", chunk: "\x1b[Z" },
            { kind: "send-input", chunk: "\x1b[27u" },
            { kind: "open-overlay", target: "custom-spy" },
            { kind: "hide-overlay-handle" },
            { kind: "open-overlay", target: "custom-spy" },
            { kind: "send-input", chunk: "\x17" },
            { kind: "exit-alt" },
            { kind: "open-overlay", target: "custom-spy" },
            { kind: "send-input", chunk: "\x01" },
            { kind: "send-input", chunk: "s" },
            { kind: "send-input", chunk: "x" },
            { kind: "send-input", chunk: "r" },
            { kind: "send-input", chunk: "\x1b[119;5u" },
            { kind: "send-input", chunk: "\x1b[97;5u" },
            { kind: "send-input", chunk: "\x1b[99;5u" },
            { kind: "enter-alt", target: "custom-dashboard" },
            { kind: "update-status" },
            { kind: "send-input", chunk: "z" },
            { kind: "exit-alt" },
            { kind: "show-raw-screen-overlay" },
            { kind: "close-overlay" },
            { kind: "show-raw-screen-overlay" },
            { kind: "open-overlay", target: "custom-spy" },
            { kind: "hide-overlay-handle" },
            ...generated.runningOps,
          ],
          includeStop: true,
          postStopOps: [...generated.postStopOps, { kind: "direct-screen-input", screen: "main", chunk: "z" }],
        }),
      },
      {
        name: "encoded-role-picker-enter",
        enters: [],
        build: generated => ({ ...generated, runningOps: [
          { kind: "exit-alt" }, { kind: "close-overlay" }, { kind: "set-scope", scope: "editor" },
          { kind: "send-input", chunk: "\x1b[114;5u" }, { kind: "send-input", chunk: "\n" },
          ...generated.runningOps,
        ] }),
      },
    ],
  },
  model: history => modelAppLifecycle(history),
  reached: (history, trace) => {
    const states = new Set<string>();
    const ops = getLifecycleOps(history);
    let previous: AppLifecycleSnapshot | undefined;
    for (const [i, op] of ops.entries()) {
      const raw = trace.find(o => o.checkpoint === `op-${i}`)?.value as AppLifecycleSnapshot | undefined;
      if (!raw || raw.errors.length) continue;
      if (raw.activeOverlayKind !== undefined && raw.mainScreenHasOverlay) states.add("overlay-lifecycle");
      if (raw.mode === "alt") states.add("alt-screen-transition");
      if (op.kind === "send-input" && op.chunk === "\x1b[119;5u" && raw.mode === "alt" && raw.altDashboardKind === "workflow") {
        if (previous?.mode === "main") states.add("encoded-shortcut-from-main");
        if (previous?.altDashboardKind === "agents") states.add("encoded-dashboard-switch");
      }
      if (raw.mode === "alt" && raw.altFocusKind === "dashboard") states.add("alt-dashboard-lifecycle");
      if (previous?.mode === "alt" && raw.mode === "main" && raw.disposedIds.length > previous.disposedIds.length) states.add("alt-exit-disposed");
      if (raw.exitCount > (previous?.exitCount ?? 0)) states.add("ctrl-c-exit");
      if (op.kind === "set-scope" && raw.mainScopeFocusedEditor === (op.scope === "editor")) states.add("scope-switched");
      if (!raw.running && raw.statusCleared) states.add("app-stopped-cleanly");
      previous = raw;
    }
    return [...states];
  },
  driver: async (history, observe) => {
    const clock = useOracleClock({ maxTimers: 1000 });
    vi.setSystemTime(1_765_000_000_000);
    const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const piHome = mkdtempSync(path.join(os.tmpdir(), "harsi-app-lifecycle-oracle-"));
    const terminal = new VirtualTerminal({ columns: 120, rows: 36 });
    const spy = createSpyHostClient();
    const convId = 1 as ConversationId;
    let fixtureConversation = spy.baseConversation;
    let exitCount = 0;
    let overlayIdCounter = 0;
    let altIdCounter = 0;
    let altRootEscapes = 0;
    let dashboardRole: string | undefined;
    let nonDashboardRole: string | undefined;
    let lastOverlayHandle: OverlayHandle | undefined;
    let lastAltRoot: Component | undefined;
    let lastAltDashboard: DashboardComponent | undefined;
    let customDashboard: DashboardComponent | undefined;
    const disposedIds: string[] = [];
    const altRootKeys: string[] = [];
    const actionEvents: AppActionEvent[] = [];
    const errors: string[] = [];
    let editorLaunchIndex = 0;
    let stopOutputDelta = "";

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient: spy.client,
      conversationId: convId,
      watchConfig: false,
      launchExternalEditor: async draft => { observe(`external-editor-${editorLaunchIndex++}`, { draft }); return null; },
      onExit: () => {
        exitCount += 1;
      },
      onAction: (ctx) => {
        actionEvents.push({
          action: ctx.action,
          mode: ctx.mode,
          scope: ctx.scope,
          rawInput: ctx.rawInput,
        });
        if (ctx.mode === "alt" && ctx.action === "agent.steer") {
          return true;
        }
        if (ctx.mode === "main" && ctx.scope === "overlay" && ctx.action === "cycleRole") {
          return true;
        }
        if (ctx.mode === "main" && ctx.scope === "replCard" && ctx.action === "cycleRole") {
          return true;
        }
        return false;
      },
    });

    const editorBar = app.getEditorBar();
    const roleLoads: Promise<void>[] = [];
    const refreshRoles = RoleSwitcherOverlay.prototype.refreshFromDisk;
    const roleLoadSpy = vi.spyOn(RoleSwitcherOverlay.prototype, "refreshFromDisk").mockImplementation(function (this: RoleSwitcherOverlay, options) {
      const loading = refreshRoles.call(this, options);
      roleLoads.push(loading);
      return loading;
    });

    try {
      const ops = getLifecycleOps(history);
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        const active = app.getActiveOverlayComponent();
        observe(`focused-role-${i}`, active instanceof RoleSwitcherOverlay ? active.getSelectedRole()?.name ?? null : null);
        try {
          if (op.kind === "start-app") {
            app.start();
            for (let m = 0; m < 10; m += 1) {
              await Promise.resolve();
            }
          } else if (op.kind === "open-overlay") {
            if (op.target === "command-palette") {
              app.openCommandPalette();
              for (let m = 0; m < 10; m += 1) {
                await Promise.resolve();
              }
            } else if (op.target === "model-switcher") {
              app.openModelSwitcher();
              for (let m = 0; m < 10; m += 1) {
                await Promise.resolve();
              }
            } else {
              overlayIdCounter += 1;
              const id = `ov-${overlayIdCounter}`;
              const comp: OverlayLifecycleComponent = {
                handleInput: () => {},
                dispose: () => {
                  disposedIds.push(id);
                },
                invalidate: () => {},
                render: () => [`${id}`],
              };
              lastOverlayHandle = app.showOverlay(comp, { width: "40%" });
            }
          } else if (op.kind === "close-overlay") {
            app.hideOverlay();
          } else if (op.kind === "hide-overlay-handle") {
            lastOverlayHandle?.hide();
          } else if (op.kind === "show-raw-screen-overlay") {
            app.mainScreen.showOverlay(
              { invalidate: () => {}, render: () => ["raw-overlay"] },
              { width: "30%" },
            );
          } else if (op.kind === "enter-alt") {
            if (op.target === "workflow") {
              app.updateTaskGraph(spy.runningGraph);
              lastAltDashboard = app.openWorkflowDashboard();
              lastAltRoot = undefined;
            } else if (op.target === "default") {
              lastAltDashboard = undefined;
              lastAltRoot = undefined;
              app.enterAltScreen({ title: "DefaultAlt", lines: ["Default line"] });
            } else if (op.target === "custom-readonly") {
              const ro: Component = { invalidate: () => {}, render: () => ["RO"] };
              lastAltRoot = ro;
              lastAltDashboard = undefined;
              app.enterAltScreen({ title: "RO", root: ro });
            } else if (op.target === "custom-dashboard") {
              altIdCounter += 1;
              const id = `alt-${altIdCounter}`;
              const dash: DashboardComponent = {
                capturesViewportInput: true,
                handleInput: (d: string) => {
                  if (!(d.startsWith(PASTE_START) && d.endsWith(PASTE_END))) {
                    altRootKeys.push(d);
                  }
                },
                handleEscape: () => {
                  altRootEscapes += 1;
                  return false;
                },
                dispose: () => {
                  disposedIds.push(id);
                },
                updateStatus: status => { dashboardRole = status.role; },
                invalidate: () => {},
                render: () => [`${id}`],
              };
              dashboardRole = undefined;
              lastAltDashboard = dash;
              customDashboard = dash;
              lastAltRoot = undefined;
              app.enterAltScreen({ title: id, root: dash });
            } else {
              altIdCounter += 1;
              const id = `alt-${altIdCounter}`;
              let stayPending = op.target === "custom-stay";
              const root: Component & {
                handleEscape?: () => boolean;
                dispose?: () => void;
                updateStatus?: () => void;
              } = {
                handleInput: (d: string) => {
                  if (!(d.startsWith(PASTE_START) && d.endsWith(PASTE_END))) {
                    altRootKeys.push(d);
                  }
                },
                handleEscape: () => {
                  altRootEscapes += 1;
                  if (stayPending) {
                    stayPending = false;
                    return true;
                  }
                  return false;
                },
                dispose: () => {
                  disposedIds.push(id);
                },
                updateStatus: () => { nonDashboardRole = app.getStatus().role; },
                invalidate: () => {},
                render: () => [`${id}`],
              };
              lastAltRoot = root;
              lastAltDashboard = undefined;
              app.enterAltScreen({ title: id, root });
            }
          } else if (op.kind === "exit-alt") {
            app.exitAltScreen();
          } else if (op.kind === "update-status") {
            app.updateStatus(app.getStatus());
          } else if (op.kind === "seed-repl-card") {
            app.updateConversation(fixtureConversation = {
              ...fixtureConversation,
              entries: [
                ...spy.baseConversation.entries,
                {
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
                },
              ],
            });
          } else if (op.kind === "set-working") {
            app.updateConversation(fixtureConversation = {
              ...fixtureConversation,
              isWorking: op.working,
            });
          } else if (op.kind === "send-input") {
            terminal.sendInput(op.chunk);
          } else if (op.kind === "flush-app") {
            app.flushPendingInput();
          } else if (op.kind === "advance") {
            await advanceControlledClock(op.ms);
          } else if (op.kind === "set-scope") {
            app.setMainScope(op.scope);
          } else if (op.kind === "stop-app") {
            const outBefore = terminal.getOutput().length;
            app.stop();
            stopOutputDelta += terminal.getOutput().slice(outBefore);
          } else if (op.kind === "direct-screen-input") {
            const targetScreen = op.screen === "main" ? app.mainScreen : app.altScreen;
            (targetScreen as unknown as { handleTerminalInput(data: string): void }).handleTerminalInput(
              op.chunk,
            );
          }
          await Promise.all(roleLoads.splice(0));
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }


        const altFocus = app.altScreen.getFocusedComponent();
        const altFocusKind: "none" | "root" | "dashboard" =
          altFocus === null
            ? "none"
            : altFocus === lastAltRoot
              ? "root"
              : altFocus === lastAltDashboard || "capturesViewportInput" in altFocus
                ? "dashboard"
                : "root";

        observe(`op-${i}`, {
          running: app.isRunning,
          mode: app.getMode(),
          activeOverlayKind: app.getActiveOverlayKind(),
          mainScreenHasOverlay: app.mainScreen.hasOverlay(),
          mainScopeFocusedEditor: app.mainScreen.getFocusedComponent() === editorBar,
          telemetryRailOpen: app.isTelemetryRailOpen(),
          role: app.getStatus().role,
          thinkingLevel: app.getStatus().thinkingLevel ?? "off",
          abortCount: spy.getAbortCount(),
          disposedIds: [...new Set(disposedIds)].sort(),
          exitCount,
          altRootKeys: [...altRootKeys],
          altRootEscapes,
          altFocusKind,
          altDashboardKind: altFocus instanceof WorkflowDashboard ? "workflow" : altFocus instanceof AgentsDashboard ? "agents" : undefined,
          statusCleared: terminal.programStatus?.state === "clear",
          dashboardRole: customDashboard && altFocus === customDashboard && app.getMode() === "alt" ? dashboardRole : undefined,
          nonDashboardRole,
          actionEvents: actionEvents.map((e) => ({ ...e })),
          errors: [...errors],
        } satisfies AppLifecycleSnapshot);
      }

      const editorTextBeforePostStopInputs = app.getEditorBar().getText();
      if (!app.isRunning) {
        await advanceControlledClock(STALE_PREFIX_SETTLE_MS);
        terminal.sendInput("afterstop");
      }
      observe("final", {
        postStopExitCount: exitCount,
        postStopDisposedCount: new Set(disposedIds).size,
        editorTextBeforePostStopInputs,
        postStopEditorText: app.getEditorBar().getText(),
        stopOutputDelta,
        pendingTimersAfterStop: app.isRunning ? undefined : vi.getTimerCount(),
        liveWatchesAfterStop: app.isRunning ? undefined : spy.getLiveWatchCount(),
      });
    } finally {
      app.stop();
      roleLoadSpy.mockRestore();
      perfNowSpy.mockRestore();
      clock.release();
      rmSync(piHome, { recursive: true, force: true });
    }
  },
  check: (history, observations) => {
    // Selection is the picker’s public focused role before input, independent of the cycle-role fixture.
    const focusedRoles: (string | null)[] = [];
    for (const [i] of getLifecycleOps(history).entries()) {
      const focus = observations.find(o => o.checkpoint === `focused-role-${i}`);
      if (!focus || (focus.value !== null && typeof focus.value !== "string")) {
        return { kind: "violation", checkpoint: `focused-role-${i}`,
          law: "menu-input-paste:app-lifecycle-and-screen-transitions", difference: "missing focused role observation" };
      }
      focusedRoles.push(focus.value);
    }
    const expected = modelAppLifecycle(history, focusedRoles);
    for (let i = 0; i < expected.steps.length; i++) {
      const exp = expected.steps[i]!;
      const obs = observations.find((o) => o.checkpoint === `op-${i}`)?.value as
        | AppLifecycleSnapshot
        | undefined;
      if (!obs) {
        return {
          kind: "violation",
          checkpoint: `op-${i}`,
          law: "menu-input-paste:app-lifecycle-and-screen-transitions",
          difference: `missing observation op-${i}`,
        };
      }
      if (obs.errors.length > 0) {
        return {
          kind: "violation",
          checkpoint: `op-${i}`,
          law: "menu-input-paste:app-lifecycle-and-screen-transitions",
          difference: `unexpected errors=${JSON.stringify(obs.errors)}`,
        };
      }
      const mismatches: string[] = [];
      for (const key of Object.keys(exp) as Array<keyof AppLifecycleSnapshot>) {
        if (JSON.stringify(obs[key]) !== JSON.stringify(exp[key])) {
          mismatches.push(
            `${key}: obs=${JSON.stringify(obs[key])} exp=${JSON.stringify(exp[key])}`,
          );
        }
      }
      if (mismatches.length > 0) {
        return {
          kind: "violation",
          checkpoint: `op-${i}`,
          law: "menu-input-paste:app-lifecycle-and-screen-transitions",
          difference: mismatches.join("; "),
        };
      }
    }
    const finalObs = observations.find((o) => o.checkpoint === "final")?.value as
      | {
          postStopExitCount: number;
          postStopDisposedCount: number;
          editorTextBeforePostStopInputs: string;
          postStopEditorText: string;
          stopOutputDelta: string;
          pendingTimersAfterStop?: number;
          liveWatchesAfterStop?: number;
        }
      | undefined;
    const lastExpected = expected.steps[expected.steps.length - 1];
    if (!finalObs || !lastExpected) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:app-lifecycle-and-screen-transitions",
        difference: "missing final observation",
      };
    }
    if (finalObs.postStopExitCount !== lastExpected.exitCount) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:app-lifecycle-and-screen-transitions",
        difference: `postStopExitCount=${finalObs.postStopExitCount} expected=${lastExpected.exitCount}`,
      };
    }
    if (finalObs.postStopDisposedCount !== lastExpected.disposedIds.length) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:app-lifecycle-and-screen-transitions",
        difference: `postStopDisposedCount=${finalObs.postStopDisposedCount} expected=${lastExpected.disposedIds.length}`,
      };
    }
    if (finalObs.postStopEditorText !== finalObs.editorTextBeforePostStopInputs) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:app-lifecycle-and-screen-transitions",
        difference: `postStopEditorText=${JSON.stringify(finalObs.postStopEditorText)} expected=${JSON.stringify(finalObs.editorTextBeforePostStopInputs)}`,
      };
    }
    if (!lastExpected.running && (finalObs.pendingTimersAfterStop !== 0 || finalObs.liveWatchesAfterStop !== 0)) {
      return { kind: "violation", checkpoint: "final", law: "menu-input-paste:app-lifecycle-and-screen-transitions",
        difference: `resources still live after stop: timers=${finalObs.pendingTimersAfterStop} watches=${finalObs.liveWatchesAfterStop}` };
    }
    if (finalObs.stopOutputDelta.includes("\x1b[?7l") || finalObs.stopOutputDelta.includes(" \r\n")) {
      return {
        kind: "violation",
        checkpoint: "final",
        law: "menu-input-paste:app-lifecycle-and-screen-transitions",
        difference: `unexpected stop output=${JSON.stringify(finalObs.stopOutputDelta)}`,
      };
    }
    return { kind: "pass" };
  },
  calibrations: [
    {
      name: "role-picker-enter-lost-selection",
      law: "menu-input-paste:app-lifecycle-and-screen-transitions",
      difference: "role",
      history: { constructed: "encoded-role-picker-enter" },
      corrupt: (trace, history) => {
        const index = getLifecycleOps(history).findIndex(op => op.kind === "send-input" && op.chunk === "\n");
        return trace.map(obs => obs.checkpoint === `op-${index}` ? { ...obs, value: { ...(obs.value as AppLifecycleSnapshot), role: "wrong-role" } } : obs);
      },
    },
    {
      name: "role-picker-enter-stays-open",
      law: "menu-input-paste:app-lifecycle-and-screen-transitions",
      difference: "activeOverlayKind",
      history: { constructed: "encoded-role-picker-enter" },
      corrupt: (trace, history) => {
        const index = getLifecycleOps(history).findIndex(op => op.kind === "send-input" && op.chunk === "\n");
        return trace.map(obs => obs.checkpoint === `op-${index}` ? { ...obs, value: { ...(obs.value as AppLifecycleSnapshot), activeOverlayKind: "role-switcher" } } : obs);
      },
    },
    {
      name: "encoded-shortcut-lost-main-transition",
      law: "menu-input-paste:app-lifecycle-and-screen-transitions",
      difference: "mode",
      history: { constructed: "encoded-shortcuts-and-active-base" },
      corrupt: (trace, history) => {
        const index = getLifecycleOps(history).findIndex(op => op.kind === "send-input" && op.chunk === "\x1b[119;5u");
        return trace.map(obs => obs.checkpoint === "op-" + index ? { ...obs, value: { ...(obs.value as AppLifecycleSnapshot), mode: "main" } } : obs);
      },
    },
    {
      name: "encoded-shortcut-opened-wrong-dashboard",
      law: "menu-input-paste:app-lifecycle-and-screen-transitions",
      difference: "altDashboardKind",
      history: { constructed: "encoded-shortcuts-and-active-base" },
      corrupt: (trace, history) => {
        const index = getLifecycleOps(history).findIndex(op => op.kind === "send-input" && op.chunk === "\x1b[119;5u");
        return trace.map(obs => obs.checkpoint === "op-" + index ? { ...obs, value: { ...(obs.value as AppLifecycleSnapshot), altDashboardKind: "agents" } } : obs);
      },
    },
    {
      name: "stop-output-leaks-screen-reset",
      law: "menu-input-paste:app-lifecycle-and-screen-transitions",
      difference: "unexpected stop output",
      history: { constructed: "alt-root-replace-escape-and-stop" },
      corrupt: trace => trace.map(obs => obs.checkpoint === "final" ? {
        ...obs, value: { ...(obs.value as object), stopOutputDelta: "\x1b[?7l" },
      } : obs),
    },
    {
      name: "exit-alt-forgot-root-dispose",
      law: "menu-input-paste:app-lifecycle-and-screen-transitions",
      difference: "disposedIds",
      history: { constructed: "alt-root-replace-escape-and-stop" },
      corrupt: (trace, history) => {
        const idx = getLifecycleOps(history).length - 1;
        return trace.map((obs) =>
          obs.checkpoint === `op-${idx}`
            ? {
                ...obs,
                value: {
                  ...(obs.value as AppLifecycleSnapshot),
                  disposedIds: (obs.value as AppLifecycleSnapshot).disposedIds.slice(0, -1),
                },
              }
            : obs,
        );
      },
    },
    {
      name: "stop-forgot-clear-status",
      law: "menu-input-paste:app-lifecycle-and-screen-transitions",
      difference: "statusCleared",
      history: { constructed: "alt-root-replace-escape-and-stop" },
      corrupt: (trace, history) => {
        const idx = getLifecycleOps(history).length - 1;
        return trace.map((obs) =>
          obs.checkpoint === `op-${idx}`
            ? {
                ...obs,
                value: { ...(obs.value as AppLifecycleSnapshot), statusCleared: false },
              }
            : obs,
        );
      },
    },
    {
      name: "overlay-replace-forgot-dispose",
      law: "menu-input-paste:app-lifecycle-and-screen-transitions",
      difference: "disposedIds",
      history: { constructed: "overlay-replace-flush-and-stop-in-alt" },
      corrupt: (trace, history) => {
        const idx = getLifecycleOps(history).length - 1;
        return trace.map((obs) =>
          obs.checkpoint === `op-${idx}`
            ? {
                ...obs,
                value: { ...(obs.value as AppLifecycleSnapshot), disposedIds: [] },
              }
            : obs,
        );
      },
    },
  ],
});
