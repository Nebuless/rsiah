import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  HarsiTuiApp,
  VirtualTerminal,
  resolveThemeFilePath,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-dashboards-test-"));
  tempDirs.push(dir);
  return dir;
}

async function flushAsync(ms = 15): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, ms));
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

  start(): void {}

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

class DashboardTestHostClient implements HarsiHostClient {
  statusHandle: MockWatchHandle<HostStatusSnapshot> | undefined;
  taskGraphHandle: MockWatchHandle<HostTaskGraphSnapshot> | undefined;
  conversationHandle: MockWatchHandle<HostConversationUpdate> | undefined;

  resolvedCheckpoints: Array<{ runId: string; stepKey: string; decision: string }> = [];
  steeredSubagents: Array<{ id: string; msg: string }> = [];
  stoppedSubagents: string[] = [];
  retriedSubagents: string[] = [];
  undoCalls: boolean[] = [];
  pausedStates: boolean[] = [];
  previewCalls: ConversationId[] = [];
  harnessDiffText = [
    "diff --git a/roles/coder.md b/roles/coder.md",
    "--- a/roles/coder.md",
    "+++ b/roles/coder.md",
    "@@ -1,2 +1,3 @@",
    " Keep diffs minimal.",
    "-Prefer inline guesses.",
    "+Always verify tests after edits.",
  ].join("\n");
  simRecords: SimRecordSummary[] = [
    {
      id: "sim-1",
      rootCauseId: "rc-harness-lint",
      summary: "Require test verification after edits",
      outcome: "promoted",
      createdAt: 1_700_000_000_000,
    },
    {
      id: "sim-2",
      rootCauseId: "rc-harness-lint",
      summary: "Canary latency drifted 4%",
      outcome: "canary_warning",
      createdAt: 1_700_000_010_000,
    },
    {
      id: "sim-3",
      rootCauseId: "rc-repl-timeout",
      summary: "Auto-increase timeout rejected by policy",
      outcome: "rejected",
      createdAt: 1_700_000_020_000,
    },
  ];
  contextPreviewResult: ContextPreviewResult;

  constructor(
    public status: HostStatusSnapshot,
    public taskGraph: HostTaskGraphSnapshot,
    private readonly conversation: HostConversationUpdate,
    contextSections?: ContextPreviewResult["sections"],
  ) {
    const sections = contextSections ?? [
      { name: "system_prompt", tokens: 640, cacheable: true },
      { name: "role_instructions", tokens: 320, cacheable: true },
      { name: "workspace_memory", tokens: 480, cacheable: false },
      { name: "recent_turns", tokens: 960, cacheable: false },
    ];
    this.contextPreviewResult = {
      conversationId: conversation.conversationId,
      sections,
      cacheBoundarySectionIndex: 2,
      totalTokens: sections.reduce((sum, s) => sum + s.tokens, 0),
    };
  }

  watchConversation(
    _convId: ConversationId,
    onUpdate: (update: HostConversationUpdate) => void,
  ): WatchHandle<HostConversationUpdate> {
    this.conversationHandle = new MockWatchHandle(this.conversation, onUpdate);
    return this.conversationHandle;
  }

  watchTaskGraph(
    onUpdate: (graph: HostTaskGraphSnapshot) => void,
  ): WatchHandle<HostTaskGraphSnapshot> {
    this.taskGraphHandle = new MockWatchHandle(this.taskGraph, onUpdate);
    return this.taskGraphHandle;
  }

  watchStatus(
    onUpdate: (status: HostStatusSnapshot) => void,
  ): WatchHandle<HostStatusSnapshot> {
    this.statusHandle = new MockWatchHandle(this.status, onUpdate);
    return this.statusHandle;
  }

  async submitPrompt(_rawInput: string): Promise<void> {}
  async switchModel(_id: string): Promise<void> {}
  async switchRole(_name: string): Promise<void> {}

  async resolveCheckpoint(
    runId: string,
    stepKey: string,
    decision: "approve" | "reject" | "edit",
  ): Promise<void> {
    this.resolvedCheckpoints.push({ runId, stepKey, decision });
  }

  async steerSubagent(id: string, msg: string): Promise<void> {
    this.steeredSubagents.push({ id, msg });
  }

  async stopSubagent(id: string): Promise<void> {
    this.stoppedSubagents.push(id);
  }

  async retrySubagent(id: string): Promise<void> {
    this.retriedSubagents.push(id);
  }

