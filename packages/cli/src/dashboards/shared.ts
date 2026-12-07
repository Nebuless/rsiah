import type { HostStatusSnapshot, HostTaskGraphNode, HostTaskGraphSnapshot } from "@harsi/core";
import type { ResolvedTheme } from "../theme/loader.js";
import { type Component, truncateToWidth } from "../tui-adapter.js";

export interface DashboardComponent extends Component {
  readonly capturesViewportInput: true;
  setTheme?(theme: ResolvedTheme): void;
  updateTaskGraph?(graph: HostTaskGraphSnapshot): void;
  updateStatus?(status: HostStatusSnapshot): void;
  handleEscape?(): boolean;
  dispose?(): void;
}

export function isPageUpKey(data: string): boolean {
  return data === "\x1b[5~";
}

export function isPageDownKey(data: string): boolean {
  return data === "\x1b[6~";
}

export function formatElapsedRangeMs(
  startedAt: number,
  finishedAt?: number,
  now = Date.now(),
): string {
  const end = finishedAt ?? now;
  const elapsed = Math.max(0, end - startedAt);
  if (elapsed < 1000) {
    return `${elapsed}ms`;
  }
  const seconds = elapsed / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.floor(seconds % 60);
  return `${minutes}m${String(remSeconds).padStart(2, "0")}s`;
}

export function renderTaskStatusBadge(
  status: HostTaskGraphNode["status"],
  theme: ResolvedTheme,
): string {
  switch (status) {
    case "pending":
      return theme.fg("footerText", "[PENDING]");
    case "running":
      return theme.fg("replCardAccent", "[RUNNING]", { bold: true });
    case "waiting_checkpoint":
      return theme.fg("diagnosticError", "[CHECKPOINT]", { bold: true });
    case "completed":
      return theme.fg("diffAdd", "[COMPLETED]");
    case "failed":
      return theme.fg("diagnosticError", "[FAILED]", { bold: true });
    case "stopped":
      return theme.fg("footerText", "[STOPPED]");
  }
}

export function renderDashboardHeader(
  title: string,
  subtitle: string,
  width: number,
  theme: ResolvedTheme,
): string[] {
  const border = theme.fg("overlayBorder", "─".repeat(Math.max(1, width)));
  return [
    truncateToWidth(theme.fg("overlayBorder", `=== ${title} ===`, { bold: true }), width),
    truncateToWidth(theme.fg("footerText", subtitle), width),
    border,
  ];
}

export function sliceScrollWindow(
  lines: readonly string[],
  scrollOffset: number,
  maxRows: number,
): {
  readonly visible: readonly string[];
  readonly clampedOffset: number;
  readonly maxOffset: number;
} {
  const windowRows = Math.max(1, maxRows);
  const maxOffset = Math.max(0, lines.length - windowRows);
  const clampedOffset = Math.max(0, Math.min(scrollOffset, maxOffset));
  return {
    visible: lines.slice(clampedOffset, clampedOffset + windowRows),
    clampedOffset,
    maxOffset,
  };
}
