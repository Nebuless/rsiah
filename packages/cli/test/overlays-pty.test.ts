import { mkdtempSync, rmSync } from "node:fs";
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
  CustomProviderDrawer,
  HarsiTuiApp,
  VirtualTerminal,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempPiHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harsi-overlays-pty-test-"));
  tempDirs.push(dir);
  return dir;
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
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

class TestHostClient implements HarsiHostClient {
  statusHandle: MockWatchHandle<HostStatusSnapshot> | undefined;
  taskGraphHandle: MockWatchHandle<HostTaskGraphSnapshot> | undefined;
  conversationHandle: MockWatchHandle<HostConversationUpdate> | undefined;

  switchedModels: string[] = [];
  switchedRoles: string[] = [];
  resolvedCheckpoints: Array<{
    runId: string;
    stepKey: string;
    decision: string;
  }> = [];
  providerCommands: CustomProviderCommand[] = [];
  skillCommands: SkillManagementCommand[] = [];
  submittedPrompts: string[] = [];

  constructor(
    private status: HostStatusSnapshot,
    private taskGraph: HostTaskGraphSnapshot,
    private readonly conversation: HostConversationUpdate,
  ) {}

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

  async submitPrompt(rawInput: string): Promise<void> {
    this.submittedPrompts.push(rawInput);
  }

  async switchModel(id: string): Promise<void> {
    this.switchedModels.push(id);
    this.status = {
      ...this.status,
      model: id,
    };
    this.statusHandle?.emit(this.status);
  }

  async switchRole(name: string): Promise<void> {
    this.switchedRoles.push(name);
    this.status = {
      ...this.status,
      role: name,
    };
    this.statusHandle?.emit(this.status);
  }

  async resolveCheckpoint(
    runId: string,
    stepKey: string,
    decision: "approve" | "reject" | "edit",
  ): Promise<void> {
    this.resolvedCheckpoints.push({ runId, stepKey, decision });
    const baseGraph = this.taskGraphHandle?.value ?? this.taskGraph;
    this.taskGraph = {
      nodes: baseGraph.nodes.map((node) => {
        if (
          node.metadata?.runId === runId &&
          node.metadata?.stepKey === stepKey
        ) {
          return {
            ...node,
            status: decision === "reject" ? "failed" : "completed",
          };
        }
        return node;
      }),
    };
    this.taskGraphHandle?.emit(this.taskGraph);
  }

