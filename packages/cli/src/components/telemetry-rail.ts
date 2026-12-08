import type {
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
} from "@harsi/core";
import type { Component } from "../tui-adapter.js";
import { truncateToWidth, visibleWidth } from "../tui-adapter.js";
import type { ResolvedTheme } from "../theme/loader.js";
import {
  fitWidthExact,
  formatCostUsd,
  formatTokenCount,
  styleVar,
} from "../theme/tokens.js";
import type { SkillScope } from "./autocomplete.js";

export interface TelemetrySkillEntry {
  readonly slug: string;
  readonly scope?: SkillScope;
}

export const TELEMETRY_RAIL_WIDTH = 28;
export const TELEMETRY_RAIL_MIN_TERMINAL_WIDTH = 100;

export interface TelemetryRailState {
  readonly status: HostStatusSnapshot;
  readonly taskGraph: HostTaskGraphSnapshot;
  readonly theme: ResolvedTheme;
  readonly skills?: readonly (string | TelemetrySkillEntry)[];
  readonly contextBudgetTokens?: number;
}

const DEFAULT_CONTEXT_BUDGET_TOKENS = 128_000;

function normalizeSkills(
  skills?: readonly (string | TelemetrySkillEntry)[],
): readonly TelemetrySkillEntry[] {
  if (!skills) {
    return [];
  }
  return skills.map((item) =>
    typeof item === "string" ? { slug: item } : item,
  );
}

/**
 * Collapsible right-hand Telemetry Rail (`Ctrl+B`), rendered side-by-side with
 * the main pane when expanded and terminal width >= 100 columns.
 */
export class TelemetryRailComponent implements Component {
  private status: HostStatusSnapshot;
  private taskGraph: HostTaskGraphSnapshot;
  private theme: ResolvedTheme;
  private skills: readonly TelemetrySkillEntry[];
  private readonly contextBudgetTokens: number;

  constructor(state: TelemetryRailState) {
    this.status = state.status;
    this.taskGraph = state.taskGraph;
    this.theme = state.theme;
    this.skills = normalizeSkills(state.skills);
    this.contextBudgetTokens =
      state.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS;
  }

  setStatus(status: HostStatusSnapshot): void {
    this.status = status;
  }

  setTaskGraph(taskGraph: HostTaskGraphSnapshot): void {
    this.taskGraph = taskGraph;
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
  }

  setSkills(skills: readonly (string | TelemetrySkillEntry)[]): void {
    this.skills = normalizeSkills(skills);
  }

  invalidate(): void {
    // Stateless render from live snapshots.
  }

