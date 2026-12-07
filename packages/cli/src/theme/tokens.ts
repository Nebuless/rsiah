import {
  parseColor,
  truncateToWidth,
  visibleWidth,
  type TextAttributes,
} from "../tui-adapter.js";
import type { ResolvedTheme } from "./loader.js";

/** Consistent 2-character outer breathing margin for top-level TUI sections. */
export const OUTER_MARGIN = 2;
export const OUTER_PAD = "  ";

export const TOKYO_DUSK_FALLBACKS = {
  canvas: "#11131e",
  surface: "#181b2a",
  surfaceHi: "#21263b",
  border: "#2d3450",
  pillBg: "#1d2134",
  text: "#c0caf5",
  muted: "#7982a9",
  dim: "#515a7d",
  accent: "#7aa2f7",
  accent2: "#bb9af7",
  ok: "#73daca",
  warn: "#e0af68",
  err: "#f7768e",
} as const;

export type ThemeVarKey = keyof typeof TOKYO_DUSK_FALLBACKS;

/**
 * Style `text` using a resolved theme variable (falling back to Tokyo Dusk defaults
 * if a user theme overrides only base roles/vars).
 */
export function styleVar(
  theme: ResolvedTheme,
  key: ThemeVarKey,
  text: string,
  attrs?: TextAttributes,
): string {
  const color = theme.vars[key];
  if (color) {
    return theme.style(text, { ...attrs, fg: color });
  }
  return theme.fgHex(TOKYO_DUSK_FALLBACKS[key], text, attrs);
}

/**
 * Style `text` as a compact surface pill using a foreground var and pill background.
 */
export function stylePill(
  theme: ResolvedTheme,
  fgKey: ThemeVarKey,
  text: string,
  attrs?: TextAttributes,
): string {
  const fg = theme.vars[fgKey] ?? parseColor(TOKYO_DUSK_FALLBACKS[fgKey]);
  const bg = theme.vars.pillBg ?? theme.roleColor("headerPillBg").color;
  return theme.style(text, { ...attrs, fg, bg });
}

/** Clamp/pad an ANSI line to exact visible cell width. */
export function fitWidthExact(line: string, width: number): string {
  const target = Math.max(0, width);
  if (target === 0) {
    return "";
  }
  const current = visibleWidth(line);
  if (current > target) {
    const truncated = truncateToWidth(line, target, "");
    const gap = Math.max(0, target - visibleWidth(truncated));
    return gap > 0 ? `${truncated}${" ".repeat(gap)}` : truncated;
  }
  if (current < target) {
    return `${line}${" ".repeat(target - current)}`;
  }
  return line;
}

/**
 * Compute inner content width after reserving left/right outer breathing margins.
 * Falls back gracefully on ultra-narrow widths (< 10 cols).
 */
export function getInnerWidth(totalWidth: number): {
  readonly marginLeft: string;
  readonly marginRight: string;
  readonly innerWidth: number;
} {
  if (totalWidth >= 10) {
    return {
      marginLeft: OUTER_PAD,
      marginRight: OUTER_PAD,
      innerWidth: totalWidth - OUTER_MARGIN * 2,
    };
  }
  if (totalWidth >= 4) {
    return {
      marginLeft: " ",
      marginRight: " ",
      innerWidth: totalWidth - 2,
    };
  }
  return {
    marginLeft: "",
    marginRight: "",
    innerWidth: Math.max(1, totalWidth),
  };
}

/** Wrap a pre-fitted inner line with outer horizontal margins and clamp to `totalWidth`. */
export function withOuterMargin(innerLine: string, totalWidth: number): string {
  const { marginLeft, marginRight, innerWidth } = getInnerWidth(totalWidth);
  const clampedInner = truncateToWidth(innerLine, innerWidth, "");
  return truncateToWidth(`${marginLeft}${clampedInner}${marginRight}`, Math.max(1, totalWidth), "");
}

/** Format token count compactly (e.g. `14.2k tok`, `850 tok`). */
export function formatTokenCount(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens >= 0 ? tokens : 0;
  if (safe >= 1000) {
    return `${(safe / 1000).toFixed(1)}k tok`;
  }
  return `${Math.round(safe)} tok`;
}

/** Format token count ultra-compactly for composer pills (e.g. `14.2k`, `850`). */
export function formatTokenShort(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens >= 0 ? tokens : 0;
  if (safe >= 1000) {
    return `${(safe / 1000).toFixed(1)}k`;
  }
  return `${Math.round(safe)}`;
}

/** Format USD cost compactly (e.g. `$0.04`). */
export function formatCostUsd(usd: number): string {
  const safe = Number.isFinite(usd) && usd >= 0 ? usd : 0;
  return `$${safe.toFixed(2)}`;
}
