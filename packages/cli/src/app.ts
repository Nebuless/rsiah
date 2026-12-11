import {
  formatCompactStatusMessage,
  isProgramStatusDisabled,
  reportLegacyHerdrSocket,
} from "./herdr/status.js";
import { ThemePickerOverlay } from "./overlays/theme-picker.js";
import { HelpOverlay } from "./overlays/help-overlay.js";
import { compileTheme, saveThemeSelection } from "./theme/loader.js";
import { getBuiltinTheme } from "./theme/defaults.js";
import os from "node:os";
import { writeFileSync } from "node:fs";
import { copyToClipboard, extractLatestAssistantText, formatTranscriptMarkdown, resolveExportPath } from "./utils/export-and-copy.js";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type {
  AutocompleteIndex,
  ContextPreviewResult,
  ConversationId,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphNode,
  HostTaskGraphSnapshot,
  SimRecordSummary,
  WatchHandle,
} from "@harsi/core";
import { Watch } from "@harsi/core";
import {
  CommandDispatcher,
  type CommandDispatchResult,
  type CommandViewHooks,
  type CommandViewOpenRequest,
} from "./commands/handlers.js";
import { AutocompleteEngine, type SkillScope } from "./components/autocomplete.js";
import { EditorBar } from "./components/editor-bar.js";
import { BUILTIN_SLASH_COMMANDS, parseCommandInput } from "./commands/parser.js";
import { launchExternalEditor } from "./utils/external-editor.js";
import { loadPromptHistory, promptHistoryPath, savePromptHistory } from "./utils/prompt-history.js";
import {
  HeaderPillBar,
  StatusFooter,
  countPendingCheckpoints,
  createDefaultHostStatus,
  createEmptyTaskGraph,
} from "./components/status-footer.js";
import {
  TELEMETRY_RAIL_MIN_TERMINAL_WIDTH,
  TELEMETRY_RAIL_WIDTH,
  TelemetryRailComponent,
  type TelemetrySkillEntry,
} from "./components/telemetry-rail.js";
import { TranscriptView } from "./components/transcript.js";
import { AgentsDashboard } from "./dashboards/agents-dashboard.js";
import { ContextInspectorDashboard } from "./dashboards/context-inspector.js";
import type { DashboardComponent } from "./dashboards/shared.js";
import { SimInspectorDashboard } from "./dashboards/sim-inspector.js";
import { WorkflowDashboard } from "./dashboards/workflow-dashboard.js";
import {
  CustomProviderDrawer,
} from "./drawers/custom-provider-drawer.js";
import { parseSkillsListPayload, SkillsDrawer } from "./drawers/skills-drawer.js";
import type { HarsiKeyAction, KeyScope } from "./keymap/defaults.js";
import {
  DEFAULT_KEYMAP_DEBOUNCE_MS,
  KeymapManager,
  type KeymapLoadResult,
} from "./keymap/loader.js";
import {
  CheckpointModal,
  extractPendingCheckpointsFromTaskGraph,
} from "./overlays/checkpoint-modal.js";
import {
  CommandPaletteOverlay,
  buildCommandPaletteItems,
} from "./overlays/command-palette.js";
import {
  ModelSwitcherOverlay,
  buildBuiltinModelCatalog,
  extractCustomModelsFromHostPayload,
  type ModelSwitcherEntry,
} from "./overlays/model-switcher.js";
import {
  isEscapeKey,
  type OverlayLifecycleComponent,
} from "./overlays/overlay-frame.js";
import { SessionsOverlay } from "./overlays/sessions-overlay.js";
import { RoleSwitcherOverlay } from "./overlays/role-switcher.js";
import { TuiSlotRegistry } from "./slots/registry.js";
import type { BuiltinThemeName } from "./theme/defaults.js";
import {
  DEFAULT_THEME_DEBOUNCE_MS,
  ThemeManager,
  type ResolvedTheme,
  type ThemeLoadResult,
} from "./theme/loader.js";
import { fitWidthExact, styleVar } from "./theme/tokens.js";
import {
  ProcessTerminal,
  TuiAltScreen,
  TuiMainScreen,
  piMatchesKey,
  truncateToWidth,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type Terminal,
  type TerminalColorMode,
  type TuiMainScreenRenderState,
} from "./tui-adapter.js";

function isRefineTaskNode(node: HostTaskGraphNode): boolean {
  if (node.kind === "checkpoint") {
    return false;
  }
  const meta = node.metadata;
  const haystack = [
    node.label,
    node.id,
    typeof meta?.taskKind === "string" ? meta.taskKind : "",
    typeof meta?.kind === "string" ? meta.kind : "",
    typeof meta?.name === "string" ? meta.name : "",
  ]
    .join(" ")
    .toLowerCase();
  return (
    haystack.includes("refine_plan") ||
    haystack.includes("refine.run") ||
    haystack.includes("refineplantask") ||
    /\brefine\b/.test(haystack)
  );
}

