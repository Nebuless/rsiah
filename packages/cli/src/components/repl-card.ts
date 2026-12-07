import type { ResolvedTheme } from "../theme/loader.js";
import { styleVar } from "../theme/tokens.js";
import type { TuiSlotRegistry } from "../slots/registry.js";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
} from "../tui-adapter.js";

export type ReplCardMode = "collapsed" | "python" | "diff" | "spillover";

export interface ReplNestedToolEvent {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "ok" | "error" | "unfinished";
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly durationMs?: number;
  readonly error?: string;
  readonly diff?: string;
  readonly linesAdded?: number;
  readonly linesRemoved?: number;
  readonly exitCode?: number;
}

export interface ReplCardData {
  readonly id: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly status: "running" | "ok" | "error";
  readonly code?: string;
  readonly description?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly resultRepr?: string;
  readonly durationMs?: number;
  readonly cell?: number;
  readonly truncated?: boolean;
  readonly spilloverPreview?: string;
  readonly diffText?: string;
  readonly args?: unknown;
  readonly result?: unknown;
  readonly isError?: boolean;
  readonly nestedCalls?: readonly ReplNestedToolEvent[];
  readonly summaryOverride?: string;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function formatDurationMs(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return "";
  }
  if (durationMs >= 1000) {
    return `${(durationMs / 1000).toFixed(1)}s`;
  }
  return `${Math.round(durationMs)}ms`;
}

export function computeDiffLineCounts(diffText: string): {
  readonly added: number;
  readonly removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removed += 1;
    }
  }
  return { added, removed };
}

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

function buildEditUnifiedDiff(
  filePath: string,
  oldText: string,
  newText: string,
): string {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
  ];
  for (const line of oldLines) {
    out.push(`-${line}`);
  }
  for (const line of newLines) {
    out.push(`+${line}`);
  }
  return out.join("\n");
}

export function extractDiffText(data: ReplCardData): string | undefined {
  if (data.diffText && data.diffText.trim().length > 0) {
    return data.diffText;
  }

  const diffs: string[] = [];
  for (const call of data.nestedCalls ?? []) {
    if (call.diff && call.diff.trim().length > 0) {
      diffs.push(call.diff);
      continue;
    }
    const callDiff = asString(call.arguments?.diff);
    if (callDiff && callDiff.trim().length > 0) {
      diffs.push(callDiff);
      continue;
    }
    const oldText = asString(call.arguments?.oldText ?? call.arguments?.old_text);
    const newText = asString(call.arguments?.newText ?? call.arguments?.new_text);
    if (oldText !== undefined && newText !== undefined) {
      const targetPath = asString(call.arguments?.path) ?? "file";
      diffs.push(buildEditUnifiedDiff(targetPath, oldText, newText));
    }
  }

  if (diffs.length > 0) {
    return diffs.join("\n");
  }

  const argsRec = asRecord(data.args);
  if (argsRec) {
    const argDiff = asString(argsRec.diff);
    if (argDiff && argDiff.trim().length > 0) {
      return argDiff;
    }
    const oldText = asString(argsRec.oldText ?? argsRec.old_text);
    const newText = asString(argsRec.newText ?? argsRec.new_text);
    if (oldText !== undefined && newText !== undefined) {
      const targetPath = asString(argsRec.path) ?? "file";
      return buildEditUnifiedDiff(targetPath, oldText, newText);
    }
  }

  const resRec = asRecord(data.result);
  const resDiff = asString(resRec?.diff);
  if (resDiff && resDiff.trim().length > 0) {
    return resDiff;
  }

  return undefined;
}

