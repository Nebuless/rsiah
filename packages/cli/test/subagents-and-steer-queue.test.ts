import { describe, expect, it, vi } from "vitest";
import type {
  AutocompleteIndex,
  ConversationId,
  HarsiHostClient,
  HostConversationUpdate,
  HostStatusSnapshot,
  HostTaskGraphSnapshot,
  QueuedPromptSummary,
} from "@harsi/core";
import { parseCommandInput } from "../src/commands/parser.js";
import { CommandDispatcher, type CommandViewOpenRequest } from "../src/commands/handlers.js";
import { TelemetryRailComponent } from "../src/components/telemetry-rail.js";
import { CommandPaletteOverlay } from "../src/overlays/command-palette.js";
import { HARSI_MIDNIGHT_THEME } from "../src/theme/defaults.js";
import { compileTheme } from "../src/theme/loader.js";
import { HarsiTuiApp } from "../src/app.js";
import { VirtualTerminal } from "../src/tui-adapter.js";

const DEFAULT_THEME = compileTheme(HARSI_MIDNIGHT_THEME);

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function createMockHost(options: {
  isWorking?: boolean;
  taskGraph?: HostTaskGraphSnapshot;
  autocomplete?: Partial<AutocompleteIndex>;
} = {}) {
  const queued: QueuedPromptSummary[] = [];
  const submitted: string[] = [];
  const steered: string[] = [];

  let statusSnapshot: HostStatusSnapshot = {
    role: "developer",
    model: "custom.crtxi-1/gpt-6.2-sol",
    modelProfile: "frontier",
    harnessSha: "abc1234",
    sessionOverlayCount: 0,
    sandboxMode: "enforced",
    rsiPaused: false,
    usageUsd: 0,
    contextTokens: 1200,
    diagnostics: [],
    thinkingLevel: "medium",
    queuedPromptCount: 0,
  };
  let statusCb: ((s: HostStatusSnapshot) => void) | undefined;

  const convSnapshot: HostConversationUpdate = {
    conversationId: 1 as ConversationId,
    entries: [],
    nestedTools: [],
    isWorking: options.isWorking ?? false,
  };
  const taskGraphSnapshot: HostTaskGraphSnapshot = options.taskGraph ?? {
    nodes: [],
  };

  const emitStatus = () => statusCb?.(statusSnapshot);

  const makeHandle = <T,>(getVal: () => T) => ({
    get value() {
      return getVal();
    },
    start: () => undefined,
    stop: () => undefined,
    closed: false,
  });

  const host: HarsiHostClient = {
    watchConversation: (_convId, onUpdate) => {
      onUpdate(convSnapshot);
      return makeHandle(() => convSnapshot) as never;
    },
    watchTaskGraph: (onUpdate) => {
      onUpdate(taskGraphSnapshot);
      return makeHandle(() => taskGraphSnapshot) as never;
    },
    watchStatus: (onUpdate) => {
      statusCb = onUpdate;
      onUpdate(statusSnapshot);
      return makeHandle(() => statusSnapshot) as never;
    },
    submitPrompt: vi.fn(async (rawInput: string) => {
      submitted.push(rawInput);
    }),
    steerActiveRun: vi.fn(async (message: string) => {
      steered.push(message);
    }),
    queuePrompt: vi.fn(async (rawInput: string) => {
      const id = `q_${queued.length + 1}`;
      queued.push({ id, text: rawInput, queuedAt: Date.now() });
      statusSnapshot = { ...statusSnapshot, queuedPromptCount: queued.length };
      emitStatus();
      return { id, position: queued.length };
    }),
    listQueuedPrompts: () => [...queued],
    clearQueuedPrompts: vi.fn(async () => {
      const n = queued.length;
      queued.length = 0;
      statusSnapshot = { ...statusSnapshot, queuedPromptCount: 0 };
      emitStatus();
      return n;
    }),
    switchModel: vi.fn(async () => {}),
    switchRole: vi.fn(async () => {}),
    setThinkingLevel: vi.fn(async (level) => {
      statusSnapshot = { ...statusSnapshot, thinkingLevel: level };
      emitStatus();
    }),
    resolveCheckpoint: vi.fn(async () => {}),
    steerSubagent: vi.fn(async () => {}),
    stopSubagent: vi.fn(async () => {}),
    retrySubagent: vi.fn(async () => {}),
    getHarnessDiff: vi.fn(async () => ""),
    undoLastHarnessEdit: vi.fn(async () => {}),
    setRsiPaused: vi.fn(async () => {}),
    previewContext: vi.fn(async () => ({
      conversationId: 1 as ConversationId,
      sections: [],
      cacheBoundarySectionIndex: -1,
      totalTokens: 0,
    })),
    listSimRecords: vi.fn(async () => []),
    getAutocompleteIndex: vi.fn(async () => ({
      commands: options.autocomplete?.commands ?? ["/role", "/model"],
      workflows: options.autocomplete?.workflows ?? [],
      skills: options.autocomplete?.skills ?? [],
      roles: options.autocomplete?.roles ?? ["developer", "scout", "reviewer"],
      workspaceFiles: options.autocomplete?.workspaceFiles ?? [],
      engramTopics: options.autocomplete?.engramTopics ?? [],
    })),
    manageCustomProviders: vi.fn(async () => ({ providers: [] })),
    manageSkills: vi.fn(async () => ({ skills: [] })),
    runOAuthLogin: vi.fn(async () => {}),
  };

  return { host, queued, submitted, steered };
}

