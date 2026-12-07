import {
  backgroundAnsi,
  Box,
  colorToHex,
  colorToRgb,
  Container,
  CURSOR_MARKER,
  decodeKittyPrintable,
  decodePrintableKey,
  Editor,
  foregroundAnsi,
  fuzzyFilter,
  fuzzyMatch,
  HStack,
  indexedColor,
  isFocusable,
  isKeyRelease,
  isKeyRepeat,
  isKittyProtocolActive,
  Key,
  KeybindingsManager,
  matchesKey as piMatchesKey,
  mixColors,
  okhslColor,
  oklchColor,
  parseColor,
  parseKey,
  ProcessTerminal,
  renderFakeCursor,
  rgbColor,
  ScrollView,
  SelectList,
  setKittyProtocolActive,
  sliceByColumn,
  Spacer,
  stripTerminalSequences,
  styleText,
  styleTextWithAnsi,
  Text,
  TruncatedText,
  truncateToWidth,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
  type AutocompleteItem,
  type AutocompleteProvider,
  type Color,
  type Component,
  type EditorOptions,
  type EditorTheme,
  type Focusable,
  type KeyId,
  type OverlayHandle,
  type OverlayOptions,
  type ProgramStatus,
  type SelectItem,
  type SelectListTheme,
  type Terminal,
  type TerminalColorMode,
  type TextAttributes,
  type TextStyle,
  type TUI,
  type TuiAltScreenOptions,
  type TuiInputListener,
  type TuiInputListenerResult,
  type TuiMainScreenRenderState,
  type TuiMode,
  type TuiStopOptions,
  type ViewportTUI,
} from "@earendil-works/pi-tui";

export {
  backgroundAnsi,
  Box,
  colorToHex,
  colorToRgb,
  Container,
  CURSOR_MARKER,
  decodeKittyPrintable,
  decodePrintableKey,
  Editor,
  foregroundAnsi,
  fuzzyFilter,
  fuzzyMatch,
  HStack,
  indexedColor,
  isFocusable,
  isKeyRelease,
  isKeyRepeat,
  isKittyProtocolActive,
  Key,
  KeybindingsManager,
  piMatchesKey,
  mixColors,
  okhslColor,
  oklchColor,
  parseColor,
  parseKey,
  ProcessTerminal,
  renderFakeCursor,
  rgbColor,
  ScrollView,
  SelectList,
  setKittyProtocolActive,
  sliceByColumn,
  Spacer,
  stripTerminalSequences,
  styleText,
  styleTextWithAnsi,
  Text,
  TruncatedText,
  truncateToWidth,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
  type AutocompleteItem,
  type AutocompleteProvider,
  type Color,
  type Component,
  type EditorOptions,
  type EditorTheme,
  type Focusable,
  type KeyId,
  type OverlayHandle,
  type OverlayOptions,
  type ProgramStatus,
  type SelectItem,
  type SelectListTheme,
  type Terminal,
  type TerminalColorMode,
  type TextAttributes,
  type TextStyle,
  type TUI,
  type TuiAltScreenOptions,
  type TuiInputListener,
  type TuiInputListenerResult,
  type TuiMainScreenRenderState,
  type TuiMode,
  type TuiStopOptions,
  type ViewportTUI,
};

export const CSI_SYNC_BEGIN = "\x1b[?2026h" as const;
export const CSI_SYNC_END = "\x1b[?2026l" as const;
export const ALT_SCREEN_ENTER = "\x1b[?1049h" as const;
export const ALT_SCREEN_EXIT = "\x1b[?1049l" as const;

/**
 * Wrap raw ANSI frame payload in CSI 2026 Synchronized Output markers.
 */
export function wrapSynchronizedOutput(payload: string): string {
  return `${CSI_SYNC_BEGIN}${payload}${CSI_SYNC_END}`;
}

export interface VirtualTerminalOptions {
  readonly columns?: number;
  readonly rows?: number;
  readonly kittyProtocolActive?: boolean;
}

