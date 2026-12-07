# `@earendil-works/pi-tui@1.8.0` Verified API Notes

Inspected directly from `node_modules/@earendil-works/pi-tui/dist/*.d.ts` and compiled `.js` sources on `2026-12-06`.

## 1. Core Screen & Renderer Primitives

- **`Terminal` interface (`dist/terminal.d.ts`):**
  - `start(onInput: (data: string) => void, onResize: () => void): void`
  - `stop(): void`
  - `restoreOnExit?(before: string, after: string): void`
  - `drainInput(maxMs?: number, idleMs?: number): Promise<void>`
  - `write(data: string): void`
  - `get columns(): number`
  - `get rows(): number`
  - `get kittyProtocolActive(): boolean`
  - `moveBy(lines: number): void`
  - `hideCursor(): void`, `showCursor(): void`
  - `clearLine(): void`, `clearFromCursor(): void`, `clearScreen(): void`
  - `setTitle(title: string): void`, `setProgress(active: boolean): void`, `setProgramStatus(status: ProgramStatus): void`
- **`ProcessTerminal` (`dist/terminal.d.ts`):**
  - Real `process.stdin`/`process.stdout` `Terminal` implementation with `StdinBuffer` and Kitty keyboard protocol / `modifyOtherKeys` negotiation.
- **`TuiBase`, `TUI`, `ViewportTUI` (`dist/tui.d.ts`):**
  - `TUI` extends `Component` with `mode: "regular" | "fullscreen"`, `addChild(component)`, `removeChild(component)`, `clear()`, `start()`, `stop(options?: TuiStopOptions)`, `renderNow(force?: boolean)`, `requestRender(force?: boolean)`, `addInputListener(listener)`, `removeInputListener(listener)`, `setFocus(component | null)`, `showOverlay(component, options?)`, `hideOverlay()`, `hasOverlay()`.
  - `TuiStopOptions`: `{ preserveScreen?: boolean }`.
  - `TuiInputListener`: `(data: string) => { consume?: boolean; data?: string } | undefined`.
- **`TuiMainScreen` (`dist/tui-main-screen.d.ts`):**
  - `mode: "regular"` — renders differentially into main screen / terminal scrollback.
  - Wraps differential output in **CSI 2026 Synchronized Output** (`\x1b[?2026h` ... `\x1b[?2026l`).
  - Throws if any rendered line exceeds `terminal.columns` (`visibleWidth(line) > width`); components must bound output with `truncateToWidth`.
  - Supports `captureRenderState(): TuiMainScreenRenderState` and `restoreRenderState(state: TuiMainScreenRenderState)` for seamless suspend/resume across alternate-screen switches (`stop({ preserveScreen: true })`).
- **`TuiAltScreen` (`dist/tui-alt-screen.d.ts`):**
  - `mode: "fullscreen"`, implements `ViewportTUI`.
  - `beforeTerminalStart()` writes `\x1b[?1049h` (alternate screen enter), disables autowrap, enables mouse tracking (unless `options.mouse === false`), clears screen, hides cursor.
  - `afterTerminalStop({ preserveScreen: true })` writes `\x1b[?2026h\x1b[?1049l\x1b[?25h\x1b[?2026l` (clean exit back to main screen without dumping dashboard lines into scrollback).
  - `doRender()` wraps frame output in `\x1b[?2026h` ... `\x1b[?2026l`.
  - Supports `setLayoutRoot(component | undefined)`, `scrollBy(lines)`, `scrollToTop()`, `scrollToBottom()`, `flash(message, durationMs?)`.

## 2. Components & Layout (`dist/components/*.d.ts`)

- `Component`: `{ render(width: number): readonly string[]; handleInput?(data: string): void; handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined; wantsKeyRelease?: boolean; capturesViewportInput?: boolean; invalidate(): void; }`
- `Container`: vertical component stack with memoized `renderChildLines`.
- `Text`: word-wrapping text component (`new Text(text?, paddingX?, paddingY?, customBgFn?)`, `setText()`, `setCustomBgFn()`).
- `TruncatedText`: single-line truncating text (`new TruncatedText(text, paddingX?, paddingY?)`).
- `Box`: padded background container (`new Box(paddingX?, paddingY?, bgFn?)`).
- `HStack`, `VStack`: flex-style horizontal and vertical stack layouts (`StackChild`, `StackOptions`).
- `Spacer`, `Loader`, `CancellableLoader`, `Editor`, `SelectList`, `SettingsList`, `ScrollView`, `Input`, `Markdown`.
- `Focusable`, `isFocusable`, `CURSOR_MARKER`, `renderFakeCursor`.

## 3. Keys & Keybindings (`dist/keys.d.ts`, `dist/keybindings.d.ts`)

- `matchesKey(data: string, keyId: KeyId): boolean` — handles legacy VT sequences, Kitty CSI-u, and `modifyOtherKeys` for single keys (`"escape"`, `"tab"`, `"e"`, `"d"`, `"o"`, `"s"`, `"x"`, `"r"`), modified keys (`"ctrl+k"`, `"ctrl+a"`, `"shift+tab"`, `"alt+enter"`, etc.).
- `parseKey(data: string): string | undefined`
- `Key` helper builder object (`Key.ctrl("k")`, `Key.escape`, `Key.tab`, etc.) and `KeyId` union type.
- `isKeyRelease(data)`, `isKeyRepeat(data)`, `setKittyProtocolActive(active)`, `isKittyProtocolActive()`, `decodeKittyPrintable(data)`, `decodePrintableKey(data)`.
- `KeybindingsManager`, `TUI_KEYBINDINGS`, `KeybindingConflict`, `KeybindingDefinition`, `KeybindingsConfig`.

## 4. Colors, Width & Fuzzy Utilities (`dist/colors.d.ts`, `dist/utils.d.ts`, `dist/fuzzy.d.ts`)

- `parseColor(value: string | number): Color` — parses `#rgb`, `#rrggbb`, `oklch(...)`, `okhsl(...)`, or ANSI 0-255 index.
- `colorToRgb(color): RgbColor`, `colorToHex(color): string`, `mixColors(first, second, amount, space?)`.
- `foregroundAnsi(color, mode: TerminalColorMode): string` (`"truecolor"` -> `\x1b[38;2;R;G;Bm`, `"256color"` -> `\x1b[38;5;Nm`).
- `backgroundAnsi(color, mode: TerminalColorMode): string` (`"truecolor"` -> `\x1b[48;2;R;G;Bm`, `"256color"` -> `\x1b[48;5;Nm`).
- `styleText(text, options: TextStyle, mode: TerminalColorMode): string` & `styleTextWithAnsi(text, fgAnsi, bgAnsi, options)`.
- `visibleWidth(str): number`, `truncateToWidth(text, maxWidth, ellipsis?, pad?)`, `wrapTextWithAnsi(text, width)`, `stripTerminalSequences(str)`, `sliceByColumn(line, startCol, length, strict?)`, `applyBackgroundToLine(line, width, bgFn)`.
- `fuzzyFilter`, `fuzzyMatch`.
