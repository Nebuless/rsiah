import os from "node:os";
import path from "node:path";
import type {
  AutocompleteIndex,
  ConversationId,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  WatchHandle,
} from "@harsi/core";
import {
  CommandDispatcher,
  type CommandDispatchResult,
  type CommandViewHooks,
  type CommandViewOpenRequest,
} from "./commands/handlers.js";
import { AutocompleteEngine } from "./components/autocomplete.js";
import { EditorBar } from "./components/editor-bar.js";
import {
  HeaderPillBar,
  StatusFooter,
  createDefaultHostStatus,
  createEmptyTaskGraph,
} from "./components/status-footer.js";
import { TranscriptView } from "./components/transcript.js";
import type { HarsiKeyAction, KeyScope } from "./keymap/defaults.js";
import {
  DEFAULT_KEYMAP_DEBOUNCE_MS,
  KeymapManager,
  type KeymapLoadResult,
} from "./keymap/loader.js";
import { TuiSlotRegistry } from "./slots/registry.js";
import type { BuiltinThemeName } from "./theme/defaults.js";
import {
  DEFAULT_THEME_DEBOUNCE_MS,
  ThemeManager,
  type ResolvedTheme,
  type ThemeLoadResult,
} from "./theme/loader.js";
import {
  Container,
  ProcessTerminal,
  TuiAltScreen,
  TuiMainScreen,
  truncateToWidth,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type Terminal,
  type TerminalColorMode,
  type TuiMainScreenRenderState,
} from "./tui-adapter.js";

