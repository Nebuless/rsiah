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
import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_THEMES,
  CheckpointModal,
  CommandPaletteOverlay,
  ModelSwitcherOverlay,
  RoleSwitcherOverlay,
  TuiSlotRegistry,
  compileTheme,
  type CommandPaletteItem,
} from "../src/index.js";

function makeStubWatch<T>(value: T): WatchHandle<T> {
  return {
    value,
    closed: Promise.resolve({ kind: "stopped" } satisfies WatchEnd),
    start() {},
    async stop() {
      return { kind: "stopped" };
    },
  };
}

function createSpyHostClient(): {
  client: HarsiHostClient;
  switchModelCalls: string[];
  switchRoleCalls: string[];
  resolveCheckpointCalls: Array<{
    runId: string;
    stepKey: string;
    decision: string;
    editedPayload?: unknown;
  }>;
} {
  const switchModelCalls: string[] = [];
  const switchRoleCalls: string[] = [];
  const resolveCheckpointCalls: Array<{
    runId: string;
    stepKey: string;
    decision: string;
    editedPayload?: unknown;
  }> = [];

  const client: HarsiHostClient = {
    watchConversation: (_id: ConversationId, _cb) =>
      makeStubWatch<HostConversationUpdate>({
        conversationId: 1 as ConversationId,
        entries: [],
        nestedTools: [],
      }),
    watchTaskGraph: (_cb) => makeStubWatch<HostTaskGraphSnapshot>({ nodes: [] }),
    watchStatus: (_cb) =>
      makeStubWatch<HostStatusSnapshot>({
        role: "coder",
        model: "anthropic/claude-sonnet-4",
        modelProfile: "frontier",
        harnessSha: "abc1234",
        sessionOverlayCount: 0,
        sandboxMode: "enforced",
        rsiPaused: false,
        usageUsd: 0,
        contextTokens: 0,
        diagnostics: [],
      }),
    async submitPrompt() {},
    async switchModel(id: string) {
      switchModelCalls.push(id);
    },
    async switchRole(name: string) {
      switchRoleCalls.push(name);
    },
    async resolveCheckpoint(runId, stepKey, decision, options) {
      resolveCheckpointCalls.push({
        runId,
        stepKey,
        decision,
        ...(options?.editedPayload !== undefined
          ? { editedPayload: options.editedPayload }
          : {}),
      });
    },
    async steerSubagent() {},
    async stopSubagent() {},
    async retrySubagent() {},
    async getHarnessDiff() {
      return "";
    },
    async undoLastHarnessEdit() {},
    async setRsiPaused() {},
    async previewContext(convId: ConversationId): Promise<ContextPreviewResult> {
      return {
        conversationId: convId,
        sections: [],
        cacheBoundarySectionIndex: 0,
        totalTokens: 0,
      };
    },
    async listSimRecords(): Promise<readonly SimRecordSummary[]> {
      return [];
    },
    async getAutocompleteIndex(): Promise<AutocompleteIndex> {
      return {
        commands: [],
        workflows: [],
        skills: [],
        roles: [],
        workspaceFiles: [],
        engramTopics: [],
      };
    },
    async manageCustomProviders(_cmd: CustomProviderCommand) {
      return { providers: [], hasSecretBySlug: {} };
    },
    async manageSkills(_cmd: SkillManagementCommand) {
      return { skills: [] };
    },
    async runOAuthLogin() {},
  };

  return {
    client,
    switchModelCalls,
    switchRoleCalls,
    resolveCheckpointCalls,
  };
}

