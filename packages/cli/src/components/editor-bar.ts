import type { ModelThinkingLevel } from "@harsi/core";
import { countPipelineStages } from "../commands/parser.js";
import type { ResolvedTheme } from "../theme/loader.js";
import {
  fitWidthExact,
  formatTokenShort,
  getInnerWidth,
  stylePill,
  styleVar,
  withOuterMargin,
} from "../theme/tokens.js";
import {
  Editor,
  piMatchesKey,
  SelectList,
  truncateToWidth,
  visibleWidth,
  type Component,
  type EditorTheme,
  type Focusable,
  type SelectItem,
  type TUI,
} from "../tui-adapter.js";
import type {
  AutocompleteEngine,
  AutocompleteQueryResult,
  HarsiAutocompleteItem,
} from "./autocomplete.js";

export interface EditorBarOptions {
  readonly tui: TUI;
  readonly theme: ResolvedTheme;
  readonly autocomplete?: AutocompleteEngine;
  readonly maxVisibleSuggestions?: number;
  readonly history?: readonly string[];
  readonly recordHistory?: (prompt: string) => void;
  readonly onSubmit?: (text: string) => void | Promise<void>;
  readonly onChange?: (text: string) => void;
}

export interface EditorBarDockState {
  readonly contextTokens: number;
  readonly overlayCount: number;
  readonly modifiedFileCount: number;
  readonly workflowCount: number;
  readonly checkpointCount: number;
  readonly railExpanded: boolean;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly queuedPromptCount?: number;
  readonly isWorking?: boolean;
}

const DEFAULT_MAX_VISIBLE_SUGGESTIONS = 6;

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

function buildEditorTheme(theme: ResolvedTheme): EditorTheme {
  return {
    borderColor: (str: string) => theme.fg("overlayBorder", str),
    selectList: {
      selectedPrefix: (str: string) =>
        theme.fg("replCardAccent", str, { bold: true }),
      selectedText: (str: string) =>
        theme.fg("replCardAccent", str, { bold: true }),
      description: (str: string) => theme.fg("footerText", str),
      scrollInfo: (str: string) => theme.fg("footerText", str),
      noMatch: (str: string) => theme.fg("footerText", str),
    },
  };
}

function isLiveTriggerToken(token: string): boolean {
  return (
    token.startsWith("/") ||
    token.startsWith("@") ||
    token.startsWith("#") ||
    token.startsWith("$")
  );
}

function extractCurrentToken(textBeforeCursor: string): string {
  for (let i = textBeforeCursor.length - 1; i >= 0; i -= 1) {
    if (/\s/.test(textBeforeCursor[i] ?? "")) {
      return textBeforeCursor.slice(i + 1);
    }
  }
  return textBeforeCursor;
}

/**
 * Interactive Main Chat rounded pill-composer wrapping `@earendil-works/pi-tui`'s `Editor` with:
 * - Rounded Tokyo Dusk container (`╭─...─╮` / `│ ❯ ... │` / `├─...─┤` / `│ <dock> │` / `╰─...─╯`)
 * - Compact dock telemetry pills when the right-hand Telemetry Rail is collapsed
 * - Bracketed Paste (`\x1b[200~` ... `\x1b[201~`) preservation
 * - Low-latency synchronous multi-source `AutocompleteEngine` + `SelectList` popup above composer
 * - Contextual `Tab` argument completion
 * - Inline `Pipeline: N stages` preview badge when `->` chains are typed
 */
export class EditorBar implements Component, Focusable {
  private readonly tui: TUI;
  private theme: ResolvedTheme;
  private editor: Editor;
  private autocompleteEngine: AutocompleteEngine | undefined;
  private readonly maxVisibleSuggestions: number;
  private readonly onSubmitCallback: ((text: string) => void | Promise<void>) | undefined;
  private readonly onChangeCallback: ((text: string) => void) | undefined;

  private autocompleteResult: AutocompleteQueryResult | null = null;
  private autocompleteList: SelectList | null = null;
  private autocompleteMode: "live" | "argument" | null = null;
  private inBracketedPaste = false;
  private history: string[];
  private historyIndex: number;
  private historyDraft = "";
  private readonly recordHistory: ((prompt: string) => void) | undefined;

  private dockState: EditorBarDockState = {
    contextTokens: 0,
    overlayCount: 0,
    modifiedFileCount: 0,
    workflowCount: 0,
    checkpointCount: 0,
    railExpanded: false,
  };

