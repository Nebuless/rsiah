import type {
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
} from "@harsi/core";
import type { TuiSlotRegistry } from "../slots/registry.js";
import type { ResolvedTheme } from "../theme/loader.js";
import {
  getInnerWidth,
  stylePill,
  styleVar,
  withOuterMargin,
} from "../theme/tokens.js";
import {
  truncateToWidth,
  visibleWidth,
  type Component,
} from "../tui-adapter.js";

export interface StatusChromeState {
  readonly status: HostStatusSnapshot;
  readonly taskGraph: HostTaskGraphSnapshot;
  readonly theme: ResolvedTheme;
  readonly extraDiagnostics?: readonly string[];
  readonly workspaceLabel?: string;
  readonly railExpanded?: boolean;
  readonly showDivider?: boolean;
}

export function createDefaultHostStatus(): HostStatusSnapshot {
  return {
    role: "default",
    model: "unknown",
    modelProfile: "frontier",
    harnessSha: "0000000",
    sessionOverlayCount: 0,
    sandboxMode: "enforced",
    rsiPaused: false,
    usageUsd: 0,
    contextTokens: 0,
    diagnostics: [],
  };
}

export function createEmptyTaskGraph(): HostTaskGraphSnapshot {
  return {
    nodes: [],
  };
}

export function formatContextTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) {
    return "0 tok";
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M tok`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k tok`;
  }
  return `${Math.round(tokens)} tok`;
}

export function formatUsageUsd(usageUsd: number): string {
  if (!Number.isFinite(usageUsd) || usageUsd < 0) {
    return "$0.00";
  }
  if (usageUsd > 0 && usageUsd < 0.01) {
    return `$${usageUsd.toFixed(4)}`;
  }
  return `$${usageUsd.toFixed(2)}`;
}