  async getHarnessDiff(): Promise<string> {
    return this.harnessDiffText;
  }

  async undoLastHarnessEdit(logToSim: boolean): Promise<void> {
    this.undoCalls.push(logToSim);
    this.harnessDiffText = "";
    this.simRecords = [
      ...this.simRecords,
      {
        id: "sim-undo",
        rootCauseId: "rc-harness-lint",
        summary: "User undid last harness edit",
        outcome: "reverted",
        createdAt: 1_700_000_030_000,
      },
    ];
  }

  async setRsiPaused(paused: boolean): Promise<void> {
    this.pausedStates.push(paused);
    this.status = {
      ...this.status,
      rsiPaused: paused,
    };
    this.statusHandle?.emit(this.status);
  }

  async previewContext(convId: ConversationId): Promise<ContextPreviewResult> {
    this.previewCalls.push(convId);
    return {
      ...this.contextPreviewResult,
      conversationId: convId,
    };
  }

  async listSimRecords(_rootCauseId?: string): Promise<readonly SimRecordSummary[]> {
    return this.simRecords;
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

function makeBaseStatus(): HostStatusSnapshot {
  return {
    role: "coder",
    model: "custom.test/model-a",
    modelProfile: "frontier",
    harnessSha: "1234567abcdef",
    sessionOverlayCount: 1,
    sandboxMode: "enforced",
    rsiPaused: false,
    usageUsd: 0.145,
    contextTokens: 2400,
    diagnostics: [],
  };
}

function makeBaseGraph(): HostTaskGraphSnapshot {
  const now = 1_700_000_000_000;
  return {
    nodes: [
      {
        id: "wf-1",
        kind: "workflow",
        label: "deploy-pipeline",
        status: "running",
        startedAt: now,
      },
      {
        id: "step-lint",
        parentId: "wf-1",
        kind: "workflow",
        label: "run-lint",
        status: "completed",
        startedAt: now,
        finishedAt: now + 1200,
      },
      {
        id: "step-cp",
        parentId: "wf-1",
        kind: "checkpoint",
        label: "approve-release",
        status: "waiting_checkpoint",
        startedAt: now + 1200,
      },
      {
        id: "sub-2",
        kind: "subagent",
        label: "scout-inspector",
        status: "running",
        startedAt: now + 300,
        metadata: {
          role: "scout",
          model: "custom.test/small-model",
        },
      },
      {
        id: "sub-3",
        kind: "subagent",
        label: "verifier-runner",
        status: "failed",
        startedAt: now + 500,
        finishedAt: now + 2100,
        metadata: {
          role: "verifier",
          model: "custom.test/frontier",
        },
      },
    ],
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

describe("TUI-4 Dashboards & Transcript Hint", () => {
  it("renders updated empty-state Welcome Card hints with Ctrl+B, Ctrl+P, Ctrl+K, Ctrl+W, Ctrl+A", () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 120, rows: 28 });
    const app = new HarsiTuiApp({
      piHome,
      terminal,
      watchConfig: false,
    });

    app.start();
    try {
      const visible = terminal.getVisibleText();
      expect(visible).toContain("Ctrl+B");
      expect(visible).toContain("Ctrl+P");
      expect(visible).toContain("Ctrl+K");
      expect(visible).toContain("Ctrl+W");
      expect(visible).toContain("Ctrl+A");
    } finally {
      app.stop();
    }
  });

  it("opens WorkflowDashboard via Ctrl+W, updates live, jumps to CheckpointModal on waiting_checkpoint, and exits on Esc", async () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 110, rows: 32 });
    const convId = 1 as ConversationId;
    const msg: Message = { role: "user", content: "hi", timestamp: Date.now() };
    const hostClient = new DashboardTestHostClient(
      makeBaseStatus(),
      makeBaseGraph(),
      { conversationId: convId, entries: [{ id: 1 as EntryId, message: msg }], nestedTools: [] },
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
      terminal.clearOutput();
      // Ctrl+W opens WorkflowDashboard
      terminal.sendInput("\x17");
      await flushAsync();

      expect(app.getMode()).toBe("alt");
      expect(terminal.getOutput()).toContain(ALT_SCREEN_ENTER);
      const wfText = terminal.getVisibleText();
      expect(wfText).toContain("Workflow & Task Graph");
      expect(wfText).toContain("deploy-pipeline");
      expect(wfText).toContain("[RUNNING]");
      expect(wfText).toContain("[COMPLETED]");
      expect(wfText).toContain("[CHECKPOINT]");
      expect(wfText).toContain("$0.1450");

      // Live task graph update updates the dashboard
      hostClient.taskGraphHandle?.emit({
        nodes: [
          ...makeBaseGraph().nodes,
          {
            id: "step-pending",
            parentId: "wf-1",
            kind: "workflow",
            label: "post-check",
            status: "pending",
            startedAt: 1_700_000_003_000,
          },
        ],
      });
      expect(terminal.getVisibleText()).toContain("post-check");
      expect(terminal.getVisibleText()).toContain("[PENDING]");

      // Navigate down to `step-cp` (index 2: deploy-pipeline -> run-lint -> approve-release) and press Enter
      terminal.sendInput("\x1b[B");
      terminal.sendInput("\x1b[B");
      terminal.sendInput("\r");
      await flushAsync();

      // Should have returned to Main Chat and opened CheckpointModal
      expect(app.getMode()).toBe("main");
      expect(app.getActiveOverlayKind()).toBe("checkpoint-modal");
      const modalText = terminal.getVisibleText();
      expect(modalText).toContain("Checkpoint Review");
      expect(modalText).toContain("approve-release");

      // Approve the checkpoint
      terminal.sendInput("a");
      await flushAsync();
      expect(hostClient.resolvedCheckpoints).toEqual([
        { runId: "wf-1", stepKey: "approve-release", decision: "approve" },
      ]);

      // Re-open via /workflow command and dismiss cleanly with Esc
      await app.submitInput("/workflow");
      await flushAsync();
      expect(app.getMode()).toBe("alt");
      terminal.clearOutput();
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      expect(app.getMode()).toBe("main");
      expect(terminal.getOutput()).toContain(ALT_SCREEN_EXIT);
    } finally {
      app.stop();
    }
  });

  it("opens AgentsDashboard via Ctrl+A and /agents, supports steer (s), Esc cancel, stop (x), and retry (r)", async () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 110, rows: 32 });
    const convId = 1 as ConversationId;
    const msg: Message = { role: "user", content: "hi", timestamp: Date.now() };
    const hostClient = new DashboardTestHostClient(
      makeBaseStatus(),
      makeBaseGraph(),
      { conversationId: convId, entries: [{ id: 1 as EntryId, message: msg }], nestedTools: [] },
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
      // Ctrl+A opens AgentsDashboard
      terminal.sendInput("\x01");
      await flushAsync();
      expect(app.getMode()).toBe("alt");

      const agentsText = terminal.getVisibleText();
      expect(agentsText).toContain("Subagents Inspector");
      expect(agentsText).toContain("scout-inspector");
      expect(agentsText).toContain("role=scout");
      expect(agentsText).toContain("verifier-runner");

      // Press 's' to enter steer input, then Esc cancels steer WITHOUT exiting dashboard
      terminal.sendInput("s");
      expect(terminal.getVisibleText()).toContain("Steer message>");
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      expect(app.getMode()).toBe("alt");
      expect(terminal.getVisibleText()).toContain("Steer input cancelled.");

      // Press 's' again, type steering message, press Enter -> host.steerSubagent
      terminal.sendInput("s");
      terminal.sendInput("Focus on packages/cli only");
      terminal.sendInput("\r");
      await flushAsync();
      expect(hostClient.steeredSubagents).toEqual([
        { id: "sub-2", msg: "Focus on packages/cli only" },
      ]);

      // Press 'x' to stop selected subagent
      terminal.sendInput("x");
      await flushAsync();
      expect(hostClient.stoppedSubagents).toEqual(["sub-2"]);

      // Move down to failed subagent `sub-3` and press 'r' to retry
      terminal.sendInput("\x1b[B");
      terminal.sendInput("r");
      await flushAsync();
      expect(hostClient.retriedSubagents).toEqual(["sub-3"]);

      // Esc exits dashboard back to Main Chat
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      expect(app.getMode()).toBe("main");

      // `/subagents` command also opens AgentsDashboard
      await app.submitInput("/subagents");
      await flushAsync();
      expect(app.getMode()).toBe("alt");
      expect(terminal.getVisibleText()).toContain("Subagents Inspector");
    } finally {
      app.stop();
    }
  });

  it("opens ContextInspectorDashboard via /preview-context, displays tokens, bars, cache boundary, and scrolls", async () => {
    const piHome = makeTempPiHome();
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 });
    const convId = 7 as ConversationId;
    const msg: Message = { role: "user", content: "hi", timestamp: Date.now() };
    const manySections = Array.from({ length: 18 }, (_, i) => ({
      name: `section_${String(i + 1).padStart(2, "0")}`,
      tokens: 100 + i * 25,
      cacheable: i < 4,
    }));
    const hostClient = new DashboardTestHostClient(
      makeBaseStatus(),
      { nodes: [] },
      { conversationId: convId, entries: [{ id: 1 as EntryId, message: msg }], nestedTools: [] },
      manySections,
    );
    hostClient.contextPreviewResult = {
      ...hostClient.contextPreviewResult,
      cacheBoundarySectionIndex: 4,
    };

    const app = new HarsiTuiApp({
      piHome,
      terminal,
      hostClient,
      conversationId: convId,
      watchConfig: false,
    });

    app.start();
    try {
      await app.submitInput("/preview-context");
      await flushAsync();

      expect(app.getMode()).toBe("alt");
      expect(hostClient.previewCalls).toContain(convId);

      const firstView = terminal.getVisibleText();
      expect(firstView).toContain("Context Inspector");
      expect(firstView).toContain("section_01");
      expect(firstView).toContain("CACHE BOUNDARY");

      // Scroll down via PgDn / Down arrow to reveal later sections
      terminal.sendInput("\x1b[6~");
      await flushAsync();
      const scrolledView = terminal.getVisibleText();
      expect(scrolledView).toContain("section_18");

      // Esc returns to Main Chat
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      expect(app.getMode()).toBe("main");
    } finally {
      app.stop();
    }
  });

  it("opens SimInspectorDashboard via /sim and /harness diff, renders colorized diff & outcome badges, supports undo (u) and pause (p)", async () => {
    const piHome = makeTempPiHome();
    const themePath = resolveThemeFilePath(piHome);
    mkdirSync(path.dirname(themePath), { recursive: true });
    writeFileSync(
      themePath,
      JSON.stringify({
        name: "diff-test-theme",
        vars: {
          addColor: "#00dd55",
          delColor: "#ff3344",
        },
        roles: {
          diffAdd: "addColor",
          diffDel: "delColor",
        },
      }),
      "utf8",
    );

    const terminal = new VirtualTerminal({ columns: 115, rows: 34 });
    const convId = 1 as ConversationId;
    const msg: Message = { role: "user", content: "hi", timestamp: Date.now() };
    const hostClient = new DashboardTestHostClient(
      makeBaseStatus(),
      { nodes: [] },
      { conversationId: convId, entries: [{ id: 1 as EntryId, message: msg }], nestedTools: [] },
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
      await app.submitInput("/sim");
      await flushAsync();

      expect(app.getMode()).toBe("alt");
      const rawOut = terminal.getOutput();
      // diffAdd (#00dd55 -> 0;221;85) and diffDel (#ff3344 -> 255;51;68) truecolor sequences
      expect(rawOut).toContain("\x1b[38;2;0;221;85m");
      expect(rawOut).toContain("\x1b[38;2;255;51;68m");

      const visible = terminal.getVisibleText();
      expect(visible).toContain("SIM & Harness Diff Inspector");
      expect(visible).toContain("rc-harness-lint");
      expect(visible).toContain("rc-repl-timeout");
      expect(visible).toContain("[promoted]");
      expect(visible).toContain("[canary_warning]");
      expect(visible).toContain("[rejected]");
      expect(visible).toContain("+Always verify tests after edits.");

      // Press 'p' to toggle RSI pause
      terminal.sendInput("p");
      await flushAsync();
      expect(hostClient.pausedStates).toEqual([true]);
      expect(terminal.getVisibleText()).toContain("RSI Status: PAUSED");

      // Press 'u' to undo last harness edit
      terminal.sendInput("u");
      await flushAsync();
      expect(hostClient.undoCalls).toEqual([true]);
      expect(terminal.getVisibleText()).toContain("[reverted]");

      // Esc returns to Main Chat, and `/harness diff` opens the same dashboard
      terminal.sendInput("\x1b");
      app.flushPendingInput();
      expect(app.getMode()).toBe("main");

      await app.submitInput("/harness diff");
      await flushAsync();
      expect(app.getMode()).toBe("alt");
      expect(terminal.getVisibleText()).toContain("SIM & Harness Diff Inspector");
    } finally {
      app.stop();
    }
  });
});
