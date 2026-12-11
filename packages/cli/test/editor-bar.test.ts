import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AutocompleteIndex,
  ContextPreviewResult,
  ConversationId,
  CustomProviderCommand,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  SimRecordSummary,
  SkillManagementCommand,
  WatchEnd,
  WatchHandle,
} from "@harsi/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  AutocompleteEngine,
  EditorBar,
  HARSI_MIDNIGHT_THEME,
  HarsiTuiApp,
  TuiMainScreen,
  VirtualTerminal,
  compileTheme,
  stripTerminalSequences,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-editor-bar-test-"));
  tempDirs.push(dir);
  return dir;
}

function sendKeys(target: { handleInput(data: string): void }, text: string): void {
  for (const ch of text) {
    target.handleInput(ch);
  }
}

class StaticWatch<T> implements WatchHandle<T> {
  value: T;
  readonly closed: Promise<WatchEnd> = Promise.resolve({ kind: "stopped" });
  constructor(initialValue: T) {
    this.value = initialValue;
  }
  start(): void {}
  async stop(): Promise<WatchEnd> {
    return { kind: "stopped" };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("EditorBar", () => {
  it("handles typing, cursor movement, backspace, and Enter submission", () => {
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 });
    const tui = new TuiMainScreen(terminal);
    const theme = compileTheme(HARSI_MIDNIGHT_THEME);
    const submitted: string[] = [];

    const editorBar = new EditorBar({
      tui,
      theme,
      onSubmit: (text) => {
        submitted.push(text);
      },
    });
    editorBar.focused = true;

    sendKeys(editorBar, "helo");
    // Move left 1 char, insert 'l', then append '!' at end
    editorBar.handleInput("\x1b[D");
    editorBar.handleInput("l");
    editorBar.handleInput("\x1b[C");
    editorBar.handleInput("!");
    expect(editorBar.getText()).toBe("hello!");

    // Backspace deletes '!'
    editorBar.handleInput("\x7f");
    expect(editorBar.getText()).toBe("hello");

    // Enter submits and clears buffer
    editorBar.handleInput("\r");
    expect(submitted).toEqual(["hello"]);
    expect(editorBar.getText()).toBe("");
  });

  it("preserves Bracketed Paste payloads verbatim across single and chunked frames", () => {
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 });
    const tui = new TuiMainScreen(terminal);
    const theme = compileTheme(HARSI_MIDNIGHT_THEME);
    const submitted: string[] = [];

    const autocomplete = new AutocompleteEngine({
      index: {
        commands: ["/scout", "/review"],
        workflows: [],
        skills: ["security-audit"],
        roles: ["reviewer"],
        workspaceFiles: ["src/auth.ts"],
        engramTopics: [],
      },
    });

    const editorBar = new EditorBar({
      tui,
      theme,
      autocomplete,
      onSubmit: (text) => {
        submitted.push(text);
      },
    });
    editorBar.focused = true;

    // Single-chunk bracketed paste with `/` and `\t` should NOT trigger autocomplete
    editorBar.handleInput("\x1b[200~/role\treviewer\x1b[201~");
    expect(editorBar.isAutocompleteOpen()).toBe(false);
    expect(editorBar.getText()).toContain("/role");
    expect(editorBar.getText()).toContain("reviewer");

    // Multi-chunk bracketed paste
    editorBar.clear();
    editorBar.handleInput("\x1b[200~line1 -> ");
    editorBar.handleInput("line2");
    editorBar.handleInput("\x1b[201~");
    expect(editorBar.isAutocompleteOpen()).toBe(false);
    expect(editorBar.getText()).toBe("line1 -> line2");

    editorBar.handleInput("\r");
    expect(submitted).toEqual(["line1 -> line2"]);
  });

  it("opens live autocomplete popup, navigates with Up/Down, accepts with Tab, and supports contextual /role <Tab>", () => {
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 });
    const tui = new TuiMainScreen(terminal);
    const theme = compileTheme(HARSI_MIDNIGHT_THEME);

    const autocomplete = new AutocompleteEngine({
      index: {
        commands: ["/scout", "/role", "/model"],
        workflows: ["scout-auth"],
        skills: ["security-audit", "session-fix"],
        roles: ["coder", "reviewer"],
        workspaceFiles: ["src/auth.ts", "src/app.ts"],
        engramTopics: ["architecture/auth-model"],
      },
    });

    const editorBar = new EditorBar({
      tui,
      theme,
      autocomplete,
    });
    editorBar.focused = true;

    // Live `/` popup for skills
    sendKeys(editorBar, "/skill:se");
    expect(editorBar.isAutocompleteOpen()).toBe(true);
    expect(editorBar.getAutocompleteItems().length).toBeGreaterThanOrEqual(2);
    const renderedPopup = stripTerminalSequences(editorBar.render(100).join("\n"));
    expect(renderedPopup).toContain("/skill:security-audit");

    // Navigate down to second item and accept with Tab
    const firstSelected = editorBar.getSelectedAutocompleteItem()?.value;
    editorBar.handleInput("\x1b[B");
    const secondSelected = editorBar.getSelectedAutocompleteItem()?.value;
    expect(secondSelected).not.toBe(firstSelected);

    editorBar.handleInput("\t");
    expect(editorBar.isAutocompleteOpen()).toBe(false);
    expect(editorBar.getText()).toBe(`${secondSelected} `);

    // Esc dismisses an open popup without mutating text
    sendKeys(editorBar, "@a");
    expect(editorBar.isAutocompleteOpen()).toBe(true);
    editorBar.handleInput("\x1b");
    editorBar.flushPendingInput();
    expect(editorBar.isAutocompleteOpen()).toBe(false);

    // Contextual `Tab` after `/role ` opens argument SelectList
    editorBar.setText("/role ");
    expect(editorBar.isAutocompleteOpen()).toBe(false);
    editorBar.handleInput("\t");
    expect(editorBar.isAutocompleteOpen()).toBe(true);
    expect(editorBar.getAutocompleteItems().map((i) => i.value)).toEqual([
      "coder",
      "reviewer",
    ]);
    editorBar.handleInput("\x1b[B");
    editorBar.handleInput("\t");
    expect(editorBar.getText()).toBe("/role reviewer ");
  });

  it("renders inline Pipeline: N stages badge when -> chains are typed and ignores quoted ->", () => {
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 });
    const tui = new TuiMainScreen(terminal);
    const theme = compileTheme(HARSI_MIDNIGHT_THEME);

    const editorBar = new EditorBar({ tui, theme });
    editorBar.focused = true;

    editorBar.setText('/goal "keep -> inside quotes"');
    expect(editorBar.getPipelineStageCount()).toBe(0);
    expect(stripTerminalSequences(editorBar.render(100).join("\n"))).not.toContain(
      "Pipeline:",
    );

    editorBar.setText("/skill:scout-auth -> /skill:write-tests -> /review-loop");
    expect(editorBar.getPipelineStageCount()).toBe(3);
    expect(stripTerminalSequences(editorBar.render(100).join("\n"))).toContain(
      "Pipeline: 3 stages",
    );
  });

  it("wires live EditorBar input, autocomplete Tab accept, and Enter dispatch inside HarsiTuiApp", async () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 120, rows: 32 });
    const submittedPrompts: string[] = [];

    const status: HostStatusSnapshot = {
      role: "coder",
      model: "claude-sonnet-4",
      modelProfile: "frontier",
      harnessSha: "1234567",
      sessionOverlayCount: 0,
      sandboxMode: "enforced",
      rsiPaused: false,
      usageUsd: 0,
      contextTokens: 0,
      diagnostics: [],
    };

    const hostClient: HarsiHostClient = {
      watchConversation: () =>
        new StaticWatch<HostConversationUpdate>({
          conversationId: 1 as ConversationId,
          entries: [],
          nestedTools: [],
        }),
      watchTaskGraph: () => new StaticWatch<HostTaskGraphSnapshot>({ nodes: [] }),
      watchStatus: () => new StaticWatch<HostStatusSnapshot>(status),
      submitPrompt: async (rawInput: string) => {
        submittedPrompts.push(rawInput);
      },
      switchModel: async () => {},
      switchRole: async () => {},
      resolveCheckpoint: async () => {},
      steerSubagent: async () => {},
      stopSubagent: async () => {},
      retrySubagent: async () => {},
      getHarnessDiff: async () => "",
      undoLastHarnessEdit: async () => {},
      setRsiPaused: async () => {},
      previewContext: async (convId): Promise<ContextPreviewResult> => ({
        conversationId: convId,
        sections: [],
        cacheBoundarySectionIndex: 0,
        totalTokens: 0,
      }),
      listSimRecords: async (): Promise<readonly SimRecordSummary[]> => [],
      getAutocompleteIndex: async (): Promise<AutocompleteIndex> => ({
        commands: ["/scout", "/review"],
        workflows: [],
        skills: ["security-audit"],
        roles: ["reviewer"],
        workspaceFiles: ["src/auth.ts"],
        engramTopics: [],
      }),
      manageCustomProviders: async (_cmd: CustomProviderCommand) => ({}),
      manageSkills: async (_cmd: SkillManagementCommand) => ({}),
      runOAuthLogin: async () => {},
    };

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient,
      conversationId: 1 as ConversationId,
      watchConfig: false,
      initialAutocompleteIndex: {
        commands: ["/scout", "/review"],
        workflows: [],
        skills: ["security-audit"],
        roles: ["reviewer"],
        workspaceFiles: ["src/auth.ts"],
        engramTopics: [],
      },
    });

    app.start();
    try {
      for (const ch of "/skill:sec") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t");
      for (const ch of "Check @au") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t");
      terminal.sendInput("\r");

      // Wait one microtask tick for async submitPrompt dispatch
      await Promise.resolve();
      await Promise.resolve();

      expect(submittedPrompts).toEqual(["/skill:security-audit Check @src/auth.ts"]);
    } finally {
      app.stop();
    }
  });
});
