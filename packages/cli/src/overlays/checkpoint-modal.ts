import type {
  HarsiHostClient,
  HostTaskGraphNode,
  HostTaskGraphSnapshot,
} from "@harsi/core";
import type { ResolvedTheme } from "../theme/loader.js";
import { truncateToWidth, wrapTextWithAnsi } from "../tui-adapter.js";
import { SingleLineTextInputAdapter } from "./menu-input-adapter.js";
import {
  isDownKey,
  isEnterKey,
  isEscapeKey,
  isUpKey,
  popLastCodePoint,
  renderBoxedFrame,
  type OverlayLifecycleComponent,
} from "./overlay-frame.js";

export interface CheckpointScorecardMetrics {
  readonly gatePass: boolean | number;
  readonly replErrorRate: number;
  readonly turns: number;
  readonly cost: number;
}

export interface CheckpointPendingInfo {
  readonly runId: string;
  readonly stepKey: string;
  readonly label?: string;
  readonly summary?: string;
  readonly tier?: number;
  readonly rootCauseId?: string;
  readonly targetPath?: string;
  readonly scoreDelta?: number;
  readonly gatePassed?: boolean;
  readonly baseline?: CheckpointScorecardMetrics;
  readonly candidate?: CheckpointScorecardMetrics;
  readonly diff?: string;
  readonly editableContent?: string;
}

export interface CheckpointResolveEvent {
  readonly runId: string;
  readonly stepKey: string;
  readonly decision: "approve" | "reject" | "edit";
  readonly editedPayload?: unknown;
}

export interface CheckpointModalOptions {
  readonly theme: ResolvedTheme;
  readonly hostClient?: HarsiHostClient;
  readonly checkpoints?: readonly CheckpointPendingInfo[];
  readonly taskGraph?: HostTaskGraphSnapshot;
  readonly onResolve?: (event: CheckpointResolveEvent) => void | Promise<void>;
  readonly onDefer?: (checkpoint: CheckpointPendingInfo) => void;
  readonly onClose?: () => void;
  readonly onInvalidate?: () => void;
}

function parseMetrics(raw: unknown): CheckpointScorecardMetrics | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const obj = raw as Readonly<Record<string, unknown>>;
  if (
    (typeof obj.gatePass !== "boolean" && typeof obj.gatePass !== "number") ||
    typeof obj.replErrorRate !== "number" ||
    typeof obj.turns !== "number" ||
    typeof obj.cost !== "number"
  ) {
    return undefined;
  }
  return {
    gatePass: obj.gatePass,
    replErrorRate: obj.replErrorRate,
    turns: obj.turns,
    cost: obj.cost,
  };
}

function parseNodeCheckpoint(node: HostTaskGraphNode): CheckpointPendingInfo {
  const meta = node.metadata ?? {};
  const colonIdx = node.id.indexOf(":");
  const fallbackRunId =
    node.parentId ??
    (colonIdx > 0 ? node.id.slice(0, colonIdx) : node.id);
  const fallbackStepKey =
    colonIdx > 0 ? node.id.slice(colonIdx + 1) : node.label || node.id;

  const runId =
    typeof meta.runId === "string" && meta.runId.length > 0
      ? meta.runId
      : fallbackRunId;
  const stepKey =
    typeof meta.stepKey === "string" && meta.stepKey.length > 0
      ? meta.stepKey
      : fallbackStepKey;

  const baseline = parseMetrics(meta.baseline);
  const candidate = parseMetrics(meta.candidate);
  const scoreDelta =
    typeof meta.scoreDelta === "number" ? meta.scoreDelta : undefined;
  const gatePassed =
    typeof meta.gatePassed === "boolean"
      ? meta.gatePassed
      : candidate !== undefined
        ? Boolean(candidate.gatePass)
        : undefined;

  return {
    runId,
    stepKey,
    label: node.label,
    ...(typeof meta.summary === "string" ? { summary: meta.summary } : {}),
    ...(typeof meta.tier === "number" ? { tier: meta.tier } : {}),
    ...(typeof meta.rootCauseId === "string"
      ? { rootCauseId: meta.rootCauseId }
      : {}),
    ...(typeof meta.targetPath === "string"
      ? { targetPath: meta.targetPath }
      : {}),
    ...(scoreDelta !== undefined ? { scoreDelta } : {}),
    ...(gatePassed !== undefined ? { gatePassed } : {}),
    ...(baseline ? { baseline } : {}),
    ...(candidate ? { candidate } : {}),
    ...(typeof meta.diff === "string" ? { diff: meta.diff } : {}),
    ...(typeof meta.editableContent === "string"
      ? { editableContent: meta.editableContent }
      : typeof meta.content === "string"
        ? { editableContent: meta.content }
        : {}),
  };
}

