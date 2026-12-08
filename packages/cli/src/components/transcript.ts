import type {
  AssistantMessage,
  HostConversationUpdate,
  HostStatusSnapshot,
  Message,
  NestedToolCallRecord,
  ToolCall,
  ToolResultMessage,
} from "@harsi/core";
import type { TuiSlotRegistry } from "../slots/registry.js";
import type { ResolvedTheme } from "../theme/loader.js";
import {
  getInnerWidth,
  styleVar,
  withOuterMargin,
  type ThemeVarKey,
} from "../theme/tokens.js";
import {
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
} from "../tui-adapter.js";
import {
  ReplCard,
  type ReplCardData,
  type ReplCardMode,
  type ReplNestedToolEvent,
} from "./repl-card.js";

export interface TranscriptItemUser {
  readonly kind: "user";
  readonly id: string;
  readonly text: string;
}

export interface TranscriptItemAssistantText {
  readonly kind: "assistantText";
  readonly id: string;
  readonly text: string;
  readonly streaming?: boolean;
}

export interface TranscriptItemThinking {
  readonly kind: "thinking";
  readonly id: string;
  readonly text: string;
}

export interface TranscriptItemSystem {
  readonly kind: "system";
  readonly id: string;
  readonly text: string;
}

export interface TranscriptItemCard {
  readonly kind: "card";
  readonly id: string;
  readonly card: ReplCard;
}

interface TranscriptNoticeRecord {
  readonly id: string;
  readonly text: string;
  readonly afterEntryIndex: number;
}

export type TranscriptItem =
  | TranscriptItemUser
  | TranscriptItemAssistantText
  | TranscriptItemThinking
  | TranscriptItemSystem
  | TranscriptItemCard;

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Readonly<Record<string, unknown>>;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "object" && part !== null) {
      const rec = part as Readonly<Record<string, unknown>>;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      } else if (rec.type === "image") {
        parts.push("[image]");
      }
    }
  }
  return parts.join("\n");
}

