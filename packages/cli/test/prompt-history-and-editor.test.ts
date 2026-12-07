import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorBar, HARSI_MIDNIGHT_THEME, HarsiTuiApp, TuiMainScreen, VirtualTerminal, compileTheme } from "../src/index.js";
import { loadPromptHistory, promptHistoryPath, savePromptHistory } from "../src/utils/prompt-history.js";

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-history-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("prompt history and editor", () => {
  it("persists bounded history and handles missing or corrupt files", () => {
    const dir = temp();
    const file = promptHistoryPath(dir, dir);
    expect(loadPromptHistory(file)).toEqual([]);
    savePromptHistory(file, Array.from({ length: 201 }, (_, i) => `prompt ${i}`));
    expect(loadPromptHistory(file)).toHaveLength(200);
    expect(loadPromptHistory(file)[0]).toBe("prompt 1");
    writeFileSync(file, "bad");
    expect(loadPromptHistory(file)).toEqual([]);
    expect(promptHistoryPath(dir, dir, "/tmp/session.sqlite")).toBe("/tmp/session.sqlite.history.json");
  });

  it("navigates history, preserves draft, and moves within multiline text", () => {
    const bar = new EditorBar({ tui: new TuiMainScreen(new VirtualTerminal({ columns: 100, rows: 24 })), theme: compileTheme(HARSI_MIDNIGHT_THEME), history: ["first", "second"] });
    bar.setText("draft");
    bar.handleInput("\x1b[A");
    expect(bar.getText()).toBe("second");
    bar.handleInput("\x1b[A");
    expect(bar.getText()).toBe("first");
    bar.handleInput("\x1b[B");
    bar.handleInput("\x1b[B");
    expect(bar.getText()).toBe("draft");
    bar.setText("one\ntwo\nthree");
    bar.handleInput("\x1b[A");
    expect(bar.getText()).toBe("one\ntwo\nthree");
    expect(bar.getCursor().line).toBe(1);
  });

  it("deduplicates submitted prompts and opens external editor with composer draft", async () => {
    const dir = temp();
    const launch = vi.fn(async (text: string) => `${text} edited`);
    const app = new HarsiTuiApp({ piHome: dir, workspaceRoot: dir, terminal: new VirtualTerminal({ columns: 100, rows: 24 }), watchConfig: false, launchExternalEditor: launch });
    const bar = app.getEditorBar();
    bar.setText("same"); bar.submit();
    bar.setText("same"); bar.submit();
    const file = promptHistoryPath(dir, dir);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(["same"]);
    bar.setText("draft");
    await app.submitInput("/editor");
    expect(launch).toHaveBeenCalledWith("draft");
    expect(bar.getText()).toBe("draft edited");
    app.stop();
  });

  it("handles /editor through terminal input and restores input after cancellation", async () => {
    const dir = temp();
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 });
    const launch = vi.fn(async () => null);
    const app = new HarsiTuiApp({ piHome: dir, workspaceRoot: dir, terminal, watchConfig: false, launchExternalEditor: launch });
    app.start();
    for (const ch of "/editor") terminal.sendInput(ch);
    terminal.sendInput("\r");
    await vi.waitFor(() => expect(launch).toHaveBeenCalledWith(""));
    terminal.sendInput("x");
    expect(app.getEditorBar().getText()).toBe("x");
    app.stop();
  });

});
