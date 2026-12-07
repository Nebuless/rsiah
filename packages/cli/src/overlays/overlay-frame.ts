import type { ResolvedTheme } from "../theme/loader.js";
import {
  decodeKittyPrintable,
  decodePrintableKey,
  piMatchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
} from "../tui-adapter.js";

export interface OverlayLifecycleComponent extends Component {
  setTheme?(theme: ResolvedTheme): void;
  handleEscape?(): boolean;
  dispose?(): void;
}

export interface BoxedFrameOptions {
  readonly title: string;
  readonly subtitle?: string;
  readonly bodyLines: readonly string[];
  readonly footerHint?: string;
  readonly width: number;
  readonly theme: ResolvedTheme;
  readonly borderRole?: "overlayBorder" | "drawerBorder";
}

function padAnsiRight(text: string, targetWidth: number): string {
  const clamped = truncateToWidth(text, targetWidth);
  const w = visibleWidth(clamped);
  return w >= targetWidth ? clamped : `${clamped}${" ".repeat(targetWidth - w)}`;
}

/**
 * Render a clean Unicode-bordered modal or drawer frame clamped to `width`.
 */
export function renderBoxedFrame(options: BoxedFrameOptions): string[] {
  const outerWidth = Math.max(24, options.width);
  const innerWidth = Math.max(10, outerWidth - 4);
  const borderRole = options.borderRole ?? "overlayBorder";
  const border = (text: string): string => options.theme.fg(borderRole, text);

  const titleLabel = ` ${options.title} `;
  const titleClamped = truncateToWidth(titleLabel, Math.max(4, outerWidth - 4));
  const titleW = visibleWidth(titleClamped);
  const dashAfter = Math.max(0, outerWidth - 3 - titleW);

  const lines: string[] = [
    `${border("╭─")}${options.theme.fg("replCardAccent", titleClamped, { bold: true })}${border(`${"─".repeat(dashAfter)}╮`)}`,
  ];

  if (options.subtitle !== undefined && options.subtitle.length > 0) {
    lines.push(
      `${border("│")} ${padAnsiRight(options.theme.fg("footerText", options.subtitle), innerWidth)} ${border("│")}`,
    );
    lines.push(`${border("├")}${border("─".repeat(outerWidth - 2))}${border("┤")}`);
  }

  for (const line of options.bodyLines) {
    lines.push(
      `${border("│")} ${padAnsiRight(line, innerWidth)} ${border("│")}`,
    );
  }

  if (options.footerHint !== undefined && options.footerHint.length > 0) {
    lines.push(`${border("├")}${border("─".repeat(outerWidth - 2))}${border("┤")}`);
    lines.push(
      `${border("│")} ${padAnsiRight(options.theme.fg("footerText", options.footerHint), innerWidth)} ${border("│")}`,
    );
  }

  lines.push(`${border("╰")}${border("─".repeat(outerWidth - 2))}${border("╯")}`);
  return lines;
}

export function isEscapeKey(data: string): boolean {
  return data === "\x1b" || piMatchesKey(data, "escape");
}

export function isEnterKey(data: string): boolean {
  return data === "\r" || data === "\n" || piMatchesKey(data, "enter");
}

export function isBackspaceKey(data: string): boolean {
  return data === "\x7f" || data === "\b" || piMatchesKey(data, "backspace");
}

export function isUpKey(data: string): boolean {
  return data === "\x1b[A" || piMatchesKey(data, "up");
}

export function isDownKey(data: string): boolean {
  return data === "\x1b[B" || piMatchesKey(data, "down");
}

export function isLeftKey(data: string): boolean {
  return data === "\x1b[D" || piMatchesKey(data, "left");
}

export function isRightKey(data: string): boolean {
  return data === "\x1b[C" || piMatchesKey(data, "right");
}

export function isTabKey(data: string): boolean {
  return data === "\t" || piMatchesKey(data, "tab");
}

export function isShiftTabKey(data: string): boolean {
  return data === "\x1b[Z" || piMatchesKey(data, "shift+tab");
}

/**
 * Decode a single printable character or pasted plain text chunk (without control bytes).
 */
export function decodePrintableText(data: string): string | undefined {
  if (data.length === 0) {
    return undefined;
  }
  const kitty = decodeKittyPrintable(data);
  if (kitty !== undefined && kitty.length > 0 && !/[\x00-\x1f\x7f]/.test(kitty)) {
    return kitty;
  }
  const printable = decodePrintableKey(data);
  if (
    printable !== undefined &&
    printable.length > 0 &&
    !/[\x00-\x1f\x7f]/.test(printable)
  ) {
    return printable;
  }
  if (!data.startsWith("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) {
    return data;
  }
  return undefined;
}