function mapNestedRecord(record: NestedToolCallRecord): ReplNestedToolEvent {
  return {
    id: record.id,
    name: record.name,
    status: record.status,
    ...(record.arguments !== undefined ? { arguments: record.arguments } : {}),
    ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

function mapLiveNestedTool(tool: {
  readonly callId: string;
  readonly name: string;
  readonly status: string;
}): ReplNestedToolEvent {
  const status: ReplNestedToolEvent["status"] =
    tool.status === "ok" || tool.status === "completed"
      ? "ok"
      : tool.status === "error" || tool.status === "failed"
        ? "error"
        : tool.status === "unfinished"
          ? "unfinished"
          : "running";
  return {
    id: tool.callId,
    name: tool.name,
    status,
  };
}

function buildCardDataFromToolCall(
  id: string,
  toolCall: ToolCall | undefined,
  toolResult: ToolResultMessage | undefined,
  liveNested: readonly ReplNestedToolEvent[],
): ReplCardData {
  const toolName = toolCall?.name ?? toolResult?.toolName ?? "tool";
  const argsObj = toolCall?.arguments;
  const detailsRec = asRecord(toolResult?.details);
  const resultText = toolResult ? extractMessageText(toolResult.content) : undefined;

  const status: ReplCardData["status"] =
    toolResult === undefined
      ? "running"
      : toolResult.isError
        ? "error"
        : "ok";

  const code =
    asString(argsObj?.code) ??
    (toolName === "repl_exec" && argsObj ? JSON.stringify(argsObj, null, 2) : undefined);
  const description = asString(detailsRec?.description) ?? asString(argsObj?.description);

  const stdout =
    asString(detailsRec?.stdout) ??
    (toolName !== "repl_exec" ? resultText : undefined);
  const stderr = asString(detailsRec?.stderr);
  const resultRepr = asString(detailsRec?.resultRepr);
  const cell = asNumber(detailsRec?.cell);
  const truncated = asBoolean(detailsRec?.truncated);
  const durationMs =
    toolResult?.durationMs ?? asNumber(detailsRec?.durationMs);
  const diffText =
    asString(detailsRec?.diff) ?? asString(argsObj?.diff);
  const spilloverPreview =
    asString(detailsRec?.spilloverPreview) ??
    asString(detailsRec?.lastOutPreview) ??
    asString(detailsRec?._last_out);

  const recordedNested = (toolResult?.nestedCalls?.calls ?? []).map(mapNestedRecord);
  const nestedCalls =
    recordedNested.length > 0
      ? recordedNested
      : toolResult === undefined
        ? liveNested
        : [];

  return {
    id,
    ...(toolCall?.id ?? toolResult?.toolCallId
      ? { toolCallId: toolCall?.id ?? toolResult?.toolCallId }
      : {}),
    toolName,
    status,
    ...(code !== undefined ? { code } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(stdout !== undefined ? { stdout } : {}),
    ...(stderr !== undefined ? { stderr } : {}),
    ...(resultRepr !== undefined ? { resultRepr } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(cell !== undefined ? { cell } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
    ...(spilloverPreview !== undefined ? { spilloverPreview } : {}),
    ...(diffText !== undefined ? { diffText } : {}),
    ...(argsObj !== undefined ? { args: argsObj } : {}),
    ...(toolResult !== undefined
      ? { result: toolResult.details ?? resultText }
      : {}),
    ...(toolResult !== undefined ? { isError: toolResult.isError } : {}),
    ...(nestedCalls.length > 0 ? { nestedCalls } : {}),
  };
}

/**
 * Distills a raw model thinking / chain-of-thought block into a concise 1-line
 * topic summary so users see what the agent is thinking about without raw CoT clutter.
 */
export function summarizeThinking(raw: string, maxChars = 96): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "reasoning…";
  }

  const boldMatches = Array.from(trimmed.matchAll(/\*\*([^*\n]{4,120})\*\*/g));
  const lastBold = boldMatches[boldMatches.length - 1]?.[1]?.trim();

  let candidate = lastBold;
  if (!candidate) {
    const lines = trimmed
      .split(/\r?\n+/)
      .map((line) =>
        line
          .replace(/^[\s>#*\-\d.)]+/, "")
          .replace(/`+/g, "")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .filter((line) => line.length >= 4);
    const lastLine = lines[lines.length - 1] ?? trimmed.replace(/\s+/g, " ");
    const sentences = lastLine
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);
    candidate = sentences[sentences.length - 1] ?? lastLine;
  }

  const cleaned = candidate.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function isCollapsibleCompletedReplCard(
  item: TranscriptItem,
): item is Extract<TranscriptItem, { kind: "card" }> {
  if (item.kind !== "card") {
    return false;
  }
  const data = item.card.getData();
  return (
    (data.toolName === "repl_exec" || data.toolName === "bash") &&
    data.status === "ok" &&
    !data.isError &&
    item.card.getMode() === "collapsed" &&
    !item.card.focused
  );
}

function formatDurationCompact(totalMs: number): string {
  if (totalMs <= 0) {
    return "";
  }
  if (totalMs < 1000) {
    return `${Math.round(totalMs)}ms`;
  }
  return `${(totalMs / 1000).toFixed(1)}s`;
}

/**
 * Lightweight ANSI Markdown formatter for assistant transcript text.
 */
export function formatMarkdownLines(
  text: string,
  width: number,
  theme: ResolvedTheme,
): string[] {
  if (width <= 0) {
    return [];
  }
  const out: string[] = [];
  const rawLines = text.split(/\r?\n/);
  let inCodeFence = false;

  for (const raw of rawLines) {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      out.push(truncateToWidth(theme.fg("replCardAccent", raw), width));
      continue;
    }

    if (inCodeFence) {
      for (const wrapped of wrapTextWithAnsi(
        theme.fg("replCardAccent", `  ${raw}`),
        width,
      )) {
        out.push(truncateToWidth(wrapped, width));
      }
      continue;
    }

    let styled = raw;
    if (/^#{1,6}\s+/.test(trimmed)) {
      styled = theme.fg("replCardAccent", raw, { bold: true });
    } else if (/^[-*]\s+/.test(trimmed)) {
      const idx = raw.indexOf(trimmed[0] ?? "-");
      const indent = raw.slice(0, idx);
      const rest = raw.slice(idx + 2);
      styled = `${indent}${theme.fg("replCardAccent", "•")} ${rest}`;
    } else {
      // Highlight inline `code` spans cleanly without touching ANSI escapes.
      styled = raw.replace(/`([^`]+)`/g, (_m, code: string) =>
        theme.fg("replCardAccent", code),
      );
    }

    const wrapped = wrapTextWithAnsi(styled, width);
    if (wrapped.length === 0) {
      out.push("");
    } else {
      for (const line of wrapped) {
        out.push(truncateToWidth(line, width));
      }
    }
  }

  return out;
}

/**
 * Scrollable-friendly Main Chat transcript renderer that turns `HostConversationUpdate`
 * into user prompts, Markdown assistant blocks, and focusable `ReplCard` actions.
 */
export class TranscriptView implements Component {
  private conversation: HostConversationUpdate | undefined;
  private status: HostStatusSnapshot | undefined;
  private theme: ResolvedTheme;
  private readonly slots: TuiSlotRegistry;

  private items: TranscriptItem[] = [];
  private cards: ReplCard[] = [];
  private readonly notices: TranscriptNoticeRecord[] = [];
  private readonly noticeIds = new Set<string>();
  private readonly cardModes = new Map<string, ReplCardMode>();
  private focusedCardId: string | undefined;
  private focusedCardIndex = -1;

  constructor(options: {
    readonly theme: ResolvedTheme;
    readonly slots: TuiSlotRegistry;
    readonly status?: HostStatusSnapshot;
    readonly conversation?: HostConversationUpdate;
  }) {
    this.theme = options.theme;
    this.slots = options.slots;
    this.status = options.status;
    this.conversation = options.conversation;
    this.rebuild();
  }

  update(next: {
    readonly conversation?: HostConversationUpdate;
    readonly status?: HostStatusSnapshot;
    readonly theme?: ResolvedTheme;
  }): void {
    if (next.conversation !== undefined) {
      this.conversation = next.conversation;
    }
    if (next.status !== undefined) {
      this.status = next.status;
    }
    if (next.theme !== undefined) {
      this.theme = next.theme;
    }
    this.rebuild();
  }

  clearSession(): void {
    this.conversation = undefined;
    this.notices.length = 0;
    this.noticeIds.clear();
    this.rebuild();
  }

  getItems(): readonly TranscriptItem[] {
    return this.items;
  }

  /**
   * Append a deduplicated inline `[system]` notice anchored at the current
   * transcript position without disturbing active REPL cards or streaming output.
   */
  addNotice(text: string, id?: string): boolean {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return false;
    }
    const noticeId = id ?? `notice:${this.notices.length + 1}`;
    if (this.noticeIds.has(noticeId)) {
      return false;
    }
    this.noticeIds.add(noticeId);
    this.notices.push({
      id: noticeId,
      text: trimmed,
      afterEntryIndex: this.conversation?.entries.length ?? 0,
    });
    this.rebuild();
    return true;
  }

  getCards(): readonly ReplCard[] {
    return this.cards;
  }

  getFocusedCardIndex(): number {
    return this.focusedCardIndex;
  }

  getFocusedCard(): ReplCard | undefined {
    if (this.focusedCardIndex < 0 || this.focusedCardIndex >= this.cards.length) {
      return undefined;
    }
    return this.cards[this.focusedCardIndex];
  }

  focusCard(index: number): boolean {
    if (index < 0 || index >= this.cards.length) {
      return false;
    }
    for (let i = 0; i < this.cards.length; i += 1) {
      const card = this.cards[i];
      if (card) {
        card.focused = i === index;
      }
    }
    this.focusedCardIndex = index;
    this.focusedCardId = this.cards[index]?.id;
    return true;
  }

  focusLastCard(): boolean {
    if (this.cards.length === 0) {
      return false;
    }
    return this.focusCard(this.cards.length - 1);
  }

  focusNextCard(): boolean {
    if (this.cards.length === 0) {
      return false;
    }
    if (this.focusedCardIndex < 0) {
      return this.focusCard(0);
    }
    const next = (this.focusedCardIndex + 1) % this.cards.length;
    return this.focusCard(next);
  }

  focusPreviousCard(): boolean {
    if (this.cards.length === 0) {
      return false;
    }
    if (this.focusedCardIndex < 0) {
      return this.focusCard(this.cards.length - 1);
    }
    const prev = (this.focusedCardIndex - 1 + this.cards.length) % this.cards.length;
    return this.focusCard(prev);
  }

  clearCardFocus(): void {
    for (const card of this.cards) {
      card.focused = false;
    }
    this.focusedCardIndex = -1;
    this.focusedCardId = undefined;
  }

  toggleFocusedCardMode(target: Exclude<ReplCardMode, "collapsed">): boolean {
    const card = this.getFocusedCard();
    if (!card) {
      return false;
    }
    const nextMode = card.toggleMode(target);
    this.cardModes.set(card.id, nextMode);
    return true;
  }

  setCardMode(index: number, mode: ReplCardMode): boolean {
    const card = this.cards[index];
    if (!card) {
      return false;
    }
    card.setMode(mode);
    this.cardModes.set(card.id, mode);
    return true;
  }

  tickSpinners(): boolean {
    let changed = false;
    for (const card of this.cards) {
      if (card.tickSpinner()) {
        changed = true;
      }
    }
    return changed;
  }

  invalidate(): void {
    for (const card of this.cards) {
      card.invalidate();
    }
  }

  private renderTimelineTurn(
    markerChar: string,
    markerColor: ThemeVarKey,
    bodyLines: readonly string[],
    totalWidth: number,
  ): string[] {
    if (bodyLines.length === 0) {
      return [];
    }
    const { innerWidth } = getInnerWidth(totalWidth);
    const marker = styleVar(this.theme, markerColor, `${markerChar} `, {
      bold: true,
    });
    const out: string[] = [];
    for (let i = 0; i < bodyLines.length; i += 1) {
      const gutter = i === 0 ? marker : "  ";
      const line = truncateToWidth(`${gutter}${bodyLines[i] ?? ""}`, innerWidth);
      out.push(withOuterMargin(line, totalWidth));
    }
    return out;
  }

  private renderWelcomeCard(totalWidth: number): string[] {
    const { innerWidth } = getInnerWidth(totalWidth);
    const bar = styleVar(this.theme, "accent", "▎", { bold: true });
    const contentWidth = Math.max(1, innerWidth - 2);
    const pushCardLine = (out: string[], raw: string): void => {
      const wrapped = wrapTextWithAnsi(raw, contentWidth);
      if (wrapped.length === 0) {
        out.push(withOuterMargin(bar, totalWidth));
        return;
      }
      for (const seg of wrapped) {
        out.push(withOuterMargin(truncateToWidth(`${bar} ${seg}`, innerWidth), totalWidth));
      }
    };

    const role = this.status?.role ?? "default";
    const model = this.status?.model ?? "unknown";
    const profile = this.status?.modelProfile ?? "frontier";
    const reasoning =
      this.status?.thinkingLevel && this.status.thinkingLevel !== "off"
        ? `reasoning:${this.status.thinkingLevel}`
        : "reasoning:off";
    const sandboxDisabled = this.status?.sandboxMode === "disabled";
    const sandboxText = sandboxDisabled
      ? styleVar(this.theme, "err", "DISABLED", { bold: true })
      : styleVar(this.theme, "ok", "enforced");

    const lines: string[] = [];
    pushCardLine(
      lines,
      `${styleVar(this.theme, "accent2", "◈", { bold: true })} ${styleVar(
        this.theme,
        "text",
        "harsi",
        { bold: true },
      )} ${styleVar(this.theme, "dim", `(${role})`)}`,
    );
    pushCardLine(
      lines,
      `${styleVar(this.theme, "dim", "SESSION")}   ${styleVar(
        this.theme,
        "text",
        model,
        { bold: true },
      )} ${styleVar(this.theme, "accent", `[${profile}]`)} ${styleVar(
        this.theme,
        "dim",
        "·",
      )} ${styleVar(this.theme, "accent2", reasoning)} ${styleVar(
        this.theme,
        "dim",
        "·",
      )} ${styleVar(this.theme, "muted", "sandbox:")} ${sandboxText}`,
    );
    pushCardLine(
      lines,
      `${styleVar(this.theme, "dim", "SHORTCUTS")} ${styleVar(
        this.theme,
        "accent",
        "Ctrl+B",
      )} ${styleVar(this.theme, "muted", "telemetry rail")}  ${styleVar(
        this.theme,
        "dim",
        "·",
      )}  ${styleVar(this.theme, "accent", "Ctrl+P")} ${styleVar(
        this.theme,
        "muted",
        "command palette",
      )}  ${styleVar(this.theme, "dim", "·")}  ${styleVar(
        this.theme,
        "accent",
        "Ctrl+K",
      )} ${styleVar(this.theme, "muted", "checkpoints")}`,
    );
    pushCardLine(
      lines,
      `          ${styleVar(this.theme, "accent", "Ctrl+W")} ${styleVar(
        this.theme,
        "muted",
        "workflows",
      )}  ${styleVar(this.theme, "dim", "·")}  ${styleVar(
        this.theme,
        "accent",
        "Ctrl+A",
      )} ${styleVar(this.theme, "muted", "agents")}`,
    );
    return lines;
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const { innerWidth } = getInnerWidth(width);
    const bodyWidth = Math.max(1, innerWidth - 2);
    const lines: string[] = [];
    const conv = this.conversation;

    if (
      this.items.length === 0 &&
      (!conv?.streamingText || conv.streamingText.length === 0) &&
      !conv?.isWorking
    ) {
      return this.renderWelcomeCard(width);
    }

    for (let idx = 0; idx < this.items.length; idx += 1) {
      const item = this.items[idx]!;
      if (item.kind === "user") {
        const wrapped = wrapTextWithAnsi(
          styleVar(this.theme, "text", item.text),
          bodyWidth,
        );
        lines.push(...this.renderTimelineTurn("●", "accent", wrapped, width));
      } else if (item.kind === "system") {
        const bar = styleVar(this.theme, "ok", "▎", { bold: true });
        const sysBody = wrapTextWithAnsi(
          `${bar} ${styleVar(this.theme, "muted", `[system] ${item.text}`)}`,
          bodyWidth,
        );
        lines.push(...this.renderTimelineTurn("◈", "ok", sysBody, width));
      } else if (item.kind === "thinking") {
        const summary = summarizeThinking(item.text, Math.max(24, bodyWidth - 12));
        const thinkingLine = truncateToWidth(
          `${styleVar(this.theme, "dim", "thought:")} ${styleVar(this.theme, "muted", summary)}`,
          bodyWidth,
          "…",
        );
        lines.push(...this.renderTimelineTurn("○", "dim", [thinkingLine], width));
      } else if (item.kind === "assistantText") {
        const mdLines = formatMarkdownLines(item.text, bodyWidth, this.theme);
        lines.push(...this.renderTimelineTurn("○", "muted", mdLines, width));
      } else if (item.kind === "card") {
        // Collapse walls of >= 3 consecutive completed, unfocused, collapsed REPL cells
        // into a single compact activity summary + the most recent cell.
        if (isCollapsibleCompletedReplCard(item)) {
          let runEnd = idx;
          while (
            runEnd + 1 < this.items.length &&
            isCollapsibleCompletedReplCard(this.items[runEnd + 1]!)
          ) {
            runEnd += 1;
          }
          const runLength = runEnd - idx + 1;
          if (runLength >= 3) {
            const groupedCount = runLength - 1;
            let totalDurationMs = 0;
            for (let j = idx; j < runEnd; j += 1) {
              const cardItem = this.items[j] as Extract<TranscriptItem, { kind: "card" }>;
              totalDurationMs += cardItem.card.getData().durationMs ?? 0;
            }
            const durationStr = formatDurationCompact(totalDurationMs);
            const durationPart = durationStr ? ` (${durationStr})` : "";
            const summaryLine = truncateToWidth(
              `${styleVar(this.theme, "ok", "✓")} ${styleVar(
                this.theme,
                "muted",
                `Completed ${groupedCount} earlier REPL steps${durationPart}`,
              )} ${styleVar(this.theme, "dim", "· [e to inspect]")}`,
              bodyWidth,
              "…",
            );
            lines.push(...this.renderTimelineTurn("◆", "dim", [summaryLine], width));
            const lastCardItem = this.items[runEnd] as Extract<TranscriptItem, { kind: "card" }>;
            const lastCardLines = lastCardItem.card.render(bodyWidth);
            lines.push(...this.renderTimelineTurn("◆", "accent2", lastCardLines, width));
            idx = runEnd;
            continue;
          }
        }
        const cardLines = item.card.render(bodyWidth);
        lines.push(...this.renderTimelineTurn("◆", "accent2", cardLines, width));
      }
    }

    if (conv?.streamingText && conv.streamingText.length > 0) {
      const mdLines = formatMarkdownLines(
        conv.streamingText,
        bodyWidth,
        this.theme,
      );
      lines.push(...this.renderTimelineTurn("○", "muted", mdLines, width));
    }

    if (conv?.isWorking) {
      const activeCard = [...this.cards]
        .reverse()
        .find((c) => c.getData().status === "running");
      const activeNested = conv.nestedTools.find((n) => n.status === "running");

      let statusLabel: string;
      let statusDetail = "";
      if (conv.thinkingSummary) {
        statusLabel = "Thinking";
        statusDetail = ` · ${conv.thinkingSummary}`;
      } else if (activeCard) {
        const d = activeCard.getData();
        if (d.toolName === "bash") {
          statusLabel = "Running bash";
          const cmd = asString(asRecord(d.args)?.command)?.replace(/\s+/g, " ").trim();
          if (cmd) {
            statusDetail = ` · ${cmd.length > 80 ? `${cmd.slice(0, 79)}…` : cmd}`;
          }
        } else {
          statusLabel = activeNested ? `Running ${activeNested.name}` : "Running REPL";
          const desc = d.description ?? (d.cell !== undefined ? `cell #${d.cell}` : "");
          if (desc) {
            statusDetail = ` · ${desc}`;
          }
        }
      } else if (conv.streamingText && conv.streamingText.length > 0) {
        statusLabel = "Responding…";
      } else {
        statusLabel = "Working…";
      }

      const escHint = styleVar(this.theme, "dim", " (Esc to stop)");
      const statusText = `${styleVar(this.theme, "accent", statusLabel, {
        bold: true,
      })}${styleVar(this.theme, "muted", statusDetail)}${escHint}`;
      lines.push(
        ...this.renderTimelineTurn(
          "◌",
          "accent",
          [truncateToWidth(statusText, bodyWidth, "…")],
          width,
        ),
      );
    }

    return lines;
  }

  private rebuild(): void {
    const conv = this.conversation;
    const prevCardsById = new Map<string, ReplCard>();
    for (const card of this.cards) {
      prevCardsById.set(card.id, card);
      this.cardModes.set(card.id, card.getMode());
    }

    const nextItems: TranscriptItem[] = [];
    const nextCards: ReplCard[] = [];

    if (!conv) {
      for (const notice of this.notices) {
        nextItems.push({
          kind: "system",
          id: notice.id,
          text: notice.text,
        });
      }
      this.items = nextItems;
      this.cards = nextCards;
      this.focusedCardIndex = -1;
      return;
    }

    const noticesByEntryIndex = new Map<number, TranscriptNoticeRecord[]>();
    for (const notice of this.notices) {
      const anchor = Math.min(notice.afterEntryIndex, conv.entries.length);
      const bucket = noticesByEntryIndex.get(anchor);
      if (bucket) {
        bucket.push(notice);
      } else {
        noticesByEntryIndex.set(anchor, [notice]);
      }
    }

    const appendNoticesAt = (entryIndex: number): void => {
      const bucket = noticesByEntryIndex.get(entryIndex);
      if (!bucket) {
        return;
      }
      for (const notice of bucket) {
        nextItems.push({
          kind: "system",
          id: notice.id,
          text: notice.text,
        });
      }
    };

    // Index tool results by toolCallId so assistant toolCalls can pair with them.
    const toolResultsByCallId = new Map<string, ToolResultMessage>();
    const consumedToolResultIds = new Set<string>();
    for (const entry of conv.entries) {
      const msg = entry.message;
      if (msg && msg.role === "toolResult") {
        toolResultsByCallId.set(msg.toolCallId, msg);
      }
    }

    const liveNested = conv.nestedTools.map(mapLiveNestedTool);
    let attachedLiveNested = false;

    const createOrUpdateCard = (data: ReplCardData): ReplCard => {
      const existing = prevCardsById.get(data.id);
      const savedMode = this.cardModes.get(data.id) ?? "collapsed";
      if (existing) {
        existing.update({
          data,
          theme: this.theme,
          mode: savedMode,
        });
        return existing;
      }
      const created = new ReplCard(data, this.theme, this.slots, savedMode);
      return created;
    };

    appendNoticesAt(0);
    for (let entryIdx = 0; entryIdx < conv.entries.length; entryIdx += 1) {
      const entry = conv.entries[entryIdx]!;
      const msg: Message | undefined = entry.message;
      const entryId = String(entry.id);
      if (!msg) {
        appendNoticesAt(entryIdx + 1);
        continue;
      }

      if (msg.role === "user") {
        nextItems.push({
          kind: "user",
          id: `user:${entryId}`,
          text: extractMessageText(msg.content),
        });
        appendNoticesAt(entryIdx + 1);
        continue;
      }

      if (msg.role === "system") {
        const text = extractMessageText(msg.content);
        if (text.trim().length > 0) {
          nextItems.push({
            kind: "system",
            id: `sys:${entryId}`,
            text,
          });
        }
        appendNoticesAt(entryIdx + 1);
        continue;
      }

      if (msg.role === "assistant") {
        const assistant = msg as AssistantMessage;
        let partIndex = 0;
        for (const part of assistant.content) {
          partIndex += 1;
          if (part.type === "text" && part.text.length > 0) {
            nextItems.push({
              kind: "assistantText",
              id: `asst:${entryId}:${partIndex}`,
              text: part.text,
            });
          } else if (part.type === "thinking" && part.thinking.length > 0 && !part.redacted) {
            nextItems.push({
              kind: "thinking",
              id: `think:${entryId}:${partIndex}`,
              text: part.thinking,
            });
          } else if (part.type === "toolCall") {
            const pairedResult = toolResultsByCallId.get(part.id);
            if (pairedResult) {
              consumedToolResultIds.add(pairedResult.toolCallId);
            }
            const shouldAttachLive =
              pairedResult === undefined &&
              !attachedLiveNested &&
              liveNested.length > 0;
            if (shouldAttachLive) {
              attachedLiveNested = true;
            }
            const cardData = buildCardDataFromToolCall(
              `call:${part.id}`,
              part,
              pairedResult,
              shouldAttachLive ? liveNested : [],
            );
            const card = createOrUpdateCard(cardData);
            nextCards.push(card);
            nextItems.push({
              kind: "card",
              id: card.id,
              card,
            });
          }
        }
        if (
          typeof assistant.errorMessage === "string" &&
          assistant.errorMessage.trim().length > 0
        ) {
          nextItems.push({
            kind: "system",
            id: `err:${entryId}`,
            text: `Error: ${assistant.errorMessage}`,
          });
        }
        appendNoticesAt(entryIdx + 1);
        continue;
      }

      if (msg.role === "toolResult") {
        if (consumedToolResultIds.has(msg.toolCallId)) {
          appendNoticesAt(entryIdx + 1);
          continue;
        }
        const cardData = buildCardDataFromToolCall(
          `result:${msg.toolCallId || entryId}`,
          undefined,
          msg,
          [],
        );
        const card = createOrUpdateCard(cardData);
        nextCards.push(card);
        nextItems.push({
          kind: "card",
          id: card.id,
          card,
        });
      }
      appendNoticesAt(entryIdx + 1);
    }

    if (liveNested.length > 0 && !attachedLiveNested) {
      const liveCard = createOrUpdateCard({
        id: "live:nested",
        toolName: "repl_exec",
        status: liveNested.some((n) => n.status === "error")
          ? "error"
          : liveNested.every((n) => n.status === "ok")
            ? "ok"
            : "running",
        nestedCalls: liveNested,
      });
      nextCards.push(liveCard);
      nextItems.push({
        kind: "card",
        id: liveCard.id,
        card: liveCard,
      });
    }

    const turnError = this.conversation?.turnError;
    if (typeof turnError === "string" && turnError.trim().length > 0) {
      nextItems.push({
        kind: "system",
        id: "live:turn-error",
        text: `Turn error: ${turnError}`,
      });
    }

    this.items = nextItems;
    this.cards = nextCards;

    if (this.focusedCardId !== undefined) {
      const idx = this.cards.findIndex((c) => c.id === this.focusedCardId);
      if (idx >= 0) {
        this.focusCard(idx);
      } else {
        this.focusedCardIndex = -1;
        this.focusedCardId = undefined;
      }
    } else {
      this.focusedCardIndex = -1;
    }
  }
}