describe("CommandPaletteOverlay", () => {
  it("fuzzy filters commands, workflows, skills, and custom slot commands, selects on Enter, and dismisses on Esc", async () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const slots = new TuiSlotRegistry();
    slots.registerSlashCommand({
      name: "/custom-slot-cmd",
      description: "Slot command",
      execute: async () => {},
    });

    const events: string[] = [];
    const onExecute = vi.fn((_item: CommandPaletteItem) => {
      events.push("execute");
    });
    const onClose = vi.fn(() => {
      events.push("close");
    });

    const palette = new CommandPaletteOverlay({
      theme,
      slots,
      index: {
        commands: ["/harness diff"],
        workflows: ["code-review"],
        skills: ["repo-audit"],
        roles: ["architect"],
        workspaceFiles: [],
        engramTopics: [],
      },
      onExecute,
      onClose,
    });

    const labels = palette.getItems().map((item) => item.label);
    expect(labels).toContain("/pause-rsi");
    expect(labels).toContain("/resume-rsi");
    expect(labels).toContain("/preview-context");
    expect(labels).not.toContain("/rsi pause");
    expect(labels).not.toContain("/rsi resume");
    expect(labels).not.toContain("/context");

    const initialLines = palette.render(90).join("\n");
    expect(initialLines).toContain("Command Palette");
    expect(initialLines).toContain("/model");

    // Fuzzy-filter for custom slot command
    for (const ch of "custom-slot") {
      palette.handleInput(ch);
    }
    expect(palette.getFilteredItems()[0]?.label).toBe("/custom-slot-cmd");
    expect(palette.render(90).join("\n")).toContain("/custom-slot-cmd");

    // Clear query with backspaces, then filter to "repo-audit"
    for (let i = 0; i < "custom-slot".length; i++) {
      palette.handleInput("\x7f");
    }
    for (const ch of "repo-audit") {
      palette.handleInput(ch);
    }
    const filtered = palette.getFilteredItems();
    expect(filtered[0]?.label).toBe("/skill:repo-audit");

    // Press Enter to close first, then execute (so commands that open overlays stay open)
    palette.handleInput("\r");
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onExecute.mock.calls[0]?.[0]?.executeValue).toBe("/skill:repo-audit");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["close", "execute"]);

    // Press Esc to dismiss
    palette.handleInput("\x1b");
    palette.flushPendingInput();
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("ModelSwitcherOverlay", () => {
  it("renders Small/Frontier badges, switches model via hostClient on Enter, includes custom models, and dismisses on Esc", async () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const spy = createSpyHostClient();
    spy.client.manageCustomProviders = async () => ({
      providers: [
        {
          slug: "local-vllm",
          protocol: "openai-completions",
          baseUrl: "http://localhost:8000/v1",
          authMode: "none",
          models: [{ id: "qwen2.5-coder:32b" }],
        },
      ],
    });

    const onSelect = vi.fn();
    const onClose = vi.fn();
    const switcher = new ModelSwitcherOverlay({
      theme,
      hostClient: spy.client,
      currentModel: "anthropic/claude-sonnet-4",
      onSelect,
      onClose,
    });

    await switcher.refreshFromHost();
    const rendered = switcher.render(100).join("\n");
    expect(rendered).toContain("Switch Model");
    expect(rendered).toContain("[frontier]");
    expect(rendered).toContain("[small]");

    // Filter to local-vllm and select
    for (const ch of "local-vllm") {
      switcher.handleInput(ch);
    }
    expect(switcher.render(100).join("\n")).toContain(
      "custom.local-vllm/qwen2.5-coder:32b",
    );
    expect(switcher.getSelectedEntry()?.id).toBe("custom.local-vllm/qwen2.5-coder:32b");

    switcher.handleInput("\r");
    expect(spy.switchModelCalls).toEqual(["custom.local-vllm/qwen2.5-coder:32b"]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    switcher.handleInput("\x1b");
    switcher.flushPendingInput();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("includes discovered models from syncState alongside configured provider models", async () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const spy = createSpyHostClient();
    spy.client.manageCustomProviders = async () => ({
      config: {
        version: 1,
        providers: [
          {
            slug: "ollama-box",
            protocol: "openai-completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            authMode: "none",
            models: [],
          },
        ],
      },
      syncState: {
        version: 1,
        providers: {
          "custom.ollama-box": {
            syncedAt: Date.now(),
            discoveredModels: [
              { id: "qwen3-32b", contextWindow: 32768, cost: { input: 0.2, output: 0.6 } },
            ],
          },
        },
      },
    });

    const switcher = new ModelSwitcherOverlay({
      theme,
      hostClient: spy.client,
    });
    await switcher.refreshFromHost();
    const match = switcher.getEntries().find((e) => e.id === "custom.ollama-box/qwen3-32b");
    expect(match).toBeDefined();
    expect(match?.contextWindow).toBe(32768);
    expect(match?.costInput).toBe(0.2);
  });

  it("excludes unconfigured generic OpenAI/Anthropic models when baseModels is empty and renders pagination count", async () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const spy = createSpyHostClient();
    const discoveredModels = Array.from({ length: 15 }, (_, idx) => ({
      id: `crtx-model-${String(idx + 1).padStart(2, "0")}`,
    }));
    spy.client.manageCustomProviders = async () => ({
      config: {
        version: 1,
        providers: [
          {
            slug: "crtxi",
            protocol: "openai-completions",
            baseUrl: "https://crtxi.example.test/v1",
            authMode: "bearer",
            models: [],
          },
        ],
      },
      syncState: {
        version: 1,
        providers: {
          "custom.crtxi": {
            syncedAt: Date.now(),
            discoveredModels,
          },
        },
      },
    });

    const switcher = new ModelSwitcherOverlay({
      theme,
      hostClient: spy.client,
      baseModels: [],
      models: [],
    });
    await switcher.refreshFromHost();
    const ids = switcher.getEntries().map((e) => e.id);
    expect(ids).toHaveLength(15);
    expect(ids.every((id) => id.startsWith("custom.crtxi/"))).toBe(true);
    expect(ids.some((id) => id.startsWith("anthropic/") || id.startsWith("openai/"))).toBe(false);

    const rendered = switcher.render(100).join("\n");
    expect(rendered).toContain("15 available");
    expect(rendered).toContain("(1/15 models)");
  });
});

describe("RoleSwitcherOverlay", () => {
  it("displays built-in roles, read-only/tool permissions preview, switches role via hostClient, and dismisses on Esc", () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const spy = createSpyHostClient();
    const onSelect = vi.fn();
    const onClose = vi.fn();

    const switcher = new RoleSwitcherOverlay({
      theme,
      hostClient: spy.client,
      currentRole: "coder",
      onSelect,
      onClose,
    });

    const rendered = switcher.render(100).join("\n");
    expect(rendered).toContain("Switch Role");
    expect(rendered).toContain("developer");
    expect(rendered).toContain("reviewer");

    // Filter to reviewer (read-only role)
    for (const ch of "reviewer") {
      switcher.handleInput(ch);
    }
    const selected = switcher.getSelectedRole();
    expect(selected?.name).toBe("reviewer");
    const detailRendered = switcher.render(100).join("\n");
    expect(detailRendered).toContain("read-only");

    switcher.handleInput("\r");
    expect(spy.switchRoleCalls).toEqual(["reviewer"]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    switcher.handleInput("\x1b");
    switcher.flushPendingInput();
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("CheckpointModal", () => {
  it("renders Tier-2 scorecard diff and supports approve, reject, edit, and defer", async () => {
    const theme = compileTheme(BUILTIN_THEMES["harsi-midnight"], "truecolor");
    const spy = createSpyHostClient();
    const onDefer = vi.fn();
    const onClose = vi.fn();

    const modal = new CheckpointModal({
      theme,
      hostClient: spy.client,
      taskGraph: {
        nodes: [
          {
            id: "run-1:step-a",
            kind: "checkpoint",
            label: "Tier-2 edit: prompt policy",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
            metadata: {
              runId: "run-1",
              stepKey: "step-a",
              tier: 2,
              targetPath: "prompts/system.md",
              scoreDelta: 0.14,
              gatePassed: true,
              baseline: {
                gatePass: true,
                replErrorRate: 0.12,
                turns: 8,
                cost: 0.045,
              },
              candidate: {
                gatePass: true,
                replErrorRate: 0.03,
                turns: 6,
                cost: 0.032,
              },
              diff: "--- a/prompts/system.md\n+++ b/prompts/system.md\n-old rule\n+new rule",
              editableContent: "new rule",
            },
          },
          {
            id: "run-2:step-b",
            kind: "checkpoint",
            label: "Tier-2 edit: tool policy",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
            metadata: {
              runId: "run-2",
              stepKey: "step-b",
              tier: 2,
            },
          },
          {
            id: "run-3:step-c",
            kind: "checkpoint",
            label: "Tier-2 edit: memory policy",
            status: "waiting_checkpoint",
            startedAt: Date.now(),
            metadata: {
              runId: "run-3",
              stepKey: "step-c",
              tier: 2,
            },
          },
        ],
      },
      onDefer,
      onClose,
    });

    const rendered = modal.render(100).join("\n");
    expect(rendered).toContain("Tier-2");
    expect(rendered).toContain("delta-S=");
    expect(rendered).toContain("+0.140");
    expect(rendered).toContain("PASS");
    expect(rendered).toContain("replErrorRate:");
    expect(rendered).toContain("+new rule");
    expect(rendered).toContain("-old rule");

    // 1. Approve first checkpoint -> modal stays open with 2 remaining
    modal.handleInput("a");
    await Promise.resolve();
    expect(spy.resolveCheckpointCalls[0]).toEqual({
      runId: "run-1",
      stepKey: "step-a",
      decision: "approve",
    });
    expect(modal.getCheckpoints()).toHaveLength(2);
    expect(onClose).not.toHaveBeenCalled();

    // 2. Reject second checkpoint -> modal stays open with 1 remaining
    modal.handleInput("r");
    await Promise.resolve();
    expect(spy.resolveCheckpointCalls[1]).toEqual({
      runId: "run-2",
      stepKey: "step-b",
      decision: "reject",
    });
    expect(modal.getCheckpoints()).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();

    // 3. Edit third checkpoint (enter edit mode, append text, press Enter to submit)
    modal.handleInput("e");
    expect(modal.getMode()).toBe("edit");
    for (const ch of "patched-rule") {
      modal.handleInput(ch);
    }
    // Esc cancels edit mode back to decision mode without closing modal
    expect(modal.handleEscape()).toBe(true);
    expect(modal.getMode()).toBe("decision");

    // Enter edit mode again and submit
    modal.handleInput("e");
    for (const ch of "final-patch") {
      modal.handleInput(ch);
    }
    modal.handleInput("\r");
    await Promise.resolve();
    expect(spy.resolveCheckpointCalls[2]).toEqual({
      runId: "run-3",
      stepKey: "step-c",
      decision: "edit",
      editedPayload: { content: "final-patch" },
    });
    expect(modal.getCheckpoints()).toHaveLength(0);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 4. Defer when another checkpoint arrives via watchTaskGraph update
    modal.updateFromTaskGraph({
      nodes: [
        {
          id: "run-4:step-d",
          kind: "checkpoint",
          label: "Deferred check",
          status: "waiting_checkpoint",
          startedAt: Date.now(),
        },
      ],
    });
    expect(modal.getCheckpoints()).toHaveLength(1);
    modal.handleInput("d");
    expect(onDefer).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
  });
});
