import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_THEME_NAMES, getBuiltinTheme, HarsiTuiApp, loadTheme, resolveThemeFilePath, saveThemeSelection, VirtualTerminal } from "../src/index.js";

const dirs: string[] = [];
function home(): string { const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-theme-help-")); dirs.push(dir); return dir; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("theme and help overlays", () => {
  it("loads all presets, persists selections, and applies overrides", () => {
    const piHome = home();
    for (const name of BUILTIN_THEME_NAMES) {
      expect(getBuiltinTheme(name)?.name).toBe(name);
      saveThemeSelection(piHome, name);
      expect(loadTheme(piHome).theme.name).toBe(name);
    }
    writeFileSync(resolveThemeFilePath(piHome), JSON.stringify({ preset: "nord", vars: { accent: "#ffffff" } }));
    expect(loadTheme(piHome).theme.roleColor("replCardAccent").hex).toBe("#ffffff");
  });

  it("previews and cancels, persists on Enter, and searches help in the terminal", async () => {
    const piHome = home();
    const terminal = new VirtualTerminal({ columns: 100, rows: 40 });
    const app = new HarsiTuiApp({ piHome, terminal, watchConfig: false });
    app.start();
    try {
      await app.submitInput("/themes");
      expect(app.getActiveOverlayKind()).toBe("theme-picker");
      terminal.sendInput("\x1b[B");
      expect(app.getTheme().name).toBe("catppuccin-mocha");
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      expect(app.getTheme().name).toBe("tokyo-dusk");
      await app.submitInput("/theme");
      terminal.sendInput("\x1b[B");
      terminal.sendInput("\r");
      expect(JSON.parse(readFileSync(resolveThemeFilePath(piHome), "utf8"))).toEqual({ preset: "catppuccin-mocha" });
      expect(app.getTheme().name).toBe("catppuccin-mocha");
      await app.submitInput("/theme nord");
      expect(app.getTheme().name).toBe("nord");
      await app.submitInput("/help");
      expect(app.getActiveOverlayKind()).toBe("help");
      for (const ch of "ctrl+p") terminal.sendInput(ch);
      expect(terminal.getVisibleText().toLowerCase()).toContain("ctrl+p");
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      app.getEditorBar().setText("");
      terminal.sendInput("?");
      expect(app.getActiveOverlayKind()).toBe("help");
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      app.getEditorBar().setText("hello");
      terminal.sendInput("?");
      expect(app.getActiveOverlayKind()).toBeUndefined();
      expect(app.getEditorBar().getText()).toContain("?");
    } finally { app.stop(); }
  });
});
