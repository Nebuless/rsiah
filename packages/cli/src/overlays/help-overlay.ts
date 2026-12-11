import { BUILTIN_SLASH_COMMANDS } from "../commands/parser.js";
import type { KeymapBindings } from "../keymap/loader.js";
import type { ResolvedTheme } from "../theme/loader.js";
import { SingleLineTextInputAdapter } from "./menu-input-adapter.js";
import { isDownKey, isEscapeKey, isUpKey, popLastCodePoint, renderBoxedFrame, type OverlayLifecycleComponent } from "./overlay-frame.js";

export class HelpOverlay implements OverlayLifecycleComponent {
  private query = "";
  private offset = 0;
  private theme: ResolvedTheme;
  private readonly entries: string[];
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    onAppendText: (text) => this.appendQueryText(text),
    onBackspace: () => this.backspaceQueryText(),
    onKey: (key) => this.handleKeyInput(key),
  });
  constructor(private readonly options: { theme: ResolvedTheme; bindings: KeymapBindings; onClose: () => void; onInvalidate?: () => void }) {
    this.theme = options.theme;
    this.entries = [
      ...Object.values(options.bindings).flatMap((binding) => binding.keys.map((key) => `Keybinds  ${key} — ${binding.description} (${binding.scope})`)),
      "Keybinds  Ctrl+M — Open model picker", "Keybinds  Ctrl+R — Open role picker",
      ...BUILTIN_SLASH_COMMANDS.map((command) => `${command.category}  ${command.name} — ${command.description}`),
    ];
  }
  setTheme(theme: ResolvedTheme): void { this.theme = theme; }
  invalidate(): void { this.options.onInvalidate?.(); }
  handleEscape(): boolean { this.options.onClose(); return true; }
  dispose(): void { this.inputAdapter.dispose(); }
  handleInput(data: string): void { this.inputAdapter.push(data); }
  private appendQueryText(text: string): void {
    this.query += text;
    this.offset = 0;
    this.invalidate();
  }
  private backspaceQueryText(): void {
    this.query = popLastCodePoint(this.query);
    this.offset = 0;
    this.invalidate();
  }
  private handleKeyInput(data: string): void {
    if (isEscapeKey(data)) { this.handleEscape(); return; }
    if (isUpKey(data)) this.offset = Math.max(0, this.offset - 1);
    else if (isDownKey(data)) this.offset = Math.min(Math.max(0, this.filtered().length - 1), this.offset + 1);
    this.invalidate();
  }
  private filtered(): string[] { return this.entries.filter((entry) => entry.toLowerCase().includes(this.query.toLowerCase())); }
  render(width: number): string[] {
    const lines = this.filtered().slice(this.offset, this.offset + 12);
    return renderBoxedFrame({ title: "Help", width, theme: this.theme, bodyLines: [`Search: ${this.query}▌`, ...lines, ...(lines.length ? [] : ["No matches"])], footerHint: "Type to search · ↑/↓ Scroll · Esc Close" });
  }
}
