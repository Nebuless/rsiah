import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AssistantMessage,
  AutocompleteIndex,
  ContextPreviewResult,
  ConversationId,
  CustomProviderCommand,
  EntryId,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  SimRecordSummary,
  SkillManagementCommand,
  ToolResultMessage,
  WatchEnd,
  WatchHandle,
} from "@harsi/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  HarsiTuiApp,
  VirtualTerminal,
} from "../src/index.js";
import { buildReplSemanticSummary } from "../src/components/repl-card.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-repl-pty-test-"));
  tempDirs.push(dir);
  return dir;
}

class SimpleWatch<T> implements WatchHandle<T> {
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

function makeTestHostClient(conv: HostConversationUpdate): HarsiHostClient {
  const status: HostStatusSnapshot = {
    role: "coder",
    model: "claude-sonnet-4",
    modelProfile: "frontier",
    harnessSha: "abc1234",
    sessionOverlayCount: 0,
    sandboxMode: "enforced",
    rsiPaused: false,
    usageUsd: 0.02,
    contextTokens: 1200,
    diagnostics: [],
  };
  return {
    watchConversation: () => new SimpleWatch(conv),
    watchTaskGraph: () => new SimpleWatch<HostTaskGraphSnapshot>({ nodes: [] }),
    watchStatus: () => new SimpleWatch(status),
    submitPrompt: async () => {},
    switchModel: async () => {},
    switchRole: async () => {},
    resolveCheckpoint: async () => {},
    steerSubagent: async () => {},
    stopSubagent: async () => {},
    retrySubagent: async () => {},
    getHarnessDiff: async () => "",
    undoLastHarnessEdit: async () => {},
    setRsiPaused: async () => {},
    previewContext: async (convId: ConversationId): Promise<ContextPreviewResult> => ({
      conversationId: convId,
      sections: [],
      cacheBoundarySectionIndex: 0,
      totalTokens: 0,
    }),
    listSimRecords: async (): Promise<readonly SimRecordSummary[]> => [],
    getAutocompleteIndex: async (): Promise<AutocompleteIndex> => ({
      commands: [],
      workflows: [],
      skills: [],
      roles: [],
      workspaceFiles: [],
      engramTopics: [],
    }),
    manageCustomProviders: async (_cmd: CustomProviderCommand) => ({}),
    manageSkills: async (_cmd: SkillManagementCommand) => ({}),
    runOAuthLogin: async () => {},
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ReplCard & TranscriptView PTY integration", () => {
  it("falls back to the Python snippet when description is omitted", () => {
    expect(buildReplSemanticSummary({ id: "1", toolName: "repl_exec", status: "ok", code: "print(42)\nprint(43)", cell: 2 })).toContain("cell #2: print(42)");
  });
  it("toggles focused ReplCard across collapsed -> python (e) -> diff (d) -> spillover (o) inside HarsiTuiApp", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 180, rows: 36 });
    const convId = 1 as ConversationId;

    const assistantMsg: AssistantMessage = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4",
      usage: {
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 150,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: Date.now(),
      content: [
        {
          type: "toolCall",
          id: "tc-1",
          name: "repl_exec",
          arguments: {
            code: "src = fs.read('src/auth.ts')\nfs.edit('src/auth.ts')\nsh.run('npm test')",
            description: "  Update auth\n and run tests  ",
          },
        },
      ],
    };

    const toolResultMsg: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "repl_exec",
      isError: false,
      timestamp: Date.now(),
      content: [{ type: "text", text: "All tests green" }],
      details: {
        cell: 3,
        durationMs: 1800,
        stdout: "PASS auth.test.ts",
        truncated: true,
        spilloverPreview: "[spillover] full log line 1\n[spillover] full log line 2",
        diff: "--- a/src/auth.ts\n+++ b/src/auth.ts\n-const oldToken = true;\n-const oldCheck = false;\n+const newToken = verifyJwt();\n+const a = 1;\n+const b = 2;\n+const c = 3;",
      },
      nestedCalls: {
        complete: true,
        calls: [
          { id: "n1", name: "fs.read", status: "ok", arguments: { path: "src/auth.ts" } },
          { id: "n2", name: "fs.read", status: "ok", arguments: { path: "src/user.ts" } },
          {
            id: "n3",
            name: "fs.edit",
            status: "ok",
            arguments: { path: "src/auth.ts" },
          },
          {
            id: "n4",
            name: "sh.run",
            status: "ok",
            arguments: { command: "npm test" },
            durationMs: 1800,
          },
        ],
      },
    };