export function extractSpilloverPreview(data: ReplCardData): string | undefined {
  if (data.spilloverPreview && data.spilloverPreview.trim().length > 0) {
    return data.spilloverPreview;
  }
  const resRec = asRecord(data.result);
  const explicit = asString(
    resRec?.lastOutPreview ?? resRec?.spilloverPreview ?? resRec?._last_out,
  );
  if (explicit && explicit.trim().length > 0) {
    return explicit;
  }
  if (data.truncated || data.resultRepr || data.stdout) {
    const parts: string[] = [];
    if (data.stdout && data.stdout.trim().length > 0) {
      parts.push(data.stdout.trimEnd());
    }
    if (data.resultRepr && data.resultRepr.trim().length > 0) {
      parts.push(`_last_out = ${data.resultRepr}`);
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return undefined;
}

function summarizeSingleCodeLine(code: string | undefined): string {
  if (!code) {
    return "python";
  }
  for (const rawLine of code.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      return trimmed.length > 48 ? `${trimmed.slice(0, 45)}...` : trimmed;
    }
  }
  return "python";
}

function formatEditSegment(call: ReplNestedToolEvent, fallbackDiff?: string): string {
  const filePath =
    asString(call.arguments?.path) ??
    asString(call.arguments?.file) ??
    "file";
  let added = call.linesAdded;
  let removed = call.linesRemoved;
  if (added === undefined && removed === undefined) {
    const diffSrc =
      call.diff ??
      asString(call.arguments?.diff) ??
      (() => {
        const oldText = asString(call.arguments?.oldText ?? call.arguments?.old_text);
        const newText = asString(call.arguments?.newText ?? call.arguments?.new_text);
        if (oldText !== undefined && newText !== undefined) {
          return buildEditUnifiedDiff(filePath, oldText, newText);
        }
        return fallbackDiff;
      })();
    if (diffSrc) {
      const counts = computeDiffLineCounts(diffSrc);
      added = counts.added;
      removed = counts.removed;
    }
  }
  const verb = call.name === "fs.write" ? "Wrote" : "Edited";
  if (added !== undefined && removed !== undefined) {
    return `${verb} ${filePath} (+${added} -${removed})`;
  }
  return `${verb} ${filePath}`;
}

function formatShellSegment(call: ReplNestedToolEvent): string {
  const cmdRaw =
    asString(call.arguments?.command) ??
    asString(call.arguments?.cmd) ??
    "command";
  const cmd = cmdRaw.length > 32 ? `${cmdRaw.slice(0, 29)}...` : cmdRaw;
  const exitCode =
    call.exitCode ??
    asNumber(call.arguments?.exitCode) ??
    (call.status === "ok" ? 0 : call.status === "error" ? 1 : undefined);
  const duration = formatDurationMs(call.durationMs);
  const metaParts: string[] = [];
  if (exitCode !== undefined) {
    metaParts.push(`exit ${exitCode}`);
  } else if (call.status === "running" || call.status === "unfinished") {
    metaParts.push("running");
  }
  if (duration) {
    metaParts.push(duration);
  }
  return metaParts.length > 0 ? `Ran ${cmd} (${metaParts.join(", ")})` : `Ran ${cmd}`;
}

/**
 * Build a crisp 1-line semantic summary for a REPL or tool execution card.
 */
export function buildReplSemanticSummary(data: ReplCardData): string {
  if (data.summaryOverride && data.summaryOverride.trim().length > 0) {
    return data.summaryOverride.trim();
  }

  const description = data.description?.replace(/\s+/g, " ").trim().slice(0, 140).trim();
  if (data.toolName === "repl_exec" && description) {
    const cellLabel = data.cell !== undefined ? `cell #${data.cell}: ` : "";
    const nestedSummary = data.nestedCalls?.length
      ? ` · ${buildReplSemanticSummary({ ...data, description: "" })}`
      : "";
    return `REPL ${cellLabel}${description}${nestedSummary}`;
  }

  const nested = data.nestedCalls ?? [];
  if (nested.length > 0) {
    const segments: string[] = [];
    let readCount = 0;
    let firstReadPath: string | undefined;
    let memCount = 0;
    const otherCounts = new Map<string, number>();

    for (const call of nested) {
      if (call.name === "fs.read" || call.name === "read") {
        readCount += 1;
        firstReadPath ??= asString(call.arguments?.path);
      } else if (call.name === "fs.edit" || call.name === "fs.write" || call.name === "edit" || call.name === "write") {
        if (readCount > 0) {
          segments.push(
            readCount === 1 && firstReadPath
              ? `Read ${firstReadPath}`
              : `Read ${readCount} ${readCount === 1 ? "file" : "files"}`,
          );
          readCount = 0;
          firstReadPath = undefined;
        }
        segments.push(formatEditSegment(call, data.diffText));
      } else if (call.name === "sh.run" || call.name === "sh.spawn_bg" || call.name === "bash") {
        if (readCount > 0) {
          segments.push(
            readCount === 1 && firstReadPath
              ? `Read ${firstReadPath}`
              : `Read ${readCount} ${readCount === 1 ? "file" : "files"}`,
          );
          readCount = 0;
          firstReadPath = undefined;
        }
        segments.push(formatShellSegment(call));
      } else if (call.name.startsWith("mem.")) {
        memCount += 1;
      } else {
        otherCounts.set(call.name, (otherCounts.get(call.name) ?? 0) + 1);
      }
    }

    if (readCount > 0) {
      segments.unshift(
        readCount === 1
          ? `Read 1 file${firstReadPath ? ` (${firstReadPath})` : ""}`
          : `Read ${readCount} files`,
      );
    }
    if (memCount > 0) {
      segments.push(`Memory (${memCount})`);
    }
    for (const [name, count] of otherCounts) {
      segments.push(count === 1 ? name : `${name} x${count}`);
    }

    if (segments.length > 0) {
      return segments.join(" · ");
    }
  }

  if (data.toolName === "repl_exec") {
    const cellLabel = data.cell !== undefined ? `cell #${data.cell}: ` : "";
    const codeSnippet = summarizeSingleCodeLine(data.code);
    if (data.diffText) {
      const counts = computeDiffLineCounts(data.diffText);
      return `REPL ${cellLabel}${codeSnippet} (+${counts.added} -${counts.removed})`;
    }
    return `REPL ${cellLabel}${codeSnippet}`;
  }

  const argsRec = asRecord(data.args);
  const pathArg = asString(argsRec?.path ?? argsRec?.file);
  const cmdArg = asString(argsRec?.command ?? argsRec?.cmd);
  if (pathArg) {
    return `${data.toolName} ${pathArg}`;
  }
  if (cmdArg) {
    return `${data.toolName} ${cmdArg}`;
  }
  return data.toolName;
}

/**
 * Focusable REPL / tool action card supporting collapsed 1-line semantic
 * summaries plus expandable Python (`e`), unified diff (`d`), and `_last_out`
 * spillover (`o`) views, and custom `TuiSlotRegistry` tool renderers.
 */
export class ReplCard implements Component, Focusable {
  focused = false;

  private data: ReplCardData;
  private theme: ResolvedTheme;
  private readonly slots: TuiSlotRegistry | undefined;
  private mode: ReplCardMode = "collapsed";
  private spinnerIndex = 0;

  constructor(
    data: ReplCardData,
    theme: ResolvedTheme,
    slots?: TuiSlotRegistry,
    initialMode: ReplCardMode = "collapsed",
  ) {
    this.data = data;
    this.theme = theme;
    this.slots = slots;
    this.mode = initialMode;
  }

  get id(): string {
    return this.data.id;
  }

  getData(): ReplCardData {
    return this.data;
  }

  getMode(): ReplCardMode {
    return this.mode;
  }

  setMode(mode: ReplCardMode): void {
    this.mode = mode;
  }

  toggleMode(target: Exclude<ReplCardMode, "collapsed">): ReplCardMode {
    this.mode = this.mode === target ? "collapsed" : target;
    return this.mode;
  }

  update(next: {
    readonly data?: ReplCardData;
    readonly theme?: ResolvedTheme;
    readonly mode?: ReplCardMode;
  }): void {
    if (next.data !== undefined) {
      this.data = next.data;
    }
    if (next.theme !== undefined) {
      this.theme = next.theme;
    }
    if (next.mode !== undefined) {
      this.mode = next.mode;
    }
  }

  tickSpinner(): boolean {
    if (this.data.status !== "running") {
      return false;
    }
    this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER_FRAMES.length;
    return true;
  }

  invalidate(): void {
    // Derived directly from current data, mode, and theme.
  }

  handleInput(data: string): void {
    if (data === "e" || data === "\r" || data === "\n") {
      this.toggleMode("python");
    } else if (data === "d") {
      this.toggleMode("diff");
    } else if (data === "o") {
      this.toggleMode("spillover");
    }
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }

    const customRenderer = this.slots?.findToolRenderer(this.data.toolName);
    if (customRenderer) {
      const contentWidth = Math.max(1, width - 2);
      const rendered = customRenderer.render({
        toolName: this.data.toolName,
        args: this.data.args,
        result: this.data.result,
        isError: this.data.isError,
        theme: this.theme,
        width: contentWidth,
      });
      const rawLines = Array.isArray(rendered) ? rendered : rendered.render(contentWidth);
      const accentBar = styleVar(
        this.theme,
        this.focused ? "accent" : "accent2",
        "▎",
        { bold: true },
      );
      return rawLines.map((line, index) => {
        if (index === 0 && this.focused) {
          return truncateToWidth(
            `${accentBar}${this.theme.fg("replCardAccent", "▸", { bold: true })} ${line}`,
            width,
          );
        }
        return truncateToWidth(`${accentBar} ${line}`, width);
      });
    }

    const lines: string[] = [];
    lines.push(this.renderHeaderLine(width));

    if (this.mode === "python") {
      lines.push(...this.renderPythonView(width));
    } else if (this.mode === "diff") {
      lines.push(...this.renderDiffView(width));
    } else if (this.mode === "spillover") {
      lines.push(...this.renderSpilloverView(width));
    }

    return lines;
  }

  private renderHeaderLine(width: number): string {
    const accentBar = styleVar(
      this.theme,
      this.focused ? "accent" : "accent2",
      "▎",
      { bold: true },
    );
    const focusGlyph = this.focused
      ? this.theme.fg("replCardAccent", "▸", { bold: true })
      : " ";

    const statusGlyph =
      this.data.status === "running"
        ? this.theme.fg(
            "replCardAccent",
            SPINNER_FRAMES[this.spinnerIndex] ?? "⠋",
            { bold: true },
          )
        : this.data.status === "error"
          ? this.theme.fg("diagnosticError", "✗", { bold: true })
          : this.theme.fg("diffAdd", "✓", { bold: true });

    const summary = buildReplSemanticSummary(this.data);
    const durationText = formatDurationMs(this.data.durationMs);
    const spilloverHint =
      this.data.truncated || this.data.spilloverPreview
        ? ` ${this.theme.fg("badgeSmall", "[_last_out]")}`
        : "";
    const durationHint = durationText
      ? ` ${this.theme.fg("footerText", `(${durationText})`)}`
      : "";
    const modeTag =
      this.mode !== "collapsed"
        ? ` ${this.theme.fg("replCardAccent", `[${this.mode}]`, { bold: true })}`
        : "";
    const focusHints = this.focused
      ? ` ${this.theme.fg("footerText", "[e:py d:diff o:out]")}`
      : "";

    const prefix = `${accentBar}${focusGlyph}${statusGlyph} `;
    const suffix = `${durationHint}${spilloverHint}${modeTag}${focusHints}`;
    const summaryWidth = Math.max(0, width - visibleWidth(prefix) - visibleWidth(suffix));
    const content = `${prefix}${styleVar(this.theme, "text", truncateToWidth(summary, summaryWidth))}${suffix}`;
    const truncated = truncateToWidth(content, width);
    const padLen = Math.max(0, width - visibleWidth(truncated));
    return this.theme.bg("replCardBg", `${truncated}${" ".repeat(padLen)}`);
  }

  private renderIndentedLines(
    rawLines: readonly string[],
    width: number,
    formatLine: (line: string) => string,
  ): string[] {
    const out: string[] = [];
    const innerWidth = Math.max(1, width - 4);
    const accentKey = this.focused ? "accent" : "accent2";
    const gutter = `${styleVar(this.theme, accentKey, "▎", { bold: true })} ${styleVar(
      this.theme,
      "border",
      "│ ",
    )}`;
    for (const raw of rawLines) {
      const wrapped = wrapTextWithAnsi(formatLine(raw), innerWidth);
      if (wrapped.length === 0) {
        out.push(truncateToWidth(gutter, width));
      } else {
        for (const segment of wrapped) {
          out.push(truncateToWidth(`${gutter}${segment}`, width));
        }
      }
    }
    return out;
  }

  private renderPythonView(width: number): string[] {
    const out: string[] = [];
    const code =
      this.data.code ??
      (this.data.args !== undefined ? JSON.stringify(this.data.args, null, 2) : "");
    const durationText = formatDurationMs(this.data.durationMs);
    const title = durationText
      ? `Python (${durationText})`
      : "Python";
    out.push(
      truncateToWidth(
        `  ${this.theme.fg("replCardAccent", `┌─ ${title}`, { bold: true })}`,
        width,
      ),
    );

    if (code.trim().length > 0) {
      const codeLines = code.split(/\r?\n/);
      out.push(
        ...this.renderIndentedLines(codeLines, width, (line) =>
          this.theme.fg("replCardAccent", line),
        ),
      );
    } else {
      out.push(
        ...this.renderIndentedLines(["(no Python source captured)"], width, (line) =>
          this.theme.fg("footerText", line),
        ),
      );
    }

    if (this.data.stdout && this.data.stdout.length > 0) {
      out.push(
        truncateToWidth(
          `  ${this.theme.fg("footerText", "├─ stdout:")}`,
          width,
        ),
      );
      out.push(
        ...this.renderIndentedLines(
          this.data.stdout.trimEnd().split(/\r?\n/),
          width,
          (line) => this.theme.fg("footerText", line),
        ),
      );
    }

    if (this.data.stderr && this.data.stderr.length > 0) {
      out.push(
        truncateToWidth(
          `  ${this.theme.fg("diagnosticError", "├─ stderr:")}`,
          width,
        ),
      );
      out.push(
        ...this.renderIndentedLines(
          this.data.stderr.trimEnd().split(/\r?\n/),
          width,
          (line) => this.theme.fg("diagnosticError", line),
        ),
      );
    }

    if (this.data.resultRepr && this.data.resultRepr.length > 0) {
      out.push(
        truncateToWidth(
          `  ${this.theme.fg("footerText", "├─ result:")}`,
          width,
        ),
      );
      out.push(
        ...this.renderIndentedLines(
          this.data.resultRepr.split(/\r?\n/),
          width,
          (line) => this.theme.fg("diffAdd", line),
        ),
      );
    }

    out.push(
      truncateToWidth(
        `  ${this.theme.fg("replCardAccent", "└─")}`,
        width,
      ),
    );
    return out;
  }

  private renderDiffView(width: number): string[] {
    const out: string[] = [];
    const diff = extractDiffText(this.data);
    out.push(
      truncateToWidth(
        `  ${this.theme.fg("replCardAccent", "┌─ Inline Unified Diff", { bold: true })}`,
        width,
      ),
    );

    if (!diff || diff.trim().length === 0) {
      out.push(
        ...this.renderIndentedLines(
          ["No unified diff recorded for this action."],
          width,
          (line) => this.theme.fg("footerText", line),
        ),
      );
    } else {
      out.push(
        ...this.renderIndentedLines(diff.split(/\r?\n/), width, (line) => {
          if (line.startsWith("+") && !line.startsWith("+++")) {
            return this.theme.fg("diffAdd", line);
          }
          if (line.startsWith("-") && !line.startsWith("---")) {
            return this.theme.fg("diffDel", line);
          }
          if (line.startsWith("@@")) {
            return this.theme.fg("replCardAccent", line, { bold: true });
          }
          return this.theme.fg("footerText", line);
        }),
      );
    }

    out.push(
      truncateToWidth(
        `  ${this.theme.fg("replCardAccent", "└─")}`,
        width,
      ),
    );
    return out;
  }

  private renderSpilloverView(width: number): string[] {
    const out: string[] = [];
    const preview = extractSpilloverPreview(this.data);
    const label = this.data.truncated
      ? "┌─ _last_out Spillover Preview (truncated)"
      : "┌─ _last_out Spillover Preview";
    out.push(
      truncateToWidth(
        `  ${this.theme.fg("badgeSmall", label, { bold: true })}`,
        width,
      ),
    );

    if (!preview || preview.trim().length === 0) {
      out.push(
        ...this.renderIndentedLines(
          ["No _last_out spillover buffer available."],
          width,
          (line) => this.theme.fg("footerText", line),
        ),
      );
    } else {
      out.push(
        ...this.renderIndentedLines(preview.split(/\r?\n/), width, (line) =>
          this.theme.fg("footerText", line),
        ),
      );
    }

    out.push(
      truncateToWidth(
        `  ${this.theme.fg("badgeSmall", "└─")}`,
        width,
      ),
    );
    return out;
  }
}