/**
 * Deterministic in-memory `Terminal` implementation for PTY-equivalent ANSI frame
 * and keyboard input testing without requiring a real OS TTY.
 */
export class VirtualTerminal implements Terminal {
  private _columns: number;
  private _rows: number;
  private _kittyProtocolActive: boolean;
  private onInput?: (data: string) => void;
  private onResize?: () => void;
  private readonly chunks: string[] = [];
  private _cursorHidden = false;
  private _title = "";
  private _progressActive = false;
  private _programStatus: ProgramStatus | undefined;

  constructor(options: VirtualTerminalOptions = {}) {
    this._columns = Math.max(1, options.columns ?? 100);
    this._rows = Math.max(1, options.rows ?? 30);
    this._kittyProtocolActive = options.kittyProtocolActive ?? false;
  }

  get columns(): number {
    return this._columns;
  }

  get rows(): number {
    return this._rows;
  }

  get kittyProtocolActive(): boolean {
    return this._kittyProtocolActive;
  }

  get cursorHidden(): boolean {
    return this._cursorHidden;
  }

  get title(): string {
    return this._title;
  }

  get progressActive(): boolean {
    return this._progressActive;
  }

  get programStatus(): ProgramStatus | undefined {
    return this._programStatus;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.onInput = undefined;
    this.onResize = undefined;
  }

  async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
    return Promise.resolve();
  }

  write(data: string): void {
    this.chunks.push(data);
  }

  moveBy(lines: number): void {
    if (lines > 0) {
      this.write(`\x1b[${lines}B`);
    } else if (lines < 0) {
      this.write(`\x1b[${-lines}A`);
    }
  }

  hideCursor(): void {
    this._cursorHidden = true;
    this.write("\x1b[?25l");
  }

  showCursor(): void {
    this._cursorHidden = false;
    this.write("\x1b[?25h");
  }

  clearLine(): void {
    this.write("\r\x1b[2K");
  }

  clearFromCursor(): void {
    this.write("\x1b[J");
  }

  clearScreen(): void {
    this.write("\x1b[2J\x1b[H");
  }

  setTitle(title: string): void {
    this._title = title;
  }

  setProgress(active: boolean): void {
    this._progressActive = active;
  }

  setProgramStatus(status: ProgramStatus): void {
    this._programStatus = status;
  }

  /** Inject synthetic keyboard / escape-sequence input into the active TUI. */
  sendInput(data: string): void {
    this.onInput?.(data);
  }

  /** Simulate a terminal resize and trigger the TUI's resize handler. */
  resize(columns: number, rows: number): void {
    this._columns = Math.max(1, columns);
    this._rows = Math.max(1, rows);
    this.onResize?.();
  }

  /** Raw concatenated ANSI output written since creation or last clearOutput(). */
  getOutput(): string {
    return this.chunks.join("");
  }

  /** Individual write chunks captured from the renderer. */
  getChunks(): readonly string[] {
    return [...this.chunks];
  }

  /** Clear recorded output chunks between assertions. */
  clearOutput(): void {
    this.chunks.length = 0;
  }

  /**
   * Extract every CSI 2026 Synchronized Output frame (`\x1b[?2026h ... \x1b[?2026l`)
   * emitted into the output stream.
   */
  getSynchronizedFrames(): string[] {
    const raw = this.getOutput();
    const frames: string[] = [];
    let cursor = 0;
    while (cursor < raw.length) {
      const start = raw.indexOf(CSI_SYNC_BEGIN, cursor);
      if (start === -1) {
        break;
      }
      const end = raw.indexOf(CSI_SYNC_END, start + CSI_SYNC_BEGIN.length);
      if (end === -1) {
        break;
      }
      frames.push(raw.slice(start, end + CSI_SYNC_END.length));
      cursor = end + CSI_SYNC_END.length;
    }
    return frames;
  }

  /** Strip ANSI/OSC/APC sequences to inspect plain visible text output. */
  getVisibleText(): string {
    return stripTerminalSequences(this.getOutput());
  }
}
