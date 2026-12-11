import type {
  HarsiHostClient,
  HostStatusSnapshot,
  SimRecordSummary,
} from "@harsi/core";
import { NonTextPasteAdapter } from "../overlays/menu-input-adapter.js";
import { isDownKey, isUpKey } from "../overlays/overlay-frame.js";
import type { ResolvedTheme } from "../theme/loader.js";
import { truncateToWidth } from "../tui-adapter.js";
import {
  type DashboardComponent,
  isPageDownKey,
  isPageUpKey,
  renderDashboardHeader,
  sliceScrollWindow,
} from "./shared.js";

export interface SimInspectorDashboardOptions {
  readonly hostClient: HarsiHostClient;
  readonly initialStatus: HostStatusSnapshot;
  readonly initialTheme: ResolvedTheme;
  readonly initialRecords?: readonly SimRecordSummary[];
  readonly initialDiff?: string;
  readonly onInvalidate?: () => void;
  readonly viewportRows?: number;
}

function renderOutcomeBadge(
  outcome: SimRecordSummary["outcome"],
  theme: ResolvedTheme,
): string {
  switch (outcome) {
    case "promoted":
      return theme.fg("diffAdd", "[promoted]", { bold: true });
    case "rejected":
      return theme.fg("diagnosticError", "[rejected]", { bold: true });
    case "reverted":
      return theme.fg("diagnosticError", "[reverted]");
    case "canary_warning":
      return theme.fg("replCardAccent", "[canary_warning]", { bold: true });
    default:
      return theme.fg("footerText", "[recorded]");
  }
}

function colorizeDiffLine(line: string, theme: ResolvedTheme): string {
  if (line.startsWith("+") && !line.startsWith("+++")) {
    return theme.fg("diffAdd", line);
  }
  if (line.startsWith("-") && !line.startsWith("---")) {
    return theme.fg("diffDel", line);
  }
  if (line.startsWith("@@")) {
    return theme.fg("replCardAccent", line);
  }
  if (
    line.startsWith("diff --git") ||
    line.startsWith("index ") ||
    line.startsWith("---") ||
    line.startsWith("+++")
  ) {
    return theme.fg("footerText", line);
  }
  return line;
}

export class SimInspectorDashboard implements DashboardComponent {
  readonly capturesViewportInput = true as const;

  private readonly hostClient: HarsiHostClient;
  private readonly onInvalidate: (() => void) | undefined;
  private readonly viewportRows: number;

  private status: HostStatusSnapshot;
  private rsiPaused: boolean;
  private theme: ResolvedTheme;
  private records: readonly SimRecordSummary[] | undefined;
  private diffText: string | undefined;
  private loading = false;
  private feedbackMessage: string | undefined;
  private scrollOffset = 0;
  private disposed = false;
  private readonly inputAdapter = new NonTextPasteAdapter({
    onKey: (key) => {
      this.handleKeyInput(key);
    },
  });

  constructor(options: SimInspectorDashboardOptions) {
    this.hostClient = options.hostClient;
    this.status = options.initialStatus;
    this.rsiPaused = options.initialStatus.rsiPaused;
    this.theme = options.initialTheme;
    this.records = options.initialRecords;
    this.diffText = options.initialDiff;
    this.onInvalidate = options.onInvalidate;
    this.viewportRows = options.viewportRows ?? 16;

    if (this.records === undefined || this.diffText === undefined) {
      void this.refresh();
    }
  }

  async refresh(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.loading = true;
    try {
      const [records, diff] = await Promise.all([
        this.hostClient.listSimRecords(),
        this.hostClient.getHarnessDiff(),
      ]);
      if (!this.disposed) {
        this.records = records;
        this.diffText = diff;
      }
    } catch (error) {
      if (!this.disposed) {
        const msg = error instanceof Error ? error.message : String(error);
        this.feedbackMessage = `Refresh error: ${msg}`;
      }
    } finally {
      if (!this.disposed) {
        this.loading = false;
        this.onInvalidate?.();
      }
    }
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
  }

  updateStatus(status: HostStatusSnapshot): void {
    this.status = status;
    this.rsiPaused = status.rsiPaused;
  }

  handleEscape(): boolean {
    return false;
  }

  dispose(): void {
    this.disposed = true;
    this.inputAdapter.dispose();
  }

  invalidate(): void {
    // Derived from latest records and diffText
  }

  handleInput(data: string): void {
    this.inputAdapter.push(data);
  }

