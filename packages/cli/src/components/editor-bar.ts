import { countPipelineStages } from "../commands/parser.js";
import type { ResolvedTheme } from "../theme/loader.js";
import {
  Editor,
  piMatchesKey,
  SelectList,
  truncateToWidth,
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
  readonly onSubmit?: (text: string) => void | Promise<void>;
  readonly onChange?: (text: string) => void;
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
 * Interactive Main Chat editor wrapping `@earendil-works/pi-tui`'s `Editor` with:
 * - Bracketed Paste (`\x1b[200~` ... `\x1b[201~`) preservation
 * - Low-latency synchronous multi-source `AutocompleteEngine` + `SelectList` popup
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

  constructor(options: EditorBarOptions) {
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
        editor.addToHistory(submittedText);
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

    const nextText = applied.lines.join("\n");
    this.closeAutocomplete();
    this.editor.setText(nextText);
    this.moveEditorCursorTo(applied.lines, applied.cursorLine, applied.cursorCol);
    this.onChangeCallback?.(this.getText());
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
        this.closeAutocomplete();
        this.editor.handleInput(data);
        this.tui.requestRender();
        return;
      }
    } else if (isTab) {
      this.refreshAutocomplete({ force: true });
      this.tui.requestRender();
      return;
    }

    this.editor.handleInput(data);
    this.refreshAutocomplete({ force: false });
    this.tui.requestRender();
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const lines: string[] = [];
    const stageCount = this.getPipelineStageCount();
    if (stageCount >= 2) {
      const badge = this.theme.fg(
        "badgeFrontier",
        `Pipeline: ${stageCount} stages`,
        { bold: true },
      );
      lines.push(truncateToWidth(badge, width));
    }

    for (const line of this.editor.render(width)) {
      lines.push(line);
    }

    if (this.autocompleteList) {
      const popupHeader = this.theme.fg(
        "footerText",
        "Autocomplete (Up/Down navigate, Tab accept, Esc close)",
      );
      lines.push(truncateToWidth(popupHeader, width));
      for (const itemLine of this.autocompleteList.render(width)) {
        lines.push(truncateToWidth(itemLine, width));
      }
    }

    return lines;
  }
}
