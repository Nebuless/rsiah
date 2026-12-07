import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createDebouncedFileWatcher } from "../utils/debounced-file-watcher.js";
import {
  backgroundAnsi,
  colorToHex,
  colorToRgb,
  foregroundAnsi,
  parseColor,
  styleText,
  type Color,
  type TerminalColorMode,
  type TextAttributes,
} from "../tui-adapter.js";
import {
  BUILTIN_THEMES,
  getBuiltinTheme,
  HARSI_MIDNIGHT_THEME,
  THEME_ROLE_NAMES,
  type BuiltinThemeName,
  type ThemeConfig,
  type ThemeRoleName,
} from "./defaults.js";

export const DEFAULT_THEME_DEBOUNCE_MS = 200;

export interface ThemeRgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface ResolvedThemeRole {
  readonly role: ThemeRoleName;
  readonly source: string;
  readonly color: Color;
  readonly hex: string;
  readonly rgb: ThemeRgb;
  readonly fgAnsi: string;
  readonly bgAnsi: string;
}

export interface ResolvedThemeStyleOptions extends TextAttributes {
  readonly fg?: ThemeRoleName | Color;
  readonly bg?: ThemeRoleName | Color;
}

export interface ResolvedTheme {
  readonly name: string;
  readonly colorMode: TerminalColorMode;
  readonly vars: Readonly<Record<string, Color>>;
  readonly roles: Readonly<Record<ThemeRoleName, ResolvedThemeRole>>;
  fg(role: ThemeRoleName, text: string, attrs?: TextAttributes): string;
  bg(role: ThemeRoleName, text: string, attrs?: TextAttributes): string;
  style(text: string, options: ResolvedThemeStyleOptions): string;
  fgHex(hexOrColor: string, text: string, attrs?: TextAttributes): string;
  bgHex(hexOrColor: string, text: string, attrs?: TextAttributes): string;
  roleColor(role: ThemeRoleName): ResolvedThemeRole;
}

export interface ThemeLoadResult {
  readonly theme: ResolvedTheme;
  readonly source: "default" | "file" | "fallback";
  readonly filePath: string;
  readonly diagnostics: readonly string[];
}

export interface ThemeLoadOptions {
  readonly defaultTheme?: BuiltinThemeName;
  readonly colorMode?: TerminalColorMode;
}

export interface ThemeWatcherOptions extends ThemeLoadOptions {
  readonly debounceMs?: number;
  readonly onError?: (error: Error) => void;
}

export interface ThemeWatcher {
  readonly filePath: string;
  reloadNow(): ThemeLoadResult;
  stop(): void;
}