  private handleKeyInput(data: string): void {
    if (isUpKey(data)) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.onInvalidate?.();
      return;
    }
    if (isDownKey(data)) {
      this.scrollOffset += 1;
      this.onInvalidate?.();
      return;
    }
    if (isPageUpKey(data)) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 8);
      this.onInvalidate?.();
      return;
    }
    if (isPageDownKey(data)) {
      this.scrollOffset += 8;
      this.onInvalidate?.();
      return;
    }
    if (data === "r") {
      void this.refresh();
      return;
    }
    if (data === "u") {
      void this.undoLastEdit();
      return;
    }
    if (data === "p") {
      void this.toggleRsiPaused();
    }
  }

  private async undoLastEdit(): Promise<void> {
    try {
      await this.hostClient.undoLastHarnessEdit(true);
      this.feedbackMessage = "Reverted last harness edit (logged to SIM).";
      await this.refresh();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.feedbackMessage = `Undo failed: ${msg}`;
      this.onInvalidate?.();
    }
  }

  private async toggleRsiPaused(): Promise<void> {
    const nextPaused = !this.rsiPaused;
    try {
      await this.hostClient.setRsiPaused(nextPaused);
      this.rsiPaused = nextPaused;
      this.feedbackMessage = nextPaused ? "RSI paused." : "RSI resumed.";
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.feedbackMessage = `Toggle RSI failed: ${msg}`;
    }
    this.onInvalidate?.();
  }

  private buildBodyLines(width: number): string[] {
    const theme = this.theme;
    const out: string[] = [];

    const grouped = new Map<string, SimRecordSummary[]>();
    for (const rec of this.records ?? []) {
      const list = grouped.get(rec.rootCauseId) ?? [];
      list.push(rec);
      grouped.set(rec.rootCauseId, list);
    }

    out.push(
      truncateToWidth(
        theme.fg("overlayBorder", `SIM Records (${this.records?.length ?? 0})`, {
          bold: true,
        }),
        width,
      ),
    );

    if (this.records === undefined && this.loading) {
      out.push(truncateToWidth(theme.fg("footerText", "  Loading SIM records..."), width));
    } else if (grouped.size === 0) {
      out.push(truncateToWidth(theme.fg("footerText", "  No SIM records recorded."), width));
    } else {
      for (const [rootCauseId, items] of grouped) {
        out.push(
          truncateToWidth(
            theme.fg("replCardAccent", `  rootCause: ${rootCauseId} (${items.length})`, {
              bold: true,
            }),
            width,
          ),
        );
        for (const rec of items) {
          const badge = renderOutcomeBadge(rec.outcome, theme);
          const revertInfo = rec.revertedCommitSha
            ? ` (reverted ${rec.revertedCommitSha.slice(0, 8)})`
            : "";
          out.push(
            truncateToWidth(
              `    ${badge} ${rec.id}: ${rec.summary}${revertInfo}`,
              width,
            ),
          );
        }
      }
    }

    out.push("");
    out.push(
      truncateToWidth(
        theme.fg("overlayBorder", "Harness Unified Diff", { bold: true }),
        width,
      ),
    );

    const trimmedDiff = (this.diffText ?? "").trimEnd();
    if (this.diffText === undefined && this.loading) {
      out.push(truncateToWidth(theme.fg("footerText", "  Loading harness diff..."), width));
    } else if (trimmedDiff.length === 0) {
      out.push(truncateToWidth(theme.fg("footerText", "  (no uncommitted harness diff)"), width));
    } else {
      for (const rawLine of trimmedDiff.split(/\r?\n/)) {
        out.push(truncateToWidth(colorizeDiffLine(rawLine, theme), width));
      }
    }

    return out;
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const theme = this.theme;
    const rsiState = this.rsiPaused
      ? theme.fg("diagnosticError", "PAUSED", { bold: true })
      : theme.fg("diffAdd", "ACTIVE", { bold: true });

    const lines = renderDashboardHeader(
      "SIM & Harness Diff Inspector",
      `sha: ${this.status.harnessSha}  |  [u] Undo Edit  [p] ${this.rsiPaused ? "Resume" : "Pause"} RSI  [r] Refresh  [Esc] Main Chat`,
      width,
      theme,
    );
    lines.push(truncateToWidth(`RSI Status: ${rsiState}`, width));
    lines.push("");

    const bodyLines = this.buildBodyLines(width);
    const windowed = sliceScrollWindow(bodyLines, this.scrollOffset, this.viewportRows);
    this.scrollOffset = windowed.clampedOffset;
    lines.push(...windowed.visible);

    if (bodyLines.length > this.viewportRows) {
      const start = windowed.clampedOffset + 1;
      const end = Math.min(bodyLines.length, windowed.clampedOffset + windowed.visible.length);
      lines.push(
        truncateToWidth(
          theme.fg("footerText", `Lines ${start}-${end} of ${bodyLines.length}`),
          width,
        ),
      );
    }

    if (this.feedbackMessage) {
      lines.push("");
      lines.push(truncateToWidth(theme.fg("footerText", this.feedbackMessage), width));
    }

    return lines;
  }
}