export function extractPendingCheckpointsFromTaskGraph(
  taskGraph: HostTaskGraphSnapshot,
): CheckpointPendingInfo[] {
  return taskGraph.nodes
    .filter(
      (node) =>
        node.status === "waiting_checkpoint" ||
        (node.kind === "checkpoint" && node.status === "pending"),
    )
    .map(parseNodeCheckpoint);
}

function formatSignedDelta(value: number, decimals = 3): string {
  const sign = value >= 0 ? "+" : "";
  return `${sign}${value.toFixed(decimals)}`;
}

function formatGateValue(value: boolean | number): string {
  if (typeof value === "boolean") {
    return value ? "PASS" : "FAIL";
  }
  return value > 0 ? `PASS (${value})` : `FAIL (${value})`;
}

/**
 * Interactive Checkpoint Approval Modal (`Ctrl+K`).
 */
export class CheckpointModal implements OverlayLifecycleComponent {
  private theme: ResolvedTheme;
  private readonly hostClient?: HarsiHostClient;
  private readonly onResolve?: (event: CheckpointResolveEvent) => void | Promise<void>;
  private readonly onDefer?: (checkpoint: CheckpointPendingInfo) => void;
  private readonly onClose?: () => void;
  private readonly onInvalidate?: () => void;

  private checkpoints: CheckpointPendingInfo[];
  private selectedIndex = 0;
  private mode: "decision" | "edit" = "decision";
  private editBuffer = "";
  private statusNote?: string;
  private readonly inputAdapter = new SingleLineTextInputAdapter({
    isTextActive: () => this.isTextInputActive(),
    onAppendText: (text) => this.appendEditText(text),
    onBackspace: () => this.backspaceEditText(),
    onKey: (key) => this.handleKeyInput(key),
  });

  constructor(options: CheckpointModalOptions) {
    this.theme = options.theme;
    this.hostClient = options.hostClient;
    this.onResolve = options.onResolve;
    this.onDefer = options.onDefer;
    this.onClose = options.onClose;
    this.onInvalidate = options.onInvalidate;
    this.checkpoints = options.checkpoints
      ? [...options.checkpoints]
      : options.taskGraph
        ? extractPendingCheckpointsFromTaskGraph(options.taskGraph)
        : [];
  }

  setTheme(theme: ResolvedTheme): void {
    this.theme = theme;
    this.invalidate();
  }

  setCheckpoints(checkpoints: readonly CheckpointPendingInfo[]): void {
    this.checkpoints = [...checkpoints];
    if (this.selectedIndex >= this.checkpoints.length) {
      this.selectedIndex = Math.max(0, this.checkpoints.length - 1);
    }
    this.invalidate();
  }

  updateFromTaskGraph(taskGraph: HostTaskGraphSnapshot): void {
    this.setCheckpoints(extractPendingCheckpointsFromTaskGraph(taskGraph));
  }

  getCheckpoints(): readonly CheckpointPendingInfo[] {
    return this.checkpoints;
  }

  getSelectedCheckpoint(): CheckpointPendingInfo | undefined {
    return this.checkpoints[this.selectedIndex];
  }

  getMode(): "decision" | "edit" {
    return this.mode;
  }

  getEditBuffer(): string {
    return this.editBuffer;
  }

  handleEscape(): boolean {
    if (this.mode === "edit") {
      this.mode = "decision";
      this.editBuffer = "";
      this.invalidate();
      return true;
    }
    return false;
  }

  dispose(): void {
    this.inputAdapter.dispose();
  }

  handleInput(data: string): void {
    this.inputAdapter.push(data);
  }

  private isTextInputActive(): boolean {
    return this.mode === "edit";
  }

  private appendEditText(text: string): void {
    this.editBuffer += text;
    this.invalidate();
  }

  private backspaceEditText(): void {
    if (this.editBuffer.length > 0) {
      this.editBuffer = popLastCodePoint(this.editBuffer);
      this.invalidate();
    }
  }

