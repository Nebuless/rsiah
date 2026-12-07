import type {
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
} from "@harsi/core";
import type { TuiSlotRegistry } from "../slots/registry.js";
import type { ResolvedTheme } from "../theme/loader.js";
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
 * Top header bar rendering built-in `[role: ...]` and `[sandbox: ...]` pills
 * along with custom `TuiSlotRegistry` header pills.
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

    const { status, taskGraph, theme } = this.state;
    const pills: string[] = [];

    const rolePill = theme.style(` [role: ${status.role}] `, {
      bg: "headerPillBg",
      fg: "footerText",
      bold: true,
    });
    pills.push(rolePill);

    if (status.sandboxMode === "disabled") {
      pills.push(
        theme.style(" [sandbox: DISABLED] ", {
          bg: "headerPillBg",
          fg: "diagnosticError",
          bold: true,
        }),
      );
    } else {
      pills.push(
        theme.style(" [sandbox: enforced] ", {
          bg: "headerPillBg",
          fg: "diffAdd",
        }),
      );
    }

    for (const pill of this.slots.getHeaderPills()) {
      const rendered = pill.render({ status, taskGraph, theme, width });
      if (rendered && rendered.length > 0) {
        pills.push(rendered);
      }
    }

    const joined = pills.join(" ");
    return [truncateToWidth(joined, width)];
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

    const { status, taskGraph, theme, extraDiagnostics = [] } = this.state;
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
      lines.push(truncateToWidth(diagLine, width));
    }

    const leftParts: string[] = [];
    const rightParts: string[] = [];

    const profileRole =
      status.modelProfile === "small" ? "badgeSmall" : "badgeFrontier";
    const thinkingBadge =
      status.thinkingLevel && status.thinkingLevel !== "off"
        ? ` ${theme.fg("badgeFrontier", `[reasoning:${status.thinkingLevel}]`, { bold: true })}`
        : "";
    const modelSegment = `${theme.fg("footerText", status.model, { bold: true })} ${theme.fg(
      profileRole,
      `[${status.modelProfile}]`,
      { bold: true },
    )}${thinkingBadge}`;
    leftParts.push(modelSegment);

    const isHexSha = /^[0-9a-f]+$/i.test(status.harnessSha);
    const shortSha =
      isHexSha && status.harnessSha.length > 7
        ? status.harnessSha.slice(0, 7)
        : status.harnessSha;
    const notesSuffix =
      status.sessionOverlayCount > 0
        ? ` (+${status.sessionOverlayCount} notes)`
        : "";
    leftParts.push(
      theme.fg("footerText", `harness@${shortSha}${notesSuffix}`),
    );

    if (status.sandboxMode === "disabled") {
      leftParts.push(
        theme.fg("diagnosticError", "WARN: SANDBOX DISABLED", { bold: true }),
      );
    }

    if (status.rsiPaused) {
      leftParts.push(
        theme.fg("badgeSmall", "RSI PAUSED", { bold: true }),
      );
    }

    const pendingCheckpoints = countPendingCheckpoints(taskGraph);
    if (pendingCheckpoints > 0) {
      const label =
        pendingCheckpoints === 1
          ? "CHECKPOINT [Ctrl+K]"
          : `CHECKPOINTS (${pendingCheckpoints}) [Ctrl+K]`;
      leftParts.push(theme.fg("badgeFrontier", label, { bold: true }));
    }

    for (const seg of this.slots.getFooterSegments()) {
      const rendered = seg.render({ status, taskGraph, theme, width });
      if (!rendered || rendered.length === 0) {
        continue;
      }
      if (seg.align === "left") {
        leftParts.push(rendered);
      } else {
        rightParts.push(rendered);
      }
    }

    rightParts.push(
      theme.fg(
        "footerText",
        `${formatContextTokens(status.contextTokens)} | ${formatUsageUsd(status.usageUsd)}`,
      ),
    );

    const sep = theme.fg("footerText", "  |  ");
    const rightText = rightParts.join(sep);
    const rightWidth = visibleWidth(rightText);

    // At narrow widths, drop the lower-priority harness@... label first (index 1)
    // before dropping other trailing segments so urgent badges (WARN/RSI/CHECKPOINT)
    // remain visible and labels are not sliced mid-word.
    const fittedLeft = [...leftParts];
    let harnessDropped = false;
    let leftText = fittedLeft.join(sep);
    let leftWidth = visibleWidth(leftText);
    while (fittedLeft.length > 1 && leftWidth + rightWidth + 2 > width) {
      if (!harnessDropped && fittedLeft.length > 1) {
        fittedLeft.splice(1, 1);
        harnessDropped = true;
      } else {
        fittedLeft.pop();
      }
      leftText = fittedLeft.join(sep);
      leftWidth = visibleWidth(leftText);
    }

    let footerLine: string;
    if (leftWidth + rightWidth + 2 <= width) {
      const gap = " ".repeat(width - leftWidth - rightWidth);
      footerLine = `${leftText}${gap}${rightText}`;
    } else {
      footerLine = truncateToWidth(`${leftText}  |  ${rightText}`, width, "…");
    }

    lines.push(truncateToWidth(footerLine, width, "…"));
    return lines;
  }
}
