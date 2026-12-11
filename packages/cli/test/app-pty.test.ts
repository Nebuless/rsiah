import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AutocompleteIndex,
  ContextPreviewResult,
  ConversationId,
  CustomProviderCommand,
  EntryId,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  Message,
  SimRecordSummary,
  SkillManagementCommand,
  WatchEnd,
  WatchHandle,
} from "@harsi/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALT_SCREEN_ENTER,
  ALT_SCREEN_EXIT,
  CSI_SYNC_BEGIN,
  CSI_SYNC_END,
  HarsiTuiApp,
  VirtualTerminal,
  resolveThemeFilePath,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-app-pty-test-"));
  tempDirs.push(dir);
  return dir;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class MockWatchHandle<T> implements WatchHandle<T> {
  value: T;
  stopped = false;
  readonly closed: Promise<WatchEnd>;
  private resolveClosed!: (end: WatchEnd) => void;

  constructor(
    initialValue: T,
    private readonly onUpdate: (value: T) => void,
  ) {
    this.value = initialValue;
    this.closed = new Promise<WatchEnd>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  start(): void {
    throw new Error("HarsiTuiApp should not call start() on an already-started WatchHandle");
  }

  emit(next: T): void {
    if (this.stopped) {
      return;
    }
    this.value = next;
    this.onUpdate(next);
  }

  async stop(): Promise<WatchEnd> {
    if (!this.stopped) {
      this.stopped = true;
      this.resolveClosed({ kind: "stopped" });
    }
    return { kind: "stopped" };
  }
}

class MockHarsiHostClient implements HarsiHostClient {
  statusHandle: MockWatchHandle<HostStatusSnapshot> | undefined;
  taskGraphHandle: MockWatchHandle<HostTaskGraphSnapshot> | undefined;
  conversationHandle: MockWatchHandle<HostConversationUpdate> | undefined;

  constructor(
    private readonly initialStatus: HostStatusSnapshot,
    private readonly initialTaskGraph: HostTaskGraphSnapshot,
    private readonly initialConversation: HostConversationUpdate,
  ) {}

  watchConversation(
    _convId: ConversationId,
    onUpdate: (update: HostConversationUpdate) => void,
  ): WatchHandle<HostConversationUpdate> {
    this.conversationHandle = new MockWatchHandle(this.initialConversation, onUpdate);
    return this.conversationHandle;
  }

  watchTaskGraph(
    onUpdate: (graph: HostTaskGraphSnapshot) => void,
  ): WatchHandle<HostTaskGraphSnapshot> {
    this.taskGraphHandle = new MockWatchHandle(this.initialTaskGraph, onUpdate);
    return this.taskGraphHandle;
  }

  watchStatus(
    onUpdate: (status: HostStatusSnapshot) => void,
  ): WatchHandle<HostStatusSnapshot> {
    this.statusHandle = new MockWatchHandle(this.initialStatus, onUpdate);
    return this.statusHandle;
  }

  async submitPrompt(_rawInput: string): Promise<void> {}
  async switchModel(_id: string): Promise<void> {}
  async switchRole(_name: string): Promise<void> {}
  async resolveCheckpoint(
    _runId: string,
    _stepKey: string,
    _decision: "approve" | "reject" | "edit",
  ): Promise<void> {}
  async steerSubagent(_id: string, _msg: string): Promise<void> {}
  async stopSubagent(_id: string): Promise<void> {}
  async retrySubagent(_id: string): Promise<void> {}
  async getHarnessDiff(): Promise<string> {
    return "";
  }
  async undoLastHarnessEdit(_logToSim: boolean): Promise<void> {}
  async setRsiPaused(_paused: boolean): Promise<void> {}
  async previewContext(convId: ConversationId): Promise<ContextPreviewResult> {
    return {
      conversationId: convId,
      sections: [],
      cacheBoundarySectionIndex: 0,
      totalTokens: 0,
    };
  }
  async listSimRecords(_rootCauseId?: string): Promise<readonly SimRecordSummary[]> {
    return [];
  }
  async getAutocompleteIndex(): Promise<AutocompleteIndex> {
    return {
      commands: [],
      workflows: [],
      skills: [],
      roles: [],
      workspaceFiles: [],
      engramTopics: [],
    };
  }
  async manageCustomProviders(
    _command: CustomProviderCommand,
  ): Promise<Readonly<Record<string, unknown>>> {
    return {};
  }
  async manageSkills(
    _command: SkillManagementCommand,
  ): Promise<Readonly<Record<string, unknown>>> {
    return {};
  }
  async runOAuthLogin(_providerId: string): Promise<void> {}
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("HarsiTuiApp virtual-terminal PTY integration", () => {
  it("wraps main screen differential frames in CSI 2026 Synchronized Output and switches cleanly to/from AltScreen on Esc", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
    const app = new HarsiTuiApp({
      piHome,
      terminal,
      watchConfig: false,
      initialStatus: {
        role: "coder",
        model: "claude-sonnet-4",
        modelProfile: "frontier",
        harnessSha: "1234567abcdef",
        sessionOverlayCount: 1,
        sandboxMode: "enforced",
        rsiPaused: false,
        usageUsd: 0.08,
        contextTokens: 3200,
        diagnostics: [],
      },
      initialTaskGraph: {
        nodes: [
          {
            id: "node-1",
            kind: "subagent",
            label: "Analyze TUI frames",
            status: "running",
            startedAt: Date.now(),
          },
        ],
      },
    });

    app.start();
    try {
      const initialOutput = terminal.getOutput();
      expect(initialOutput).toContain(CSI_SYNC_BEGIN);
      expect(initialOutput).toContain(CSI_SYNC_END);

      const frames = terminal.getSynchronizedFrames();
      expect(frames.length).toBeGreaterThanOrEqual(1);
      const visibleText = terminal.getVisibleText();
      expect(visibleText).toContain("[role: coder]");
      expect(visibleText).toContain("claude-sonnet-4 [frontier]");

      // Enter Alternate Screen
      terminal.clearOutput();
      app.enterAltScreen({ title: "Task Graph" });
      expect(app.getMode()).toBe("alt");

      const altOutput = terminal.getOutput();
      expect(altOutput).toContain(ALT_SCREEN_ENTER);
      expect(altOutput).toContain(CSI_SYNC_BEGIN);
      expect(altOutput).toContain(CSI_SYNC_END);
      expect(terminal.getVisibleText()).toContain("=== Task Graph ===");
      expect(terminal.getVisibleText()).toContain("Analyze TUI frames");

      // Send Esc key via virtual terminal input -> should exit AltScreen and return to Main Chat
      terminal.clearOutput();
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      expect(app.getMode()).toBe("main");

      const exitOutput = terminal.getOutput();
      expect(exitOutput).toContain(ALT_SCREEN_EXIT);
      expect(exitOutput).toContain(CSI_SYNC_BEGIN);
      expect(exitOutput).toContain(CSI_SYNC_END);

      // Differential render continues working seamlessly in Main Chat after returning from AltScreen
      terminal.clearOutput();
      app.updateStatus({
        ...app.getStatus(),
        role: "architect",
      });
      const resumedOutput = terminal.getOutput();
      expect(resumedOutput).toContain(CSI_SYNC_BEGIN);
      expect(resumedOutput).toContain(CSI_SYNC_END);
      expect(terminal.getVisibleText()).toContain("[role: architect]");
    } finally {
      app.stop();
    }
  });

  it("hot-reloads theme.json live without restarting HarsiTuiApp and renders updated ANSI colors on next frame", async () => {
    const piHome = makeTempPiHome();
    const themePath = resolveThemeFilePath(piHome);
    mkdirSync(path.dirname(themePath), { recursive: true });
    writeFileSync(
      themePath,
      JSON.stringify({
        name: "theme-v1",
        vars: { accent: "#112233" },
        roles: { replCardAccent: "accent" },
      }),
      "utf8",
    );

    const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
    const app = new HarsiTuiApp({
      piHome,
      terminal,
      watchConfig: true,
      themeDebounceMs: 200,
    });

    app.start();
    try {
      expect(terminal.getOutput()).toContain("\x1b[38;2;17;34;51m");
      terminal.clearOutput();

      // Update theme.json with a distinct truecolor accent (#12ab34 -> 18, 171, 52)
      writeFileSync(
        themePath,
        JSON.stringify({
          name: "theme-v2",
          vars: { accent: "#12ab34" },
          roles: { replCardAccent: "accent" },
        }),
        "utf8",
      );

      await waitMs(350);

      expect(app.isRunning).toBe(true);
      expect(app.getTheme().name).toBe("theme-v2");

      const reloadedFrames = terminal.getSynchronizedFrames();
      expect(reloadedFrames.length).toBeGreaterThanOrEqual(1);
      const lastFrame = reloadedFrames[reloadedFrames.length - 1] ?? "";
      expect(lastFrame).toContain("\x1b[38;2;18;171;52m");

      // Now write malformed theme.json -> should fall back safely and render non-blocking diagnostic strip
      terminal.clearOutput();
      writeFileSync(themePath, "{ malformed-json", "utf8");
      await waitMs(350);

      expect(app.isRunning).toBe(true);
      expect(app.getTheme().name).toBe("tokyo-dusk");
      expect(app.getDiagnostics().some((d) => d.includes("invalid JSON"))).toBe(true);
      expect(terminal.getVisibleText()).toContain("invalid JSON");
    } finally {
      app.stop();
    }
  });

  it("receives live updates from HarsiHostClient watches, renders custom slots, and stops cleanly", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 });

    const initialStatus: HostStatusSnapshot = {
      role: "research",
      model: "gpt-5-mini",
      modelProfile: "small",
      harnessSha: "fedcba987",
      sessionOverlayCount: 0,
      sandboxMode: "enforced",
      rsiPaused: false,
      usageUsd: 0.01,
      contextTokens: 500,
      diagnostics: [],
    };
    const initialGraph: HostTaskGraphSnapshot = { nodes: [] };
    const userMsg: Message = {
      role: "user",
      content: "Ready to inspect workspace.",
      timestamp: Date.now(),
    };
    const convId = 1 as ConversationId;
    const entryId = 1 as EntryId;
    const initialConv: HostConversationUpdate = {
      conversationId: convId,
      entries: [{ id: entryId, message: userMsg }],
      nestedTools: [],
    };

    const hostClient = new MockHarsiHostClient(
      initialStatus,
      initialGraph,
      initialConv,
    );

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient,
      conversationId: convId,
      watchConfig: false,
    });

    app.start();
    try {
      expect(terminal.getVisibleText()).toContain("[role: research]");
      expect(terminal.getVisibleText()).toContain("gpt-5-mini [small]");
      expect(terminal.getVisibleText()).toContain("Ready to inspect workspace.");

      // Register custom header pill and footer segment live
      const disposePill = app.getSlots().registerHeaderPill({
        id: "custom-pill",
        priority: 1,
        render: ({ theme }) => theme.fg("replCardAccent", "[LIVE-PILL]"),
      });
      const disposeSeg = app.getSlots().registerFooterSegment({
        id: "custom-seg",
        priority: 1,
        render: ({ theme }) => theme.fg("diffAdd", "CUSTOM-SEG"),
      });

      expect(terminal.getVisibleText()).toContain("[LIVE-PILL]");
      expect(terminal.getVisibleText()).toContain("CUSTOM-SEG");

      // Emit host status + taskGraph update
      hostClient.statusHandle?.emit({
        ...initialStatus,
        sandboxMode: "disabled",
        rsiPaused: true,
        contextTokens: 8400,
      });
      hostClient.taskGraphHandle?.emit({
        nodes: [
          {
            id: "cp-1",
            kind: "checkpoint",
            label: "Confirm deploy",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
          },
        ],
      });

      const updatedText = terminal.getVisibleText();
      expect(updatedText).toContain("WARN: SANDBOX DISABLED");
      expect(updatedText).toContain("RSI PAUSED");
      expect(updatedText).toContain("CHECKPOINT [Ctrl+K]");

      // Disposing slots removes them cleanly
      terminal.clearOutput();
      disposePill.dispose();
      disposeSeg.dispose();
      const afterDisposeText = terminal.getVisibleText();
      expect(afterDisposeText).not.toContain("[LIVE-PILL]");
      expect(afterDisposeText).not.toContain("CUSTOM-SEG");
    } finally {
      app.stop();
    }

    expect(hostClient.statusHandle?.stopped).toBe(true);
    expect(hostClient.taskGraphHandle?.stopped).toBe(true);
    expect(hostClient.conversationHandle?.stopped).toBe(true);
  });
});