  render(width: number = TELEMETRY_RAIL_WIDTH): string[] {
    const colWidth = Math.max(12, width);
    const border = (text: string): string => styleVar(this.theme, "border", text);
    const innerWidth = Math.max(1, colWidth - 3);

    const frame = (content: string): string => {
      const clamped = truncateToWidth(content, innerWidth, "");
      const pad = Math.max(0, innerWidth - visibleWidth(clamped));
      return fitWidthExact(`${border("│")} ${clamped}${" ".repeat(pad)} `, colWidth);
    };

    const blank = (): string => frame("");
    const sectionHeader = (label: string): string =>
      frame(styleVar(this.theme, "dim", label, { bold: true }));

    const lines: string[] = [];

    // Header row: TELEMETRY RAIL + ^B Hide
    const title = styleVar(this.theme, "muted", "TELEMETRY RAIL", { bold: true });
    const hideHint = styleVar(this.theme, "accent", "^B Hide");
    const headerGap = Math.max(
      1,
      innerWidth - visibleWidth(title) - visibleWidth(hideHint),
    );
    lines.push(frame(`${title}${" ".repeat(headerGap)}${hideHint}`));
    lines.push(
      fitWidthExact(`${border("├")}${border("─".repeat(Math.max(1, colWidth - 1)))}`, colWidth),
    );

    // CONTEXT CACHE
    lines.push(sectionHeader("CONTEXT CACHE"));
    const ratio = Math.min(
      1,
      Math.max(0, this.status.contextTokens / Math.max(1, this.contextBudgetTokens)),
    );
    const meterSlots = Math.min(10, Math.max(6, innerWidth - 14));
    const filledCount =
      this.status.contextTokens > 0
        ? Math.max(1, Math.round(ratio * meterSlots))
        : 0;
    const emptyCount = Math.max(0, meterSlots - filledCount);
    const meterBar = `${styleVar(this.theme, "accent", "█".repeat(filledCount))}${styleVar(
      this.theme,
      "border",
      "░".repeat(emptyCount),
    )}`;
    const tokLabel = styleVar(
      this.theme,
      "text",
      formatTokenCount(this.status.contextTokens),
    );
    lines.push(frame(`${meterBar} ${tokLabel}`));

    const costStr = styleVar(
      this.theme,
      "ok",
      formatCostUsd(this.status.usageUsd),
      { bold: true },
    );
    const reasoningLevel = this.status.thinkingLevel;
    const reasoningStr =
      reasoningLevel && reasoningLevel !== "off"
        ? styleVar(this.theme, "accent2", `[reasoning:${reasoningLevel}]`)
        : styleVar(this.theme, "dim", "reasoning:off");
    lines.push(frame(`${costStr}  ${reasoningStr}`));

    lines.push(blank());

    const modifiedFiles = this.status.modifiedFiles ?? [];
    if (modifiedFiles.length > 0) {
      const added = modifiedFiles.reduce((sum, file) => sum + file.added, 0);
      const removed = modifiedFiles.reduce((sum, file) => sum + file.removed, 0);
      lines.push(sectionHeader("MODIFIED FILES"));
      lines.push(frame(`${styleVar(this.theme, "ok", `+${added}`)} ${styleVar(this.theme, "err", `-${removed}`)}`));
      for (const file of modifiedFiles.slice(0, 6)) {
        const stats = file.untracked ? styleVar(this.theme, "ok", "[new]") :
          `${styleVar(this.theme, "ok", `+${file.added}`)} ${styleVar(this.theme, "err", `-${file.removed}`)}`;
        const available = Math.max(0, innerWidth - visibleWidth(stats) - 1);
        let name = file.path;
        if (visibleWidth(name) > available) {
          const chars = Array.from(name);
          while (chars.length && visibleWidth(`…${chars.join("")}`) > available) chars.shift();
          name = available > 0 ? `…${chars.join("")}` : "";
        }
        lines.push(frame(`${name}${name ? " " : ""}${stats}`));
      }
      if (modifiedFiles.length > 6) lines.push(frame(styleVar(this.theme, "dim", `+${modifiedFiles.length - 6} more`)));
      lines.push(blank());
    }

    // RSI OVERLAYS (<count>)
    lines.push(
      sectionHeader(`RSI OVERLAYS (${this.status.sessionOverlayCount})`),
    );
    if (this.status.sessionOverlayCount > 0) {
      lines.push(
        frame(
          styleVar(
            this.theme,
            "ok",
            `● ${this.status.sessionOverlayCount} active overlay${this.status.sessionOverlayCount === 1 ? "" : "s"}`,
          ),
        ),
      );
    } else {
      lines.push(frame(styleVar(this.theme, "dim", "○ 0 active overlays")));
    }
    if (this.status.rsiPaused) {
      lines.push(
        frame(styleVar(this.theme, "warn", "⏸ RSI paused", { bold: true })),
      );
    }

    lines.push(blank());

    // WORKFLOWS & TASKS
    let running = 0;
    let completed = 0;
    let checkpoints = 0;
    let failed = 0;
    for (const node of this.taskGraph.nodes) {
      if (node.status === "running") {
        running += 1;
      } else if (node.status === "completed") {
        completed += 1;
      } else if (node.status === "waiting_checkpoint") {
        checkpoints += 1;
      } else if (node.status === "failed") {
        failed += 1;
      }
    }

    lines.push(sectionHeader("WORKFLOWS & TASKS"));
    const runText = styleVar(
      this.theme,
      running > 0 ? "accent" : "muted",
      `▶ ${running} run`,
    );
    const doneText = styleVar(this.theme, "ok", `✓ ${completed} done`);
    const failSuffix =
      failed > 0 ? ` ${styleVar(this.theme, "err", `✕ ${failed}`)}` : "";
    lines.push(frame(`${runText}  ${doneText}${failSuffix}`));

    if (checkpoints > 0) {
      lines.push(
        frame(
          styleVar(this.theme, "err", `⚑ ${checkpoints} ckpt pending`, {
            bold: true,
          }),
        ),
      );
    } else {
      lines.push(frame(styleVar(this.theme, "dim", "⚑ 0 ckpt pending")));
    }

    const subagents = this.taskGraph.nodes.filter((n) => n.kind === "subagent");
    if (subagents.length > 0) {
      lines.push(blank());
      const activeSubs = subagents.filter((n) => n.status === "running" || n.status === "pending").length;
      lines.push(sectionHeader(`SUBAGENTS (${activeSubs}/${subagents.length})`));
      for (const sub of subagents.slice(0, 5)) {
        const icon =
          sub.status === "running" || sub.status === "pending"
            ? styleVar(this.theme, "accent", "▶")
            : sub.status === "completed"
              ? styleVar(this.theme, "ok", "✓")
              : sub.status === "failed"
                ? styleVar(this.theme, "err", "✕")
                : styleVar(this.theme, "warn", "■");
        const maxLabel = Math.max(4, innerWidth - 2);
        const label = truncateToWidth(sub.label, maxLabel, "…");
        lines.push(frame(`${icon} ${styleVar(this.theme, "text", label)}`));
      }
      if (subagents.length > 5) {
        lines.push(frame(styleVar(this.theme, "dim", `+${subagents.length - 5} more · /agents`)));
      }
    }

    lines.push(blank());

    // SKILLS
    lines.push(sectionHeader(`SKILLS (${this.skills.length})`));
    const topSkills = this.skills.slice(0, 4);
    if (topSkills.length === 0) {
      lines.push(frame(styleVar(this.theme, "dim", "No skills discovered")));
    } else {
      for (const skill of topSkills) {
        const badge = skill.scope ? `[${skill.scope}]` : "[S]";
        const maxSlugWidth = Math.max(4, innerWidth - 2 - badge.length - 1);
        const slugText = truncateToWidth(skill.slug, maxSlugWidth, "…");
        const line = `${styleVar(this.theme, "accent2", "◈")} ${styleVar(
          this.theme,
          "text",
          slugText,
        )} ${styleVar(this.theme, "dim", badge)}`;
        lines.push(frame(line));
      }
    }

    return lines;
  }
}
