import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutocompleteEngine, EditorBar, HARSI_MIDNIGHT_THEME, HarsiTuiApp, TuiMainScreen, VirtualTerminal, compileTheme } from "../src/index.js";
import { launchExternalEditor } from "../src/utils/external-editor.js";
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

  it("does not hijack Up/Down when autocomplete is open and supports application cursor mode", () => {
    const engine = new AutocompleteEngine();
    engine.setIndex({
      commands: ["/model", "/memory", "/editor"],
      workflows: [],
      skills: [],
      roles: [],
      workspaceFiles: [],
      engramTopics: [],
    });
    const bar = new EditorBar({
      tui: new TuiMainScreen(new VirtualTerminal({ columns: 100, rows: 24 })),
      theme: compileTheme(HARSI_MIDNIGHT_THEME),
      autocomplete: engine,
      history: ["older prompt"],
    });
    bar.setText("/");
    bar.handleInput("m");
    expect(bar.isAutocompleteOpen()).toBe(true);
    bar.handleInput("\x1b[A");
    expect(bar.getText()).toBe("/m");
    bar.setText("");
    expect(bar.isAutocompleteOpen()).toBe(false);
    bar.handleInput("\x1bOA");
    expect(bar.getText()).toBe("older prompt");
  });

  it("emits mutually exclusive [system] notices on /editor error vs cancellation", async () => {
    const dir = temp();
    const errApp = new HarsiTuiApp({
      piHome: dir,
      workspaceRoot: dir,
      terminal: new VirtualTerminal({ columns: 100, rows: 24 }),
      watchConfig: false,
      launchExternalEditor: async () => { throw new Error("not found"); },
    });
    await errApp.submitInput("/editor");
    const errLines = errApp.getTranscript().render(100).join("\n");
    expect(errLines).toContain("External editor unavailable: not found");
    expect(errLines).not.toContain("External editor cancelled or returned empty text.");
    errApp.stop();

    const cancelApp = new HarsiTuiApp({
      piHome: dir,
      workspaceRoot: dir,
      terminal: new VirtualTerminal({ columns: 100, rows: 24 }),
      watchConfig: false,
      launchExternalEditor: async () => null,
    });
    await cancelApp.submitInput("/editor");
    const cancelLines = cancelApp.getTranscript().render(100).join("\n");
    expect(cancelLines).toContain("External editor cancelled or returned empty text.");
    expect(cancelLines).not.toContain("External editor unavailable");
    cancelApp.stop();
  });

  it("round-trips content through launchExternalEditor temp .md file and cleans up", async () => {
    const dir = temp();
    const markerFile = path.join(dir, "captured-path.txt");
    const prevVisual = process.env.VISUAL;
    const prevEditor = process.env.EDITOR;
    process.env.VISUAL = `node -e 'const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(markerFile)}, process.argv[1]); fs.appendFileSync(process.argv[1], "\\nappended");'`;
    try {
      const edited = await launchExternalEditor("initial");
      expect(edited).toBe("initial\nappended");
      const tempPromptPath = readFileSync(markerFile, "utf8").trim();
      expect(tempPromptPath.endsWith(".md")).toBe(true);
      expect(existsSync(tempPromptPath)).toBe(false);
    } finally {
      if (prevVisual === undefined) delete process.env.VISUAL;
      else process.env.VISUAL = prevVisual;
      if (prevEditor === undefined) delete process.env.EDITOR;
      else process.env.EDITOR = prevEditor;
    }
  });
});