  constructor(options: EditorBarOptions) {
    this.history = [...(options.history ?? [])].slice(-200);
    this.historyIndex = this.history.length;
    this.recordHistory = options.recordHistory;
    this.tui = options.tui;
    this.theme = options.theme;
    this.autocompleteEngine = options.autocomplete;
    this.maxVisibleSuggestions = Math.max(
      3,
      options.maxVisibleSuggestions ?? DEFAULT_MAX_VISIBLE_SUGGESTIONS,
    );
    this.onSubmitCallback = options.onSubmit;
    this.onChangeCallback = options.onChange;

    this.editor = this.createEditor();
  }

  private createEditor(initialText?: string): Editor {
    const editor = new Editor(this.tui, buildEditorTheme(this.theme), {
      paddingX: 0,
      autocompleteMaxVisible: this.maxVisibleSuggestions,
    });
    if (initialText !== undefined && initialText.length > 0) {
      editor.setText(initialText);
    }
    editor.onSubmit = (submittedText: string) => {
      this.closeAutocomplete();
      if (submittedText.length > 0) {
        if (this.history.at(-1) !== submittedText) this.history.push(submittedText);
        this.history = this.history.slice(-200);
        this.historyIndex = this.history.length;
        this.recordHistory?.(submittedText);
      }
      void this.onSubmitCallback?.(submittedText);
    };
    editor.onChange = (text: string) => {
      this.onChangeCallback?.(text);
    };
    return editor;
  }

  get focused(): boolean {
    return this.editor.focused;
  }

  set focused(value: boolean) {
    this.editor.focused = value;
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
    const editorTheme = buildEditorTheme(theme);
    this.editor.borderColor = editorTheme.borderColor;
    if (this.autocompleteResult) {
      this.rebuildSelectList(this.autocompleteResult);
    }
  }

  setDockState(next: Partial<EditorBarDockState>): void {
    this.dockState = {
      ...this.dockState,
      ...next,
    };
  }

  getDockState(): EditorBarDockState {
    return this.dockState;
  }

  setAutocompleteEngine(engine: AutocompleteEngine | undefined): void {
    this.autocompleteEngine = engine;
    if (!engine) {
      this.closeAutocomplete();
    }
  }

  getText(): string {
    return this.editor.getExpandedText();
  }

  getRawText(): string {
    return this.editor.getText();
  }

  setText(text: string): void {
    this.closeAutocomplete();
    this.editor.setText(text);
    this.tui.requestRender();
  }

  clear(): void {
    this.setText("");
  }

  getCursor(): { readonly line: number; readonly col: number } {
    return this.editor.getCursor();
  }

  isAutocompleteOpen(): boolean {
    return this.autocompleteList !== null && this.autocompleteResult !== null;
  }

  getAutocompleteItems(): readonly HarsiAutocompleteItem[] {
    return this.autocompleteResult?.items ?? [];
  }

  getSelectedAutocompleteItem(): HarsiAutocompleteItem | null {
    if (!this.autocompleteList || !this.autocompleteResult) {
      return null;
    }
    const selected = this.autocompleteList.getSelectedItem();
    if (!selected) {
      return null;
    }
    return (
      this.autocompleteResult.items.find((item) => item.value === selected.value) ??
      null
    );
  }

  getPipelineStageCount(): number {
    return countPipelineStages(this.getText());
  }

  submit(): void {
    this.closeAutocomplete();
    this.editor.handleInput("\r");
  }

  invalidate(): void {
    this.editor.invalidate();
    this.autocompleteList?.invalidate();
  }

  private getTextBeforeCursor(): string {
    const lines = this.editor.getLines();
    const cursor = this.editor.getCursor();
    const line = lines[cursor.line] ?? "";
    return line.slice(0, cursor.col);
  }

  private closeAutocomplete(): void {
    this.autocompleteResult = null;
    this.autocompleteList = null;
    this.autocompleteMode = null;
  }

  private rebuildSelectList(result: AutocompleteQueryResult): void {
    const previousValue = this.autocompleteList?.getSelectedItem()?.value;
    const items: SelectItem[] = result.items.map((item) => ({
      value: item.value,
      label: item.label,
      ...(item.description !== undefined ? { description: item.description } : {}),
    }));
    const editorTheme = buildEditorTheme(this.theme);
    const list = new SelectList(
      items,
      this.maxVisibleSuggestions,
      editorTheme.selectList,
      {
        minPrimaryColumnWidth: 24,
        maxPrimaryColumnWidth: 44,
      },
    );
    if (previousValue !== undefined) {
      const idx = items.findIndex((i) => i.value === previousValue);
      if (idx >= 0) {
        list.setSelectedIndex(idx);
      }
    }
    this.autocompleteList = list;
  }

