import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_THEMES,
  THEME_ROLE_NAMES,
  compileTheme,
  createThemeWatcher,
  loadTheme,
  resolveThemeFilePath,
  validateThemeConfig,
  type ThemeLoadResult,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-theme-test-"));
  tempDirs.push(dir);
  return dir;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("theme defaults, schema validation, and loader", () => {
  it("provides built-in harsi-midnight and harsi-daylight themes with all 11 roles and ANSI helpers", () => {
    for (const name of ["harsi-midnight", "harsi-daylight"] as const) {
      const config = BUILTIN_THEMES[name];
      const compiled = compileTheme(config, "truecolor");

      expect(compiled.name).toBe(name);
      for (const role of THEME_ROLE_NAMES) {
        const resolved = compiled.roleColor(role);
        expect(resolved.hex).toMatch(/^#[0-9a-f]{6}$/);
        expect(resolved.fgAnsi).toContain("\x1b[38;2;");
        expect(resolved.bgAnsi).toContain("\x1b[48;2;");
      }

      const styledFg = compiled.fg("replCardAccent", "hello", { bold: true });
      expect(styledFg).toContain("\x1b[38;2;");
      expect(styledFg).toContain("hello");

      const styledBg = compiled.bg("headerPillBg", "pill");
      expect(styledBg).toContain("\x1b[48;2;");
      expect(styledBg).toContain("pill");
    }
  });

  it("loads default theme when theme.json does not exist", () => {
    const piHome = makeTempPiHome();
    const result = loadTheme(piHome);

    expect(result.source).toBe("default");
    expect(result.diagnostics).toEqual([]);
    expect(result.theme.name).toBe("harsi-midnight");
  });

  it("loads custom theme.json and resolves two-tier vars -> roles to truecolor ANSI", () => {
    const piHome = makeTempPiHome();
    const themePath = resolveThemeFilePath(piHome);
    mkdirSync(path.dirname(themePath), { recursive: true });
    writeFileSync(
      themePath,
      JSON.stringify({
        name: "custom-ocean",
        base: "harsi-midnight",
        vars: {
          accent: "#12ab34",
          surface: "#0b192c",
        },
        roles: {
          replCardAccent: "accent",
          diagnosticError: "#ff4455",
        },
      }),
      "utf8",
    );

    const result = loadTheme(piHome);
    expect(result.source).toBe("file");
    expect(result.diagnostics).toEqual([]);
    expect(result.theme.name).toBe("custom-ocean");
    expect(result.theme.roleColor("replCardAccent").rgb).toEqual({
      r: 18,
      g: 171,
      b: 52,
    });
    expect(result.theme.roleColor("replCardAccent").fgAnsi).toBe(
      "\x1b[38;2;18;171;52m",
    );
    expect(result.theme.roleColor("diagnosticError").rgb).toEqual({
      r: 255,
      g: 68,
      b: 85,
    });
  });

  it("emits non-blocking diagnostics and falls back cleanly on invalid JSON, bad colors, unknown roles, and missing var refs", () => {
    const piHome = makeTempPiHome();
    const themePath = resolveThemeFilePath(piHome);
    mkdirSync(path.dirname(themePath), { recursive: true });

    // 1. Malformed JSON
    writeFileSync(themePath, "{ bad json", "utf8");
    const badJson = loadTheme(piHome);
    expect(badJson.source).toBe("fallback");
    expect(badJson.theme.name).toBe("harsi-midnight");
    expect(badJson.diagnostics[0]).toContain("invalid JSON");

    // 2. Schema errors: invalid var color, unknown role, missing var ref
    const outcome = validateThemeConfig({
      name: "broken-theme",
      vars: {
        badVar: "not-a-color",
      },
      roles: {
        unknownRole: "accent",
        replCardAccent: "missingVarRef",
      },
    });
    expect(outcome.valid).toBe(false);
    expect(outcome.diagnostics.length).toBeGreaterThanOrEqual(3);
    expect(outcome.diagnostics.some((d) => d.includes("invalid color"))).toBe(true);
    expect(outcome.diagnostics.some((d) => d.includes("unknown role"))).toBe(true);
    expect(outcome.diagnostics.some((d) => d.includes("missing var"))).toBe(true);
  });

  it("hot-reloads theme.json changes after 200 ms debounce", async () => {
    const piHome = makeTempPiHome();
    const themePath = resolveThemeFilePath(piHome);
    mkdirSync(path.dirname(themePath), { recursive: true });
    writeFileSync(
      themePath,
      JSON.stringify({
        name: "initial",
        vars: { accent: "#112233" },
        roles: { replCardAccent: "accent" },
      }),
      "utf8",
    );

    const reloads: ThemeLoadResult[] = [];
    const watcher = createThemeWatcher(
      piHome,
      (res) => reloads.push(res),
      { debounceMs: 200 },
    );

    try {
      await waitMs(40);
      writeFileSync(
        themePath,
        JSON.stringify({
          name: "updated",
          vars: { accent: "#445566" },
          roles: { replCardAccent: "accent" },
        }),
        "utf8",
      );

      // Should not have fired yet before 200ms debounce settles
      await waitMs(80);
      expect(reloads.length).toBe(0);

      // Should fire after 200ms debounce
      await waitMs(220);
      expect(reloads.length).toBeGreaterThanOrEqual(1);
      const latest = reloads[reloads.length - 1];
      expect(latest?.theme.name).toBe("updated");
      expect(latest?.theme.roleColor("replCardAccent").rgb).toEqual({
        r: 68,
        g: 85,
        b: 102,
      });
    } finally {
      watcher.stop();
    }
  });
});