export type TuiScreenMode = "main" | "alt";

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
  readonly viewHooks?: CommandViewHooks;
  readonly onCommandResult?: (result: CommandDispatchResult) => void;
  readonly onAction?: (event: KeyActionEvent) => boolean | void;
  readonly onThemeReload?: (result: ThemeLoadResult) => void;
  readonly onKeymapReload?: (result: KeymapLoadResult) => void;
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

  private readonly hostClient: HarsiHostClient | undefined;
  private readonly conversationId: ConversationId | undefined;
  private readonly watchConfig: boolean;
  private readonly themeDebounceMs: number;
  private readonly keymapDebounceMs: number;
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

  private readonly headerBar: HeaderPillBar;
  private readonly transcript: TranscriptView;
  private readonly editorBar: EditorBar;
  private readonly commandDispatcher: CommandDispatcher;
  private readonly statusFooter: StatusFooter;
  private readonly altDashboard: AltScreenDashboard;
  private readonly mainRoot: Container;

  private mode: TuiScreenMode = "main";
  private mainScope: KeyScope = "editor";
  private running = false;
  private savedMainRenderState: TuiMainScreenRenderState | undefined;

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
    this.piHome = options.piHome ?? path.join(os.homedir(), ".pi");
    this.hostClient = options.hostClient;
    this.conversationId = options.conversationId;
    this.terminal = options.terminal ?? new ProcessTerminal();
    this.slots = options.slots ?? new TuiSlotRegistry();
    this.watchConfig = options.watchConfig ?? true;
    this.themeDebounceMs = options.themeDebounceMs ?? DEFAULT_THEME_DEBOUNCE_MS;
    this.keymapDebounceMs =
      options.keymapDebounceMs ?? DEFAULT_KEYMAP_DEBOUNCE_MS;
    this.onCommandResult = options.onCommandResult;
    this.onAction = options.onAction;
    this.onThemeReloadCallback = options.onThemeReload;
    this.onKeymapReloadCallback = options.onKeymapReload;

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
      viewHooks,
    });

    const chromeState = {
      status: this.status,
      taskGraph: this.taskGraph,
      theme: this.themeManager.theme,
      extraDiagnostics: this.collectConfigDiagnostics(),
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
    this.editorBar = new EditorBar({
      tui: this.mainScreen,
      theme: this.themeManager.theme,
      autocomplete: this.autocomplete,
      onSubmit: async (rawInput) => {
        await this.submitInput(rawInput);
      },
    });
    this.statusFooter = new StatusFooter(chromeState, this.slots);
    this.altDashboard = new AltScreenDashboard(
      this.status,
      this.taskGraph,
      this.themeManager.theme,
    );

    this.mainRoot = new Container();
    this.mainRoot.addChild(this.headerBar);
    this.mainRoot.addChild(this.transcript);
    this.mainRoot.addChild(this.editorBar);
    this.mainRoot.addChild(this.statusFooter);
    this.mainScreen.addChild(this.mainRoot);
    this.mainScreen.setFocus(this.editorBar);
    this.altScreen.setLayoutRoot(this.altDashboard);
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
      const index = await this.hostClient.getAutocompleteIndex();
      this.autocomplete.setIndex(index);
    } catch {
      // Non-fatal: keep existing index when host refresh fails.
    }
  }

  async submitInput(rawInput: string): Promise<CommandDispatchResult> {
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
      this.altScreen.stop({ preserveScreen: true });
      this.mode = "main";
    } else {
      this.mainScreen.stop({ preserveScreen: true });
    }
  }

  enterAltScreen(options: AltScreenViewOptions = {}): void {
    if (options.root) {
      this.altScreen.setLayoutRoot(options.root);
    } else {
      this.altDashboard.configure(options);
      this.altScreen.setLayoutRoot(this.altDashboard);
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

  showOverlay(
    component: Component,
    options?: OverlayOptions,
  ): OverlayHandle {
    return this.mainScreen.showOverlay(component, options);
  }

  hideOverlay(): void {
    this.mainScreen.hideOverlay();
    if (this.running && this.mode === "main") {
      this.mainScreen.renderNow();
    }
  }

  updateStatus(nextStatus: HostStatusSnapshot): void {
    this.status = nextStatus;
    this.syncComponents();
    this.renderNow();
  }

  updateTaskGraph(nextTaskGraph: HostTaskGraphSnapshot): void {
    this.taskGraph = nextTaskGraph;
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
    if (!this.running) {
      return;
    }
    if (this.mode === "alt") {
      this.altScreen.invalidate();
      this.altScreen.renderNow(force);
    } else {
      this.mainScreen.invalidate();
      this.mainScreen.renderNow(force);
    }
  }

  private collectConfigDiagnostics(): readonly string[] {
    return [
      ...this.themeManager.diagnostics,
      ...this.keymapManager.diagnostics,
    ];
  }

  private syncComponents(): void {
    const theme = this.themeManager.theme;
    const extraDiagnostics = this.collectConfigDiagnostics();

    this.headerBar.update({
      status: this.status,
      taskGraph: this.taskGraph,
      theme,
      extraDiagnostics,
    });
    this.statusFooter.update({
      status: this.status,
      taskGraph: this.taskGraph,
      theme,
      extraDiagnostics,
    });
    this.transcript.update({
      status: this.status,
      theme,
      ...(this.conversation !== undefined
        ? { conversation: this.conversation }
        : {}),
    });
    this.editorBar.setTheme(theme);
    this.altDashboard.update({
      status: this.status,
      taskGraph: this.taskGraph,
      theme,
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
    }

    this.taskGraphWatch = this.hostClient.watchTaskGraph((snapshot) => {
      this.updateTaskGraph(snapshot);
    });
    if (this.taskGraphWatch.value !== undefined) {
      this.taskGraph = this.taskGraphWatch.value;
    }

    if (this.conversationId !== undefined) {
      this.conversationWatch = this.hostClient.watchConversation(
        this.conversationId,
        (update) => {
          this.updateConversation(update);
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
      const action = this.keymapManager.resolveAction(data, scope);

      if (scope === "overlay") {
        if (action === "overlay.dismiss") {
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
          return handled ? { consume: true } : undefined;
        }
        return undefined;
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
        return undefined;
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
      return undefined;
    });

    this.unsubAltInput = this.altScreen.addInputListener((data) => {
      const scope: KeyScope = "dashboard";
      const action = this.keymapManager.resolveAction(data, scope);
      if (!action) {
        return undefined;
      }
      if (action === "overlay.dismiss") {
        this.exitAltScreen();
        return { consume: true };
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