  private refreshAutocomplete(options: { readonly force: boolean }): boolean {
    if (!this.autocompleteEngine) {
      this.closeAutocomplete();
      return false;
    }

    const beforeCursor = this.getTextBeforeCursor();
    const token = extractCurrentToken(beforeCursor);
    const liveTrigger = isLiveTriggerToken(token);

    if (!options.force && !liveTrigger && this.autocompleteMode !== "argument") {
      this.closeAutocomplete();
      return false;
    }

    const result = this.autocompleteEngine.queryInput(beforeCursor, {
      force: options.force,
    });
    if (!result || result.items.length === 0) {
      this.closeAutocomplete();
      return false;
    }

    if (!options.force && result.kind === "argument" && this.autocompleteMode !== "argument") {
      this.closeAutocomplete();
      return false;
    }

    this.autocompleteResult = result;
    this.autocompleteMode = result.kind === "argument" ? "argument" : "live";
    this.rebuildSelectList(result);
    return true;
  }

  private moveEditorCursorTo(
    lines: readonly string[],
    targetLine: number,
    targetCol: number,
  ): void {
    const lastLineIdx = Math.max(0, lines.length - 1);
    const upSteps = Math.max(0, lastLineIdx - targetLine);
    for (let i = 0; i < upSteps; i += 1) {
      this.editor.handleInput("\x1b[A");
    }
    const currentLineLen = (lines[targetLine] ?? "").length;
    if (targetLine < lastLineIdx) {
      this.editor.handleInput("\x01"); // Ctrl+A to line start
      for (let i = 0; i < targetCol; i += 1) {
        this.editor.handleInput("\x1b[C");
      }
    } else {
      const leftSteps = Math.max(0, currentLineLen - targetCol);
      for (let i = 0; i < leftSteps; i += 1) {
        this.editor.handleInput("\x1b[D");
      }
    }
  }

  private acceptSelectedCompletion(): boolean {
    if (!this.autocompleteEngine || !this.autocompleteList || !this.autocompleteResult) {
      return false;
    }
    const selected = this.autocompleteList.getSelectedItem();
    if (!selected) {
      return false;
    }

    const lines = this.editor.getLines();
    const cursor = this.editor.getCursor();
    const applied = this.autocompleteEngine.applyCompletion(
      lines,
      cursor.line,
      cursor.col,
      selected,
      this.autocompleteResult.prefix,
    );

    const acceptedKind = this.autocompleteResult.kind;
    const nextText = applied.lines.join("\n");
    this.closeAutocomplete();
    this.editor.setText(nextText);
    this.moveEditorCursorTo(applied.lines, applied.cursorLine, applied.cursorCol);
    this.onChangeCallback?.(this.getText());

    // Auto-advance into the next argument completion stage (e.g. `/reasoning ` -> levels,
    // `/skills preview ` -> skill slugs) when the newly completed token expects an argument.
    if (acceptedKind === "slash" || acceptedKind === "argument") {
      const nextLine = applied.lines[applied.cursorLine] ?? "";
      const nextBeforeCursor = nextLine.slice(0, applied.cursorCol);
      const nextStage = this.autocompleteEngine.queryInput(nextBeforeCursor, {
        force: true,
        limit: this.maxVisibleSuggestions * 3,
      });
      if (nextStage && nextStage.kind === "argument" && nextStage.items.length > 0) {
        this.autocompleteResult = nextStage;
        this.autocompleteMode = "argument";
        this.rebuildSelectList(nextStage);
      }
    }
    return true;
  }

  private updatePasteState(data: string): void {
    let idx = 0;
    while (idx < data.length) {
      if (!this.inBracketedPaste) {
        const start = data.indexOf(BRACKETED_PASTE_START, idx);
        if (start === -1) {
          break;
        }
        this.inBracketedPaste = true;
        idx = start + BRACKETED_PASTE_START.length;
      } else {
        const end = data.indexOf(BRACKETED_PASTE_END, idx);
        if (end === -1) {
          break;
        }
        this.inBracketedPaste = false;
        idx = end + BRACKETED_PASTE_END.length;
      }
    }
  }

