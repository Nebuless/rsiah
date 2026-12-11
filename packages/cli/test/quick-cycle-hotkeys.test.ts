import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HarsiTuiApp, VirtualTerminal, createDefaultKeymapBindings, detectKeymapConflicts, matchesKey, resolveAction } from "../src/index.js";

describe("quick cycle hotkeys", () => {
  it("matches terminal key sequences without default conflicts", () => {
    const bindings = createDefaultKeymapBindings();
    expect(detectKeymapConflicts(bindings)).toEqual([]);
    for (const input of ["\x1b[Z", "\x1b[9;2u"]) {
      expect(matchesKey(input, "shift+tab")).toBe(true);
      expect(resolveAction(input, "editor", bindings)).toBe("cycleRole");
    }
    expect(resolveAction("\x14", "editor", bindings)).toBe("cycleReasoning");
  });

  it("cycles roles and reasoning, updates the screen, and leaves popups in control", () => {
    const piHome = mkdtempSync(path.join(os.tmpdir(), "harsi-cycle-"));
    const terminal = new VirtualTerminal({ columns: 120, rows: 40 });
    const app = new HarsiTuiApp({ piHome, terminal, watchConfig: false });
    const switchRole = vi.fn().mockResolvedValue(undefined);
    const setThinkingLevel = vi.fn().mockResolvedValue(undefined);
    app.start();
    Object.defineProperty(app, "hostClient", { value: { switchRole, setThinkingLevel } });
    try {
      for (const role of ["developer", "scout", "reviewer", "developer"]) {
        terminal.sendInput("\x1b[Z");
        expect(app.getStatus().role).toBe(role);
        expect(terminal.getVisibleText()).toContain(`Role -> ${role}`);
      }
      expect(switchRole.mock.calls.map(([role]) => role)).toEqual(["developer", "scout", "reviewer", "developer"]);
      for (const level of ["low", "medium", "high", "xhigh", "off"]) {
        terminal.sendInput("\x14");
        expect(app.getStatus().thinkingLevel).toBe(level);
        expect(app.getEditorBar().getDockState().thinkingLevel).toBe(level);
        expect(terminal.getVisibleText()).toContain(`Reasoning -> ${level}`);
      }
      expect(setThinkingLevel).toHaveBeenCalledTimes(5);
      expect(terminal.getVisibleText()).toContain("[system]");

      app.openCommandPalette();
      terminal.sendInput("\x1b[Z");
      terminal.sendInput("\x14");
      expect(switchRole).toHaveBeenCalledTimes(4);
      expect(setThinkingLevel).toHaveBeenCalledTimes(5);
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      app.getAutocomplete().setIndex({ ...app.getAutocomplete().getIndex(), commands: ["/reasoning"] });
      for (const char of "/reas") terminal.sendInput(char);
      expect(app.getEditorBar().isAutocompleteOpen()).toBe(true);
      terminal.sendInput("\x1b[Z");
      terminal.sendInput("\x14");
      expect(switchRole).toHaveBeenCalledTimes(4);
      expect(setThinkingLevel).toHaveBeenCalledTimes(5);
    } finally {
      app.stop();
      rmSync(piHome, { recursive: true, force: true });
    }
  });
});
