import type {
  HarsiHostClient,
  HostStatusSnapshot,
  HostTaskGraphNode,
  HostTaskGraphSnapshot,
  WatchHandle,
} from "@harsi/core";
import { NonTextPasteAdapter } from "../overlays/menu-input-adapter.js";
import { isDownKey, isEnterKey, isUpKey } from "../overlays/overlay-frame.js";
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

export interface WorkflowDashboardOptions {
  readonly hostClient: HarsiHostClient;
  readonly initialStatus: HostStatusSnapshot;
  readonly initialTaskGraph: HostTaskGraphSnapshot;
  readonly initialTheme: ResolvedTheme;
  readonly onOpenCheckpoint: (node: HostTaskGraphNode) => void;
  readonly onInvalidate?: () => void;
  readonly viewportRows?: number;
}

interface OrderedNode {
  readonly node: HostTaskGraphNode;
  readonly depth: number;
}

function orderTaskGraphNodes(nodes: readonly HostTaskGraphNode[]): OrderedNode[] {
  const byId = new Map<string, HostTaskGraphNode>();
  const children = new Map<string, HostTaskGraphNode[]>();
  const roots: HostTaskGraphNode[] = [];

  for (const node of nodes) {
    byId.set(node.id, node);
  }

  for (const node of nodes) {
    if (node.parentId && byId.has(node.parentId) && node.parentId !== node.id) {
      const list = children.get(node.parentId) ?? [];
      list.push(node);
      children.set(node.parentId, list);
    } else {
      roots.push(node);
    }
  }

  const ordered: OrderedNode[] = [];
  const visited = new Set<string>();

  const visit = (node: HostTaskGraphNode, depth: number): void => {
    if (visited.has(node.id)) {
      return;
    }
    visited.add(node.id);
    ordered.push({ node, depth });
    const kids = children.get(node.id) ?? [];
    for (const kid of kids) {
      visit(kid, depth + 1);
    }
  };

  for (const root of roots) {
    visit(root, 0);
  }
  for (const node of nodes) {
    if (!visited.has(node.id)) {
      visit(node, 0);
    }
  }

  return ordered;
}

function buildGanttBar(
  node: HostTaskGraphNode,
  minStart: number,
  totalSpan: number,
  barWidth: number,
  now: number,
): string {
  if (barWidth < 4) {
    return "";
  }
  const end = node.finishedAt ?? now;
  const startRatio = Math.max(0, Math.min(1, (node.startedAt - minStart) / totalSpan));
  const endRatio = Math.max(startRatio, Math.min(1, (end - minStart) / totalSpan));
  const startCol = Math.min(barWidth - 1, Math.floor(startRatio * barWidth));
  const endCol = Math.max(startCol, Math.min(barWidth - 1, Math.ceil(endRatio * barWidth) - 1));
  const fillChar =
    node.status === "waiting_checkpoint"
      ? "?"
      : node.status === "failed"
        ? "!"
        : node.status === "running"
          ? ">"
          : "=";

  let bar = "";
  for (let i = 0; i < barWidth; i++) {
    if (i >= startCol && i <= endCol) {
      bar += fillChar;
    } else {
      bar += ".";
    }
  }
  return `[${bar}]`;
}

function kindTag(kind: HostTaskGraphNode["kind"]): string {
  switch (kind) {
    case "workflow":
      return "wf";
    case "subagent":
      return "sub";
    case "checkpoint":
      return "cp";
  }
}

export class WorkflowDashboard implements DashboardComponent {
  readonly capturesViewportInput = true as const;

  private readonly hostClient: HarsiHostClient;
  private readonly onOpenCheckpoint: (node: HostTaskGraphNode) => void;
  private readonly onInvalidate: (() => void) | undefined;
  private readonly viewportRows: number;

  private status: HostStatusSnapshot;
  private taskGraph: HostTaskGraphSnapshot;
  private theme: ResolvedTheme;
  private orderedNodes: OrderedNode[];
  private selectedIndex = 0;
  private scrollOffset = 0;
  private graphWatch: WatchHandle<HostTaskGraphSnapshot> | null = null;
  private feedbackMessage: string | undefined;
  private readonly inputAdapter = new NonTextPasteAdapter({
    onKey: (key) => {
      this.handleKeyInput(key);
    },
  });