function extractRefineOverlayKey(node: HostTaskGraphNode): string | undefined {
  const meta = node.metadata;
  if (!meta) {
    return undefined;
  }
  for (const field of ["overlayKey", "appliedKey", "snapId", "key"] as const) {
    const val = meta[field];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractRefineFailureReason(node: HostTaskGraphNode): string | undefined {
  const meta = node.metadata;
  if (!meta) {
    return undefined;
  }
  for (const field of ["error", "rejectedReason", "reason", "message"] as const) {
    const val = meta[field];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export type TuiScreenMode = "main" | "alt";

export type ActiveOverlayKind =
  | "theme-picker"
  | "help"
  | "command-palette"
  | "model-switcher"
  | "role-switcher"
  | "sessions"
  | "checkpoint-modal"
  | "custom-provider"
  | "skills"
  | "custom";

interface ActiveOverlayState {
  readonly kind: ActiveOverlayKind;
  readonly component: OverlayLifecycleComponent;
  readonly handle: OverlayHandle;
}

function asRecord(
  data: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    return data as Readonly<Record<string, unknown>>;
  }
  return undefined;
}

function isCtrlM(data: string): boolean {
  // Legacy terminals encode Enter as '\r' (0x0d), which piMatchesKey also matches as ctrl+m.
  return data !== "\r" && data !== "\n" && piMatchesKey(data, "ctrl+m");
}

function isCtrlR(data: string): boolean {
  return data === "\x12" || piMatchesKey(data, "ctrl+r");
}

function isCtrlW(data: string): boolean {
  return data === "\x17" || piMatchesKey(data, "ctrl+w");
}

function isCtrlA(data: string): boolean {
  return data === "\x01" || piMatchesKey(data, "ctrl+a");
}

function isCtrlC(data: string): boolean {
  return data === "\x03" || piMatchesKey(data, "ctrl+c");
}

function formatWorkspaceLabel(workspaceRoot: string | undefined): string | undefined {
  if (!workspaceRoot || workspaceRoot.trim().length === 0) {
    return undefined;
  }
  const home = os.homedir();
  let display = workspaceRoot.startsWith(home)
    ? `~${workspaceRoot.slice(home.length)}`
    : workspaceRoot;
  if (display.length > 22) {
    const base = path.basename(display);
    if (base.length > 0 && base.length <= 20) {
      display = `…/${base}`;
    } else {
      display = `…${display.slice(-21)}`;
    }
  }
  return display;
}

class MainWorkspaceLayout implements Component {
  constructor(
    private readonly deps: {
      readonly headerBar: HeaderPillBar;
      readonly transcript: TranscriptView;
      readonly editorBar: EditorBar;
      readonly statusFooter: StatusFooter;
      readonly telemetryRail: TelemetryRailComponent;
      readonly getTheme: () => ResolvedTheme;
      readonly getTerminalRows: () => number;
      readonly isRailOpen: () => boolean;
      readonly syncRailVisibility: (expanded: boolean) => void;
    },
  ) {}

  invalidate(): void {
    this.deps.headerBar.invalidate();
    this.deps.transcript.invalidate();
    this.deps.editorBar.invalidate();
    this.deps.statusFooter.invalidate();
    this.deps.telemetryRail.invalidate();
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const showRail =
      this.deps.isRailOpen() && width >= TELEMETRY_RAIL_MIN_TERMINAL_WIDTH;
    this.deps.syncRailVisibility(showRail);

    const railWidth = showRail ? TELEMETRY_RAIL_WIDTH : 0;
    const mainWidth = Math.max(12, width - railWidth);

    const headerLines = this.deps.headerBar.render(mainWidth);
    const transcriptLines = this.deps.transcript.render(mainWidth);
    const editorLines = this.deps.editorBar.render(mainWidth);
    const footerLines = this.deps.statusFooter.render(mainWidth);

    const terminalRows = Math.max(0, Math.floor(this.deps.getTerminalRows()));
    const naturalRows =
      headerLines.length +
      transcriptLines.length +
      editorLines.length +
      footerLines.length;
    const spacerRows =
      terminalRows > naturalRows ? terminalRows - naturalRows : 0;

    const mainLines: string[] = [
      ...headerLines,
      ...transcriptLines,
      ...Array<string>(spacerRows).fill(""),
      ...editorLines,
      ...footerLines,
    ];

    if (!showRail) {
      return mainLines.map((line) => truncateToWidth(line, width, ""));
    }

    const railLines = this.deps.telemetryRail.render(railWidth);
    const theme = this.deps.getTheme();
    const blankRailRow = fitWidthExact(
      `${styleVar(theme, "border", "│")}${" ".repeat(Math.max(0, railWidth - 1))}`,
      railWidth,
    );
    const totalRows = Math.max(mainLines.length, railLines.length);
    // Anchor the telemetry rail to the visible bottom viewport so it follows
    // the conversation as the transcript scrolls beyond terminalRows.
    const viewportStart =
      terminalRows > 0 && totalRows > terminalRows
        ? totalRows - terminalRows
        : 0;
    const composed: string[] = [];

    for (let i = 0; i < totalRows; i += 1) {
      const left = fitWidthExact(mainLines[i] ?? "", mainWidth);
      const railIdx = i - viewportStart;
      const right = fitWidthExact(
        railIdx >= 0 && railIdx < railLines.length
          ? (railLines[railIdx] ?? blankRailRow)
          : blankRailRow,
        railWidth,
      );
      composed.push(truncateToWidth(`${left}${right}`, width, ""));
    }

    return composed;
  }
}

function isDashboardComponent(
  component: Component,
): component is DashboardComponent {
  return "capturesViewportInput" in component;
}

function createNoopWatch<T>(initial: T): WatchHandle<T> {
  const watch = new Watch<T>(initial, () => undefined, () => undefined);
  watch.start(async () => undefined);
  return watch;
}

function createFallbackHostClient(
  getStatus: () => HostStatusSnapshot,
  getTaskGraph: () => HostTaskGraphSnapshot,
  getConversationId: () => ConversationId,
): HarsiHostClient {
  return {
    watchConversation: (convId, onUpdate) => {
      const initial: HostConversationUpdate = {
        conversationId: convId,
        entries: [],
        nestedTools: [],
      };
      onUpdate(initial);
      return createNoopWatch(initial);
    },
    watchTaskGraph: (onUpdate) => {
      const graph = getTaskGraph();
      onUpdate(graph);
      return createNoopWatch(graph);
    },
    watchStatus: (onUpdate) => {
      const snap = getStatus();
      onUpdate(snap);
      return createNoopWatch(snap);
    },
    submitPrompt: async () => undefined,
    switchModel: async () => undefined,
    switchRole: async () => undefined,
    setThinkingLevel: async () => undefined,
    resolveCheckpoint: async () => undefined,
    steerSubagent: async () => undefined,
    stopSubagent: async () => undefined,
    retrySubagent: async () => undefined,
    getHarnessDiff: async () => "",
    undoLastHarnessEdit: async () => undefined,
    setRsiPaused: async () => undefined,
    previewContext: async () => ({
      conversationId: getConversationId(),
      sections: [],
      cacheBoundarySectionIndex: -1,
      totalTokens: 0,
    }),
    listSimRecords: async () => [],
    getAutocompleteIndex: async () => ({
      commands: [],
      workflows: [],
      skills: [],
      roles: [],
      workspaceFiles: [],
      engramTopics: [],
    }),
    manageCustomProviders: async () => ({}),
    manageSkills: async () => ({}),
    runOAuthLogin: async () => undefined,
  };
}

export interface AltScreenViewOptions {
  readonly title?: string;
  readonly root?: Component;
  readonly lines?: readonly string[];
}

export interface KeyActionEvent {
  readonly action: HarsiKeyAction;
  readonly mode: TuiScreenMode;
  readonly scope: KeyScope;
  readonly rawInput: string;
}

export interface HarsiTuiAppOptions {
  readonly piHome?: string;
  readonly sessionDbPath?: string;
  readonly launchExternalEditor?: (text: string) => Promise<string | null>;
  readonly workspaceRoot?: string;
  readonly hostClient?: HarsiHostClient;
  readonly conversationId?: ConversationId;
  readonly terminal?: Terminal;
  readonly slots?: TuiSlotRegistry;
  readonly defaultTheme?: BuiltinThemeName;
  readonly colorMode?: TerminalColorMode;
  readonly watchConfig?: boolean;
  readonly themeDebounceMs?: number;
  readonly keymapDebounceMs?: number;
  readonly initialStatus?: HostStatusSnapshot;
  readonly initialTaskGraph?: HostTaskGraphSnapshot;
  readonly initialConversation?: HostConversationUpdate;
  readonly initialAutocompleteIndex?: AutocompleteIndex;
  readonly initialModels?: readonly ModelSwitcherEntry[];
  readonly viewHooks?: CommandViewHooks;
  readonly onCommandResult?: (result: CommandDispatchResult) => void;
  readonly onAction?: (event: KeyActionEvent) => boolean | void;
  readonly onThemeReload?: (result: ThemeLoadResult) => void;
  readonly onKeymapReload?: (result: KeymapLoadResult) => void;
  readonly onExit?: () => void;
}

function formatViewDataLines(request: CommandViewOpenRequest): string[] {
  const lines: string[] = [];
  if (request.args && request.args.length > 0) {
    lines.push(`args: ${request.args}`);
  }
  if (typeof request.data === "string") {
    for (const line of request.data.split(/\r?\n/)) {
      lines.push(line);
    }
  } else if (request.data !== undefined) {
    lines.push(JSON.stringify(request.data, null, 2));
  }
  return lines;
}

function createTextOverlayComponent(
  request: CommandViewOpenRequest,
  theme: ResolvedTheme,
): Component {
  const bodyLines = formatViewDataLines(request);
  return {
    invalidate() {},
    render(width: number): string[] {
      if (width <= 0) {
        return [];
      }
      const border = theme.fg("overlayBorder", "─".repeat(Math.max(1, width)));
      const header = theme.fg("overlayBorder", ` ${request.title}  [Esc] Close`, {
        bold: true,
      });
      const out = [border, truncateToWidth(header, width)];
      if (bodyLines.length === 0) {
        out.push(truncateToWidth(theme.fg("footerText", ` (${request.view})`), width));
      } else {
        for (const line of bodyLines) {
          out.push(truncateToWidth(` ${line}`, width));
        }
      }
      out.push(border);
      return out;
    },
  };
}

/**
 * Default Alternate Screen view for task-graph / dashboard / inspector modes.
 */
class AltScreenDashboard implements Component {
  private title = "Harsi Inspector";
  private customLines: readonly string[] | undefined;
  private taskGraph: HostTaskGraphSnapshot;
  private status: HostStatusSnapshot;
  private theme: ResolvedTheme;

  constructor(
    initialStatus: HostStatusSnapshot,
    initialTaskGraph: HostTaskGraphSnapshot,
    initialTheme: ResolvedTheme,
  ) {
    this.status = initialStatus;
    this.taskGraph = initialTaskGraph;
    this.theme = initialTheme;
  }

  configure(options: AltScreenViewOptions): void {
    this.title = options.title ?? "Harsi Inspector";
    this.customLines = options.lines;
  }

  update(next: {
    readonly status?: HostStatusSnapshot;
    readonly taskGraph?: HostTaskGraphSnapshot;
    readonly theme?: ResolvedTheme;
  }): void {
    if (next.status !== undefined) {
      this.status = next.status;
    }
    if (next.taskGraph !== undefined) {
      this.taskGraph = next.taskGraph;
    }
    if (next.theme !== undefined) {
      this.theme = next.theme;
    }
  }

  invalidate(): void {
    // Re-computed from latest snapshot
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const lines: string[] = [];
    const theme = this.theme;
    const header = theme.fg("overlayBorder", `=== ${this.title} ===`, {
      bold: true,
    });
    lines.push(truncateToWidth(header, width));
    lines.push(
      truncateToWidth(
        theme.fg(
          "footerText",
          `role: ${this.status.role}  |  model: ${this.status.model}  |  [Esc] Main Chat`,
        ),
        width,
      ),
    );
    lines.push("");

    if (this.customLines !== undefined) {
      for (const line of this.customLines) {
        lines.push(truncateToWidth(line, width));
      }
    } else if (this.taskGraph.nodes.length === 0) {
      lines.push(
        truncateToWidth(
          theme.fg("footerText", "No active task graph nodes."),
          width,
        ),
      );
    } else {
      for (const node of this.taskGraph.nodes) {
        const badgeRole =
          node.status === "failed"
            ? "diagnosticError"
            : node.status === "waiting_checkpoint"
              ? "badgeSmall"
              : "diffAdd";
        const line = `${theme.fg(badgeRole, `[${node.status}]`, { bold: true })} ${node.kind}: ${node.label}`;
        lines.push(truncateToWidth(line, width));
      }
    }

    return lines;
  }
}

/**
 * Hybrid Main Screen / Alternate Screen TUI shell backed by `@earendil-works/pi-tui`
 * and `HarsiHostClient`.
 */
export class HarsiTuiApp {
  readonly piHome: string;
  readonly terminal: Terminal;
  readonly slots: TuiSlotRegistry;
  readonly themeManager: ThemeManager;
  readonly keymapManager: KeymapManager;
  readonly mainScreen: TuiMainScreen;
  readonly altScreen: TuiAltScreen;
  readonly autocomplete: AutocompleteEngine;

  private readonly workspaceRoot: string;
  private readonly launchExternalEditor: (text: string) => Promise<string | null>;
  private readonly hostClient: HarsiHostClient | undefined;
  private conversationId: ConversationId | undefined;
  private readonly watchConfig: boolean;
  private readonly themeDebounceMs: number;
  private readonly keymapDebounceMs: number;
  private readonly initialModels: readonly ModelSwitcherEntry[] | undefined;
  private cachedCustomModels: readonly ModelSwitcherEntry[] = [];
  private readonly onCommandResult:
    | ((result: CommandDispatchResult) => void)
    | undefined;
  private readonly onAction: ((event: KeyActionEvent) => boolean | void) | undefined;
  private readonly onThemeReloadCallback:
    | ((result: ThemeLoadResult) => void)
    | undefined;
  private readonly onKeymapReloadCallback:
    | ((result: KeymapLoadResult) => void)
    | undefined;
  private readonly onExitCallback: (() => void) | undefined;

  private readonly headerBar: HeaderPillBar;
  private readonly transcript: TranscriptView;
  private readonly editorBar: EditorBar;
  private readonly commandDispatcher: CommandDispatcher;
  private readonly statusFooter: StatusFooter;
  private readonly telemetryRail: TelemetryRailComponent;
  private readonly altDashboard: AltScreenDashboard;
  private readonly mainLayout: MainWorkspaceLayout;

  private mode: TuiScreenMode = "main";
  private mainScope: KeyScope = "editor";
  private railOpen = false;
  private running = false;
  private isRendering = false;
  private savedMainRenderState: TuiMainScreenRenderState | undefined;
  private activeOverlay: ActiveOverlayState | undefined;
  private activeDashboard: DashboardComponent | undefined;
  private lastProgramStatusKey: string | undefined;
  private wasWorkingForStatus = false;
  private readonly notifiedRefineTaskIds = new Set<string>();
  private activeWaitingCheckpointKeys = new Set<string>();
  private nextCheckpointNoticeSeq = 0;
  private lastAccountedOverlayCount = 0;
  private hasSeenStatusUpdate = false;
  private pendingOverlayBumpFromRefine = 0;
  private deferredOverlayDeltaDuringActiveRefine = 0;
  private nextOverlayNoticeSeq = 0;

  private status: HostStatusSnapshot;
  private taskGraph: HostTaskGraphSnapshot;
  private conversation: HostConversationUpdate | undefined;

  private statusWatch: WatchHandle<HostStatusSnapshot> | undefined;
  private taskGraphWatch: WatchHandle<HostTaskGraphSnapshot> | undefined;
  private conversationWatch: WatchHandle<HostConversationUpdate> | undefined;
  private unsubSlots: (() => void) | undefined;
  private unsubTheme: (() => void) | undefined;
  private unsubKeymap: (() => void) | undefined;
  private unsubMainInput: (() => void) | undefined;
  private unsubAltInput: (() => void) | undefined;

  constructor(options: HarsiTuiAppOptions = {}) {
    this.piHome = options.piHome ?? process.env["HARSI_HOME"] ?? path.join(os.homedir(), ".harsi");
    this.workspaceRoot = options.workspaceRoot ?? process.cwd();
    this.launchExternalEditor = options.launchExternalEditor ?? launchExternalEditor;
    this.hostClient = options.hostClient;
    this.conversationId = options.conversationId;
    this.terminal = options.terminal ?? new ProcessTerminal();
    this.slots = options.slots ?? new TuiSlotRegistry();
    this.watchConfig = options.watchConfig ?? true;
    this.themeDebounceMs = options.themeDebounceMs ?? DEFAULT_THEME_DEBOUNCE_MS;
    this.keymapDebounceMs =
      options.keymapDebounceMs ?? DEFAULT_KEYMAP_DEBOUNCE_MS;
    this.initialModels = options.initialModels;
    this.onCommandResult = options.onCommandResult;
    this.onAction = options.onAction;
    this.onThemeReloadCallback = options.onThemeReload;
    this.onKeymapReloadCallback = options.onKeymapReload;
    this.onExitCallback = options.onExit;

    this.themeManager = new ThemeManager(this.piHome, {
      ...(options.defaultTheme ? { defaultTheme: options.defaultTheme } : {}),
      ...(options.colorMode ? { colorMode: options.colorMode } : {}),
    });
    this.keymapManager = new KeymapManager(this.piHome);

    this.status = options.initialStatus ?? createDefaultHostStatus();
    this.taskGraph = options.initialTaskGraph ?? createEmptyTaskGraph();
    this.conversation = options.initialConversation;

    this.mainScreen = new TuiMainScreen(this.terminal);
    this.altScreen = new TuiAltScreen(this.terminal);

    this.autocomplete = new AutocompleteEngine({
      slots: this.slots,
      ...(options.initialAutocompleteIndex
        ? { index: options.initialAutocompleteIndex }
        : {}),
    });

    const viewHooks: CommandViewHooks = {
      openOverlay: async (req) => {
        if (options.viewHooks?.openOverlay) {
          await options.viewHooks.openOverlay(req);
          return;
        }
        if (req.view === "help") { this.openHelp(); return; }
        if (req.view === "theme-picker") {
          if (req.args) {
            const preset = getBuiltinTheme(req.args);
            if (!preset) throw new Error(`Unknown theme: ${req.args}`);
            saveThemeSelection(this.piHome, preset.name);
            this.themeManager.reload();
            this.transcript.addNotice(`Theme -> ${preset.name}`);
          } else this.openThemePicker();
          return;
        }
        if (req.view === "session-changed") {
          this.switchConversation(req.data as ConversationId);
          return;
        }
        if (req.view === "sessions") {
          this.openSessionsOverlay();
          return;
        }
        if (req.view === "role-picker") {
          this.openRoleSwitcher();
          return;
        }
        if (req.view === "model-picker") {
          this.openModelSwitcher();
          return;
        }
        if (req.view === "checkpoint") {
          this.openCheckpointModal();
          return;
        }
        if (req.view === "command-palette") {
          this.openCommandPalette(req.args);
          return;
        }
        if (req.view === "harness-diff") {
          this.openSimInspector({
            ...(typeof req.data === "string" ? { initialDiff: req.data } : {}),
          });
          return;
        }
        this.showOverlay(
          createTextOverlayComponent(req, this.themeManager.theme),
          { width: "80%" },
        );
      },
      openDrawer: async (req) => {
        if (options.viewHooks?.openDrawer) {
          await options.viewHooks.openDrawer(req);
          return;
        }
        if (req.view === "custom-provider") {
          this.openCustomProviderDrawer(asRecord(req.data));
          return;
        }
        if (req.view === "skills") {
          this.openSkillsDrawer(asRecord(req.data));
          return;
        }
        this.showOverlay(
          createTextOverlayComponent(req, this.themeManager.theme),
          { width: "90%" },
        );
      },
      openDashboard: async (req) => {
        if (options.viewHooks?.openDashboard) {
          await options.viewHooks.openDashboard(req);
          return;
        }
        if (req.view === "workflow") {
          this.openWorkflowDashboard();
          return;
        }
        if (req.view === "agents" || req.view === "subagents") {
          this.openAgentsDashboard();
          return;
        }
        if (req.view === "preview-context") {
          const initialPreview =
            typeof req.data === "object" &&
            req.data !== null &&
            "sections" in req.data
              ? (req.data as ContextPreviewResult)
              : undefined;
          this.openContextInspector(initialPreview);
          return;
        }
        if (req.view === "sim") {
          const initialRecords = Array.isArray(req.data)
            ? (req.data as readonly SimRecordSummary[])
            : undefined;
          this.openSimInspector({
            ...(initialRecords !== undefined ? { initialRecords } : {}),
          });
          return;
        }
        this.enterAltScreen({
          title: req.title,
          lines: formatViewDataLines(req),
        });
      },
    };

    this.commandDispatcher = new CommandDispatcher({
      ...(this.hostClient ? { hostClient: this.hostClient } : {}),
      slots: this.slots,
      piHome: this.piHome,
      getStatus: () => this.status,
      getConversationId: () => this.conversationId ?? this.conversation?.conversationId,
      isWorking: () => this.conversation?.isWorking === true,
      runTranscriptCommand: (command, args) => {
        const entries = this.conversation?.entries ?? [];
        if (command === "copy") {
          const text = extractLatestAssistantText(entries);
          if (text === undefined) return "No assistant reply to copy yet.";
          copyToClipboard(text, this.terminal);
          return `Copied last reply (${text.length} chars) to clipboard.`;
        }
        if (args.length > 1) throw new Error("Usage: /export [path]");
        const target = resolveExportPath(args[0], this.workspaceRoot);
        writeFileSync(target, formatTranscriptMarkdown(entries, { workspace: this.workspaceRoot, model: this.status.model, role: this.status.role }), { encoding: "utf8", flag: "wx" });
        return `Exported transcript (${entries.length} entries) to ${target}.`;
      },

      viewHooks,
    });

    const workspaceLabel = formatWorkspaceLabel(this.workspaceRoot);
    const chromeState = {
      status: this.status,
      taskGraph: this.taskGraph,
      theme: this.themeManager.theme,
      extraDiagnostics: this.collectConfigDiagnostics(),
      ...(workspaceLabel ? { workspaceLabel } : {}),
      railExpanded: false,
      showDivider: true,
    };

    this.headerBar = new HeaderPillBar(chromeState, this.slots);
    this.transcript = new TranscriptView({
      status: this.status,
      theme: this.themeManager.theme,
      slots: this.slots,
      ...(this.conversation !== undefined
        ? { conversation: this.conversation }
        : {}),
    });
    const historyPath = promptHistoryPath(this.piHome, this.workspaceRoot, options.sessionDbPath);
    const history = loadPromptHistory(historyPath);
    this.editorBar = new EditorBar({
      history,
      recordHistory: (prompt) => {
        if (history.at(-1) !== prompt) history.push(prompt);
        if (history.length > 200) history.splice(0, history.length - 200);
        try { savePromptHistory(historyPath, history); } catch { this.transcript.addNotice("Prompt history could not be saved."); }
      },
      tui: this.mainScreen,
      theme: this.themeManager.theme,
      autocomplete: this.autocomplete,
      onSubmit: async (rawInput) => {
        await this.submitInput(rawInput);
      },
    });
    this.statusFooter = new StatusFooter(chromeState, this.slots);
    this.telemetryRail = new TelemetryRailComponent({
      status: this.status,
      taskGraph: this.taskGraph,
      theme: this.themeManager.theme,
      skills: this.getTelemetrySkills(),
    });
    this.altDashboard = new AltScreenDashboard(
      this.status,
      this.taskGraph,
      this.themeManager.theme,
    );

    this.mainLayout = new MainWorkspaceLayout({
      headerBar: this.headerBar,
      transcript: this.transcript,
      editorBar: this.editorBar,
      statusFooter: this.statusFooter,
      telemetryRail: this.telemetryRail,
      getTheme: () => this.themeManager.theme,
      getTerminalRows: () => this.terminal.rows,
      isRailOpen: () => this.railOpen,
      syncRailVisibility: (expanded) => {
        this.syncDockState(expanded);
      },
    });
    this.mainScreen.addChild(this.mainLayout);
    this.mainScreen.setFocus(this.editorBar);
    this.altScreen.setLayoutRoot(this.altDashboard);

    this.lastAccountedOverlayCount = this.status.sessionOverlayCount;
    this.seedBaselineTaskGraph(this.taskGraph);
  }

  get isRunning(): boolean {
    return this.running;
  }

  getMode(): TuiScreenMode {
    return this.mode;
  }

  getTheme(): ResolvedTheme {
    return this.themeManager.theme;
  }

  getKeymap(): KeymapLoadResult {
    return this.keymapManager.result;
  }

  getSlots(): TuiSlotRegistry {
    return this.slots;
  }

  getStatus(): HostStatusSnapshot {
    return this.status;
  }

  getTaskGraph(): HostTaskGraphSnapshot {
    return this.taskGraph;
  }

  getDiagnostics(): readonly string[] {
    return [...this.status.diagnostics, ...this.collectConfigDiagnostics()];
  }

  getTranscript(): TranscriptView {
    return this.transcript;
  }

  getEditorBar(): EditorBar {
    return this.editorBar;
  }

  getAutocomplete(): AutocompleteEngine {
    return this.autocomplete;
  }

  getCommandDispatcher(): CommandDispatcher {
    return this.commandDispatcher;
  }

  getTelemetryRail(): TelemetryRailComponent {
    return this.telemetryRail;
  }

  renderMainLines(width = this.terminal.columns): string[] {
    return this.mainLayout.render(width);
  }

  isTelemetryRailOpen(): boolean {
    return this.railOpen;
  }

  setTelemetryRailOpen(open: boolean): void {
    if (this.railOpen === open) {
      return;
    }
    this.railOpen = open;
    this.syncComponents();
    this.renderNow();
  }

  toggleTelemetryRail(): void {
    this.setTelemetryRailOpen(!this.railOpen);
  }

  setMainScope(scope: KeyScope): void {
    this.mainScope = scope;
    if (scope === "editor") {
      this.transcript.clearCardFocus();
      this.mainScreen.setFocus(this.editorBar);
    } else if (scope === "replCard") {
      this.mainScreen.setFocus(null);
      if (this.transcript.getFocusedCardIndex() < 0) {
        this.transcript.focusLastCard();
      }
    }
  }

  focusEditor(): void {
    this.setMainScope("editor");
    this.renderNow();
  }

  focusReplCard(index: number): boolean {
    const focused = this.transcript.focusCard(index);
    if (!focused) {
      return false;
    }
    this.mainScope = "replCard";
    this.mainScreen.setFocus(null);
    this.renderNow();
    return true;
  }

  focusLastReplCard(): boolean {
    const focused = this.transcript.focusLastCard();
    if (!focused) {
      return false;
    }
    this.mainScope = "replCard";
    this.mainScreen.setFocus(null);
    this.renderNow();
    return true;
  }

  async refreshAutocompleteIndex(): Promise<void> {
    if (!this.hostClient) {
      return;
    }
    try {
      const [index, skillsPayload] = await Promise.all([
        this.hostClient.getAutocompleteIndex(),
        this.hostClient.manageSkills({ action: "list" }).catch(() => undefined),
      ]);
      const skillScopes: Record<string, SkillScope> = {};
      for (const item of parseSkillsListPayload(skillsPayload)) {
        skillScopes[item.slug] =
          item.source === "project"
            ? "P"
            : item.source === "synthesized"
              ? "S"
              : "G";
      }
      const mergedCommands = Array.from(
        new Set([
          ...index.commands,
          ...BUILTIN_SLASH_COMMANDS.filter((c) => c.name !== "/skill:<slug>").map((c) => c.name),
        ]),
      );
      this.autocomplete.setIndex({ ...index, commands: mergedCommands }, { skillScopes });
      this.telemetryRail.setSkills(this.getTelemetrySkills());
      this.renderNow();
    } catch {
      // Non-fatal: keep existing index when host refresh fails.
    }
    await this.refreshCustomModels();
  }

  private async refreshCustomModels(): Promise<readonly ModelSwitcherEntry[]> {
    if (!this.hostClient) {
      return this.cachedCustomModels;
    }
    try {
      const res = await this.hostClient.manageCustomProviders({
        action: "list",
      });
      this.cachedCustomModels = extractCustomModelsFromHostPayload(res);
      this.autocomplete.setModels(this.getPaletteModelIds());
    } catch {
      // Non-fatal: keep existing cached models when host refresh fails.
    }
    return this.cachedCustomModels;
  }

  private getPaletteModelIds(): string[] {
    const entries = this.initialModels
      ? [...this.initialModels, ...this.cachedCustomModels]
      : buildBuiltinModelCatalog(this.cachedCustomModels);
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of entries) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        ids.push(entry.id);
      }
    }
    return ids;
  }

  async submitInput(rawInput: string): Promise<CommandDispatchResult> {
    const input = rawInput.trim();
    if (input === "/editor") {
      const current = this.editorBar.getText();
      const draft = current.trim() === "/editor" ? "" : current;
      const resume = this.running && this.mode === "main";
      if (resume) this.mainScreen.stop({ preserveScreen: true });
      let edited: string | null = null;
      let failed = false;
      try {
        edited = await this.launchExternalEditor(draft);
      } catch (error) {
        failed = true;
        this.transcript.addNotice(`External editor unavailable: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (resume && this.running) this.mainScreen.start();
      }
      if (edited?.trim()) {
        this.editorBar.setText(edited);
      } else {
        this.editorBar.setText(draft);
        if (!failed) {
          this.transcript.addNotice("External editor cancelled or returned empty text.");
        }
      }
      const result: CommandDispatchResult = { ok: true, kind: "command", parsed: parseCommandInput(rawInput) };
      this.onCommandResult?.(result);
      this.renderNow();
      return result;
    }
    if (input.startsWith("!")) {
      const command = input.slice(1).trim();
      let message: string;
      try {
        if (!command) {
          message = "Usage: !<command> (runs locally without invoking the LLM)";
        } else if (!this.hostClient?.runShellEscape) {
          message = "Shell escape is unavailable in this host";
        } else {
          const shell = await this.hostClient.runShellEscape(command);
          const clean = (text: string): string => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
          const lines = clean(shell.output).split("\n");
          const preview = lines.slice(0, 16).join("\n").trimEnd();
          message = [`$ ${clean(command)} (exit ${shell.exitCode}, ${shell.durationMs}ms)`, shell.blockedReason ? `Blocked: ${clean(shell.blockedReason)}` : "", preview, shell.truncated || lines.length > 16 ? "[output truncated]" : ""].filter(Boolean).join("\n");
        }
      } catch (error) {
        message = `Shell escape failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      this.transcript.addNotice(message);
      const result: CommandDispatchResult = { ok: true, kind: "command", parsed: { kind: "empty", rawInput }, message };
      this.onCommandResult?.(result);
      this.renderNow();
      return result;
    }
    // Hermes-style mid-run queueing: when the agent is actively working and the
    // user submits a plain prompt (not a slash command or `!` shell escape),
    // queue it as a follow-up instead of colliding with the running turn.
    if (
      input.length > 0 &&
      !input.startsWith("/") &&
      !input.startsWith("!") &&
      this.conversation?.isWorking === true &&
      this.hostClient?.queuePrompt
    ) {
      try {
        const queued = await this.hostClient.queuePrompt(input);
        const preview = input.slice(0, 72) + (input.length > 72 ? "…" : "");
        const message = `Queued (#${queued.position}): ${preview} · /steer <msg> to interrupt · /queue clear to cancel`;
        this.transcript.addNotice(message);
        const queuedResult: CommandDispatchResult = {
          ok: true,
          kind: "prompt",
          message,
          data: queued,
          parsed: parseCommandInput(rawInput),
        };
        this.onCommandResult?.(queuedResult);
        this.renderNow();
        return queuedResult;
      } catch (error) {
        const message = `Failed to queue prompt: ${error instanceof Error ? error.message : String(error)}`;
        this.transcript.addNotice(message);
        const failedResult: CommandDispatchResult = {
          ok: false,
          kind: "prompt",
          message,
          parsed: parseCommandInput(rawInput),
        };
        this.onCommandResult?.(failedResult);
        this.renderNow();
        return failedResult;
      }
    }

    const result = await this.commandDispatcher.dispatch(rawInput);
    this.onCommandResult?.(result);
    if (!result.ok && result.message) {
      this.showOverlay(
        createTextOverlayComponent(
          {
            view: "error",
            title: "Command Error",
            data: result.message,
            rawInput,
          },
          this.themeManager.theme,
        ),
        { width: "80%" },
      );
    } else if (
      result.ok &&
      result.kind === "command" &&
      result.parsed.kind === "command"
    ) {
      const cmd = result.parsed;
      if (cmd.canonicalName === "/undo" && result.data) {
        const undo = result.data as { conversationId: string; restoredPrompt: string };
        this.switchConversation(Number(undo.conversationId) as ConversationId);
        this.editorBar.setText(undo.restoredPrompt);
      }
      if (cmd.canonicalName === "/reasoning" && cmd.args[0]) {
        const rawLevel = cmd.args[0].trim().toLowerCase();
        const normalized = rawLevel === "none" ? "off" : rawLevel;
        this.status = {
          ...this.status,
          thinkingLevel: normalized as NonNullable<HostStatusSnapshot["thinkingLevel"]>,
        };
        this.syncComponents();
      } else if (cmd.canonicalName === "/model" && cmd.args[0]) {
        this.status = {
          ...this.status,
          model: cmd.args[0],
        };
        this.syncComponents();
      } else if (cmd.canonicalName === "/role" && cmd.args[0]) {
        this.status = {
          ...this.status,
          role: cmd.args[0],
        };
        this.syncComponents();
      }

      if (
        result.message &&
        (cmd.canonicalName === "/undo" ||
          cmd.canonicalName === "/copy" ||
          cmd.canonicalName === "/export" ||
          cmd.canonicalName === "/steer" ||
          cmd.canonicalName === "/queue" ||
          cmd.canonicalName === "/reasoning" ||
          (cmd.canonicalName === "/model" && cmd.args.length > 0) ||
          (cmd.canonicalName === "/role" && cmd.args.length > 0) ||
          cmd.canonicalName === "/rsi" ||
          (cmd.canonicalName === "/harness" && cmd.args[0]?.toLowerCase() === "undo"))
      ) {
        this.transcript.addNotice(result.message);
      }
    }
    this.renderNow();
    return result;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;

    this.attachHostWatches();
    this.attachConfigListeners();
    this.attachInputListeners();

    if (this.watchConfig) {
      this.themeManager.startWatching(this.themeDebounceMs);
      this.keymapManager.startWatching(this.keymapDebounceMs);
    }

    this.syncComponents();
    this.mode = "main";
    this.mainScreen.start();
    this.mainScreen.renderNow(true);
  }

  stop(): void {
    if (!this.running) {
      return;
    }
    this.running = false;

    if (this.activeOverlay || this.mainScreen.hasOverlay()) {
      this.hideOverlay();
    }

    this.themeManager.stopWatching();
    this.keymapManager.stopWatching();

    this.statusWatch?.stop();
    this.statusWatch = undefined;
    this.taskGraphWatch?.stop();
    this.taskGraphWatch = undefined;
    this.conversationWatch?.stop();
    this.conversationWatch = undefined;

    this.unsubSlots?.();
    this.unsubSlots = undefined;
    this.unsubTheme?.();
    this.unsubTheme = undefined;
    this.unsubKeymap?.();
    this.unsubKeymap = undefined;
    this.unsubMainInput?.();
    this.unsubMainInput = undefined;
    this.unsubAltInput?.();
    this.unsubAltInput = undefined;

    if (this.mode === "alt") {
      this.activeDashboard?.dispose?.();
      this.activeDashboard = undefined;
      this.altScreen.setFocus(null);
      this.altScreen.stop({ preserveScreen: true });
      this.mode = "main";
    } else {
      this.mainScreen.stop({ preserveScreen: true });
    }
    this.emitProgramStatus({ state: "clear" });
  }

  enterAltScreen(options: AltScreenViewOptions = {}): void {
    this.activeDashboard?.dispose?.();
    this.activeDashboard = undefined;

    if (options.root) {
      if (isDashboardComponent(options.root)) {
        this.activeDashboard = options.root;
      }
      this.altScreen.setLayoutRoot(options.root);
      this.altScreen.setFocus(options.root);
    } else {
      this.altDashboard.configure(options);
      this.altScreen.setLayoutRoot(this.altDashboard);
      this.altScreen.setFocus(null);
    }

    if (this.mode === "alt") {
      if (this.running) {
        this.altScreen.invalidate();
        this.altScreen.renderNow(true);
      }
      return;
    }

    if (this.running) {
      this.savedMainRenderState = this.mainScreen.captureRenderState();
      this.mainScreen.stop({ preserveScreen: true });
    }

    this.mode = "alt";
    if (this.running) {
      this.altScreen.start();
      this.altScreen.renderNow(true);
    }
  }

  exitAltScreen(): void {
    if (this.mode !== "alt") {
      return;
    }

    this.activeDashboard?.dispose?.();
    this.activeDashboard = undefined;
    this.altScreen.setFocus(null);

    if (this.running) {
      this.altScreen.stop({ preserveScreen: true });
    }

    this.mode = "main";

    if (this.running) {
      if (this.savedMainRenderState) {
        this.mainScreen.restoreRenderState(this.savedMainRenderState);
        this.savedMainRenderState = undefined;
      }
      this.mainScreen.start();
      this.mainScreen.invalidate();
      this.mainScreen.renderNow();
    }
  }

  private getEffectiveHostClient(): HarsiHostClient {
    return (
      this.hostClient ??
      createFallbackHostClient(
        () => this.status,
        () => this.taskGraph,
        () => this.conversationId ?? this.conversation?.conversationId ?? (1 as ConversationId),
      )
    );
  }

  openWorkflowDashboard(): WorkflowDashboard {
    const dashboard = new WorkflowDashboard({
      hostClient: this.getEffectiveHostClient(),
      initialStatus: this.status,
      initialTaskGraph: this.taskGraph,
      initialTheme: this.themeManager.theme,
      onOpenCheckpoint: () => {
        this.exitAltScreen();
        this.openCheckpointModal();
      },
      onInvalidate: () => {
        this.renderNow();
      },
    });
    this.enterAltScreen({
      title: "Workflow & Task Graph",
      root: dashboard,
    });
    return dashboard;
  }

  openAgentsDashboard(): AgentsDashboard {
    const dashboard = new AgentsDashboard({
      hostClient: this.getEffectiveHostClient(),
      initialStatus: this.status,
      initialTaskGraph: this.taskGraph,
      initialTheme: this.themeManager.theme,
      onInvalidate: () => {
        this.renderNow();
      },
    });
    this.enterAltScreen({
      title: "Subagents Inspector",
      root: dashboard,
    });
    return dashboard;
  }

  openContextInspector(
    initialPreview?: ContextPreviewResult,
  ): ContextInspectorDashboard {
    const convId =
      this.conversationId ??
      this.conversation?.conversationId ??
      (1 as ConversationId);
    const dashboard = new ContextInspectorDashboard({
      hostClient: this.getEffectiveHostClient(),
      conversationId: convId,
      initialStatus: this.status,
      initialTheme: this.themeManager.theme,
      ...(initialPreview !== undefined ? { initialPreview } : {}),
      onInvalidate: () => {
        this.renderNow();
      },
    });
    this.enterAltScreen({
      title: "Context Inspector",
      root: dashboard,
    });
    return dashboard;
  }

  openSimInspector(options?: {
    readonly initialRecords?: readonly SimRecordSummary[];
    readonly initialDiff?: string;
  }): SimInspectorDashboard {
    const dashboard = new SimInspectorDashboard({
      hostClient: this.getEffectiveHostClient(),
      initialStatus: this.status,
      initialTheme: this.themeManager.theme,
      ...(options?.initialRecords !== undefined
        ? { initialRecords: options.initialRecords }
        : {}),
      ...(options?.initialDiff !== undefined
        ? { initialDiff: options.initialDiff }
        : {}),
      onInvalidate: () => {
        this.renderNow();
      },
    });
    this.enterAltScreen({
      title: "SIM & Harness Diff Inspector",
      root: dashboard,
    });
    return dashboard;
  }

  getActiveOverlayKind(): ActiveOverlayKind | undefined {
    return this.activeOverlay?.kind;
  }

  getActiveOverlayComponent(): OverlayLifecycleComponent | undefined {
    return this.activeOverlay?.component;
  }

  openThemePicker(): ThemePickerOverlay {
    const overlay = new ThemePickerOverlay({
      theme: this.themeManager.theme,
      onPreview: (theme) => this.themeManager.preview(theme),
      onCancel: (theme) => this.themeManager.preview(theme),
      onSelect: (name) => { saveThemeSelection(this.piHome, name); this.themeManager.preview(compileTheme(getBuiltinTheme(name)!, this.themeManager.theme.colorMode)); this.transcript.addNotice(`Theme -> ${name}`); },
      onClose: () => this.hideOverlay(), onInvalidate: () => this.renderNow(),
    });
    return this.openManagedOverlay("theme-picker", overlay, { width: "80%" });
  }

  openHelp(): HelpOverlay {
    const overlay = new HelpOverlay({ theme: this.themeManager.theme, bindings: this.keymapManager.result.bindings, onClose: () => this.hideOverlay(), onInvalidate: () => this.renderNow() });
    return this.openManagedOverlay("help", overlay, { width: "80%" });
  }

  openCommandPalette(initialQuery?: string): CommandPaletteOverlay {
    const initialModelIds = this.getPaletteModelIds();
    const overlay = new CommandPaletteOverlay({
      theme: this.themeManager.theme,
      index: this.autocomplete.getIndex(),
      models: initialModelIds,
      slots: this.slots,
      ...(initialQuery !== undefined ? { initialQuery } : {}),
      onExecute: (item) => {
        void this.submitInput(item.executeValue);
      },
      onClose: () => {
        if (this.activeOverlay?.component === overlay) {
          this.hideOverlay();
        }
      },
      onInvalidate: () => {
        this.renderNow();
      },
    });
    if (this.hostClient) {
      void this.refreshCustomModels().then(() => {
        if (this.activeOverlay?.component !== overlay) {
          return;
        }
        const nextModelIds = this.getPaletteModelIds();
        const changed =
          nextModelIds.length !== initialModelIds.length ||
          nextModelIds.some((id, idx) => id !== initialModelIds[idx]);
        if (changed) {
          overlay.setModels(nextModelIds);
          overlay.setItems(
            buildCommandPaletteItems({
              index: this.autocomplete.getIndex(),
              models: nextModelIds,
              slots: this.slots,
            }),
          );
        }
      });
    }
    return this.openManagedOverlay("command-palette", overlay, { width: "80%" });
  }

  openModelSwitcher(): ModelSwitcherOverlay {
    const overlay = new ModelSwitcherOverlay({
      theme: this.themeManager.theme,
      ...(this.hostClient ? { hostClient: this.hostClient } : {}),
      currentModel: this.status.model,
      ...(this.initialModels ? { models: this.initialModels } : {}),
      onSelect: (entry) => {
        this.status = {
          ...this.status,
          model: entry.id,
          modelProfile: entry.profile,
        };
        this.transcript.addNotice(`Switched model to ${entry.id}`);
        this.hideOverlay();
        this.syncComponents();
        this.renderNow();
      },
      onClose: () => {
        this.hideOverlay();
      },
      onInvalidate: () => {
        this.renderNow();
      },
    });
    if (this.hostClient) {
      void overlay.refreshFromHost();
    }
    return this.openManagedOverlay("model-switcher", overlay, { width: "82%" });
  }

  private switchConversation(id: ConversationId): void {
    void this.conversationWatch?.stop();
    this.conversationId = id;
    this.conversation = undefined;
    this.transcript.clearSession();
    this.transcript.addNotice(`Switched to session ${String(id)}`);
    if (this.hostClient) {
      this.conversationWatch = this.hostClient.watchConversation(id, (update) => {
        if (this.conversationId === id) this.updateConversation(update);
      });
      if (this.conversationWatch.value) this.conversation = this.conversationWatch.value;
    }
    this.syncComponents();
    this.renderNow();
  }

  openSessionsOverlay(): SessionsOverlay {
    const host = this.hostClient;
    const overlay = new SessionsOverlay({
      theme: this.themeManager.theme,
      list: async () => {
        if (!host?.listSessions) throw new Error("Session listing is unavailable");
        return host.listSessions();
      },
      onSelect: async (session) => {
        if (!host?.switchSession) throw new Error("Session switching is unavailable");
        const result = await host.switchSession(session.id);
        this.hideOverlay();
        this.switchConversation(result.conversationId);
      },
      onClose: () => this.hideOverlay(),
      onInvalidate: () => this.renderNow(),
    });
    void overlay.refresh();
    return this.openManagedOverlay("sessions", overlay, { width: "85%" });
  }

  openRoleSwitcher(): RoleSwitcherOverlay {
    const overlay = new RoleSwitcherOverlay({
      theme: this.themeManager.theme,
      ...(this.hostClient ? { hostClient: this.hostClient } : {}),
      currentRole: this.status.role,
      piHome: this.piHome,
      repoDir: this.workspaceRoot,
      onSelect: (role) => {
        this.status = {
          ...this.status,
          role: role.name,
        };
        this.transcript.addNotice(`Switched role to ${role.name}`);
        this.hideOverlay();
        this.syncComponents();
        this.renderNow();
      },
      onClose: () => {
        this.hideOverlay();
      },
      onInvalidate: () => {
        this.renderNow();
      },
    });
    void overlay.refreshFromDisk({
      piHome: this.piHome,
      repoDir: this.workspaceRoot,
    });
    return this.openManagedOverlay("role-switcher", overlay, { width: "85%" });
  }

  openCheckpointModal(): CheckpointModal {
    const modal = new CheckpointModal({
      theme: this.themeManager.theme,
      ...(this.hostClient ? { hostClient: this.hostClient } : {}),
      taskGraph: this.taskGraph,
      onResolve: (event) => {
        this.taskGraph = {
          nodes: this.taskGraph.nodes.map((node) => {
            const metaRun = node.metadata?.runId;
            const metaStep = node.metadata?.stepKey;
            const matchesMeta =
              metaRun === event.runId && metaStep === event.stepKey;
            const matchesId =
              node.id === `${event.runId}:${event.stepKey}` ||
              node.id === event.runId;
            if (!matchesMeta && !matchesId) {
              return node;
            }
            return {
              ...node,
              status: event.decision === "reject" ? "failed" : "completed",
            };
          }),
        };
        this.syncComponents();
        if (modal.getCheckpoints().length === 0) {
          this.hideOverlay();
        } else {
          this.renderNow();
        }
      },
      onDefer: () => {
        this.hideOverlay();
      },
      onClose: () => {
        this.hideOverlay();
      },
      onInvalidate: () => {
        this.renderNow();
      },
    });
    return this.openManagedOverlay("checkpoint-modal", modal, { width: "86%" });
  }

  openCustomProviderDrawer(
    initialData?: Readonly<Record<string, unknown>>,
  ): CustomProviderDrawer {
    const drawer = new CustomProviderDrawer({
      theme: this.themeManager.theme,
      ...(this.hostClient ? { hostClient: this.hostClient } : {}),
      ...(initialData ? { initialData } : {}),
      onProvidersChanged: async () => {
        await this.refreshAutocompleteIndex();
      },
      onClose: () => {
        this.hideOverlay();
      },
      onInvalidate: () => {
        this.renderNow();
      },
    });
    if (!initialData && this.hostClient) {
      void drawer.refreshFromHost();
    }
    return this.openManagedOverlay("custom-provider", drawer, { width: "90%" });
  }

  openSkillsDrawer(
    initialData?: Readonly<Record<string, unknown>>,
  ): SkillsDrawer {
    const drawer = new SkillsDrawer({
      theme: this.themeManager.theme,
      ...(this.hostClient ? { hostClient: this.hostClient } : {}),
      ...(initialData ? { initialData } : {}),
      onInsertSkill: (slug) => {
        const token = `/skill:${slug}`;
        const existing = this.editorBar.getText();
        const nextText =
          existing.trim().length === 0
            ? `${token} `
            : existing.endsWith(" ")
              ? `${existing}${token} `
              : `${existing} ${token} `;
        this.editorBar.setText(nextText);
        this.focusEditor();
      },
      onSkillsChanged: async () => {
        await this.refreshAutocompleteIndex();
      },
      onClose: () => {
        this.hideOverlay();
      },
      onInvalidate: () => {
        this.renderNow();
      },
    });
    if (!initialData && this.hostClient) {
      void drawer.refreshFromHost();
    }
    return this.openManagedOverlay("skills", drawer, { width: "90%" });
  }

  private openManagedOverlay<T extends OverlayLifecycleComponent>(
    kind: ActiveOverlayKind,
    component: T,
    options?: OverlayOptions,
  ): T {
    if (this.activeOverlay || this.mainScreen.hasOverlay()) {
      this.closeOverlayInternal(false);
    }
    const handle = this.mainScreen.showOverlay(component, options);
    this.activeOverlay = {
      kind,
      component,
      handle,
    };
    if (this.running && this.mode === "main") {
      this.mainScreen.renderNow();
    }
    return component;
  }

  private closeOverlayInternal(shouldRender: boolean): void {
    const current = this.activeOverlay;
    this.activeOverlay = undefined;
    current?.component.dispose?.();
    if (this.mainScreen.hasOverlay()) {
      this.mainScreen.hideOverlay();
    }
    if (shouldRender && this.running && this.mode === "main") {
      this.mainScreen.renderNow();
    }
  }

  showOverlay(
    component: Component,
    options?: OverlayOptions,
  ): OverlayHandle {
    this.openManagedOverlay(
      "custom",
      component as OverlayLifecycleComponent,
      options,
    );
    return this.activeOverlay!.handle;
  }

  hideOverlay(): void {
    this.closeOverlayInternal(true);
  }

  updateStatus(nextStatus: HostStatusSnapshot): void {
    this.status = nextStatus;
    this.processStatusToasts(nextStatus);
    this.syncComponents();
    this.renderNow();
  }

  updateTaskGraph(nextTaskGraph: HostTaskGraphSnapshot): void {
    this.taskGraph = nextTaskGraph;
    this.processTaskGraphToasts(nextTaskGraph);
    this.syncComponents();
    this.renderNow();
  }

  updateConversation(nextConversation: HostConversationUpdate): void {
    this.conversation = nextConversation;
    this.syncComponents();
    this.renderNow();
  }

  reloadTheme(): ThemeLoadResult {
    const result = this.themeManager.reload();
    return result;
  }

  reloadKeymap(): KeymapLoadResult {
    const result = this.keymapManager.reload();
    return result;
  }

  renderNow(force = false): void {
    if (!this.running || this.isRendering) {
      return;
    }
    this.isRendering = true;
    try {
      if (this.mode === "alt") {
        this.altScreen.invalidate();
        this.altScreen.renderNow(force);
      } else {
        this.mainScreen.invalidate();
        this.mainScreen.renderNow(force);
      }
    } finally {
      this.isRendering = false;
    }
  }

  private seedBaselineTaskGraph(graph: HostTaskGraphSnapshot): void {
    const waitingKeys = new Set<string>();
    for (const node of graph.nodes) {
      if (
        isRefineTaskNode(node) &&
        (node.status === "completed" || node.status === "failed")
      ) {
        this.notifiedRefineTaskIds.add(node.id);
      }
    }
    for (const cp of extractPendingCheckpointsFromTaskGraph(graph)) {
      waitingKeys.add(`${cp.runId}\0${cp.stepKey}`);
    }
    this.activeWaitingCheckpointKeys = waitingKeys;
  }

  private processStatusToasts(nextStatus: HostStatusSnapshot): void {
    if (!this.hasSeenStatusUpdate) {
      this.hasSeenStatusUpdate = true;
      this.lastAccountedOverlayCount = nextStatus.sessionOverlayCount;
      this.pendingOverlayBumpFromRefine = 0;
      this.deferredOverlayDeltaDuringActiveRefine = 0;
      return;
    }
    const delta = nextStatus.sessionOverlayCount - this.lastAccountedOverlayCount;
    this.lastAccountedOverlayCount = nextStatus.sessionOverlayCount;
    if (delta < 0) {
      // Undo/restore decreased overlays; clear any pending refine bump credit.
      this.pendingOverlayBumpFromRefine = 0;
      this.deferredOverlayDeltaDuringActiveRefine = 0;
      return;
    }
    if (delta === 0) {
      return;
    }
    const absorbed = Math.min(delta, this.pendingOverlayBumpFromRefine);
    this.pendingOverlayBumpFromRefine -= absorbed;
    const remainingDelta = delta - absorbed;
    if (remainingDelta <= 0) {
      return;
    }

    const hasActiveRefine = this.taskGraph.nodes.some(
      (n) => isRefineTaskNode(n) && (n.status === "running" || n.status === "pending"),
    );
    if (hasActiveRefine) {
      // Defer generic overlay toast until active refine tasks settle so status-first
      // delivery neither duplicates nor suppresses a refine task's specific toast.
      this.deferredOverlayDeltaDuringActiveRefine += remainingDelta;
      return;
    }

    this.emitGenericOverlayNotice(remainingDelta);
  }

  private emitGenericOverlayNotice(delta: number): void {
    this.nextOverlayNoticeSeq += 1;
    const noteLabel = delta === 1 ? "session note" : "session notes";
    this.transcript.addNotice(
      `Background refine.run() completed — +${delta} ${noteLabel} active (/harness diff)`,
      `refine-overlay:${this.nextOverlayNoticeSeq}`,
    );
  }

  private processTaskGraphToasts(nextTaskGraph: HostTaskGraphSnapshot): void {
    for (const node of nextTaskGraph.nodes) {
      if (!isRefineTaskNode(node)) {
        continue;
      }
      if (node.status !== "completed" && node.status !== "failed") {
        continue;
      }
      if (this.notifiedRefineTaskIds.has(node.id)) {
        continue;
      }
      this.notifiedRefineTaskIds.add(node.id);

      if (node.status === "failed") {
        const reason = extractRefineFailureReason(node);
        this.transcript.addNotice(
          reason
            ? `Background refine.run() failed: ${reason}`
            : "Background refine.run() failed",
          `refine:${node.id}`,
        );
        continue;
      }

      const rejectedReason =
        typeof node.metadata?.rejectedReason === "string" &&
        node.metadata.rejectedReason.trim().length > 0
          ? node.metadata.rejectedReason.trim()
          : undefined;
      if (rejectedReason || node.metadata?.applied === false) {
        this.transcript.addNotice(
          rejectedReason
            ? `Background refine.run() completed — no overlay (${rejectedReason})`
            : "Background refine.run() completed — no overlay applied",
          `refine:${node.id}`,
        );
        continue;
      }

      if (this.deferredOverlayDeltaDuringActiveRefine > 0) {
        this.deferredOverlayDeltaDuringActiveRefine -= 1;
      } else {
        this.pendingOverlayBumpFromRefine += 1;
      }
      const overlayKey = extractRefineOverlayKey(node);
      if (overlayKey) {
        this.transcript.addNotice(
          `Background refine.run() completed — overlay ${overlayKey} active (/harness diff)`,
          `refine:${node.id}`,
        );
      } else if (this.status.sessionOverlayCount > 0) {
        const noteLabel =
          this.status.sessionOverlayCount === 1 ? "session note" : "session notes";
        this.transcript.addNotice(
          `Background refine.run() completed — ${this.status.sessionOverlayCount} ${noteLabel} active (/harness diff)`,
          `refine:${node.id}`,
        );
      } else {
        this.transcript.addNotice(
          "Background refine.run() completed (/harness diff)",
          `refine:${node.id}`,
        );
      }
    }

    const stillHasActiveRefine = nextTaskGraph.nodes.some(
      (n) => isRefineTaskNode(n) && (n.status === "running" || n.status === "pending"),
    );
    if (!stillHasActiveRefine && this.deferredOverlayDeltaDuringActiveRefine > 0) {
      const unaccounted = this.deferredOverlayDeltaDuringActiveRefine;
      this.deferredOverlayDeltaDuringActiveRefine = 0;
      this.emitGenericOverlayNotice(unaccounted);
    }

    const currentWaitingKeys = new Set<string>();
    for (const cp of extractPendingCheckpointsFromTaskGraph(nextTaskGraph)) {
      const dedupeKey = `${cp.runId}\0${cp.stepKey}`;
      currentWaitingKeys.add(dedupeKey);
      if (this.activeWaitingCheckpointKeys.has(dedupeKey)) {
        continue;
      }
      this.nextCheckpointNoticeSeq += 1;
      const name = (cp.label ?? "").trim() || cp.stepKey;
      const text =
        name.length > 0
          ? `Checkpoint waiting: ${name} — press Ctrl+K to review`
          : "Checkpoint waiting — press Ctrl+K to review";
      this.transcript.addNotice(
        text,
        `checkpoint:${cp.runId}:${cp.stepKey}:${this.nextCheckpointNoticeSeq}`,
      );
    }
    this.activeWaitingCheckpointKeys = currentWaitingKeys;
  }

  private collectConfigDiagnostics(): readonly string[] {
    return [
      ...this.themeManager.diagnostics,
      ...this.keymapManager.diagnostics,
    ];
  }

  private getTelemetrySkills(): readonly TelemetrySkillEntry[] {
    const index = this.autocomplete.getIndex();
    const scopes = this.autocomplete.getSkillScopes();
    return index.skills.map((slug) => ({
      slug,
      ...(scopes[slug] ? { scope: scopes[slug] } : {}),
    }));
  }

  private countActiveWorkflows(): number {
    let count = 0;
    for (const node of this.taskGraph.nodes) {
      if (
        node.kind !== "checkpoint" &&
        (node.status === "running" || node.status === "pending")
      ) {
        count += 1;
      }
    }
    return count;
  }

  private syncDockState(railExpanded: boolean): void {
    this.headerBar.update({ railExpanded });
    this.statusFooter.update({ railExpanded });
    this.editorBar.setDockState({
      contextTokens: this.status.contextTokens,
      overlayCount: this.status.sessionOverlayCount,
      modifiedFileCount: this.status.modifiedFiles?.length ?? 0,
      workflowCount: this.countActiveWorkflows(),
      checkpointCount: countPendingCheckpoints(this.taskGraph),
      railExpanded,
      ...(this.status.thinkingLevel !== undefined
        ? { thinkingLevel: this.status.thinkingLevel }
        : {}),
      ...(this.status.queuedPromptCount !== undefined
        ? { queuedPromptCount: this.status.queuedPromptCount }
        : {}),
      isWorking: this.conversation?.isWorking === true,
    });
  }

  private syncComponents(): void {
    const theme = this.themeManager.theme;
    const extraDiagnostics = this.collectConfigDiagnostics();
    const workspaceLabel = formatWorkspaceLabel(this.workspaceRoot);
    const railExpanded =
      this.railOpen && this.terminal.columns >= TELEMETRY_RAIL_MIN_TERMINAL_WIDTH;

    this.headerBar.update({
      status: this.status,
      taskGraph: this.taskGraph,
      theme,
      extraDiagnostics,
      ...(workspaceLabel ? { workspaceLabel } : {}),
      railExpanded,
      showDivider: true,
    });
    this.statusFooter.update({
      status: this.status,
      taskGraph: this.taskGraph,
      theme,
      extraDiagnostics,
      railExpanded,
    });
    this.transcript.update({
      status: this.status,
      theme,
      ...(this.conversation !== undefined
        ? { conversation: this.conversation }
        : {}),
    });
    this.editorBar.setTheme(theme);
    this.syncDockState(railExpanded);
    this.telemetryRail.setStatus(this.status);
    this.telemetryRail.setTaskGraph(this.taskGraph);
    this.telemetryRail.setTheme(theme);
    this.telemetryRail.setSkills(this.getTelemetrySkills());
    this.altDashboard.update({
      status: this.status,
      taskGraph: this.taskGraph,
      theme,
    });
    if (this.activeDashboard) {
      this.activeDashboard.setTheme?.(theme);
      this.activeDashboard.updateStatus?.(this.status);
      this.activeDashboard.updateTaskGraph?.(this.taskGraph);
    }
    if (this.activeOverlay) {
      this.activeOverlay.component.setTheme?.(theme);
      if (
        this.activeOverlay.kind === "checkpoint-modal" &&
        this.activeOverlay.component instanceof CheckpointModal
      ) {
        this.activeOverlay.component.updateFromTaskGraph(this.taskGraph);
      }
    }

    this.syncProgramStatus();
  }

  private emitProgramStatus(status: {
    readonly state: "idle" | "working" | "blocked" | "done" | "error" | "clear";
    readonly app?: string;
    readonly kind?: "permission" | "question" | "auth";
    readonly message?: string;
  }): void {
    if (isProgramStatusDisabled()) {
      return;
    }
    const key = `${status.state}:${status.kind ?? ""}:${status.message ?? ""}`;
    if (key === this.lastProgramStatusKey) {
      return;
    }
    this.lastProgramStatusKey = key;
    this.terminal.setProgramStatus?.(status);
    void reportLegacyHerdrSocket(status);
  }

  private syncProgramStatus(): void {
    if (!this.running) {
      return;
    }
    const pendingCheckpoint = this.taskGraph.nodes.find((n) => n.status === "waiting_checkpoint");
    const hasPendingCheckpoint =
      this.activeOverlay?.kind === "checkpoint-modal" || Boolean(pendingCheckpoint);
    if (hasPendingCheckpoint) {
      this.emitProgramStatus({
        state: "blocked",
        app: "harsi",
        kind: "permission",
        message: pendingCheckpoint?.label ?? "Awaiting checkpoint approval",
      });
      return;
    }
    if (this.conversation?.turnError) {
      this.wasWorkingForStatus = false;
      this.emitProgramStatus({
        state: "error",
        app: "harsi",
        message: this.conversation.turnError.split(/\r?\n/, 1)[0] ?? "Turn error",
      });
      return;
    }
    const isWorking =
      this.conversation?.isWorking === true ||
      Boolean(this.conversation?.streamingText) ||
      (this.conversation?.nestedTools.some((t) => t.status === "running") ?? false);
    if (isWorking) {
      this.wasWorkingForStatus = true;
      this.emitProgramStatus({
        state: "working",
        app: "harsi",
        message: formatCompactStatusMessage({
          role: this.status.role,
          model: this.status.model,
          contextTokens: this.status.contextTokens,
          usageUsd: this.status.usageUsd,
        }),
      });
      return;
    }
    if (this.wasWorkingForStatus && (this.conversation?.entries.length ?? 0) > 0) {
      this.wasWorkingForStatus = false;
      this.emitProgramStatus({
        state: "done",
        app: "harsi",
        message: formatCompactStatusMessage({
          role: this.status.role,
          model: this.status.model,
          contextTokens: this.status.contextTokens,
          usageUsd: this.status.usageUsd,
        }),
      });
      return;
    }
    this.wasWorkingForStatus = false;
    this.emitProgramStatus({
      state: "idle",
      app: "harsi",
    });
  }

  private attachHostWatches(): void {
    if (!this.hostClient) {
      return;
    }

    // HostClient watches are already started inside host-client-impl; do not call .start() again.
    this.statusWatch = this.hostClient.watchStatus((snapshot) => {
      this.updateStatus(snapshot);
    });
    if (this.statusWatch.value !== undefined) {
      this.status = this.statusWatch.value;
      this.lastAccountedOverlayCount = this.status.sessionOverlayCount;
    }

    this.taskGraphWatch = this.hostClient.watchTaskGraph((snapshot) => {
      this.updateTaskGraph(snapshot);
    });
    if (this.taskGraphWatch.value !== undefined) {
      this.taskGraph = this.taskGraphWatch.value;
      this.seedBaselineTaskGraph(this.taskGraph);
    }

    if (this.conversationId !== undefined) {
      const watchedId = this.conversationId;
      this.conversationWatch = this.hostClient.watchConversation(
        watchedId,
        (update) => {
          if (this.conversationId === watchedId) this.updateConversation(update);
        },
      );
      if (this.conversationWatch.value !== undefined) {
        this.conversation = this.conversationWatch.value;
      }
    }

    void this.refreshAutocompleteIndex();
  }

  private attachConfigListeners(): void {
    this.unsubSlots = this.slots.onChange(() => {
      this.autocomplete.rebuildIndex();
      this.syncComponents();
      this.renderNow();
    });

    this.unsubTheme = this.themeManager.onReload((result) => {
      this.syncComponents();
      this.renderNow();
      this.onThemeReloadCallback?.(result);
    });

    this.unsubKeymap = this.keymapManager.onReload((result) => {
      this.syncComponents();
      this.renderNow();
      this.onKeymapReloadCallback?.(result);
    });
  }

  private attachInputListeners(): void {
    this.unsubMainInput = this.mainScreen.addInputListener((data) => {
      const scope: KeyScope = this.mainScreen.hasOverlay()
        ? "overlay"
        : this.mainScope;
      if (isCtrlC(data) && this.onExitCallback) {
        this.onExitCallback();
        return { consume: true };
      }
      const action = this.keymapManager.resolveAction(data, scope);

      if (scope === "overlay") {
        if (action === "overlay.dismiss" || isEscapeKey(data)) {
          if (this.activeOverlay?.component.handleEscape?.()) {
            this.renderNow();
            return { consume: true };
          }
          this.hideOverlay();
          return { consume: true };
        }
        if (action) {
          const handled = this.onAction?.({
            action,
            mode: "main",
            scope,
            rawInput: data,
          });
          if (handled) {
            return { consume: true };
          }
          if (action === "palette.open") {
            this.openCommandPalette();
            return { consume: true };
          }
          if (action === "checkpoint.open") {
            this.openCheckpointModal();
            return { consume: true };
          }
        }
        if (isCtrlM(data)) {
          this.openModelSwitcher();
          return { consume: true };
        }
        if (isCtrlR(data)) {
          this.openRoleSwitcher();
          return { consume: true };
        }
        if (isCtrlW(data)) {
          this.hideOverlay();
          this.openWorkflowDashboard();
          return { consume: true };
        }
        if (isCtrlA(data)) {
          this.hideOverlay();
          this.openAgentsDashboard();
          return { consume: true };
        }
        return undefined;
      }

      if (scope === "editor" && data === "?" && this.editorBar.getText() === "" && !this.editorBar.isAutocompleteOpen()) {
        this.openHelp();
        return { consume: true };
      }
      if (!this.editorBar.isAutocompleteOpen() && action === "cycleRole") {
        const roles = ["developer", "scout", "reviewer"];
        const role = roles[(roles.indexOf(this.status.role) + 1) % roles.length]!;
        this.status = { ...this.status, role };
        this.transcript.addNotice(`Role -> ${role}`);
        this.syncComponents();
        this.renderNow();
        void this.hostClient?.switchRole(role).catch((error: unknown) => {
          this.transcript.addNotice(`Failed to switch role: ${String(error)}`);
          this.renderNow();
        });
        return { consume: true };
      }
      if (!this.editorBar.isAutocompleteOpen() && action === "cycleReasoning") {
        const levels = ["off", "low", "medium", "high", "xhigh"] as const;
        const level = levels[(levels.findIndex((item) => item === (this.status.thinkingLevel ?? "off")) + 1) % levels.length]!;
        this.status = { ...this.status, thinkingLevel: level };
        this.transcript.addNotice(`Reasoning -> ${level}`);
        this.syncComponents();
        this.renderNow();
        void this.hostClient?.setThinkingLevel?.(level).catch((error: unknown) => {
          this.transcript.addNotice(`Failed to set reasoning: ${String(error)}`);
          this.renderNow();
        });
        return { consume: true };
      }

      if (scope === "replCard") {
        if (action) {
          const handled = this.onAction?.({
            action,
            mode: "main",
            scope,
            rawInput: data,
          });
          if (handled) {
            return { consume: true };
          }
        }
        if (action === "repl.togglePython" || data === "\r" || data === "\n") {
          if (this.transcript.toggleFocusedCardMode("python")) {
            this.renderNow();
          }
          return { consume: true };
        }
        if (action === "repl.toggleDiff") {
          if (this.transcript.toggleFocusedCardMode("diff")) {
            this.renderNow();
          }
          return { consume: true };
        }
        if (action === "repl.toggleSpillover") {
          if (this.transcript.toggleFocusedCardMode("spillover")) {
            this.renderNow();
          }
          return { consume: true };
        }
        if (data === "\x1b" || action === "overlay.dismiss") {
          this.focusEditor();
          return { consume: true };
        }
        if (data === "\x1b[A" || data === "k") {
          this.transcript.focusPreviousCard();
          this.renderNow();
          return { consume: true };
        }
        if (data === "\x1b[B" || data === "j") {
          this.transcript.focusNextCard();
          this.renderNow();
          return { consume: true };
        }
        if (action === "palette.open") {
          this.openCommandPalette();
          return { consume: true };
        }
        if (action === "checkpoint.open") {
          this.openCheckpointModal();
          return { consume: true };
        }
        if (action === "toggleTelemetryRail") {
          this.toggleTelemetryRail();
          return { consume: true };
        }
        if (isCtrlM(data)) {
          this.openModelSwitcher();
          return { consume: true };
        }
        if (isCtrlR(data)) {
          this.openRoleSwitcher();
          return { consume: true };
        }
        if (isCtrlW(data)) {
          this.openWorkflowDashboard();
          return { consume: true };
        }
        if (isCtrlA(data)) {
          this.openAgentsDashboard();
          return { consume: true };
        }
        return undefined;
      }

      if (
        isEscapeKey(data) &&
        !this.editorBar.isAutocompleteOpen() &&
        this.conversation?.isWorking
      ) {
        this.transcript.addNotice("Stopping agent…");
        this.renderNow();
        if (this.hostClient?.abortActiveRun) {
          void this.hostClient.abortActiveRun().catch(() => undefined);
        }
        return { consume: true };
      }

      if (action) {
        const handled = this.onAction?.({
          action,
          mode: "main",
          scope,
          rawInput: data,
        });
        if (handled) {
          return { consume: true };
        }
      }
      if (action === "palette.open") {
        this.openCommandPalette();
        return { consume: true };
      }
      if (action === "checkpoint.open") {
        this.openCheckpointModal();
        return { consume: true };
      }
      if (action === "toggleTelemetryRail") {
        this.toggleTelemetryRail();
        return { consume: true };
      }
      if (isCtrlM(data)) {
        this.openModelSwitcher();
        return { consume: true };
      }
      if (isCtrlR(data)) {
        this.openRoleSwitcher();
        return { consume: true };
      }
      if (isCtrlW(data)) {
        this.openWorkflowDashboard();
        return { consume: true };
      }
      if (isCtrlA(data)) {
        this.openAgentsDashboard();
        return { consume: true };
      }
      return undefined;
    });

    this.unsubAltInput = this.altScreen.addInputListener((data) => {
      if (isCtrlC(data) && this.onExitCallback) {
        this.onExitCallback();
        return { consume: true };
      }
      const scope: KeyScope = "dashboard";
      const action = this.keymapManager.resolveAction(data, scope);
      if (action === "overlay.dismiss" || isEscapeKey(data)) {
        if (this.activeDashboard?.handleEscape?.()) {
          this.renderNow();
          return { consume: true };
        }
        this.exitAltScreen();
        return { consume: true };
      }
      if (isCtrlW(data)) {
        this.openWorkflowDashboard();
        return { consume: true };
      }
      if (isCtrlA(data)) {
        this.openAgentsDashboard();
        return { consume: true };
      }
      if (!action) {
        return undefined;
      }
      const handled = this.onAction?.({
        action,
        mode: "alt",
        scope,
        rawInput: data,
      });
      return handled ? { consume: true } : undefined;
    });
  }
}