  private handleKeyInput(data: string): void {
    if (this.mode === "edit") {
      this.handleEditInput(data);
      return;
    }

    if (isEscapeKey(data)) {
      const current = this.getSelectedCheckpoint();
      if (current) {
        this.onDefer?.(current);
      }
      this.onClose?.();
      return;
    }

    const current = this.getSelectedCheckpoint();
    if (!current) {
      return;
    }

    if (isUpKey(data) || data === "p" || data === "P") {
      if (this.checkpoints.length > 1) {
        this.selectedIndex =
          this.selectedIndex === 0
            ? this.checkpoints.length - 1
            : this.selectedIndex - 1;
        this.invalidate();
      }
      return;
    }

    if (isDownKey(data) || data === "n" || data === "N") {
      if (this.checkpoints.length > 1) {
        this.selectedIndex =
          this.selectedIndex >= this.checkpoints.length - 1
            ? 0
            : this.selectedIndex + 1;
        this.invalidate();
      }
      return;
    }

    if (data === "a" || data === "A") {
      this.submitDecision(current, "approve");
      return;
    }

    if (data === "r" || data === "R") {
      this.submitDecision(current, "reject");
      return;
    }

    if (data === "e" || data === "E") {
      this.mode = "edit";
      this.editBuffer = current.editableContent ?? current.summary ?? "";
      this.invalidate();
      return;
    }

    if (data === "d" || data === "D") {
      this.onDefer?.(current);
      this.onClose?.();
    }
  }

  invalidate(): void {
    this.onInvalidate?.();
  }

