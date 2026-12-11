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
      commands: ["/harness diff", "/model", "/reasoning", "/role", "/skills"],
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

function createAppHarness(
  options: {
    readonly taskGraph?: HostTaskGraphSnapshot;
    readonly piHome?: string;
    readonly workspaceRoot?: string;
  } = {},
) {
  const piHome = options.piHome ?? makeTempPiHome();
  const taskGraph = options.taskGraph ?? { nodes: [] };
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
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    terminal,
    hostClient,
    conversationId: convId,
    watchConfig: false,
  });

  return { app, terminal, hostClient, piHome };
}

describe("HarsiTuiApp overlays and drawers PTY integration", () => {
  it("routes Ctrl+P, Ctrl+M, Ctrl+R, Ctrl+K, and Esc via KeymapScope='overlay' with single active overlay lifecycle", async () => {
    const { app, terminal, hostClient } = createAppHarness();
    app.start();
    try {
      await flushAsync();

      // Ctrl+P opens CommandPaletteOverlay
      terminal.sendInput("\x10");
      expect(app.getActiveOverlayKind()).toBe("command-palette");
      expect(app.mainScreen.hasOverlay()).toBe(true);
      expect(terminal.getVisibleText()).toContain("Command Palette");

      // Fuzzy-search built-in and custom models in CommandPaletteOverlay
      for (const ch of "haiku") {
        terminal.sendInput(ch);
      }
      expect(terminal.getVisibleText()).toContain("/model anthropic/claude-haiku-4-5");
      for (let i = 0; i < "haiku".length; i++) {
        terminal.sendInput("\x7f");
      }
      for (const ch of "local-gw") {
        terminal.sendInput(ch);
      }
      expect(terminal.getVisibleText()).toContain("/model custom.local-gw/local-coder");

      // Execute fuzzy-matched model entry via Enter -> switches model and closes palette
      terminal.sendInput("\r");
      await flushAsync();
      expect(hostClient.switchedModels).toContain("custom.local-gw/local-coder");
      expect(app.getActiveOverlayKind()).toBeUndefined();

      // Reopen CommandPaletteOverlay and execute /model -> ModelSwitcherOverlay stays open
      terminal.sendInput("\x10");
      expect(app.getActiveOverlayKind()).toBe("command-palette");
      for (const ch of "/model") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\r");
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("model-switcher");
      expect(terminal.getVisibleText()).toContain("Switch Model");

      // Esc dismisses ModelSwitcherOverlay
      terminal.sendInput("\x1b");
      app.flushPendingInput();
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
      expect(hostClient.switchedModels.length).toBe(2);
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

      // Switching overlay with Ctrl+P (palette.open) disposes CustomProviderDrawer and wipes secret buffer
      terminal.sendInput("\x10");
      expect(app.getActiveOverlayKind()).toBe("command-palette");
      expect(drawer.getMaskedSecret()).toBe("");
    } finally {
      app.stop();
    }
  });

  it("discovers global and trusted project roles from disk when opening RoleSwitcherOverlay in HarsiTuiApp", async () => {
    const piHome = makeTempPiHome();
    const workspaceRoot = makeTempPiHome();

    const globalRolesDir = path.join(piHome, "harness", "roles");
    const projectRolesDir = path.join(workspaceRoot, ".pi", "harness", "roles");
    mkdirSync(globalRolesDir, { recursive: true });
    mkdirSync(projectRolesDir, { recursive: true });

    writeFileSync(
      path.join(globalRolesDir, "global-auditor.md"),
      [
        "---",
        "name: global-auditor",
        "description: Global read-only auditor",
        "readOnly: true",
        "tools: ['!*', 'read', 'grep']",
        "---",
        "Audit carefully.",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      path.join(projectRolesDir, "proj-planner.md"),
      [
        "---",
        "name: proj-planner",
        "description: Trusted project planner",
        "readOnly: false",
        "tools: ['read', 'write']",
        "---",
        "Plan changes.",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      path.join(piHome, "trusted-projects.json"),
      JSON.stringify({ trustedPaths: [workspaceRoot] }),
      "utf8",
    );

    const { app, terminal, hostClient } = createAppHarness({
      piHome,
      workspaceRoot,
    });
    app.start();
    try {
      await flushAsync();

      terminal.sendInput("\x12"); // Ctrl+R
      for (let i = 0; i < 20; i += 1) {
        await flushAsync();
        if (terminal.getVisibleText().includes("global-auditor")) {
          break;
        }
      }
      expect(app.getActiveOverlayKind()).toBe("role-switcher");

      const text = terminal.getVisibleText();
      expect(text).toContain("global-auditor");
      expect(text).toContain("proj-planner");

      for (const ch of "proj-planner") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\r");
      await flushAsync();
      expect(hostClient.switchedRoles).toContain("proj-planner");
      expect(app.getStatus().role).toBe("proj-planner");
      expect(app.getActiveOverlayKind()).toBeUndefined();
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

      expect(terminal.getVisibleText()).toContain("CHECKPOINTS (2) [Ctrl+K]");

      // Open CheckpointModal with Ctrl+K
      terminal.sendInput("\x0b");
      expect(app.getActiveOverlayKind()).toBe("checkpoint-modal");
      const modalText = terminal.getVisibleText();
      expect(modalText).toContain("Approve Tier-2 prompt tweak");
      expect(modalText).toContain("+new line");

      // Approve first checkpoint -> CheckpointModal remains open for second checkpoint, badge updates to CHECKPOINT [Ctrl+K]
      terminal.sendInput("a");
      await flushAsync();
      expect(hostClient.resolvedCheckpoints).toContainEqual({
        runId: "run-a",
        stepKey: "step-1",
        decision: "approve",
      });
      expect(app.getActiveOverlayKind()).toBe("checkpoint-modal");
      const afterApproveText = terminal.getVisibleText();
      expect(afterApproveText).toContain("CHECKPOINT [Ctrl+K]");
      expect(afterApproveText).toContain("Approve Tier-2 role tweak");

      // Defer second checkpoint -> closes modal, badge remains visible
      terminal.sendInput("d");
      expect(app.getActiveOverlayKind()).toBeUndefined();
      expect(terminal.getVisibleText()).toContain("CHECKPOINT [Ctrl+K]");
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
      app.flushPendingInput();

      await app.submitInput("/role");
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("role-switcher");
      terminal.sendInput("\x1b");
      app.flushPendingInput();

      await app.submitInput("/custom-provider");
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBe("custom-provider");
      expect(terminal.getVisibleText()).toContain("local-gw");
      terminal.sendInput("\x1b");
      app.flushPendingInput();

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

  it("supports staged Tab argument completion and Enter execution in Command Palette", async () => {
    const { app, terminal } = createAppHarness();
    const executed: string[] = [];
    app.submitInput = async (raw: string) => {
      executed.push(raw);
      return { ok: true, kind: "command", parsed: { kind: "empty", rawInput: raw } };
    };
    app.start();
    try {
      await flushAsync();

      // 1. /reasoning -> Tab -> shows thinking levels -> filter 'hi' -> Tab -> Enter
      terminal.sendInput("\x10"); // Ctrl+P
      expect(app.getActiveOverlayKind()).toBe("command-palette");
      for (const ch of "reas") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t"); // Tab completes `/reasoning `
      const reasoningScreen = terminal.getVisibleText();
      expect(reasoningScreen).toContain("> /reasoning ");
      expect(reasoningScreen).toContain("high");
      expect(reasoningScreen).toContain("xhigh");
      for (const ch of "hi") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t"); // Tab completes `/reasoning high`
      expect(terminal.getVisibleText()).toContain("> /reasoning high");
      terminal.sendInput("\r"); // Enter executes
      await flushAsync();
      expect(app.getActiveOverlayKind()).toBeUndefined();
      expect(executed[executed.length - 1]).toBe("/reasoning high");

      // 2. Two-stage /skills -> Tab -> preview -> Tab -> skill slug -> Enter
      terminal.sendInput("\x10");
      for (const ch of "/skills") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t"); // -> `/skills `
      expect(terminal.getVisibleText()).toContain("preview");
      for (const ch of "prev") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t"); // -> `/skills preview `
      expect(terminal.getVisibleText()).toContain("repo-audit");
      terminal.sendInput("\r"); // executes `/skills preview repo-audit`
      await flushAsync();
      expect(executed[executed.length - 1]).toBe("/skills preview repo-audit");

      // 3. /skill:repo-audit -> Tab -> type free-text prompt -> Enter executes full composed skill
      terminal.sendInput("\x10");
      for (const ch of "repo-audit") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t"); // -> `/skill:repo-audit `
      expect(terminal.getVisibleText()).toContain("-> (chain another skill)");
      for (const ch of "inspect auth") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\r");
      await flushAsync();
      expect(executed[executed.length - 1]).toBe(
        "/skill:repo-audit inspect auth",
      );
    } finally {
      app.stop();
    }
  });

  it("auto-advances staged Tab argument completion in the composer EditorBar", async () => {
    const { app, terminal } = createAppHarness();
    const submitted: string[] = [];
    app.submitInput = async (raw: string) => {
      submitted.push(raw);
      return { ok: true, kind: "command", parsed: { kind: "empty", rawInput: raw } };
    };
    app.start();
    try {
      await flushAsync();

      // 1. Type `/reas` in composer -> Tab auto-opens reasoning levels -> filter `hi` -> Tab -> Enter
      for (const ch of "/reas") {
        terminal.sendInput(ch);
      }
      expect(app.getEditorBar().isAutocompleteOpen()).toBe(true);
      terminal.sendInput("\t"); // completes `/reasoning ` AND auto-opens level options
      expect(app.getEditorBar().getText()).toBe("/reasoning ");
      expect(app.getEditorBar().isAutocompleteOpen()).toBe(true);
      expect(
        app.getEditorBar().getAutocompleteItems().map((i) => i.value),
      ).toContain("high");
      for (const ch of "hi") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t"); // completes `/reasoning high ` and closes popup (terminal arg)
      expect(app.getEditorBar().getText().trim()).toBe("/reasoning high");
      expect(app.getEditorBar().isAutocompleteOpen()).toBe(false);
      terminal.sendInput("\r");
      await flushAsync();
      expect(submitted[submitted.length - 1]?.trim()).toBe("/reasoning high");

      // 2. Two-stage `/skills` -> Tab -> `preview` -> Tab -> auto-opens skill slugs -> Tab -> Enter
      for (const ch of "/skills") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t"); // -> `/skills ` with subcommands open
      expect(app.getEditorBar().isAutocompleteOpen()).toBe(true);
      expect(
        app.getEditorBar().getAutocompleteItems().map((i) => i.value),
      ).toContain("preview");
      for (const ch of "prev") {
        terminal.sendInput(ch);
      }
      terminal.sendInput("\t"); // -> `/skills preview ` with skill slugs auto-opened
      expect(app.getEditorBar().getText()).toBe("/skills preview ");
      expect(app.getEditorBar().isAutocompleteOpen()).toBe(true);
      expect(
        app.getEditorBar().getAutocompleteItems().map((i) => i.value),
      ).toContain("repo-audit");
      terminal.sendInput("\t");
      expect(app.getEditorBar().getText().trim()).toBe("/skills preview repo-audit");
      terminal.sendInput("\r");
      await flushAsync();
      expect(submitted[submitted.length - 1]?.trim()).toBe(
        "/skills preview repo-audit",
      );

      // 3. Skill chaining in composer: `/skill:repo-audit -> ` + Tab offers next skills
      app.getEditorBar().setText("/skill:repo-audit -> ");
      terminal.sendInput("\t");
      expect(app.getEditorBar().isAutocompleteOpen()).toBe(true);
      expect(
        app.getEditorBar().getAutocompleteItems().map((i) => i.value),
      ).toContain("/skill:repo-audit");
    } finally {
      app.stop();
    }
  });
});
