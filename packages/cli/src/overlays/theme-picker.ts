import { BUILTIN_THEME_NAMES, getBuiltinTheme } from "../theme/defaults.js";
import { compileTheme, type ResolvedTheme } from "../theme/loader.js";
import { NonTextPasteAdapter } from "./menu-input-adapter.js";
import { isDownKey, isEnterKey, isEscapeKey, isUpKey, renderBoxedFrame, type OverlayLifecycleComponent } from "./overlay-frame.js";

export interface ThemePickerOptions {
  readonly theme: ResolvedTheme;
  readonly onPreview: (theme: ResolvedTheme) => void;
  readonly onCancel: (theme: ResolvedTheme) => void;
  readonly onSelect: (name: string) => void;
  readonly onClose: () => void;
  readonly onInvalidate?: () => void;
}

export class ThemePickerOverlay implements OverlayLifecycleComponent {
  private theme: ResolvedTheme;
  private index: number;
  private committed = false;
  private error?: string;
  private readonly inputAdapter = new NonTextPasteAdapter({
    onKey: (key) => {
      this.handleKeyInput(key);
    },
  });
  constructor(private readonly options: ThemePickerOptions) {
    this.theme = options.theme;
    this.index = Math.max(0, BUILTIN_THEME_NAMES.findIndex((name) => name === options.theme.name));
  }
  setTheme(theme: ResolvedTheme): void { this.theme = theme; }
  invalidate(): void { this.options.onInvalidate?.(); }
  handleEscape(): boolean { this.options.onClose(); return true; }
  dispose(): void {
    this.inputAdapter.dispose();
    if (!this.committed) this.options.onCancel(this.options.theme);
  }
  handleInput(data: string): void {
    this.inputAdapter.push(data);
  }
  private handleKeyInput(data: string): void {
    if (isEscapeKey(data)) { this.handleEscape(); return; }
    if (isUpKey(data) || isDownKey(data)) {
      this.index = (this.index + (isUpKey(data) ? -1 : 1) + BUILTIN_THEME_NAMES.length) % BUILTIN_THEME_NAMES.length;
      this.options.onPreview(compileTheme(getBuiltinTheme(BUILTIN_THEME_NAMES[this.index]!)!, this.theme.colorMode));
      this.invalidate();
    } else if (isEnterKey(data)) {
      try {
        this.options.onSelect(BUILTIN_THEME_NAMES[this.index]!);
        this.committed = true;
        this.options.onClose();
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
        this.invalidate();
      }
    }
  }
  render(width: number): string[] {
    return renderBoxedFrame({ title: "Themes", width, theme: this.theme, bodyLines: [...BUILTIN_THEME_NAMES.map((name, i) => i === this.index ? this.theme.fg("replCardAccent", `❯ ${name}`, { bold: true }) : `  ${name}`), ...(this.error ? [this.theme.fg("diagnosticError", this.error)] : [])], footerHint: "↑/↓ Preview · Enter Select · Esc Cancel" });
  }
}