  constructor(options: WorkflowDashboardOptions) {
    this.hostClient = options.hostClient;
    this.status = options.initialStatus;
    this.taskGraph = options.initialTaskGraph;
    this.theme = options.initialTheme;
    this.onOpenCheckpoint = options.onOpenCheckpoint;
    this.onInvalidate = options.onInvalidate;
    this.viewportRows = options.viewportRows ?? 16;
    this.orderedNodes = orderTaskGraphNodes(this.taskGraph.nodes);

    this.graphWatch = this.hostClient.watchTaskGraph((nextGraph) => {
      this.updateTaskGraph(nextGraph);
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
    this.taskGraph = graph;
    this.orderedNodes = orderTaskGraphNodes(graph.nodes);
    if (this.orderedNodes.length === 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
    } else if (this.selectedIndex >= this.orderedNodes.length) {
      this.selectedIndex = this.orderedNodes.length - 1;
    }
  }

  handleEscape(): boolean {
    return false;
  }

  dispose(): void {
    this.inputAdapter.dispose();
    if (this.graphWatch) {
      void this.graphWatch.stop();
      this.graphWatch = null;
    }
  }

  invalidate(): void {
    // Derived from latest taskGraph and status
  }

  handleInput(data: string): void {
    this.inputAdapter.push(data);
  }

  private handleKeyInput(data: string): void {
    if (isUpKey(data)) {
      if (this.selectedIndex > 0) {
        this.selectedIndex -= 1;
        this.ensureSelectedVisible();
        this.onInvalidate?.();
      }
      return;
    }
    if (isDownKey(data)) {
      if (this.selectedIndex < this.orderedNodes.length - 1) {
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
        Math.max(0, this.orderedNodes.length - 1),
        this.selectedIndex + 8,
      );
      this.ensureSelectedVisible();
      this.onInvalidate?.();
      return;
    }

    if (isEnterKey(data) || data === "k") {
      const selected = this.orderedNodes[this.selectedIndex]?.node;
      if (selected && selected.status === "waiting_checkpoint") {
        this.onOpenCheckpoint(selected);
        return;
      }
      if (data === "k") {
        const waiting = this.orderedNodes.find(
          (item) => item.node.status === "waiting_checkpoint",
        );
        if (waiting) {
          this.onOpenCheckpoint(waiting.node);
          return;
        }
      }
      this.feedbackMessage = "Select a waiting_checkpoint node to open CheckpointModal.";
      this.onInvalidate?.();
    }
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
      "Workflow & Task Graph",
      `role: ${this.status.role}  |  model: ${this.status.model}  |  [Up/Down] Select  [Enter/k] Checkpoint  [Esc] Main Chat`,
      width,
      theme,
    );

    const nodes = this.orderedNodes;
    const counts = {
      pending: 0,
      running: 0,
      waiting_checkpoint: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
    };
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;
    let nodeCostSum = 0;

    for (const { node } of nodes) {
      counts[node.status] += 1;
      if (node.startedAt < minStart) {
        minStart = node.startedAt;
      }
      const end = node.finishedAt ?? now;
      if (end > maxEnd) {
        maxEnd = end;
      }
      const metaCost = node.metadata?.costUsd;
      if (typeof metaCost === "number" && Number.isFinite(metaCost)) {
        nodeCostSum += metaCost;
      }
    }

    const totalCost = Math.max(this.status.usageUsd, nodeCostSum);
    const totalSpanMs = Number.isFinite(minStart) ? Math.max(1, maxEnd - minStart) : 0;
    const totalDurationLabel = Number.isFinite(minStart)
      ? formatElapsedRangeMs(minStart, maxEnd, now)
      : "0ms";

    lines.push(
      truncateToWidth(
        `Summary: ${nodes.length} nodes  |  running=${counts.running}  waiting=${counts.waiting_checkpoint}  done=${counts.completed}  failed=${counts.failed}  stopped=${counts.stopped}  |  duration=${totalDurationLabel}  cost=$${totalCost.toFixed(4)}`,
        width,
      ),
    );
    lines.push("");

    if (nodes.length === 0) {
      lines.push(
        truncateToWidth(
          theme.fg("footerText", "No active or recorded workflow tasks."),
          width,
        ),
      );
    } else {
      const barWidth = width >= 96 ? 18 : width >= 72 ? 12 : 8;
      const rowLines: string[] = [];

      for (let i = 0; i < nodes.length; i++) {
        const entry = nodes[i]!;
        const { node, depth } = entry;
        const selected = i === this.selectedIndex;
        const pointer = selected ? theme.fg("replCardAccent", "▸", { bold: true }) : " ";
        const indent = "  ".repeat(Math.min(4, depth));
        const badge = renderTaskStatusBadge(node.status, theme);
        const dur = formatElapsedRangeMs(node.startedAt, node.finishedAt, now);
        const gantt = buildGanttBar(node, minStart, totalSpanMs, barWidth, now);
        const rawLabel = `${indent}[${kindTag(node.kind)}] ${node.label}`;
        const paddedLabel = rawLabel.slice(0, 30).padEnd(30, " ");
        const rowText = `${pointer} ${paddedLabel} ${badge} ${dur.padStart(6, " ")} ${gantt}`;
        rowLines.push(truncateToWidth(rowText, width));
      }

      const windowed = sliceScrollWindow(rowLines, this.scrollOffset, this.viewportRows);
      this.scrollOffset = windowed.clampedOffset;
      lines.push(...windowed.visible);

      const selectedNode = nodes[this.selectedIndex]?.node;
      if (selectedNode) {
        lines.push("");
        lines.push(
          truncateToWidth(
            theme.fg("overlayBorder", "Selected Node Details", { bold: true }),
            width,
          ),
        );
        lines.push(
          truncateToWidth(
            `  id=${selectedNode.id}  kind=${selectedNode.kind}  status=${selectedNode.status}${selectedNode.parentId ? `  parent=${selectedNode.parentId}` : ""}  duration=${formatElapsedRangeMs(selectedNode.startedAt, selectedNode.finishedAt, now)}`,
            width,
          ),
        );
        if (selectedNode.metadata && Object.keys(selectedNode.metadata).length > 0) {
          lines.push(
            truncateToWidth(
              theme.fg("footerText", `  meta: ${JSON.stringify(selectedNode.metadata)}`),
              width,
            ),
          );
        }
        if (selectedNode.status === "waiting_checkpoint") {
          lines.push(
            truncateToWidth(
              theme.fg(
                "diagnosticError",
                "  Action: press Enter or 'k' to open CheckpointModal and approve/reject/edit.",
                { bold: true },
              ),
              width,
            ),
          );
        }
      }
    }

    if (this.feedbackMessage) {
      lines.push("");
      lines.push(truncateToWidth(theme.fg("footerText", this.feedbackMessage), width));
    }

    return lines;
  }
}