const KNOWN_TOP_LEVEL_KEYS = new Set(["$schema", "name", "base", "preset", "vars", "roles"]);
const KNOWN_ROLE_SET = new Set<string>(THEME_ROLE_NAMES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseColor(value: string): Color | null {
  try {
    return parseColor(value);
  } catch {
    return null;
  }
}

function isBuiltinThemeName(value: unknown): value is BuiltinThemeName {
  return typeof value === "string" && getBuiltinTheme(value) !== undefined;
}

export function resolveThemeFilePath(piHome: string): string {
  return path.join(piHome, "harness", "tui", "theme.json");
}

export function saveThemeSelection(piHome: string, themeName: string): void {
  if (!getBuiltinTheme(themeName)) throw new Error(`Unknown theme: ${themeName}`);
  const file = resolveThemeFilePath(piHome);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try { writeFileSync(tmp, JSON.stringify({ preset: themeName }, null, 2) + "\n", { flag: "wx" }); renameSync(tmp, file); }
  finally { if (existsSync(tmp)) unlinkSync(tmp); }
}

/**
 * Compile a validated `ThemeConfig` (or default) into an executable `ResolvedTheme`
 * with precomputed ANSI escape sequences and RGB/hex helpers.
 */
export function compileTheme(
  config: ThemeConfig,
  colorMode: TerminalColorMode = "truecolor",
): ResolvedTheme {
  const parsedVars: Record<string, Color> = {};
  for (const [key, rawValue] of Object.entries(config.vars)) {
    const parsed = tryParseColor(rawValue);
    if (parsed) {
      parsedVars[key] = parsed;
    }
  }

  const resolvedRoles = {} as Record<ThemeRoleName, ResolvedThemeRole>;
  for (const role of THEME_ROLE_NAMES) {
    const ref = config.roles[role];
    const color =
      parsedVars[ref] ??
      tryParseColor(ref) ??
      parseColor(HARSI_MIDNIGHT_THEME.vars[HARSI_MIDNIGHT_THEME.roles[role]] ?? "#ffffff");
    const rgb = colorToRgb(color);
    resolvedRoles[role] = {
      role,
      source: ref,
      color,
      hex: colorToHex(color),
      rgb: { r: rgb.r, g: rgb.g, b: rgb.b },
      fgAnsi: foregroundAnsi(color, colorMode),
      bgAnsi: backgroundAnsi(color, colorMode),
    };
  }

  const resolveColorInput = (input: ThemeRoleName | Color | undefined): Color | undefined => {
    if (input === undefined) {
      return undefined;
    }
    if (typeof input === "string") {
      return resolvedRoles[input].color;
    }
    return input;
  };

  return {
    name: config.name,
    colorMode,
    vars: parsedVars,
    roles: resolvedRoles,
    fg(role, text, attrs = {}) {
      return styleText(text, { ...attrs, fg: resolvedRoles[role].color }, colorMode);
    },
    bg(role, text, attrs = {}) {
      return styleText(text, { ...attrs, bg: resolvedRoles[role].color }, colorMode);
    },
    style(text, options) {
      const { fg, bg, ...attrs } = options;
      return styleText(
        text,
        {
          ...attrs,
          fg: resolveColorInput(fg),
          bg: resolveColorInput(bg),
        },
        colorMode,
      );
    },
    fgHex(hexOrColor, text, attrs = {}) {
      const parsed = tryParseColor(hexOrColor);
      if (!parsed) {
        return text;
      }
      return styleText(text, { ...attrs, fg: parsed }, colorMode);
    },
    bgHex(hexOrColor, text, attrs = {}) {
      const parsed = tryParseColor(hexOrColor);
      if (!parsed) {
        return text;
      }
      return styleText(text, { ...attrs, bg: parsed }, colorMode);
    },
    roleColor(role) {
      return resolvedRoles[role];
    },
  };
}

export interface ThemeValidationOutcome {
  readonly config: ThemeConfig;
  readonly valid: boolean;
  readonly diagnostics: readonly string[];
}

/**
 * Validate raw JSON data against the Harsi two-tier theme schema, resolving
 * `roles -> vars` against a built-in base theme while collecting non-blocking
 * diagnostics for any invalid fields or unresolved variable references.
 */
export function validateThemeConfig(
  raw: unknown,
  defaultTheme: BuiltinThemeName = "tokyo-dusk",
  fileLabel = "theme.json",
): ThemeValidationOutcome {
  const baseDefault = BUILTIN_THEMES[defaultTheme];
  const diagnostics: string[] = [];

  if (!isPlainObject(raw)) {
    diagnostics.push(`${fileLabel}: root value must be a JSON object`);
    return { config: baseDefault, valid: false, diagnostics };
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
      diagnostics.push(`${fileLabel}: unknown top-level property "${key}"`);
    }
  }

  let selectedBase: ThemeConfig = baseDefault;
  if (raw.preset !== undefined) {
    if (isBuiltinThemeName(raw.preset)) selectedBase = BUILTIN_THEMES[raw.preset];
    else diagnostics.push(`${fileLabel}: unknown preset "${String(raw.preset)}"`);
  } else if (raw.base !== undefined) {
    if (isBuiltinThemeName(raw.base)) {
      selectedBase = BUILTIN_THEMES[raw.base];
    } else {
      diagnostics.push(
        `${fileLabel}: "base" must name a built-in theme`,
      );
    }
  } else if (isBuiltinThemeName(raw.name)) {
    selectedBase = BUILTIN_THEMES[raw.name];
  }

  let themeName = selectedBase.name;
  if (raw.name !== undefined) {
    if (typeof raw.name === "string" && raw.name.trim().length > 0) {
      themeName = raw.name.trim();
    } else {
      diagnostics.push(`${fileLabel}: "name" must be a non-empty string`);
    }
  }

  const mergedVars: Record<string, string> = { ...selectedBase.vars };
  if (raw.vars !== undefined) {
    if (!isPlainObject(raw.vars)) {
      diagnostics.push(`${fileLabel}: "vars" must be an object mapping names to colors`);
    } else {
      for (const [varName, varVal] of Object.entries(raw.vars)) {
        if (typeof varVal !== "string") {
          diagnostics.push(`${fileLabel}: vars.${varName} must be a color string`);
          continue;
        }
        if (tryParseColor(varVal) === null) {
          diagnostics.push(
            `${fileLabel}: vars.${varName} has invalid color "${varVal}"`,
          );
          continue;
        }
        mergedVars[varName] = varVal;
      }
    }
  }

  const mergedRoles: Record<ThemeRoleName, string> = { ...selectedBase.roles };
  if (raw.roles !== undefined) {
    if (!isPlainObject(raw.roles)) {
      diagnostics.push(`${fileLabel}: "roles" must be an object`);
    } else {
      for (const [roleName, roleTarget] of Object.entries(raw.roles)) {
        if (!KNOWN_ROLE_SET.has(roleName)) {
          diagnostics.push(`${fileLabel}: unknown role "${roleName}"`);
          continue;
        }
        if (typeof roleTarget !== "string" || roleTarget.trim().length === 0) {
          diagnostics.push(`${fileLabel}: roles.${roleName} must be a non-empty string`);
          continue;
        }
        const trimmed = roleTarget.trim();
        const isKnownVar = Object.prototype.hasOwnProperty.call(mergedVars, trimmed);
        const isLiteralColor = tryParseColor(trimmed) !== null;
        if (!isKnownVar && !isLiteralColor) {
          diagnostics.push(
            `${fileLabel}: role "${roleName}" references missing var "${trimmed}"`,
          );
          continue;
        }
        mergedRoles[roleName as ThemeRoleName] = trimmed;
      }
    }
  }

  const config: ThemeConfig = {
    ...(typeof raw.$schema === "string" ? { $schema: raw.$schema } : {}),
    name: themeName,
    ...(isBuiltinThemeName(raw.base) ? { base: raw.base } : {}),
    vars: mergedVars,
    roles: mergedRoles,
  };

  return {
    config,
    valid: diagnostics.length === 0,
    diagnostics,
  };
}

