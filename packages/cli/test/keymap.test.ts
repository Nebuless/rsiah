import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_KEYMAP_DEFINITIONS,
  HARSI_KEY_ACTIONS,
  createDefaultKeymapBindings,
  detectKeymapConflicts,
  loadKeymap,
  matchesKey,
  normalizeKeyId,
  resolveAction,
  resolveKeymapFilePath,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-keymap-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("keymap defaults, overrides, conflict detection, and routing", () => {
  it("defines all 11 actions (including toggleTelemetryRail) with expected defaults and scopes", () => {
    expect(HARSI_KEY_ACTIONS).toHaveLength(11);
    expect(DEFAULT_KEYMAP_DEFINITIONS["palette.open"].defaultKeys).toEqual(["ctrl+p"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["checkpoint.open"].defaultKeys).toEqual(["ctrl+k"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["toggleTelemetryRail"].defaultKeys).toEqual(["ctrl+b"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["repl.togglePython"].defaultKeys).toEqual(["e"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["repl.toggleDiff"].defaultKeys).toEqual(["d"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["repl.toggleSpillover"].defaultKeys).toEqual(["o"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["overlay.dismiss"].defaultKeys).toEqual(["escape"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["autocomplete.accept"].defaultKeys).toEqual(["tab"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["agent.steer"].defaultKeys).toEqual(["s"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["agent.stop"].defaultKeys).toEqual(["x"]);
    expect(DEFAULT_KEYMAP_DEFINITIONS["agent.retry"].defaultKeys).toEqual(["r"]);

    const defaults = createDefaultKeymapBindings();
    expect(detectKeymapConflicts(defaults)).toEqual([]);
  });

  it("matches raw terminal sequences and routes actions by active scope", () => {
    const piHome = makeTempPiHome();
    const keymap = loadKeymap(piHome);

    expect(keymap.source).toBe("default");
    expect(matchesKey("\x10", "ctrl+p")).toBe(true);
    expect(matchesKey("\x0b", "ctrl+k")).toBe(true);
    expect(matchesKey("\x1b", "escape")).toBe(true);
    expect(matchesKey("\t", "tab")).toBe(true);

    // Scope-specific routing
    expect(resolveAction("e", "replCard", keymap)).toBe("repl.togglePython");
    expect(resolveAction("d", "replCard", keymap)).toBe("repl.toggleDiff");
    expect(resolveAction("o", "replCard", keymap)).toBe("repl.toggleSpillover");
    // "e" is not bound in dashboard scope
    expect(resolveAction("e", "dashboard", keymap)).toBeNull();

    // Dashboard actions
    expect(resolveAction("s", "dashboard", keymap)).toBe("agent.steer");
    expect(resolveAction("x", "dashboard", keymap)).toBe("agent.stop");
    expect(resolveAction("r", "dashboard", keymap)).toBe("agent.retry");
    expect(resolveAction("\x1b", "dashboard", keymap)).toBe("overlay.dismiss");

    // Overlay & Editor scopes
    expect(resolveAction("\x1b", "overlay", keymap)).toBe("overlay.dismiss");
    expect(resolveAction("\t", "editor", keymap)).toBe("autocomplete.accept");

    // Global actions resolve from any scope
    expect(resolveAction("\x10", "editor", keymap)).toBe("palette.open");
    expect(resolveAction("\x02", "editor", keymap)).toBe("toggleTelemetryRail");
    expect(resolveAction("\x0b", "replCard", keymap)).toBe("checkpoint.open");
    expect(resolveAction("\x10", "dashboard", keymap)).toBe("palette.open");
  });

  it("applies user overrides from keybindings.json and normalizes key aliases", () => {
    expect(normalizeKeyId("Ctrl+P")).toBe("ctrl+p");
    expect(normalizeKeyId("esc")).toBe("escape");
    expect(normalizeKeyId("Shift + Tab")).toBe("shift+tab");
    expect(normalizeKeyId("invalid++combo")).toBeNull();

    const piHome = makeTempPiHome();
    const filePath = resolveKeymapFilePath(piHome);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      JSON.stringify({
        "palette.open": ["Ctrl+G", "f1"],
        "agent.steer": "t",
      }),
      "utf8",
    );

    const keymap = loadKeymap(piHome);
    expect(keymap.source).toBe("file");
    expect(keymap.diagnostics).toEqual([]);
    expect(keymap.conflicts).toEqual([]);
    expect(resolveAction("\x07", "editor", keymap)).toBe("palette.open");
    expect(resolveAction("\x1bOP", "editor", keymap)).toBe("palette.open");
    expect(resolveAction("\x10", "editor", keymap)).toBeNull();
    expect(resolveAction("t", "dashboard", keymap)).toBe("agent.steer");
  });

  it("detects same-scope conflicts and ignores matching keys across disjoint scopes", () => {
    const piHome = makeTempPiHome();
    const filePath = resolveKeymapFilePath(piHome);
    mkdirSync(path.dirname(filePath), { recursive: true });

    // Same key in different scopes ("replCard" vs "dashboard") is NOT a conflict
    writeFileSync(
      filePath,
      JSON.stringify({
        "agent.steer": "e",
      }),
      "utf8",
    );
    const crossScope = loadKeymap(piHome);
    expect(crossScope.conflicts).toEqual([]);
    expect(crossScope.diagnostics).toEqual([]);

    // Same key in the SAME scope ("dashboard") IS a conflict
    writeFileSync(
      filePath,
      JSON.stringify({
        "agent.steer": "s",
        "agent.stop": "s",
      }),
      "utf8",
    );
    const sameScope = loadKeymap(piHome);
    expect(sameScope.conflicts).toHaveLength(1);
    expect(sameScope.conflicts[0]).toMatchObject({
      scope: "dashboard",
      key: "s",
      actions: ["agent.steer", "agent.stop"],
    });
    expect(sameScope.diagnostics[0]).toContain("Keybinding conflict");
  });

  it("falls back cleanly with diagnostics on invalid JSON or unknown actions", () => {
    const piHome = makeTempPiHome();
    const filePath = resolveKeymapFilePath(piHome);
    mkdirSync(path.dirname(filePath), { recursive: true });

    writeFileSync(filePath, "{ invalid", "utf8");
    const badJson = loadKeymap(piHome);
    expect(badJson.source).toBe("fallback");
    expect(badJson.diagnostics[0]).toContain("invalid JSON");
    expect(resolveAction("\x10", "global", badJson)).toBe("palette.open");
    expect(resolveAction("\x0b", "global", badJson)).toBe("checkpoint.open");

    writeFileSync(
      filePath,
      JSON.stringify({
        "unknown.action": "ctrl+z",
        "palette.open": "bad-key-combo",
      }),
      "utf8",
    );
    const badEntries = loadKeymap(piHome);
    expect(badEntries.source).toBe("fallback");
    expect(badEntries.diagnostics.some((d) => d.includes("unknown keybinding action"))).toBe(true);
    expect(badEntries.diagnostics.some((d) => d.includes("invalid key"))).toBe(true);
    expect(resolveAction("\x10", "global", badEntries)).toBe("palette.open");
    expect(resolveAction("\x0b", "global", badEntries)).toBe("checkpoint.open");
  });
});
