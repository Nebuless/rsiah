import type { HostSessionSummary } from "@harsi/core";
import { scoreFuzzyCandidate } from "../components/autocomplete.js";
import type { ResolvedTheme } from "../theme/loader.js";
import { truncateToWidth } from "../tui-adapter.js";
import { SingleLineTextInputAdapter } from "./menu-input-adapter.js";
import { isDownKey, isEnterKey, isEscapeKey, isUpKey, popLastCodePoint, renderBoxedFrame, type OverlayLifecycleComponent } from "./overlay-frame.js";

export class SessionsOverlay implements OverlayLifecycleComponent {
  private query = "";
  private selected = 0;
  private sessions: readonly HostSessionSummary[] = [];
  private error = "";
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    onAppendText: (text) => this.appendQueryText(text),
    onBackspace: () => this.backspaceQueryText(),
    onKey: (key) => this.handleKeyInput(key),
  });
  constructor(private readonly options: {
    theme: ResolvedTheme;
    list: () => Promise<readonly HostSessionSummary[]>;
    onSelect: (session: HostSessionSummary) => Promise<void>;
    onClose: () => void;
    onInvalidate: () => void;
  }) {}
  async refresh(): Promise<void> {
    try { this.sessions = await this.options.list(); }
    catch (error) { this.error = error instanceof Error ? error.message : String(error); }
    this.invalidate();
  }
  setTheme(theme: ResolvedTheme): void { this.options.theme = theme; this.invalidate(); }
  invalidate(): void { this.options.onInvalidate(); }
  handleEscape(): boolean { return false; }
  getFilteredSessions(): readonly HostSessionSummary[] {
    const query = this.query.trim().toLowerCase();
    if (!query) return this.sessions;
    return this.sessions.map((session) => ({ session, score: scoreFuzzyCandidate(query, `${session.id} ${session.preview}`.toLowerCase(), 0) }))
      .filter((item) => Number.isFinite(item.score)).sort((a, b) => b.score - a.score).map((item) => item.session);
  }
  dispose(): void { this.inputAdapter.dispose(); }
  handleInput(data: string): void { this.inputAdapter.push(data); }
  private appendQueryText(text: string): void {
    this.query += text;
    this.selected = 0;
    this.invalidate();
  }
  private backspaceQueryText(): void {
    this.query = popLastCodePoint(this.query);
    this.selected = 0;
    this.invalidate();
  }
  private handleKeyInput(data: string): void {
    const sessions = this.getFilteredSessions();
    if (isEscapeKey(data)) { this.options.onClose(); return; }
    if (isUpKey(data)) this.selected = (this.selected - 1 + sessions.length) % (sessions.length || 1);
    else if (isDownKey(data)) this.selected = (this.selected + 1) % (sessions.length || 1);
    else if (isEnterKey(data)) {
      const session = sessions[this.selected];
      if (session) void this.options.onSelect(session).catch((error: unknown) => { this.error = error instanceof Error ? error.message : String(error); this.invalidate(); });
    }
    this.invalidate();
  }
  render(width: number): string[] {
    const theme = this.options.theme;
    const sessions = this.getFilteredSessions();
    const start = Math.max(0, Math.min(this.selected - 4, sessions.length - 8));
    const bodyLines = [`${theme.fg("replCardAccent", "Filter: ")}${this.query}${theme.fg("replCardAccent", "▌")}`];
    if (this.error) bodyLines.push(theme.fg("diagnosticError", this.error));
    if (!sessions.length) bodyLines.push(theme.fg("footerText", "  No sessions found"));
    for (const [offset, session] of sessions.slice(start, start + 8).entries()) {
      const selected = start + offset === this.selected;
      const label = `${selected ? "❯" : " "} ${session.active ? "●" : " "} ${session.id} · ${session.messageCount} messages · ${session.preview || "New session"}`;
      bodyLines.push(truncateToWidth(selected ? theme.fg("replCardAccent", label) : label, Math.max(20, width - 4)));
    }
    return renderBoxedFrame({ title: "Sessions", bodyLines, footerHint: "Type to filter · ↑/↓ select · Enter switch · Esc close", width, theme, borderRole: "overlayBorder" });
  }
}