  render(width: number): string[] {
    const innerWidth = Math.max(20, width - 4);
    const bodyLines: string[] = [];
    const current = this.getSelectedCheckpoint();

    if (!current) {
      bodyLines.push(this.theme.fg("footerText", "No pending checkpoints."));
      return renderBoxedFrame({
        title: "Checkpoint Review [Ctrl+K]",
        bodyLines,
        footerHint: "Esc close",
        width,
        theme: this.theme,
        borderRole: "overlayBorder",
      });
    }

    const headerCounter = `Checkpoint ${this.selectedIndex + 1}/${this.checkpoints.length}`;
    const tierBadge =
      current.tier !== undefined
        ? ` ${this.theme.fg("badgeFrontier", `[Tier-${current.tier}]`)}`
        : "";
    bodyLines.push(
      truncateToWidth(
        `${this.theme.fg("replCardAccent", headerCounter, { bold: true })}${tierBadge} · run=${current.runId} · step=${current.stepKey}`,
        innerWidth,
      ),
    );

    if (current.label) {
      bodyLines.push(
        truncateToWidth(
          `${this.theme.fg("footerText", "Label:")} ${current.label}`,
          innerWidth,
        ),
      );
    }
    if (current.rootCauseId || current.targetPath) {
      const parts: string[] = [];
      if (current.rootCauseId) {
        parts.push(`rootCause=${current.rootCauseId}`);
      }
      if (current.targetPath) {
        parts.push(`target=${current.targetPath}`);
      }
      bodyLines.push(
        truncateToWidth(this.theme.fg("footerText", parts.join(" · ")), innerWidth),
      );
    }

    if (current.summary) {
      bodyLines.push(this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))));
      for (const wrapped of wrapTextWithAnsi(current.summary, innerWidth)) {
        bodyLines.push(wrapped);
      }
    }

    if (
      current.scoreDelta !== undefined ||
      current.gatePassed !== undefined ||
      (current.baseline && current.candidate)
    ) {
      bodyLines.push(this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))));
      const gatePassed =
        current.gatePassed ??
        (current.candidate ? Boolean(current.candidate.gatePass) : false);
      const gateText = gatePassed
        ? this.theme.fg("diffAdd", "GATE PASS", { bold: true })
        : this.theme.fg("diffDel", "GATE FAIL", { bold: true });
      const deltaSText =
        current.scoreDelta !== undefined
          ? ` · composite delta-S=${
              current.scoreDelta >= 0
                ? this.theme.fg("diffAdd", formatSignedDelta(current.scoreDelta))
                : this.theme.fg("diffDel", formatSignedDelta(current.scoreDelta))
            }`
          : "";
      bodyLines.push(
        truncateToWidth(`Tier-2 Scorecard: ${gateText}${deltaSText}`, innerWidth),
      );

      if (current.baseline && current.candidate) {
        const b = current.baseline;
        const c = current.candidate;
        const errDelta = c.replErrorRate - b.replErrorRate;
        const turnDelta = c.turns - b.turns;
        const costDelta = c.cost - b.cost;

        bodyLines.push(
          truncateToWidth(
            `  gatePass:      ${formatGateValue(b.gatePass)} -> ${formatGateValue(c.gatePass)}`,
            innerWidth,
          ),
        );
        bodyLines.push(
          truncateToWidth(
            `  replErrorRate: ${b.replErrorRate.toFixed(3)} -> ${c.replErrorRate.toFixed(3)} (${formatSignedDelta(errDelta)})`,
            innerWidth,
          ),
        );
        bodyLines.push(
          truncateToWidth(
            `  turns:         ${b.turns} -> ${c.turns} (${turnDelta >= 0 ? "+" : ""}${turnDelta})`,
            innerWidth,
          ),
        );
        bodyLines.push(
          truncateToWidth(
            `  cost:          $${b.cost.toFixed(4)} -> $${c.cost.toFixed(4)} (${formatSignedDelta(costDelta, 4)})`,
            innerWidth,
          ),
        );
      }
    }

    if (current.diff) {
      bodyLines.push(this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))));
      const diffLines = current.diff.split("\n").slice(0, 10);
      for (const line of diffLines) {
        const styled = line.startsWith("+")
          ? this.theme.fg("diffAdd", line)
          : line.startsWith("-")
            ? this.theme.fg("diffDel", line)
            : line;
        bodyLines.push(truncateToWidth(styled, innerWidth));
      }
    }

    if (this.mode === "edit") {
      bodyLines.push(this.theme.fg("footerText", "─".repeat(Math.min(innerWidth, 76))));
      bodyLines.push(
        this.theme.fg("replCardAccent", "Edit payload (inline):", { bold: true }),
      );
      bodyLines.push(
        truncateToWidth(
          `> ${this.editBuffer}${this.theme.fg("replCardAccent", "▌")}`,
          innerWidth,
        ),
      );
    }

    if (this.statusNote) {
      bodyLines.push(this.theme.fg("diagnosticError", this.statusNote));
    }

    const actionsBar =
      this.mode === "edit"
        ? "Type payload · Backspace delete · Enter submit edit · Esc cancel edit"
        : "[A]pprove · [E]dit · [R]eject · [D]efer · [N/P] switch · Esc defer";

    return renderBoxedFrame({
      title: "Checkpoint Review [Ctrl+K]",
      subtitle: `${this.checkpoints.length} pending checkpoint(s)`,
      bodyLines,
      footerHint: actionsBar,
      width,
      theme: this.theme,
      borderRole: "overlayBorder",
    });
  }

  private handleEditInput(data: string): void {
    if (isEscapeKey(data)) {
      this.handleEscape();
      return;
    }

    if (isEnterKey(data)) {
      const current = this.getSelectedCheckpoint();
      const editedContent = this.editBuffer;
      this.mode = "decision";
      this.editBuffer = "";
      if (current) {
        this.submitDecision(current, "edit", { content: editedContent });
      }
    }
  }

  private submitDecision(
    checkpoint: CheckpointPendingInfo,
    decision: "approve" | "reject" | "edit",
    editedPayload?: unknown,
  ): void {
    this.checkpoints = this.checkpoints.filter(
      (cp) =>
        !(cp.runId === checkpoint.runId && cp.stepKey === checkpoint.stepKey),
    );
    if (this.selectedIndex >= this.checkpoints.length) {
      this.selectedIndex = Math.max(0, this.checkpoints.length - 1);
    }

    const resolveOpts =
      editedPayload !== undefined ? { editedPayload } : undefined;
    if (this.hostClient) {
      void this.hostClient.resolveCheckpoint(
        checkpoint.runId,
        checkpoint.stepKey,
        decision,
        resolveOpts,
      );
    }
    if (this.onResolve) {
      void this.onResolve({
        runId: checkpoint.runId,
        stepKey: checkpoint.stepKey,
        decision,
        ...(editedPayload !== undefined ? { editedPayload } : {}),
      });
    }

    if (this.checkpoints.length === 0) {
      this.onClose?.();
    } else {
      this.invalidate();
    }
  }
}