    const conv: HostConversationUpdate = {
      conversationId: convId,
      entries: [
        { id: 1 as EntryId, message: assistantMsg },
        { id: 2 as EntryId, message: toolResultMsg },
      ],
      nestedTools: [],
    };

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient: makeTestHostClient(conv),
      conversationId: convId,
      watchConfig: false,
    });

    app.start();
    try {
      // 1. Default collapsed mode renders 1-line semantic summary without expanded code/diff/spillover
      const collapsedText = terminal.getVisibleText();
      expect(collapsedText).toContain("cell #3: Update auth and run tests");
      expect(collapsedText).toContain("Read 2 files");
      expect(collapsedText).toContain("Edited src/auth.ts (+4 -2)");
      expect(collapsedText).toContain("Ran npm test (exit 0, 1.8s)");
      expect(collapsedText).toContain("(1.8s)");
      expect(collapsedText).not.toContain("const newToken = verifyJwt();");
      expect(collapsedText).not.toContain("[spillover] full log line 1");

      // Focus REPL card -> press 'e' -> Python + stdout mode
      expect(app.focusReplCard(0)).toBe(true);
      terminal.clearOutput();
      terminal.sendInput("e");
      const pythonText = terminal.getVisibleText();
      expect(app.getTranscript().getFocusedCard()?.getMode()).toBe("python");
      expect(pythonText).toContain("Python");
      expect(pythonText).toContain("fs.read('src/auth.ts')");
      expect(pythonText).toContain("fs.edit('src/auth.ts')");
      expect(pythonText).toContain("sh.run('npm test')");
      expect(pythonText).toContain("PASS auth.test.ts");

      // Press 'd' -> inline unified diff mode with diffAdd/diffDel truecolor escapes
      terminal.clearOutput();
      terminal.sendInput("d");
      const diffRaw = terminal.getOutput();
      const diffText = terminal.getVisibleText();
      expect(app.getTranscript().getFocusedCard()?.getMode()).toBe("diff");
      expect(diffText).toContain("-const oldToken = true;");
      expect(diffText).toContain("+const newToken = verifyJwt();");
      // harsi-midnight (Tokyo Dusk) diffAdd (#73daca -> 115,218,202) & diffDel (#f7768e -> 247,118,142)
      expect(diffRaw).toContain("\x1b[38;2;115;218;202m");
      expect(diffRaw).toContain("\x1b[38;2;247;118;142m");

      // Press 'o' -> _last_out spillover preview mode
      terminal.clearOutput();
      terminal.sendInput("o");
      const spilloverText = terminal.getVisibleText();
      expect(app.getTranscript().getFocusedCard()?.getMode()).toBe("spillover");
      expect(spilloverText).toContain("_last_out");
      expect(spilloverText).toContain("[spillover] full log line 1");

      // Press 'o' again -> toggles back to collapsed
      terminal.clearOutput();
      terminal.sendInput("o");
      expect(app.getTranscript().getFocusedCard()?.getMode()).toBe("collapsed");

      // Press Esc -> returns focus to EditorBar
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      expect(app.getEditorBar().focused).toBe(true);
      expect(app.getTranscript().getFocusedCardIndex()).toBe(-1);
    } finally {
      app.stop();
    }
  });

  it("renders custom TuiSlotRegistry tool renderers inside ReplCard and cleans up on dispose", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
    const convId = 2 as ConversationId;

    const assistantMsg: AssistantMessage = {
      role: "assistant",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4",
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: Date.now(),
      content: [
        {
          type: "toolCall",
          id: "tc-custom",
          name: "sql.query",
          arguments: { sql: "SELECT count(*) FROM users" },
        },
      ],
    };

    const conv: HostConversationUpdate = {
      conversationId: convId,
      entries: [{ id: 1 as EntryId, message: assistantMsg }],
      nestedTools: [],
    };

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient: makeTestHostClient(conv),
      conversationId: convId,
      watchConfig: false,
    });

    app.start();
    try {
      const disposeRenderer = app.getSlots().registerToolRenderer({
        id: "sql-custom-renderer",
        toolName: "sql.query",
        priority: 1,
        render: ({ toolName, theme }) => [
          theme.fg("replCardAccent", `[CUSTOM-RENDERER:${toolName}]`),
        ],
      });

      expect(terminal.getVisibleText()).toContain("[CUSTOM-RENDERER:sql.query]");

      terminal.clearOutput();
      disposeRenderer.dispose();
      expect(terminal.getVisibleText()).not.toContain("[CUSTOM-RENDERER:sql.query]");
    } finally {
      app.stop();
    }
  });
});