describe("Subagents visibility, /wf aliases, full command discovery & Hermes steer/queue", () => {
  it("parses and dispatches /wf, /workflows, /agents, /subagents, /steer, and /queue", async () => {
    expect(parseCommandInput("/wf")).toMatchObject({ kind: "command", canonicalName: "/wf" });
    expect(parseCommandInput("/workflows")).toMatchObject({ kind: "command", canonicalName: "/workflows" });
    expect(parseCommandInput("/agents")).toMatchObject({ kind: "command", canonicalName: "/agents" });
    expect(parseCommandInput("/steer use ripgrep")).toMatchObject({
      kind: "command",
      canonicalName: "/steer",
      rawArgs: "use ripgrep",
    });
    expect(parseCommandInput("/queue clear")).toMatchObject({
      kind: "command",
      canonicalName: "/queue",
      args: ["clear"],
    });

    const { host, steered, queued } = createMockHost();
    const openedViews: CommandViewOpenRequest[] = [];
    const dispatcher = new CommandDispatcher({
      hostClient: host,
      getConversationId: () => 1 as ConversationId,
      viewHooks: {
        openDashboard: (req) => {
          openedViews.push(req);
        },
      },
    });

    const wfRes = await dispatcher.dispatch("/wf");
    expect(wfRes.ok).toBe(true);
    const workflowsRes = await dispatcher.dispatch("/workflows");
    expect(workflowsRes.ok).toBe(true);
    const agentsRes = await dispatcher.dispatch("/agents");
    expect(agentsRes.ok).toBe(true);
    expect(openedViews.map((v) => v.view)).toEqual(["workflow", "workflow", "agents"]);

    const steerRes = await dispatcher.dispatch("/steer switch to fast path");
    expect(steerRes.ok).toBe(true);
    expect(steered).toEqual(["switch to fast path"]);

    const queueAdd = await dispatcher.dispatch("/queue run the full test suite");
    expect(queueAdd.ok).toBe(true);
    expect(queued).toHaveLength(1);

    const queueList = await dispatcher.dispatch("/queue list");
    expect(queueList.ok).toBe(true);
    expect(queueList.message).toContain("Queued prompts (1)");

    const queueClear = await dispatcher.dispatch("/queue clear");
    expect(queueClear.ok).toBe(true);
    expect(queued).toHaveLength(0);
  });

  it("renders live subagents in the Telemetry Rail when taskGraph contains subagent nodes", () => {
    const rail = new TelemetryRailComponent({
      theme: DEFAULT_THEME,
      status: {
        role: "developer",
        model: "custom.crtxi-1/gpt-6.2-sol",
        modelProfile: "frontier",
        harnessSha: "abc1234",
        sessionOverlayCount: 0,
        sandboxMode: "enforced",
        rsiPaused: false,
        usageUsd: 0.01,
        contextTokens: 2500,
        diagnostics: [],
      },
      taskGraph: {
        nodes: [
          {
            id: "sub_1",
            kind: "subagent",
            label: "scout: inspect routes",
            status: "running",
            startedAt: Date.now(),
            metadata: { role: "scout" },
          },
          {
            id: "sub_2",
            kind: "subagent",
            label: "reviewer: check diff",
            status: "completed",
            startedAt: Date.now(),
            finishedAt: Date.now(),
            metadata: { role: "reviewer" },
          },
        ],
      },
    });

    const rendered = stripAnsi(rail.render(28).join("\n"));
    expect(rendered).toContain("SUBAGENTS (1/2)");
    expect(rendered).toContain("scout: inspect");
    expect(rendered).toContain("reviewer: check");
  });

  it("surfaces all built-in commands in CommandPaletteOverlay and HarsiTuiApp autocomplete", async () => {
    for (const cmd of ["/agents", "/workflows", "/wf", "/steer", "/queue"]) {
      const p = new CommandPaletteOverlay({
        theme: DEFAULT_THEME,
        onExecute: () => {},
        onClose: () => {},
      });
      for (const ch of cmd) {
        p.handleInput(ch);
      }
      const txt = stripAnsi(p.render(80).join("\n"));
      expect(txt).toContain(cmd);
    }

    const terminal = new VirtualTerminal({ columns: 120, rows: 36 });
    const { host } = createMockHost({
      autocomplete: { commands: ["/role", "/model"] },
    });
    const app = new HarsiTuiApp({
      terminal,
      hostClient: host,
      conversationId: 1 as ConversationId,
    });
    await app.start();
    try {
      const slashItems = app.autocomplete.queryPrefix("/");
      expect(slashItems.length).toBeGreaterThan(25);
      const values = new Set(slashItems.map((i) => i.value));
      for (const required of [
        "/agents",
        "/subagents",
        "/workflows",
        "/wf",
        "/steer",
        "/queue",
        "/reasoning",
        "/undo",
        "/sessions",
        "/new",
        "/sim",
      ]) {
        expect(values.has(required)).toBe(true);
      }
    } finally {
      await app.stop();
    }
  });

  it("allows slash commands while running and queues plain prompts via Hermes-style queue + steer", async () => {
    const terminal = new VirtualTerminal({ columns: 120, rows: 36 });
    const { host, submitted, queued, steered } = createMockHost({
      isWorking: true,
    });
    const app = new HarsiTuiApp({
      terminal,
      hostClient: host,
      conversationId: 1 as ConversationId,
    });
    await app.start();
    try {
      // 1. Plain prompt while agent is working -> queues via queuePrompt, NOT submitPrompt
      const queueRes = await app.submitInput("also check edge cases after this");
      expect(queueRes.ok).toBe(true);
      expect(submitted).toEqual([]);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.text).toBe("also check edge cases after this");

      // Composer dock should display [queue 1] and working steer/queue hint
      const screenText = stripAnsi(terminal.getOutput());
      expect(screenText).toContain("[queue 1]");
      expect(screenText).toContain("Enter queue · /steer");

      // 2. Slash commands still execute IMMEDIATELY while working
      const reasoningRes = await app.submitInput("/reasoning high");
      expect(reasoningRes.ok).toBe(true);
      expect(host.setThinkingLevel).toHaveBeenCalledWith("high");

      const steerRes = await app.submitInput("/steer focus on auth.ts first");
      expect(steerRes.ok).toBe(true);
      expect(steered).toEqual(["focus on auth.ts first"]);

      const wfRes = await app.submitInput("/wf");
      expect(wfRes.ok).toBe(true);
      expect(app.getMode()).toBe("alt");
      app.exitAltScreen();

      const agentsRes = await app.submitInput("/agents");
      expect(agentsRes.ok).toBe(true);
      expect(app.getMode()).toBe("alt");
      app.exitAltScreen();
    } finally {
      await app.stop();
    }
  });
});