  handleInput(data: string): void {
    // Preserve Bracketed Paste payloads verbatim without triggering popup navigation.
    if (this.inBracketedPaste || data.includes(BRACKETED_PASTE_START)) {
      this.closeAutocomplete();
      this.updatePasteState(data);
      this.editor.handleInput(data);
      this.tui.requestRender();
      return;
    }

    const isTab = data === "\t" || piMatchesKey(data, "tab");
    const isEsc = data === "\x1b" || piMatchesKey(data, "escape");
    const isEnter = data === "\r" || piMatchesKey(data, "enter");

    if (this.autocompleteList) {
      if (isEsc) {
        this.closeAutocomplete();
        this.tui.requestRender();
        return;
      }

      if (
        data === "\x1b[A" ||
        data === "\x1b[B" ||
        piMatchesKey(data, "up") ||
        piMatchesKey(data, "down") ||
        piMatchesKey(data, "pageUp") ||
        piMatchesKey(data, "pageDown")
      ) {
        this.autocompleteList.handleInput(data);
        this.tui.requestRender();
        return;
      }

      if (isTab) {
        this.acceptSelectedCompletion();
        this.tui.requestRender();
        return;
      }

      if (isEnter) {
        if (this.autocompleteResult?.kind === "argument") {
          this.acceptSelectedCompletion();
          if (this.autocompleteList) {
            this.tui.requestRender();
            return;
          }
        } else {
          this.closeAutocomplete();
        }
        this.editor.handleInput(data);
        this.tui.requestRender();
        return;
      }
    } else if (isTab) {
      this.refreshAutocomplete({ force: true });
      this.tui.requestRender();
      return;
    }

    const cursor = this.editor.getCursor();
    const lines = this.editor.getLines();
    if (!this.autocompleteList && this.history.length > 0) {
      const isUp = data === "\x1b[A" || piMatchesKey(data, "up");
      const isDown = data === "\x1b[B" || piMatchesKey(data, "down");
      if (isUp && cursor.line === 0) {
        if (this.historyIndex === this.history.length) this.historyDraft = this.getRawText();
        this.historyIndex = Math.max(0, this.historyIndex - 1);
        this.setText(this.history[this.historyIndex] ?? "");
        return;
      }
      if (isDown && cursor.line === lines.length - 1 && this.historyIndex < this.history.length) {
        this.historyIndex += 1;
        this.setText(this.history[this.historyIndex] ?? this.historyDraft);
        return;
      }
    }
    this.editor.handleInput(data);
    this.refreshAutocomplete({ force: false });
    this.tui.requestRender();
  }

