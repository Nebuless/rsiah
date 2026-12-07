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
  Message,
  SimRecordSummary,
  SkillManagementCommand,
  WatchEnd,
  WatchHandle,
} from "@harsi/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  HarsiTuiApp,
  ThemeManager,
  TranscriptView,
  TuiSlotRegistry,
  VirtualTerminal,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-inline-toasts-test-"));
  tempDirs.push(dir);
  return dir;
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

function makeBaseStatus(sessionOverlayCount = 0): HostStatusSnapshot {
  return {
    role: "coder",
    model: "claude-sonnet-4",
    modelProfile: "frontier",
    harnessSha: "abc1234",
    sessionOverlayCount,
    sandboxMode: "enforced",
    rsiPaused: false,
    usageUsd: 0.02,
    contextTokens: 1200,
    diagnostics: [],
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

describe("TranscriptView inline system notices", () => {
  it("appends deduplicated notices anchored chronologically without disrupting cards or streaming output", () => {
    const convId = 1 as ConversationId;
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
          id: "tc-1",
          name: "repl_exec",
          arguments: { code: "sh.run('npm test')" },
        },
      ],
    };

    const view = new TranscriptView({
      theme: new ThemeManager(makeTempPiHome()).theme,
      slots: new TuiSlotRegistry(),
      conversation: {
        conversationId: convId,
        entries: [
          {
            id: 1 as EntryId,
            message: { role: "user", content: "Run tests", timestamp: Date.now() },
          },
          {
            id: 2 as EntryId,
            message: assistantMsg,
          },
        ],
        nestedTools: [
          {
            callId: "n-1",
            name: "sh.run",
            status: "running",
          },
        ],
        streamingText: "Working on tests...",
      },
    });

    expect(view.focusCard(0)).toBe(true);
    expect(view.toggleFocusedCardMode("python")).toBe(true);

    expect(
      view.addNotice("Background refine.run() completed — +1 session note active", "refine:r1"),
    ).toBe(true);
    expect(
      view.addNotice("Background refine.run() completed — +1 session note active", "refine:r1"),
    ).toBe(false);

    // Card focus, mode, and streaming text remain intact
    expect(view.getFocusedCardIndex()).toBe(0);
    expect(view.getFocusedCard()?.getMode()).toBe("python");
    const renderedMidTurn = view.render(100).join("\n");
    expect(renderedMidTurn).toContain("[system] Background refine.run() completed");
    expect(renderedMidTurn).toContain("Working on tests...");

    // Later entry appears after the earlier anchored notice
    view.update({
      conversation: {
        conversationId: convId,
        entries: [
          {
            id: 1 as EntryId,
            message: { role: "user", content: "Run tests", timestamp: Date.now() },
          },
          {
            id: 2 as EntryId,
            message: assistantMsg,
          },
          {
            id: 3 as EntryId,
            message: { role: "user", content: "Next question", timestamp: Date.now() },
          },
        ],
        nestedTools: [],
      },
    });

    const items = view.getItems();
    const noticeIdx = items.findIndex((item) => item.id === "refine:r1");
    const nextUserIdx = items.findIndex((item) => item.id === "user:3");
    expect(noticeIdx).toBeGreaterThan(-1);
    expect(nextUserIdx).toBeGreaterThan(noticeIdx);
  });
});