export function countPendingCheckpoints(taskGraph: HostTaskGraphSnapshot): number {
  let count = 0;
  for (const node of taskGraph.nodes) {
    if (
      node.status === "waiting_checkpoint" ||
      (node.kind === "checkpoint" && node.status === "pending")
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Single-line Tokyo Dusk top header bar (`◈ harsi  [role: ...]  [sandbox: ...]`)
 * with optional bottom hairline divider and 2ch outer horizontal breathing margin.
 */
export class HeaderPillBar implements Component {
  private state: StatusChromeState;

  constructor(
    initialState: StatusChromeState,
    private readonly slots: TuiSlotRegistry,
  ) {
    this.state = initialState;
  }

  update(next: Partial<StatusChromeState>): void {
    this.state = {
      ...this.state,
      ...next,
    };
  }

  invalidate(): void {
    // Stateless render from latest snapshot + slots
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const { innerWidth } = getInnerWidth(width);
    const {
      status,
      taskGraph,
      theme,
      workspaceLabel,
      railExpanded = false,
      showDivider = false,
    } = this.state;

    const brand = `${styleVar(theme, "accent2", "◈", { bold: true })} ${styleVar(
      theme,
      "text",
      "harsi",
      { bold: true },
    )}`;

    const rolePill = stylePill(
      theme,
      "accent",
      ` [role: ${status.role}] `,
      { bold: true },
    );

    const sandboxPill =
      status.sandboxMode === "disabled"
        ? theme.style(" [sandbox: DISABLED] ", {
            bg: "headerPillBg",
            fg: "diagnosticError",
            bold: true,
          })
        : theme.style(" [sandbox: enforced] ", {
            bg: "headerPillBg",
            fg: "diffAdd",
          });

    const leftPills: string[] = [brand, rolePill, sandboxPill];

    if (workspaceLabel && workspaceLabel.trim().length > 0) {
      leftPills.push(styleVar(theme, "dim", workspaceLabel.trim()));
    }

    for (const pill of this.slots.getHeaderPills()) {
      const rendered = pill.render({ status, taskGraph, theme, width: innerWidth });
      if (rendered && rendered.length > 0) {
        leftPills.push(rendered);
      }
    }

    const hintOrder = [
      `${styleVar(theme, "muted", "^P")} ${styleVar(theme, "dim", "palette")}`,
      `${styleVar(theme, "muted", "^K")} ${styleVar(theme, "dim", "ckpt")}`,
      `${styleVar(theme, "muted", "^W")} ${styleVar(theme, "dim", "wf")}`,
      `${styleVar(theme, "accent", "^B")} ${styleVar(theme, "dim", railExpanded ? "hide" : "rail")}`,
    ];
    // Drop priority at narrow widths: ^W wf -> ^K ckpt -> ^P palette -> ^B rail
    const dropSequence = [2, 1, 0, 3];
    const activeHints = [...hintOrder];

    const joinLeft = (items: readonly string[]): string => items.join(" ");
    let leftText = joinLeft(leftPills);

    // If workspace label causes crowding against even 1 hint, drop workspace label when space is tight
    if (
      workspaceLabel &&
      visibleWidth(leftText) + visibleWidth(activeHints[3] ?? "") + 2 > innerWidth &&
      leftPills.length > 3
    ) {
      leftPills.splice(3, 1);
      leftText = joinLeft(leftPills);
    }

    const activeIndices = new Set<number>([0, 1, 2, 3]);
    for (const dropIdx of dropSequence) {
      const hintsStr = activeHints
        .filter((_, idx) => activeIndices.has(idx))
        .join("  ");
      if (visibleWidth(leftText) + (hintsStr ? visibleWidth(hintsStr) + 2 : 0) <= innerWidth) {
        break;
      }
      activeIndices.delete(dropIdx);
    }

    const rightText = activeHints
      .filter((_, idx) => activeIndices.has(idx))
      .join("  ");
    const leftWidth = visibleWidth(leftText);
    const rightWidth = visibleWidth(rightText);

    let headerInner: string;
    if (rightWidth > 0 && leftWidth + rightWidth + 2 <= innerWidth) {
      const gap = " ".repeat(innerWidth - leftWidth - rightWidth);
      headerInner = `${leftText}${gap}${rightText}`;
    } else {
      headerInner = truncateToWidth(leftText, innerWidth, "…");
    }

    const lines = [withOuterMargin(headerInner, width)];
    if (showDivider) {
      lines.push(
        withOuterMargin(
          styleVar(theme, "border", "─".repeat(Math.max(1, innerWidth))),
          width,
        ),
      );
    }
    return lines;
  }
}

/**
 * Composable bottom status footer + non-blocking diagnostic strip above it.
 */
export class StatusFooter implements Component {
  private state: StatusChromeState;

  constructor(
    initialState: StatusChromeState,
    private readonly slots: TuiSlotRegistry,
  ) {
    this.state = initialState;
  }

  update(next: Partial<StatusChromeState>): void {
    this.state = {
      ...this.state,
      ...next,
    };
  }

  invalidate(): void {
    // Stateless render from latest snapshot + slots
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const { innerWidth } = getInnerWidth(width);
    const {
      status,
      taskGraph,
      theme,
      extraDiagnostics = [],
      railExpanded = false,
    } = this.state;
    const lines: string[] = [];

    const allDiagnostics = [...status.diagnostics, ...extraDiagnostics].filter(
      (msg) => msg.trim().length > 0,
    );
    if (allDiagnostics.length > 0) {
      const first = allDiagnostics[0] ?? "";
      const suffix =
        allDiagnostics.length > 1 ? ` (+${allDiagnostics.length - 1} more)` : "";
      const diagLine = theme.fg(
        "diagnosticError",
        `! ${first}${suffix}`,
        { bold: true },
      );
      lines.push(withOuterMargin(truncateToWidth(diagLine, innerWidth), width));
    }

    interface FooterSegmentItem {
      readonly key: "model" | "harness" | "sandbox" | "rsi" | "checkpoint" | "slot";
      readonly text: string;
    }

    const leftItems: FooterSegmentItem[] = [];
    const rightParts: string[] = [];

    const profileRole =
      status.modelProfile === "small" ? "badgeSmall" : "badgeFrontier";
    const thinkingBadge =
      status.thinkingLevel && status.thinkingLevel !== "off"
        ? ` ${theme.fg("badgeFrontier", `[reasoning:${status.thinkingLevel}]`, { bold: true })}`
        : "";
    const modelSegment = `${styleVar(theme, "text", status.model, { bold: true })} ${theme.fg(
      profileRole,
      `[${status.modelProfile}]`,
      { bold: true },
    )}${thinkingBadge}`;
    leftItems.push({ key: "model", text: modelSegment });

    const isHexSha = /^[0-9a-f]+$/i.test(status.harnessSha);
    const shortSha =
      isHexSha && status.harnessSha.length > 7
        ? status.harnessSha.slice(0, 7)
        : status.harnessSha;
    const notesSuffix =
      status.sessionOverlayCount > 0
        ? ` (+${status.sessionOverlayCount} notes)`
        : "";
    leftItems.push({
      key: "harness",
      text: theme.fg("footerText", `harness@${shortSha}${notesSuffix}`),
    });

    if (status.sandboxMode === "disabled") {
      leftItems.push({
        key: "sandbox",
        text: theme.fg("diagnosticError", "WARN: SANDBOX DISABLED", { bold: true }),
      });
    }

    if (status.rsiPaused) {
      leftItems.push({
        key: "rsi",
        text: theme.fg("badgeSmall", "RSI PAUSED", { bold: true }),
      });
    }

    const pendingCheckpoints = countPendingCheckpoints(taskGraph);
    if (pendingCheckpoints > 0) {
      const label =
        pendingCheckpoints === 1
          ? "CHECKPOINT [Ctrl+K]"
          : `CHECKPOINTS (${pendingCheckpoints}) [Ctrl+K]`;
      leftItems.push({
        key: "checkpoint",
        text: theme.fg("badgeFrontier", label, { bold: true }),
      });
    }

    for (const seg of this.slots.getFooterSegments()) {
      const rendered = seg.render({ status, taskGraph, theme, width: innerWidth });
      if (!rendered || rendered.length === 0) {
        continue;
      }
      if (seg.align === "left") {
        leftItems.push({ key: "slot", text: rendered });
      } else {
        rightParts.push(rendered);
      }
    }

    if (railExpanded) {
      rightParts.push(styleVar(theme, "dim", "^B Hide Rail"));
    }

    rightParts.push(
      theme.fg(
        "footerText",
        `${formatContextTokens(status.contextTokens)} | ${formatUsageUsd(status.usageUsd)}`,
      ),
    );

    const sep = styleVar(theme, "border", " │ ");
    const fitRight = [...rightParts];
    let rightText = fitRight.join(sep);
    let rightWidth = visibleWidth(rightText);

    // At narrow widths, drop lower-priority segments first so urgent CHECKPOINT [Ctrl+K]
    // and model badges stay visible without slicing mid-word.
    const dropPriority: readonly FooterSegmentItem["key"][] = [
      "harness",
      "slot",
      "rsi",
      "sandbox",
      "checkpoint",
    ];
    const fittedLeft = [...leftItems];
    let leftText = fittedLeft.map((item) => item.text).join(sep);
    let leftWidth = visibleWidth(leftText);

    // Drop optional "^B Hide Rail" hint before dropping left items if narrow
    if (railExpanded && leftWidth + rightWidth + 2 > innerWidth && fitRight.length > 1) {
      const idx = fitRight.findIndex((part) => part.includes("Hide Rail"));
      if (idx !== -1) {
        fitRight.splice(idx, 1);
        rightText = fitRight.join(sep);
        rightWidth = visibleWidth(rightText);
      }
    }

    for (const dropKey of dropPriority) {
      while (fittedLeft.length > 1 && leftWidth + rightWidth + 2 > innerWidth) {
        const idx = fittedLeft.findIndex((item) => item.key === dropKey);
        if (idx === -1) {
          break;
        }
        fittedLeft.splice(idx, 1);
        leftText = fittedLeft.map((item) => item.text).join(sep);
        leftWidth = visibleWidth(leftText);
      }
    }

    let footerLine: string;
    if (leftWidth + rightWidth + 2 <= innerWidth) {
      const gap = " ".repeat(innerWidth - leftWidth - rightWidth);
      footerLine = `${leftText}${gap}${rightText}`;
    } else {
      footerLine = truncateToWidth(`${leftText}${sep}${rightText}`, innerWidth, "…");
    }

    lines.push(withOuterMargin(truncateToWidth(footerLine, innerWidth, "…"), width));
    return lines;
  }
}
