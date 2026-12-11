import type {
  ContextPreviewResult,
  ConversationId,
  HarsiHostClient,
  HostStatusSnapshot,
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

export interface ContextInspectorDashboardOptions {
  readonly hostClient: HarsiHostClient;
  readonly conversationId: ConversationId;
  readonly initialStatus: HostStatusSnapshot;
  readonly initialTheme: ResolvedTheme;
  readonly initialPreview?: ContextPreviewResult;
  readonly onInvalidate?: () => void;
  readonly viewportRows?: number;
}

function buildPercentBar(ratio: number, width = 14): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `[${"#".repeat(filled)}${".".repeat(Math.max(0, width - filled))}]`;
}

export class ContextInspectorDashboard implements DashboardComponent {
  readonly capturesViewportInput = true as const;

  private readonly hostClient: HarsiHostClient;
  private readonly conversationId: ConversationId;
  private readonly onInvalidate: (() => void) | undefined;
  private readonly viewportRows: number;

  private status: HostStatusSnapshot;
  private theme: ResolvedTheme;
  private preview: ContextPreviewResult | undefined;
  private loading = false;
  private loadError: string | undefined;
  private scrollOffset = 0;
  private disposed = false;
  private readonly inputAdapter = new NonTextPasteAdapter({
    onKey: (key) => {
      this.handleKeyInput(key);
    },
  });

  constructor(options: ContextInspectorDashboardOptions) {
    this.hostClient = options.hostClient;
    this.conversationId = options.conversationId;
    this.status = options.initialStatus;
    this.theme = options.initialTheme;
    this.preview = options.initialPreview;
    this.onInvalidate = options.onInvalidate;
    this.viewportRows = options.viewportRows ?? 16;

    if (!this.preview) {
      void this.refresh();
    }
  }

  async refresh(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.loading = true;
    this.loadError = undefined;
    try {
      const next = await this.hostClient.previewContext(this.conversationId);
      if (!this.disposed) {
        this.preview = next;
      }
    } catch (error) {
      if (!this.disposed) {
        this.loadError = error instanceof Error ? error.message : String(error);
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
  }

  handleEscape(): boolean {
    return false;
  }

  dispose(): void {
    this.disposed = true;
    this.inputAdapter.dispose();
  }

  invalidate(): void {
    // Derived from latest preview snapshot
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
    }
  }

  private buildBodyLines(width: number): string[] {
    const theme = this.theme;
    if (this.loadError) {
      return [
        truncateToWidth(
          theme.fg("diagnosticError", `Failed to load context preview: ${this.loadError}`),
          width,
        ),
      ];
    }
    if (!this.preview) {
      return [
        truncateToWidth(
          theme.fg("footerText", this.loading ? "Loading context preview..." : "No context preview."),
          width,
        ),
      ];
    }

    const total = Math.max(1, this.preview.totalTokens);
    const out: string[] = [];

    out.push(
      truncateToWidth(
        `Conversation: ${String(this.preview.conversationId)}  |  Total Tokens: ${this.preview.totalTokens}  |  Sections: ${this.preview.sections.length}  |  Static Boundary Index: ${this.preview.cacheBoundarySectionIndex}`,
        width,
      ),
    );
    out.push("");

    const boundaryLine = truncateToWidth(
      theme.fg(
        "replCardAccent",
        "--- CACHE BOUNDARY (static prefix above / dynamic tail below) ---",
        { bold: true },
      ),
      width,
    );

    if (
      this.preview.sections.length > 0 &&
      this.preview.cacheBoundarySectionIndex < 0
    ) {
      out.push(boundaryLine);
    }

    for (let i = 0; i < this.preview.sections.length; i++) {
      const sec = this.preview.sections[i]!;
      const ratio = sec.tokens / total;
      const pct = (ratio * 100).toFixed(1).padStart(5, " ");
      const bar = buildPercentBar(ratio, width >= 88 ? 16 : 10);
      const cacheTag = sec.cacheable
        ? theme.fg("diffAdd", "[cached] ")
        : theme.fg("footerText", "[dynamic]");
      const indexLabel = `${String(i + 1).padStart(2, "0")}.`;
      const nameCol = sec.name.slice(0, 28).padEnd(28, " ");
      const tokCol = `${String(sec.tokens).padStart(6, " ")} tok`;
      out.push(
        truncateToWidth(
          `${indexLabel} ${nameCol} ${tokCol} ${pct}% ${bar} ${cacheTag}`,
          width,
        ),
      );
      if (i === this.preview.cacheBoundarySectionIndex) {
        out.push(boundaryLine);
      }
    }

    return out;
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const theme = this.theme;
    const lines = renderDashboardHeader(
      "Context Inspector",
      `role: ${this.status.role}  |  model: ${this.status.model}  |  [Up/Down/PgUp/PgDn] Scroll  [r] Refresh  [Esc] Main Chat`,
      width,
      theme,
    );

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

    return lines;
  }
}