/**
 * Load and validate `<piHome>/harness/tui/theme.json`, falling back safely to
 * the built-in default theme on missing file, syntax errors, or schema errors.
 */
export function loadTheme(
  piHome: string,
  options: ThemeLoadOptions = {},
): ThemeLoadResult {
  const defaultThemeName = options.defaultTheme ?? "tokyo-dusk";
  const colorMode = options.colorMode ?? "truecolor";
  const filePath = resolveThemeFilePath(piHome);

  if (!existsSync(filePath)) {
    return {
      theme: compileTheme(BUILTIN_THEMES[defaultThemeName], colorMode),
      source: "default",
      filePath,
      diagnostics: [],
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      theme: compileTheme(BUILTIN_THEMES[defaultThemeName], colorMode),
      source: "fallback",
      filePath,
      diagnostics: [`${filePath}: unable to read theme file (${message})`],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      theme: compileTheme(BUILTIN_THEMES[defaultThemeName], colorMode),
      source: "fallback",
      filePath,
      diagnostics: [`${filePath}: invalid JSON (${message})`],
    };
  }

  const outcome = validateThemeConfig(parsedJson, defaultThemeName, filePath);
  if (!outcome.valid) {
    return {
      theme: compileTheme(outcome.config, colorMode),
      source: "fallback",
      filePath,
      diagnostics: outcome.diagnostics,
    };
  }

  return {
    theme: compileTheme(outcome.config, colorMode),
    source: "file",
    filePath,
    diagnostics: [],
  };
}

/**
 * Watch `<piHome>/harness/tui/theme.json` with a 200 ms debounce and invoke
 * `onReload` whenever the file is created, edited, or deleted.
 */
export function createThemeWatcher(
  piHome: string,
  onReload: (result: ThemeLoadResult) => void,
  options: ThemeWatcherOptions = {},
): ThemeWatcher {
  const filePath = resolveThemeFilePath(piHome);
  const debounceMs = options.debounceMs ?? DEFAULT_THEME_DEBOUNCE_MS;
  const watcher = createDebouncedFileWatcher(
    filePath,
    () => {
      onReload(loadTheme(piHome, options));
    },
    {
      debounceMs,
      ...(options.onError ? { onError: options.onError } : {}),
    },
  );

  return {
    filePath,
    reloadNow(): ThemeLoadResult {
      const result = loadTheme(piHome, options);
      onReload(result);
      return result;
    },
    stop(): void {
      watcher.stop();
    },
  };
}

/**
 * Stateful theme holder managing current `ResolvedTheme`, load diagnostics,
 * and optional hot-reload file watching.
 */
export class ThemeManager {
  private current: ThemeLoadResult;
  private watcher: ThemeWatcher | undefined;
  private readonly listeners = new Set<(result: ThemeLoadResult) => void>();

  constructor(
    private readonly piHome: string,
    private readonly options: ThemeLoadOptions = {},
  ) {
    this.current = loadTheme(piHome, options);
  }

  get result(): ThemeLoadResult {
    return this.current;
  }

  get theme(): ResolvedTheme {
    return this.current.theme;
  }

  get diagnostics(): readonly string[] {
    return this.current.diagnostics;
  }

  onReload(listener: (result: ThemeLoadResult) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  preview(theme: ResolvedTheme): void {
    this.applyResult({ ...this.current, theme });
  }

  reload(): ThemeLoadResult {
    const next = loadTheme(this.piHome, this.options);
    this.applyResult(next);
    return next;
  }

  startWatching(debounceMs = DEFAULT_THEME_DEBOUNCE_MS): void {
    if (this.watcher) {
      return;
    }
    this.watcher = createThemeWatcher(
      this.piHome,
      (result) => this.applyResult(result),
      { ...this.options, debounceMs },
    );
  }

  stopWatching(): void {
    this.watcher?.stop();
    this.watcher = undefined;
  }

  private applyResult(result: ThemeLoadResult): void {
    this.current = result;
    for (const listener of this.listeners) {
      listener(result);
    }
  }
}