  async steerSubagent(): Promise<void> {}
  async stopSubagent(): Promise<void> {}
  async retrySubagent(): Promise<void> {}
  async getHarnessDiff(): Promise<string> {
    return "";
  }
  async undoLastHarnessEdit(): Promise<void> {}
  async setRsiPaused(): Promise<void> {}
  async previewContext(convId: ConversationId): Promise<ContextPreviewResult> {
    return {
      conversationId: convId,
      sections: [],
      cacheBoundarySectionIndex: 0,
      totalTokens: 0,
    };
  }
  async listSimRecords(): Promise<readonly SimRecordSummary[]> {
    return [];
  }
  async getAutocompleteIndex(): Promise<AutocompleteIndex> {
    return {
      commands: ["/harness diff", "/model", "/role"],
      workflows: ["code-review"],
      skills: ["repo-audit"],
      roles: ["coder", "architect", "reviewer"],
      workspaceFiles: ["README.md"],
      engramTopics: ["tui-architecture"],
    };
  }
  async manageCustomProviders(
    command: CustomProviderCommand,
  ): Promise<Readonly<Record<string, unknown>>> {
    this.providerCommands.push(command);
    if (command.action === "list") {
      return {
        providers: [
          {
            slug: "local-gw",
            name: "Local Gateway",
            protocol: "openai-completions",
            baseUrl: "http://127.0.0.1:4000/v1",
            authMode: "api_key",
            models: [{ id: "local-coder" }],
          },
        ],
        hasSecretBySlug: { "local-gw": false },
      };
    }
    return { ok: true };
  }
  async manageSkills(
    command: SkillManagementCommand,
  ): Promise<Readonly<Record<string, unknown>>> {
    this.skillCommands.push(command);
    if (command.action === "list") {
      return {
        skills: [
          {
            slug: "repo-audit",
            name: "Repo Audit",
            description: "Audit repository health",
            source: "project",
            enabled: true,
            path: "/repo/.pi/skills/repo-audit/SKILL.md",
          },
        ],
      };
    }
    if (command.action === "inspect") {
      return {
        found: true,
        slug: command.slug,
        path: "/repo/.pi/skills/repo-audit/SKILL.md",
        content: "# Repo Audit\nInspect files.",
      };
    }
    return { ok: true };
  }
  async runOAuthLogin(): Promise<void> {}
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createAppHarness(taskGraph: HostTaskGraphSnapshot = { nodes: [] }) {
  const piHome = makeTempPiHome();
  const terminal = new VirtualTerminal({ columns: 120, rows: 36 });
  const convId = 1 as ConversationId;
  const userMsg: Message = {
    role: "user",
    content: "Ready.",
    timestamp: Date.now(),
  };
  const hostClient = new TestHostClient(
    {
      role: "coder",
      model: "anthropic/claude-sonnet-4",
      modelProfile: "frontier",
      harnessSha: "1234abc",
      sessionOverlayCount: 0,
      sandboxMode: "enforced",
      rsiPaused: false,
      usageUsd: 0.02,
      contextTokens: 1200,
      diagnostics: [],
    },
    taskGraph,
    {
      conversationId: convId,
      entries: [{ id: 1 as EntryId, message: userMsg }],
      nestedTools: [],
    },
  );

  const app = new HarsiTuiApp({
    piHome,
    terminal,
    hostClient,
    conversationId: convId,
    watchConfig: false,
  });

  return { app, terminal, hostClient };
}

describe("HarsiTuiApp overlays and drawers PTY integration", () => {
  it("routes Ctrl+P, Ctrl+M, Ctrl+R, Ctrl+A, and Esc via KeymapScope='overlay' with single active overlay lifecycle", async () => {
    const { app, terminal, hostClient } = createAppHarness();
    app.start();
    try {
      await flushAsync();

      // Ctrl+P opens CommandPaletteOverlay
      terminal.sendInput("\x10");
      expect(app.getActiveOverlayKind()).toBe("command-palette");
      expect(app.mainScreen.hasOverlay()).toBe(true);
      expect(terminal.getVisibleText()).toContain("Command Palette");

      // Esc dismisses CommandPaletteOverlay
      terminal.sendInput("\x1b");
      expect(app.getActiveOverlayKind()).toBeUndefined();
      expect(app.mainScreen.hasOverlay()).toBe(false);

      // Ctrl+M (Kitty CSI-u) opens ModelSwitcherOverlay, while Enter ('\r') is NOT intercepted as Ctrl+M
      terminal.sendInput("\x1b[109;5u");
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("model-switcher");
      expect(terminal.getVisibleText()).toContain("Switch Model");

      // Move down and press Enter -> switches model and closes overlay
      terminal.sendInput("\x1b[B");
      terminal.sendInput("\r");
      await flushAsync();
      expect(hostClient.switchedModels.length).toBe(1);
      expect(app.getActiveOverlayKind()).toBeUndefined();

      // Ctrl+R opens RoleSwitcherOverlay
      terminal.sendInput("\x12");
      expect(app.getActiveOverlayKind()).toBe("role-switcher");
      expect(terminal.getVisibleText()).toContain("Switch Role");

      // Switch directly to CustomProviderDrawer -> single active overlay replaces previous
      app.openCustomProviderDrawer();
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("custom-provider");
      const drawer = app.getActiveOverlayComponent() as CustomProviderDrawer;
      expect(drawer).toBeInstanceOf(CustomProviderDrawer);

      // Type a secret in add-provider form, verify non-leakage in VirtualTerminal
      terminal.sendInput("a");
      terminal.sendInput("\t"); // baseUrl
      terminal.sendInput("\t"); // protocol
      terminal.sendInput("\t"); // authMode
      terminal.sendInput("\t"); // apiKey
      const secret = "sk-pty-secret-never-render";
      for (const ch of secret) {
        terminal.sendInput(ch);
      }
      const ptyText = terminal.getVisibleText();
      expect(ptyText).toContain("•".repeat(secret.length));
      expect(ptyText).not.toContain(secret);

      // Switching overlay with Ctrl+K (palette.open) disposes CustomProviderDrawer and wipes secret buffer
      terminal.sendInput("\x0b");
      expect(app.getActiveOverlayKind()).toBe("command-palette");
      expect(drawer.getMaskedSecret()).toBe("");
    } finally {
      app.stop();
    }
  });

  it("syncs StatusFooter pending checkpoint badge via watchTaskGraph and resolves checkpoints in CheckpointModal", async () => {
    const { app, terminal, hostClient } = createAppHarness();
    app.start();
    try {
      await flushAsync();
      expect(terminal.getVisibleText()).not.toContain("CHECKPOINT");

      // Emit 2 waiting checkpoints via watchTaskGraph
      hostClient.taskGraphHandle?.emit({
        nodes: [
          {
            id: "run-a:step-1",
            kind: "checkpoint",
            label: "Approve Tier-2 prompt tweak",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
            metadata: {
              runId: "run-a",
              stepKey: "step-1",
              tier: 2,
              scoreDelta: 0.2,
              gatePassed: true,
              diff: "-old line\n+new line",
            },
          },
          {
            id: "run-b:step-2",
            kind: "checkpoint",
            label: "Approve Tier-2 role tweak",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
            metadata: {
              runId: "run-b",
              stepKey: "step-2",
              tier: 2,
            },
          },
        ],
      });

      expect(terminal.getVisibleText()).toContain("CHECKPOINTS (2) [Ctrl+A]");

      // Open CheckpointModal with Ctrl+A
      terminal.sendInput("\x01");
      expect(app.getActiveOverlayKind()).toBe("checkpoint-modal");
      const modalText = terminal.getVisibleText();
      expect(modalText).toContain("Approve Tier-2 prompt tweak");
      expect(modalText).toContain("+new line");

      // Approve first checkpoint -> badge updates to CHECKPOINT [Ctrl+A]
      terminal.sendInput("a");
      await flushAsync();
      expect(hostClient.resolvedCheckpoints).toContainEqual({
        runId: "run-a",
        stepKey: "step-1",
        decision: "approve",
      });
      expect(terminal.getVisibleText()).toContain("CHECKPOINT [Ctrl+A]");

      // Defer second checkpoint -> closes modal, badge remains visible
      terminal.sendInput("d");
      expect(app.getActiveOverlayKind()).toBeUndefined();
      expect(terminal.getVisibleText()).toContain("CHECKPOINT [Ctrl+A]");
    } finally {
      app.stop();
    }
  });

  it("wires CommandDispatcher openOverlay/openDrawer hooks to real components and inserts /skill:<slug> into EditorBar", async () => {
    const { app, terminal } = createAppHarness();
    app.start();
    try {
      await flushAsync();

      await app.submitInput("/model");
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("model-switcher");
      terminal.sendInput("\x1b");

      await app.submitInput("/role");
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("role-switcher");
      terminal.sendInput("\x1b");

      await app.submitInput("/custom-provider");
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("custom-provider");
      expect(terminal.getVisibleText()).toContain("local-gw");
      terminal.sendInput("\x1b");

      await app.submitInput("/skills");
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("skills");
      const skillsText = terminal.getVisibleText();
      expect(skillsText).toContain("[P]");
      expect(skillsText).toContain("/skill:repo-audit");

      // Insert skill into EditorBar with 'i'
      terminal.sendInput("i");
      expect(app.getActiveOverlayKind()).toBeUndefined();
      expect(app.getEditorBar().getText()).toContain("/skill:repo-audit");
    } finally {
      app.stop();
    }
  });
});
