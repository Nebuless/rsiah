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

export type BuiltinThemeName = "harsi-midnight" | "harsi-daylight";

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

export const BUILTIN_THEMES: Readonly<Record<BuiltinThemeName, ThemeConfig>> = {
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
      enum: ["harsi-midnight", "harsi-daylight"],
    },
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
