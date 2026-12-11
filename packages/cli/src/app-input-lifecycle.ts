import type { DashboardComponent } from "./dashboards/shared.js";
import type { HarsiKeyAction, KeyScope } from "./keymap/defaults.js";
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  BracketedPasteBuffer,
  type PasteStreamEvent,
} from "./overlays/bracketed-paste.js";
import {
  isEscapeKey,
  type OverlayLifecycleComponent,
} from "./overlays/overlay-frame.js";
import {
  piMatchesKey,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type TuiMainScreenRenderState,
} from "./tui-adapter.js";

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

export interface ActiveOverlayState {
  readonly kind: ActiveOverlayKind;
  readonly component: OverlayLifecycleComponent;
  readonly handle: OverlayHandle;
}

export interface AltScreenViewOptions {
  readonly title?: string;
  readonly root?: Component;
  readonly lines?: readonly string[];
}

export interface AppInputLifecycleMainScreen {
  hasOverlay(): boolean;
  showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
  hideOverlay(): void;
  start(): void;
  stop(options?: { preserveScreen?: boolean }): void;
  renderNow(force?: boolean): void;
  captureRenderState(): TuiMainScreenRenderState;
  restoreRenderState(state: TuiMainScreenRenderState): void;
  invalidate(): void;
  addInputListener(
    listener: (data: string) => { consume: true } | undefined,
  ): () => void;
}

export interface AppInputLifecycleAltScreen {
  setLayoutRoot(component: Component): void;
  setFocus(component: Component | null): void;
  start(): void;
  stop(options?: { preserveScreen?: boolean }): void;
  renderNow(force?: boolean): void;
  invalidate(): void;
  addInputListener(
    listener: (data: string) => { consume: true } | undefined,
  ): () => void;
}

export interface AppInputLifecycleEditor {
  handleInput(data: string): void;
  flushPendingInput(): void;
  dispose(): void;
  getText(): string;
  isAutocompleteOpen(): boolean;
}

export interface AppInputLifecycleAltDashboard extends Component {
  configure(options: AltScreenViewOptions): void;
  handleEscape?(): boolean;
  dispose?(): void;
}

export interface AppInputLifecycleActionEvent {
  readonly action: HarsiKeyAction;
  readonly mode: TuiScreenMode;
  readonly scope: KeyScope;
  readonly rawInput: string;
}

export interface AppInputLifecycleDeps {
  readonly isRunning: () => boolean;
  readonly getMainScope: () => KeyScope;
  readonly mainScreen: AppInputLifecycleMainScreen;
  readonly altScreen: AppInputLifecycleAltScreen;
  readonly altDashboard: AppInputLifecycleAltDashboard;
  readonly editor: AppInputLifecycleEditor;
  readonly renderNow: () => void;
  readonly resolveAction: (
    data: string,
    scope: KeyScope,
  ) => HarsiKeyAction | null | undefined;
  readonly onExit?: () => void;
  readonly onAction?: (event: AppInputLifecycleActionEvent) => boolean | void;
  readonly onPreScopeKey?: (
    data: string,
    action: HarsiKeyAction | null | undefined,
  ) => boolean | void;
  readonly onReplCardKey?: (
    data: string,
    action: HarsiKeyAction | null | undefined,
  ) => boolean | void;
  readonly onEditorKey?: (
    data: string,
    action: HarsiKeyAction | null | undefined,
  ) => boolean | void;
  readonly toggleTelemetryRail: () => void;
  readonly focusEditor: () => void;
  readonly openHelp: () => void;
  readonly openCommandPalette: () => void;
  readonly openCheckpointModal: () => void;
  readonly openModelSwitcher: () => void;
  readonly openRoleSwitcher: () => void;
  readonly openWorkflowDashboard: () => void;
  readonly openAgentsDashboard: () => void;
}