  private renderBottomBar(barWidth: number): string {
    const stageCount = this.getPipelineStageCount();
    const leftPills: string[] = [];

    if (this.getText().trimStart().startsWith("!")) {
      leftPills.push(stylePill(this.theme, "accent", "! shell · 0 tokens"));
    }

    if ((this.dockState.queuedPromptCount ?? 0) > 0) {
      leftPills.push(
        stylePill(
          this.theme,
          "warn",
          `[queue ${this.dockState.queuedPromptCount}]`,
        ),
      );
    }

    if (stageCount >= 2) {
      leftPills.push(
        this.theme.fg("badgeFrontier", `Pipeline: ${stageCount} stages`, {
          bold: true,
        }),
      );
    }

    if (!this.dockState.railExpanded) {
      const {
        contextTokens,
        modifiedFileCount,
        overlayCount,
        workflowCount,
        checkpointCount,
        thinkingLevel,
      } = this.dockState;
      if (modifiedFileCount > 0) leftPills.push(stylePill(this.theme, "ok", `[mod ${modifiedFileCount}]`));
      leftPills.push(
        stylePill(this.theme, "accent", `[ctx ${formatTokenShort(contextTokens)}]`),
      );
      leftPills.push(
        stylePill(this.theme, "ok", `[rsi +${overlayCount}]`),
      );
      leftPills.push(
        stylePill(this.theme, "accent2", `[wf ${workflowCount}]`),
      );
      leftPills.push(
        stylePill(
          this.theme,
          checkpointCount > 0 ? "err" : "muted",
          `[ckpt ${checkpointCount}]`,
        ),
      );
      const level = thinkingLevel ?? "off";
      leftPills.push(
        stylePill(
          this.theme,
          level !== "off" ? "accent2" : "muted",
          `[reasoning:${level}]`,
        ),
      );
    }

    const railAction = this.dockState.railExpanded
      ? `${styleVar(this.theme, "accent", "^B")} ${styleVar(this.theme, "muted", "Hide Rail ◂")}`
      : `${styleVar(this.theme, "accent", "^B")} ${styleVar(this.theme, "muted", "Rail ▸")}`;
    const enterHint = this.dockState.isWorking
      ? styleVar(this.theme, "warn", "Enter queue · /steer")
      : styleVar(this.theme, "dim", "Enter ↵");

    const rightCandidates = [`${railAction}  ${enterHint}`, railAction, ""];
    let rightText = rightCandidates[0] ?? "";
    const fittedLeft = [...leftPills];

    // Pick the richest right hint + left pill set that fits without wrapping
    let leftText = fittedLeft.join(" ");
    while (
      fittedLeft.length > (stageCount >= 2 || this.getText().trimStart().startsWith("!") ? 1 : 0) &&
      visibleWidth(leftText) + visibleWidth(rightText) + 2 > barWidth
    ) {
      fittedLeft.pop();
      leftText = fittedLeft.join(" ");
    }

    if (visibleWidth(leftText) + visibleWidth(rightText) + 2 > barWidth) {
      rightText = rightCandidates[1] ?? "";
    }
    if (visibleWidth(leftText) + visibleWidth(rightText) + 2 > barWidth) {
      fittedLeft.length = 0;
      leftText = "";
    }
    if (visibleWidth(rightText) > barWidth) {
      rightText = truncateToWidth(rightText, barWidth, "");
    }

    const leftWidth = visibleWidth(leftText);
    const rightWidth = visibleWidth(rightText);
    if (leftWidth + rightWidth <= barWidth) {
      const gap = " ".repeat(barWidth - leftWidth - rightWidth);
      return `${leftText}${gap}${rightText}`;
    }
    return fitWidthExact(truncateToWidth(`${leftText} ${rightText}`, barWidth, ""), barWidth);
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const { innerWidth } = getInnerWidth(width);
    const boxWidth = Math.max(8, innerWidth);
    const lines: string[] = [];

    // Tab / live autocomplete popup renders ABOVE the composer
    if (this.autocompleteList) {
      const popupHeader = styleVar(
        this.theme,
        "muted",
        "Autocomplete (↑/↓ navigate · Tab accept · Esc close)",
      );
      lines.push(withOuterMargin(truncateToWidth(popupHeader, boxWidth), width));
      for (const itemLine of this.autocompleteList.render(boxWidth)) {
        lines.push(withOuterMargin(truncateToWidth(itemLine, boxWidth), width));
      }
    }

    const borderColor = (text: string): string =>
      styleVar(this.theme, this.focused ? "accent" : "border", text);
    const dividerColor = (text: string): string =>
      styleVar(this.theme, "border", text);

    const horizontalSpan = Math.max(1, boxWidth - 2);
    lines.push(
      withOuterMargin(
        `${borderColor("╭")}${borderColor("─".repeat(horizontalSpan))}${borderColor("╮")}`,
        width,
      ),
    );

    // Input rows: `│ ❯ <editor line> │`
    const contentWidth = Math.max(1, boxWidth - 6);
    const rawEditorLines = this.editor.render(contentWidth);
    const contentLines =
      rawEditorLines.length >= 3 ? rawEditorLines.slice(1, -1) : rawEditorLines;
    const safeContentLines = contentLines.length > 0 ? contentLines : [""];

    for (let i = 0; i < safeContentLines.length; i += 1) {
      const promptPrefix =
        i === 0
          ? styleVar(this.theme, "accent", "❯ ", { bold: true })
          : "  ";
      const fitted = fitWidthExact(safeContentLines[i] ?? "", contentWidth);
      const row = `${borderColor("│")} ${promptPrefix}${fitted} ${borderColor("│")}`;
      lines.push(withOuterMargin(row, width));
    }

    // Inner hairline divider
    lines.push(
      withOuterMargin(
        `${borderColor("├")}${dividerColor("─".repeat(horizontalSpan))}${borderColor("┤")}`,
        width,
      ),
    );

    // Bottom action bar inside the rounded box
    const barWidth = Math.max(1, boxWidth - 4);
    const barInner = fitWidthExact(this.renderBottomBar(barWidth), barWidth);
    lines.push(
      withOuterMargin(
        `${borderColor("│")} ${barInner} ${borderColor("│")}`,
        width,
      ),
    );

    lines.push(
      withOuterMargin(
        `${borderColor("╰")}${borderColor("─".repeat(horizontalSpan))}${borderColor("╯")}`,
        width,
      ),
    );

    return lines;
  }
}