describe("HarsiTuiApp inline [system] toasts", () => {
  it("surfaces a deduplicated inline [system] toast when a background refine.run() task completes or fails", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 120, rows: 32 });
    const convId = 1 as ConversationId;
    const initialConv: HostConversationUpdate = {
      conversationId: convId,
      entries: [
        {
          id: 1 as EntryId,
          message: { role: "user", content: "Analyze codebase", timestamp: Date.now() },
        },
      ],
      nestedTools: [],
    };
    const hostClient = new MockHarsiHostClient(
      makeBaseStatus(0),
      { nodes: [] },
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
      // Running refine task should not emit a completion toast yet
      hostClient.taskGraphHandle?.emit({
        nodes: [
          {
            id: "refine-1",
            kind: "subagent",
            label: "harsi.rsi.refine_plan",
            status: "running",
            startedAt: Date.now(),
          },
        ],
      });
      expect(
        app.getTranscript().getItems().filter((i) => i.kind === "system"),
      ).toHaveLength(0);

      // Transition to completed with overlay key metadata
      const completedGraph: HostTaskGraphSnapshot = {
        nodes: [
          {
            id: "refine-1",
            kind: "subagent",
            label: "harsi.rsi.refine_plan",
            status: "completed",
            startedAt: Date.now() - 100,
            finishedAt: Date.now(),
            metadata: { overlayKey: "tier1:use-rg-first" },
          },
        ],
      };
      hostClient.taskGraphHandle?.emit(completedGraph);

      // Re-emitting same taskGraph snapshot and matching status overlay bump must NOT duplicate
      hostClient.taskGraphHandle?.emit(completedGraph);
      hostClient.statusHandle?.emit(makeBaseStatus(1));

      const sysAfterComplete = app
        .getTranscript()
        .getItems()
        .filter((i) => i.kind === "system");
      expect(sysAfterComplete).toHaveLength(1);
      expect(sysAfterComplete[0]?.text).toContain("refine.run() completed");
      expect(sysAfterComplete[0]?.text).toContain("tier1:use-rg-first");
      expect(terminal.getVisibleText()).toContain(
        "[system] Background refine.run() completed",
      );

      // Status-only sessionOverlayCount bump (e.g. fast refine without completed taskGraph node)
      hostClient.statusHandle?.emit(makeBaseStatus(2));
      hostClient.statusHandle?.emit(makeBaseStatus(2));

      const sysAfterStatusBump = app
        .getTranscript()
        .getItems()
        .filter((i) => i.kind === "system");
      expect(sysAfterStatusBump).toHaveLength(2);
      expect(sysAfterStatusBump[1]?.text).toContain("+1 session note active");

      // Failed refine task emits failure toast once
      const failedGraph: HostTaskGraphSnapshot = {
        nodes: [
          ...completedGraph.nodes,
          {
            id: "refine-2",
            kind: "subagent",
            label: "harsi.rsi.refine_plan",
            status: "failed",
            startedAt: Date.now() - 50,
            finishedAt: Date.now(),
            metadata: { error: "UNSAFE_OVERLAY_CONTENT" },
          },
        ],
      };
      hostClient.taskGraphHandle?.emit(failedGraph);
      hostClient.taskGraphHandle?.emit(failedGraph);

      const sysAfterFail = app
        .getTranscript()
        .getItems()
        .filter((i) => i.kind === "system");
      expect(sysAfterFail).toHaveLength(3);
      expect(sysAfterFail[2]?.text).toContain("refine.run() failed");
      expect(sysAfterFail[2]?.text).toContain("UNSAFE_OVERLAY_CONTENT");
    } finally {
      app.stop();
    }
  });

  it("surfaces a deduplicated inline [system] Ctrl+K toast on new waiting_checkpoint without stealing focus", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 120, rows: 32 });
    const convId = 1 as ConversationId;
    const initialConv: HostConversationUpdate = {
      conversationId: convId,
      entries: [
        {
          id: 1 as EntryId,
          message: { role: "user", content: "Deploy harness", timestamp: Date.now() },
        },
      ],
      nestedTools: [],
    };
    const hostClient = new MockHarsiHostClient(
      makeBaseStatus(0),
      { nodes: [] },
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
      // Simulate user typing in editor before checkpoint arrives
      app.getEditorBar().setText("still typing a prompt");

      const cpSnapshot: HostTaskGraphSnapshot = {
        nodes: [
          {
            id: "wf-1:approve-tier2-edit",
            kind: "checkpoint",
            label: "Approve Tier 2 edit",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
            metadata: {
              runId: "wf-1",
              stepKey: "approve-tier2-edit",
            },
          },
        ],
      };

      hostClient.taskGraphHandle?.emit(cpSnapshot);
      // Re-emitting same snapshot (even as a fresh object) must NOT duplicate toast
      hostClient.taskGraphHandle?.emit({
        nodes: cpSnapshot.nodes.map((n) => ({ ...n })),
      });

      const sysItems = app
        .getTranscript()
        .getItems()
        .filter((i) => i.kind === "system");
      expect(sysItems).toHaveLength(1);
      expect(sysItems[0]?.text).toContain("Checkpoint waiting: Approve Tier 2 edit");
      expect(sysItems[0]?.text).toContain("Ctrl+K");

      const visible = terminal.getVisibleText();
      expect(visible).toContain("[system] Checkpoint waiting: Approve Tier 2 edit — press Ctrl+K to review");

      // Does not auto-open modal or clobber editor text
      expect(app.mainScreen.hasOverlay()).toBe(false);
      expect(app.getEditorBar().getText()).toBe("still typing a prompt");

      // Distinct checkpoint (different runId + stepKey) emits its own toast
      hostClient.taskGraphHandle?.emit({
        nodes: [
          ...cpSnapshot.nodes,
          {
            id: "wf-2:promote-role",
            kind: "checkpoint",
            label: "Promote role prompt",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
            metadata: {
              runId: "wf-2",
              stepKey: "promote-role",
            },
          },
        ],
      });

      const sysAfterSecond = app
        .getTranscript()
        .getItems()
        .filter((i) => i.kind === "system");
      expect(sysAfterSecond).toHaveLength(2);
      expect(sysAfterSecond[1]?.text).toContain("Promote role prompt");
      expect(sysAfterSecond[1]?.text).toContain("Ctrl+K");
    } finally {
      app.stop();
    }
  });
});