function isDashboardComponent(
  component: Component,
): component is DashboardComponent {
  return "capturesViewportInput" in component;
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

/**
 * Coordinates top-level `HarsiTuiApp` terminal input buffering, main vs alt
 * key/paste dispatch, overlay and alt-screen transitions, and target/listener
 * disposal on surface switch or shutdown.
 */
export class AppInputLifecycleController {
  private readonly deps: AppInputLifecycleDeps;
  private mode: TuiScreenMode = "main";
  private savedMainRenderState: TuiMainScreenRenderState | undefined;
  private activeOverlay: ActiveOverlayState | undefined;
  private activeDashboard: DashboardComponent | undefined;
  private altRoot: Component | undefined;
  private unsubMainInput: (() => void) | undefined;
  private unsubAltInput: (() => void) | undefined;
  private readonly inputPasteBuffer: BracketedPasteBuffer;

  constructor(deps: AppInputLifecycleDeps) {
    this.deps = deps;
    this.inputPasteBuffer = new BracketedPasteBuffer({
      sanitizePaste: false,
      onEvent: (event) => {
        this.handleInputPasteEvent(event);
      },
    });
  }

  getMode(): TuiScreenMode {
    return this.mode;
  }

  getActiveOverlay(): ActiveOverlayState | undefined {
    return this.activeOverlay;
  }

  getActiveDashboard(): DashboardComponent | undefined {
    return this.activeDashboard;
  }

  attachInputListeners(): void {
    this.unsubMainInput = this.deps.mainScreen.addInputListener((data) => {
      this.inputPasteBuffer.push(data);
      return { consume: true };
    });

    this.unsubAltInput = this.deps.altScreen.addInputListener((data) => {
      this.inputPasteBuffer.push(data);
      return { consume: true };
    });
  }

  flushPendingInput(): void {
    this.inputPasteBuffer.flush();
  }

  stop(): void {
    this.closeOverlayInternal(false);

    this.unsubMainInput?.();
    this.unsubMainInput = undefined;
    this.unsubAltInput?.();
    this.unsubAltInput = undefined;
    this.inputPasteBuffer.destroy();
    this.deps.editor.dispose();

    if (this.mode === "alt") {
      this.disposeAltTargets();
      this.deps.altScreen.setFocus(null);
      this.deps.altScreen.stop({ preserveScreen: true });
      this.mode = "main";
    } else {
      this.deps.mainScreen.stop({ preserveScreen: true });
    }
  }

  enterAltScreen(options: AltScreenViewOptions = {}): void {
    this.disposeAltTargets();

    if (options.root) {
      if (isDashboardComponent(options.root)) {
        this.activeDashboard = options.root;
      } else {
        this.altRoot = options.root;
      }
      this.deps.altScreen.setLayoutRoot(options.root);
      this.deps.altScreen.setFocus(options.root);
    } else {
      this.deps.altDashboard.configure(options);
      this.deps.altScreen.setLayoutRoot(this.deps.altDashboard);
      this.deps.altScreen.setFocus(null);
    }

    const running = this.deps.isRunning();
    if (this.mode === "alt") {
      if (running) {
        this.deps.altScreen.invalidate();
        this.deps.altScreen.renderNow(true);
      }
      return;
    }

    if (running) {
      this.savedMainRenderState = this.deps.mainScreen.captureRenderState();
      this.deps.mainScreen.stop({ preserveScreen: true });
    }

    this.mode = "alt";
    if (running) {
      this.deps.altScreen.start();
      this.deps.altScreen.renderNow(true);
    }
  }

  exitAltScreen(): void {
    if (this.mode !== "alt") {
      return;
    }

    this.disposeAltTargets();
    this.deps.altScreen.setFocus(null);

    const running = this.deps.isRunning();
    if (running) {
      this.deps.altScreen.stop({ preserveScreen: true });
    }

    this.mode = "main";

    const savedMainRenderState = this.savedMainRenderState;
    this.savedMainRenderState = undefined;
    if (running) {
      // `start()` exits any pre-start alt mode before `running` becomes true,
      // so entering alt while running always captured `savedMainRenderState`.
      this.deps.mainScreen.restoreRenderState(savedMainRenderState!);
      this.deps.mainScreen.start();
      this.deps.mainScreen.invalidate();
      this.deps.mainScreen.renderNow();
    }
  }

  openManagedOverlay<T extends OverlayLifecycleComponent>(
    kind: ActiveOverlayKind,
    component: T,
    options?: OverlayOptions,
  ): T {
    this.closeOverlayInternal(false);
    const handle = this.deps.mainScreen.showOverlay(component, options);
    this.activeOverlay = {
      kind,
      component,
      handle,
    };
    if (this.deps.isRunning() && this.mode === "main") {
      this.deps.mainScreen.renderNow();
    }
    return component;
  }

  closeOverlayInternal(shouldRender: boolean): void {
    const current = this.activeOverlay;
    this.activeOverlay = undefined;
    current?.component.dispose?.();
    if (this.deps.mainScreen.hasOverlay()) {
      this.deps.mainScreen.hideOverlay();
    }
    if (shouldRender && this.deps.isRunning() && this.mode === "main") {
      this.deps.mainScreen.renderNow();
    }
  }

  private disposeAltTargets(): void {
    this.activeDashboard?.dispose?.();
    this.activeDashboard = undefined;
    (this.altRoot as { dispose?: () => void } | undefined)?.dispose?.();
    this.altRoot = undefined;
  }

  private dispatchMainFocusedInput(data: string): void {
    if (this.deps.mainScreen.hasOverlay()) {
      this.activeOverlay?.component.handleInput?.(data);
      this.deps.renderNow();
      return;
    }
    if (this.deps.getMainScope() === "editor") {
      this.deps.editor.handleInput(data);
      this.deps.editor.flushPendingInput();
      this.deps.renderNow();
    }
  }

  private handleSharedMainShortcut(
    data: string,
    scope: KeyScope,
    action: HarsiKeyAction | null | undefined,
  ): true | void {
    if (action === "palette.open") {
      this.deps.openCommandPalette();
      return true;
    }
    if (action === "checkpoint.open") {
      this.deps.openCheckpointModal();
      return true;
    }
    if (scope !== "overlay" && action === "toggleTelemetryRail") {
      this.deps.toggleTelemetryRail();
      return true;
    }
    if (isCtrlM(data)) {
      this.deps.openModelSwitcher();
      return true;
    }
    if (isCtrlR(data)) {
      this.deps.openRoleSwitcher();
      return true;
    }
    if (isCtrlW(data)) {
      if (scope === "overlay") {
        this.closeOverlayInternal(true);
      }
      this.deps.openWorkflowDashboard();
      return true;
    }
    if (isCtrlA(data)) {
      if (scope === "overlay") {
        this.closeOverlayInternal(true);
      }
      this.deps.openAgentsDashboard();
      return true;
    }
  }

  private handleMainKeySegment(data: string): void {
    const scope: KeyScope = this.deps.mainScreen.hasOverlay()
      ? "overlay"
      : this.deps.getMainScope();
    if (isCtrlC(data) && this.deps.onExit) {
      this.deps.onExit();
      return;
    }
    const action = this.deps.resolveAction(data, scope);

    if (scope === "overlay") {
      if (action === "overlay.dismiss" || isEscapeKey(data)) {
        if (this.activeOverlay?.component.handleEscape?.()) {
          this.deps.renderNow();
        } else {
          this.closeOverlayInternal(true);
        }
        return;
      }
      if (
        action &&
        this.deps.onAction?.({
          action,
          mode: "main",
          scope,
          rawInput: data,
        })
      ) {
        return;
      }
      if (!this.handleSharedMainShortcut(data, scope, action)) {
        this.dispatchMainFocusedInput(data);
      }
      return;
    }

    if (
      scope === "editor" &&
      data === "?" &&
      this.deps.editor.getText() === ""
    ) {
      this.deps.openHelp();
      return;
    }

    if (this.deps.onPreScopeKey?.(data, action)) {
      return;
    }

    if (scope === "replCard") {
      if (
        action &&
        this.deps.onAction?.({
          action,
          mode: "main",
          scope,
          rawInput: data,
        })
      ) {
        return;
      }
      if (isEscapeKey(data)) {
        this.deps.focusEditor();
      } else if (!this.deps.onReplCardKey?.(data, action)) {
        this.handleSharedMainShortcut(data, scope, action);
      }
      return;
    }

    if (this.deps.onEditorKey?.(data, action)) {
      return;
    }

    if (
      action &&
      this.deps.onAction?.({
        action,
        mode: "main",
        scope,
        rawInput: data,
      })
    ) {
      return;
    }

    if (!this.handleSharedMainShortcut(data, scope, action)) {
      this.dispatchMainFocusedInput(data);
    }
  }

  private handleAltKeySegment(data: string): void {
    const altTarget = this.activeDashboard ?? this.altRoot;
    if (isCtrlC(data) && this.deps.onExit) {
      this.deps.onExit();
      return;
    }
    const scope: KeyScope = "dashboard";
    const action = this.deps.resolveAction(data, scope);
    if (action === "overlay.dismiss" || isEscapeKey(data)) {
      const altEscTarget =
        this.activeDashboard ??
        (this.altRoot as { handleEscape?: () => boolean } | undefined);
      if (altEscTarget?.handleEscape?.()) {
        this.deps.renderNow();
      } else {
        this.exitAltScreen();
      }
      return;
    }
    if (isCtrlW(data)) {
      this.deps.openWorkflowDashboard();
      return;
    }
    if (isCtrlA(data)) {
      this.deps.openAgentsDashboard();
      return;
    }
    if (
      !action ||
      !this.deps.onAction?.({
        action,
        mode: "alt",
        scope,
        rawInput: data,
      })
    ) {
      altTarget?.handleInput?.(data);
      this.deps.renderNow();
    }
  }

  private handleInputPasteEvent(event: PasteStreamEvent): void {
    if (this.mode === "alt") {
      const altTarget = this.activeDashboard ?? this.altRoot;
      if (event.paste !== undefined) {
        const framed = `${BRACKETED_PASTE_START}${event.paste}${BRACKETED_PASTE_END}`;
        altTarget?.handleInput?.(framed);
        this.deps.renderNow();
        return;
      }
      this.handleAltKeySegment(event.key);
      return;
    }

    if (event.paste !== undefined) {
      const framed = `${BRACKETED_PASTE_START}${event.paste}${BRACKETED_PASTE_END}`;
      this.dispatchMainFocusedInput(framed);
      return;
    }
    this.handleMainKeySegment(event.key);
  }
}
