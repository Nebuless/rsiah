import os from "node:os";
import path from "node:path";
import type {
  ConversationId,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  WatchHandle,
} from "@harsi/core";
import {
  HeaderPillBar,
  StatusFooter,
  createDefaultHostStatus,
  createEmptyTaskGraph,
} from "./components/status-footer.js";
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
  readonly onAction?: (event: KeyActionEvent) => boolean | void;
  readonly onThemeReload?: (result: ThemeLoadResult) => void;
  readonly onKeymapReload?: (result: KeymapLoadResult) => void;
}

/**
 * Main chat viewport rendered between the header pills and status footer.
 */
class ConversationViewport implements Component {
  private conversation: HostConversationUpdate | undefined;
  private status: HostStatusSnapshot;
  private theme: ResolvedTheme;

  constructor(
    initialStatus: HostStatusSnapshot,
    initialTheme: ResolvedTheme,
    private readonly slots: TuiSlotRegistry,
    initialConversation?: HostConversationUpdate,
  ) {
    this.status = initialStatus;
    this.theme = initialTheme;
    this.conversation = initialConversation;
  }

  update(next: {
    readonly conversation?: HostConversationUpdate;
    readonly status?: HostStatusSnapshot;
    readonly theme?: ResolvedTheme;
  }): void {
    if (next.conversation !== undefined) {
      this.conversation = next.conversation;
    }
    if (next.status !== undefined) {
      this.status = next.status;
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
    const conv = this.conversation;

    if (!conv || (conv.entries.length === 0 && !conv.streamingText)) {
      lines.push(
        truncateToWidth(
          theme.fg("replCardAccent", `harsi (${this.status.role})`, {
            bold: true,
          }),
          width,
        ),
      );
      lines.push(
        truncateToWidth(
          theme.fg("footerText", "Ctrl+K command palette  |  Ctrl+A checkpoints"),
          width,
        ),
      );
      return lines;
    }

    for (const entry of conv.entries) {
      const msg = entry.message;
      const roleLabel = msg?.role ?? "entry";
      const prefix =
        roleLabel === "assistant"
          ? theme.fg("replCardAccent", "assistant>", { bold: true })
          : theme.fg("footerText", `${roleLabel}>`, { bold: true });
      const summary =
        typeof msg?.content === "string"
          ? msg.content
          : Array.isArray(msg?.content)
            ? msg.content
                .map((part) => {
                  if (
                    typeof part === "object" &&
                    part !== null &&
                    "text" in part &&
                    typeof part.text === "string"
                  ) {
                    return part.text;
                  }
                  if (
                    typeof part === "object" &&
                    part !== null &&
                    "type" in part &&
                    typeof part.type === "string"
                  ) {
                    return `[${part.type}]`;
                  }
                  return "";
                })
                .filter((s) => s.length > 0)
                .join(" ")
            : String(entry.id);
      lines.push(truncateToWidth(`${prefix} ${summary}`, width));
    }

    for (const tool of conv.nestedTools) {
      const customRenderer = this.slots.getToolRenderer(tool.name);
      if (customRenderer) {
        const rendered = customRenderer.render({
          toolName: tool.name,
          args: undefined,
          result: tool.status,
          theme,
          width,
        });
        if (Array.isArray(rendered)) {
          for (const line of rendered) {
            lines.push(truncateToWidth(line, width));
          }
        } else {
          for (const line of rendered.render(width)) {
            lines.push(truncateToWidth(line, width));
          }
        }
      } else {
        lines.push(
          truncateToWidth(
            theme.fg("footerText", `  [${tool.name}: ${tool.status}]`),
            width,
          ),
        );
      }
    }

    if (conv.streamingText && conv.streamingText.length > 0) {
      for (const rawLine of conv.streamingText.split(/\r?\n/)) {
        lines.push(truncateToWidth(theme.fg("replCardAccent", rawLine), width));
      }
    }

    return lines;
  }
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

  private readonly hostClient: HarsiHostClient | undefined;
  private readonly conversationId: ConversationId | undefined;
  private readonly watchConfig: boolean;
  private readonly themeDebounceMs: number;
  private readonly keymapDebounceMs: number;
  private readonly onAction: ((event: KeyActionEvent) => boolean | void) | undefined;
  private readonly onThemeReloadCallback:
    | ((result: ThemeLoadResult) => void)
    | undefined;
  private readonly onKeymapReloadCallback:
    | ((result: KeymapLoadResult) => void)
    | undefined;

  private readonly headerBar: HeaderPillBar;
  private readonly viewport: ConversationViewport;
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

    const chromeState = {
      status: this.status,
      taskGraph: this.taskGraph,
      theme: this.themeManager.theme,
      extraDiagnostics: this.collectConfigDiagnostics(),
    };

    this.headerBar = new HeaderPillBar(chromeState, this.slots);
    this.viewport = new ConversationViewport(
      this.status,
      this.themeManager.theme,
      this.slots,
      this.conversation,
    );
    this.statusFooter = new StatusFooter(chromeState, this.slots);
    this.altDashboard = new AltScreenDashboard(
      this.status,
      this.taskGraph,
      this.themeManager.theme,
    );

    this.mainRoot = new Container();
    this.mainRoot.addChild(this.headerBar);
    this.mainRoot.addChild(this.viewport);
    this.mainRoot.addChild(this.statusFooter);
    this.mainScreen.addChild(this.mainRoot);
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

  setMainScope(scope: KeyScope): void {
    this.mainScope = scope;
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
    this.viewport.update({
      status: this.status,
      theme,
      ...(this.conversation !== undefined
        ? { conversation: this.conversation }
        : {}),
    });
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
  }

  private attachConfigListeners(): void {
    this.unsubSlots = this.slots.onChange(() => {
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
      if (!action) {
        return undefined;
      }
      if (action === "overlay.dismiss" && this.mainScreen.hasOverlay()) {
        this.hideOverlay();
        return { consume: true };
      }
      const handled = this.onAction?.({
        action,
        mode: "main",
        scope,
        rawInput: data,
      });
      return handled ? { consume: true } : undefined;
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
