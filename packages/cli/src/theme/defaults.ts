export const THEME_ROLE_NAMES = [
  "headerPillBg",
  "replCardBg",
  "replCardAccent",
  "diffAdd",
  "diffDel",
  "overlayBorder",
  "drawerBorder",
  "badgeSmall",
  "badgeFrontier",
  "footerText",
  "diagnosticError",
] as const;

export type ThemeRoleName = (typeof THEME_ROLE_NAMES)[number];

export type BuiltinThemeName = "harsi-midnight" | "harsi-daylight" | "tokyo-dusk" | "catppuccin-mocha" | "gruvbox-dark" | "nord" | "rose-pine";

export interface ThemeConfig {
  readonly $schema?: string;
  readonly name: string;
  readonly base?: BuiltinThemeName;
  readonly vars: Readonly<Record<string, string>>;
  readonly roles: Readonly<Record<ThemeRoleName, string>>;
}

export const HARSI_MIDNIGHT_THEME: ThemeConfig = {
  $schema: "./theme-schema.json",
  name: "harsi-midnight",
  vars: {
    accent: "#7aa2f7",
    accent2: "#bb9af7",
    text: "#c0caf5",
    muted: "#7982a9",
    dim: "#515a7d",
    ok: "#73daca",
    warn: "#e0af68",
    err: "#f7768e",
    canvas: "#11131e",
    surface: "#181b2a",
    surfaceHi: "#21263b",
    border: "#2d3450",
    pillBg: "#1d2134",
  },
  roles: {
    headerPillBg: "surfaceHi",
    replCardBg: "surface",
    replCardAccent: "accent",
    diffAdd: "ok",
    diffDel: "err",
    overlayBorder: "accent",
    drawerBorder: "border",
    badgeSmall: "warn",
    badgeFrontier: "accent",
    footerText: "muted",
    diagnosticError: "err",
  },
};

export const HARSI_DAYLIGHT_THEME: ThemeConfig = {
  $schema: "./theme-schema.json",
  name: "harsi-daylight",
  vars: {
    accent: "#0969da",
    accent2: "#8250df",
    text: "#1f2328",
    muted: "#57606a",
    dim: "#6e7781",
    ok: "#1a7f37",
    warn: "#9a6700",
    err: "#cf222e",
    canvas: "#ffffff",
    surface: "#f6f8fa",
    surfaceHi: "#eaeef2",
    border: "#d0d7de",
    pillBg: "#eaeef2",
  },
  roles: {
    headerPillBg: "surfaceHi",
    replCardBg: "surface",
    replCardAccent: "accent",
    diffAdd: "ok",
    diffDel: "err",
    overlayBorder: "accent",
    drawerBorder: "muted",
    badgeSmall: "warn",
    badgeFrontier: "accent",
    footerText: "muted",
    diagnosticError: "err",
  },
};

export const BUILTIN_THEME_NAMES = ["tokyo-dusk", "catppuccin-mocha", "gruvbox-dark", "nord", "rose-pine"] as const;

const preset = (name: BuiltinThemeName, vars: Record<string, string>): ThemeConfig => ({
  ...HARSI_MIDNIGHT_THEME, name, vars: { ...HARSI_MIDNIGHT_THEME.vars, ...vars },
});

export const BUILTIN_THEMES: Readonly<Record<BuiltinThemeName, ThemeConfig>> = {
  "tokyo-dusk": preset("tokyo-dusk", {}),
  "catppuccin-mocha": preset("catppuccin-mocha", { accent: "#89b4fa", accent2: "#cba6f7", text: "#cdd6f4", muted: "#a6adc8", dim: "#7f849c", ok: "#a6e3a1", warn: "#f9e2af", err: "#f38ba8", canvas: "#11111b", surface: "#1e1e2e", surfaceHi: "#313244", border: "#585b70", pillBg: "#313244" }),
  "gruvbox-dark": preset("gruvbox-dark", { accent: "#83c5b3", accent2: "#d3869b", text: "#ebdbb2", muted: "#bdae93", dim: "#928374", ok: "#b8bb26", warn: "#fabd2f", err: "#fb4934", canvas: "#1d2021", surface: "#282828", surfaceHi: "#3c3836", border: "#665c54", pillBg: "#3c3836" }),
  "nord": preset("nord", { accent: "#88c0d0", accent2: "#b48ead", text: "#eceff4", muted: "#d8dee9", dim: "#aebcd0", ok: "#a3be8c", warn: "#ebcb8b", err: "#bf616a", canvas: "#242933", surface: "#2e3440", surfaceHi: "#434c5e", border: "#697991", pillBg: "#434c5e" }),
  "rose-pine": preset("rose-pine", { accent: "#c4a7e7", accent2: "#ebbcba", text: "#e0def4", muted: "#b5b1cb", dim: "#908caa", ok: "#9ccfd8", warn: "#f6c177", err: "#eb6f92", canvas: "#191724", surface: "#1f1d2e", surfaceHi: "#403d52", border: "#6e6a86", pillBg: "#403d52" }),
  "harsi-midnight": HARSI_MIDNIGHT_THEME,
  "harsi-daylight": HARSI_DAYLIGHT_THEME,
};

export const THEME_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Harsi TUI Theme",
  type: "object",
  additionalProperties: false,
  properties: {
    $schema: { type: "string" },
    name: { type: "string", minLength: 1 },
    base: {
      type: "string",
      enum: [...BUILTIN_THEME_NAMES, "harsi-midnight", "harsi-daylight"],
    },
    preset: { type: "string", enum: [...BUILTIN_THEME_NAMES, "harsi-midnight", "harsi-daylight"] },
    vars: {
      type: "object",
      additionalProperties: {
        type: "string",
        pattern:
          "^(#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})|oklch\\(.+\\)|okhsl\\(.+\\))$",
      },
    },
    roles: {
      type: "object",
      additionalProperties: false,
      properties: {
        headerPillBg: { type: "string", minLength: 1 },
        replCardBg: { type: "string", minLength: 1 },
        replCardAccent: { type: "string", minLength: 1 },
        diffAdd: { type: "string", minLength: 1 },
        diffDel: { type: "string", minLength: 1 },
        overlayBorder: { type: "string", minLength: 1 },
        drawerBorder: { type: "string", minLength: 1 },
        badgeSmall: { type: "string", minLength: 1 },
        badgeFrontier: { type: "string", minLength: 1 },
        footerText: { type: "string", minLength: 1 },
        diagnosticError: { type: "string", minLength: 1 },
      },
    },
  },
} as const;

export function getBuiltinTheme(name: string): ThemeConfig | undefined {
  return Object.hasOwn(BUILTIN_THEMES, name) ? BUILTIN_THEMES[name as BuiltinThemeName] : undefined;
}
