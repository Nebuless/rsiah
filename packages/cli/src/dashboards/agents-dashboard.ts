import type {
  HarsiHostClient,
  HostStatusSnapshot,
  HostTaskGraphNode,
  HostTaskGraphSnapshot,
  WatchHandle,
} from "@harsi/core";
import { SingleLineTextInputAdapter } from "../overlays/menu-input-adapter.js";
import {
  isDownKey,
  isEnterKey,
  isEscapeKey,
  isUpKey,
  popLastCodePoint,
} from "../overlays/overlay-frame.js";
import type { ResolvedTheme } from "../theme/loader.js";
import { truncateToWidth } from "../tui-adapter.js";
import {
  type DashboardComponent,
  formatElapsedRangeMs,
  isPageDownKey,
  isPageUpKey,
  renderDashboardHeader,
  renderTaskStatusBadge,
  sliceScrollWindow,
} from "./shared.js";

export interface AgentsDashboardOptions {
  readonly hostClient: HarsiHostClient;
  readonly initialStatus: HostStatusSnapshot;
  readonly initialTaskGraph: HostTaskGraphSnapshot;
  readonly initialTheme: ResolvedTheme;
  readonly onInvalidate?: () => void;
  readonly viewportRows?: number;
}

function readMetaString(
  node: HostTaskGraphNode,
  key: string,
): string | undefined {
  const value = node.metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export class AgentsDashboard implements DashboardComponent {
  readonly capturesViewportInput = true as const;

  private readonly hostClient: HarsiHostClient;
  private readonly onInvalidate: (() => void) | undefined;
  private readonly viewportRows: number;

  private status: HostStatusSnapshot;
  private subagents: readonly HostTaskGraphNode[];
  private theme: ResolvedTheme;
  private selectedIndex = 0;
  private scrollOffset = 0;
  private steerMode = false;
  private steerBuffer = "";
  private feedbackMessage: string | undefined;
  private graphWatch: WatchHandle<HostTaskGraphSnapshot> | null = null;
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    isTextActive: () => this.isTextInputActive(),
    onAppendText: (text) => this.appendSteerText(text),
    onBackspace: () => this.backspaceSteerText(),
    onKey: (key) => {
      if (this.steerMode) {
        this.handleSteerInput(key);
      } else {
        this.handleDashboardInput(key);
      }
    },
  });

  constructor(options: AgentsDashboardOptions) {
    this.hostClient = options.hostClient;
    this.status = options.initialStatus;
    this.theme = options.initialTheme;
    this.onInvalidate = options.onInvalidate;
    this.viewportRows = options.viewportRows ?? 14;
    this.subagents = options.initialTaskGraph.nodes.filter(
      (n) => n.kind === "subagent",
    );

    this.graphWatch = this.hostClient.watchTaskGraph((graph) => {
      this.updateTaskGraph(graph);
      this.onInvalidate?.();
    });
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
  }

  updateStatus(status: HostStatusSnapshot): void {
    this.status = status;
  }

  updateTaskGraph(graph: HostTaskGraphSnapshot): void {
    this.subagents = graph.nodes.filter((n) => n.kind === "subagent");
    if (this.subagents.length === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
    } else if (this.selectedIndex >= this.subagents.length) {
      this.selectedIndex = this.subagents.length - 1;
    }
  }

  handleEscape(): boolean {
    if (this.steerMode) {
      this.steerMode = false;
      this.steerBuffer = "";
      this.feedbackMessage = "Steer input cancelled.";
      return true;
    }
    return false;
  }

  dispose(): void {
    this.inputAdapter.dispose();
    if (this.graphWatch) {
      void this.graphWatch.stop();
      this.graphWatch = null;
    }
  }

  private isTextInputActive(): boolean {
    return this.steerMode;
  }

  private appendSteerText(text: string): void {
    this.steerBuffer += text;
    this.onInvalidate?.();
  }

  private backspaceSteerText(): void {
    if (this.steerBuffer.length > 0) {
      this.steerBuffer = popLastCodePoint(this.steerBuffer);
      this.onInvalidate?.();
    }
  }

  invalidate(): void {
    // Derived from latest subagent list
  }

  handleInput(data: string): void {
    this.inputAdapter.push(data);
  }

  private handleDashboardInput(data: string): void {

    if (isUpKey(data)) {
      if (this.selectedIndex > 0) {
        this.selectedIndex -= 1;
        this.ensureSelectedVisible();
        this.onInvalidate?.();
      }
      return;
    }
    if (isDownKey(data)) {
      if (this.selectedIndex < this.subagents.length - 1) {
        this.selectedIndex += 1;
        this.ensureSelectedVisible();
        this.onInvalidate?.();
      }
      return;
    }
    if (isPageUpKey(data)) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 8);
      this.ensureSelectedVisible();
      this.onInvalidate?.();
      return;
    }
    if (isPageDownKey(data)) {
      this.selectedIndex = Math.min(
        Math.max(0, this.subagents.length - 1),
        this.selectedIndex + 8,
      );
      this.ensureSelectedVisible();
      this.onInvalidate?.();
      return;
    }

    const selected = this.subagents[this.selectedIndex];
    if (!selected) {
      return;
    }

    if (data === "s") {
      this.steerMode = true;
      this.steerBuffer = "";
      this.feedbackMessage = undefined;
      this.onInvalidate?.();
      return;
    }

    if (data === "x") {
      void this.runAction(
        () => this.hostClient.stopSubagent(selected.id),
        `Stopped subagent ${selected.id}`,
      );
      return;
    }

    if (data === "r") {
      void this.runAction(
        () => this.hostClient.retrySubagent(selected.id),
        `Retried subagent ${selected.id}`,
      );
    }
  }

  private handleSteerInput(data: string): void {
    if (isEscapeKey(data)) {
      this.steerMode = false;
      this.steerBuffer = "";
      this.feedbackMessage = "Steer input cancelled.";
      this.onInvalidate?.();
      return;
    }
    if (isEnterKey(data)) {
      const selected = this.subagents[this.selectedIndex];
      const msg = this.steerBuffer.trim();
      this.steerMode = false;
      this.steerBuffer = "";
      if (!selected || msg.length === 0) {
        this.feedbackMessage = "Steer message cannot be empty.";
        this.onInvalidate?.();
        return;
      }
      void this.runAction(
        () => this.hostClient.steerSubagent(selected.id, msg),
        `Steered subagent ${selected.id}`,
      );
    }
  }

  private async runAction(
    fn: () => Promise<void>,
    successMsg: string,
  ): Promise<void> {
    try {
      await fn();
      this.feedbackMessage = successMsg;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.feedbackMessage = `Error: ${msg}`;
    }
    this.onInvalidate?.();
  }

  private ensureSelectedVisible(): void {
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + this.viewportRows) {
      this.scrollOffset = this.selectedIndex - this.viewportRows + 1;
    }
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const theme = this.theme;
    const now = Date.now();
    const lines = renderDashboardHeader(
      "Subagents Inspector",
      `role: ${this.status.role}  |  [Up/Down] Select  [s] Steer  [x] Stop  [r] Retry  [Esc] Main Chat`,
      width,
      theme,
    );

    if (this.subagents.length === 0) {
      lines.push(
        truncateToWidth(
          theme.fg("footerText", "No subagents active or recorded."),
          width,
        ),
      );
    } else {
      const rowLines: string[] = [];
      for (let i = 0; i < this.subagents.length; i++) {
        const node = this.subagents[i]!;
        const selected = i === this.selectedIndex;
        const pointer = selected
          ? theme.fg("replCardAccent", "▸", { bold: true })
          : " ";
        const role = readMetaString(node, "role") ?? "-";
        const model = readMetaString(node, "model") ?? "-";
        const badge = renderTaskStatusBadge(node.status, theme);
        const timing = formatElapsedRangeMs(node.startedAt, node.finishedAt, now);
        const label = `${node.label} (${node.id})`.slice(0, 26).padEnd(26, " ");
        const row = `${pointer} ${label} role=${role.slice(0, 12).padEnd(12, " ")} model=${model.slice(0, 22).padEnd(22, " ")} ${badge} ${timing.padStart(6, " ")}`;
        rowLines.push(truncateToWidth(row, width));
      }

      const windowed = sliceScrollWindow(rowLines, this.scrollOffset, this.viewportRows);
      this.scrollOffset = windowed.clampedOffset;
      lines.push(...windowed.visible);

      const selected = this.subagents[this.selectedIndex];
      if (selected) {
        lines.push("");
        lines.push(
          truncateToWidth(
            theme.fg("overlayBorder", `Selected: ${selected.id} (${selected.label})`, {
              bold: true,
            }),
            width,
          ),
        );
        lines.push(
          truncateToWidth(
            `  role=${readMetaString(selected, "role") ?? "-"}  model=${readMetaString(selected, "model") ?? "-"}  status=${selected.status}  duration=${formatElapsedRangeMs(selected.startedAt, selected.finishedAt, now)}`,
            width,
          ),
        );
      }
    }

    if (this.steerMode) {
      lines.push("");
      lines.push(
        truncateToWidth(
          theme.fg("replCardAccent", `Steer message> ${this.steerBuffer}_`, {
            bold: true,
          }),
          width,
        ),
      );
      lines.push(
        truncateToWidth(
          theme.fg("footerText", "  [Enter] Send steering prompt  [Esc] Cancel"),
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
