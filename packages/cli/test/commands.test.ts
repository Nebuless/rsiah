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
  BUILTIN_SLASH_COMMANDS,
  CommandDispatcher,
  TuiSlotRegistry,
  createDefaultHostStatus,
  parseCommandInput,
  type CommandViewOpenRequest,
  type DoctorReport,
} from "../src/index.js";

class NoopWatch<T> implements WatchHandle<T> {
  value: T;
  readonly closed: Promise<WatchEnd> = Promise.resolve({ kind: "stopped" });
  constructor(value: T) {
    this.value = value;
  }
  start(): void {}
  async stop(): Promise<WatchEnd> {
    return { kind: "stopped" };
  }
}

function createSpyHostClient() {
  const status = createDefaultHostStatus();
  const submitPrompt = vi.fn(async (_rawInput: string) => {});
  const switchModel = vi.fn(async (_id: string) => {});
  const switchRole = vi.fn(async (_name: string) => {});
  const resolveCheckpoint = vi.fn(
    async (
      _runId: string,
      _stepKey: string,
      _decision: "approve" | "reject" | "edit",
    ) => {},
  );
  const steerSubagent = vi.fn(async (_id: string, _msg: string) => {});
  const stopSubagent = vi.fn(async (_id: string) => {});
  const retrySubagent = vi.fn(async (_id: string) => {});
  const getHarnessDiff = vi.fn(async () => "diff --git a/role.md b/role.md\n+new line");
  const undoLastHarnessEdit = vi.fn(async (_logToSim: boolean) => {});
  const setRsiPaused = vi.fn(async (_paused: boolean) => {});
  const previewContext = vi.fn(
    async (convId: ConversationId): Promise<ContextPreviewResult> => ({
      conversationId: convId,
      sections: [{ name: "system", tokens: 500, cacheable: true }],
      cacheBoundarySectionIndex: 1,
      totalTokens: 500,
    }),
  );
  const listSimRecords = vi.fn(
    async (_rootCauseId?: string): Promise<readonly SimRecordSummary[]> => [
      {
        id: "sim-1",
        rootCauseId: "rc-auth",
        summary: "Reverted aggressive prompt rule",
        createdAt: 1000,
      },
    ],
  );
  const getAutocompleteIndex = vi.fn(
    async (): Promise<AutocompleteIndex> => ({
      commands: [],
      workflows: [],
      skills: [],
      roles: [],
      workspaceFiles: [],
      engramTopics: [],
    }),
  );
  const manageCustomProviders = vi.fn(
    async (_cmd: CustomProviderCommand): Promise<Readonly<Record<string, unknown>>> => ({
      ok: true,
    }),
  );
  const manageSkills = vi.fn(
    async (_cmd: SkillManagementCommand): Promise<Readonly<Record<string, unknown>>> => ({
      ok: true,
    }),
  );
  const runOAuthLogin = vi.fn(async (_providerId: string) => {});

  const client: HarsiHostClient = {
    watchConversation: () =>
      new NoopWatch<HostConversationUpdate>({
        conversationId: 1 as ConversationId,
        entries: [],
        nestedTools: [],
      }),
    watchTaskGraph: () => new NoopWatch<HostTaskGraphSnapshot>({ nodes: [] }),
    watchStatus: () => new NoopWatch<HostStatusSnapshot>(status),
    submitPrompt,
    switchModel,
    switchRole,
    resolveCheckpoint,
    steerSubagent,
    stopSubagent,
    retrySubagent,
    getHarnessDiff,
    undoLastHarnessEdit,
    setRsiPaused,
    previewContext,
    listSimRecords,
    getAutocompleteIndex,
    manageCustomProviders,
    manageSkills,
    runOAuthLogin,
  };

  return {
    client,
    spies: {
      submitPrompt,
      switchModel,
      switchRole,
      steerSubagent,
      stopSubagent,
      retrySubagent,
      getHarnessDiff,
      undoLastHarnessEdit,
      setRsiPaused,
      previewContext,
      listSimRecords,
      manageCustomProviders,
      manageSkills,
      runOAuthLogin,
    },
  };
}

describe("Command & Composable Skill Parser", () => {
  it("parses inline /role + multi /skill:<slug> + @file stacking cleanly", () => {
    const parsed = parseCommandInput(
      "/role reviewer /skill:security-audit /skill:ts-monorepo Check @src/auth.ts and @src/jwt.ts $arch/auth",
    );

    expect(parsed).toEqual({
      kind: "prompt",
      roleOverride: "reviewer",
      skills: ["security-audit", "ts-monorepo"],
      fileRefs: ["src/auth.ts", "src/jwt.ts"],
      memoryRefs: ["arch/auth"],
      body: "Check @src/auth.ts and @src/jwt.ts $arch/auth",
      rawInput:
        "/role reviewer /skill:security-audit /skill:ts-monorepo Check @src/auth.ts and @src/jwt.ts $arch/auth",
    });

    // Also supports #role shorthand in prompts
    const hashRolePrompt = parseCommandInput("#architect /skill:design Review @src/app.ts");
    expect(hashRolePrompt.kind).toBe("prompt");
    if (hashRolePrompt.kind === "prompt") {
      expect(hashRolePrompt.roleOverride).toBe("architect");
      expect(hashRolePrompt.skills).toEqual(["design"]);
      expect(hashRolePrompt.fileRefs).toEqual(["src/app.ts"]);
    }
  });

  it("parses -> pipeline chains while ignoring quoted -> delimiters", () => {
    const pipeline = parseCommandInput(
      "/skill:scout-auth -> /skill:write-tests -> /review-loop",
    );
    expect(pipeline.kind).toBe("pipeline");
    if (pipeline.kind === "pipeline") {
      expect(pipeline.stages).toHaveLength(3);
      expect(pipeline.stages[0]?.parsed.kind).toBe("command");
      expect(pipeline.stages[1]?.parsed.kind).toBe("command");
      expect(pipeline.stages[2]?.parsed.kind).toBe("command");
    }

    const quotedArrow = parseCommandInput('/goal "Keep -> inside quotes"');
    expect(quotedArrow.kind).toBe("command");
    if (quotedArrow.kind === "command") {
      expect(quotedArrow.canonicalName).toBe("/goal");
      expect(quotedArrow.args).toEqual(["Keep -> inside quotes"]);
    }
  });

  it("recognizes every Section 6.3 built-in slash command", () => {
    expect(BUILTIN_SLASH_COMMANDS.length).toBeGreaterThanOrEqual(30);

    for (const def of BUILTIN_SLASH_COMMANDS) {
      const sample =
        def.name === "/skill:<slug>"
          ? "/skill:security-audit"
          : def.name === "/role"
            ? "/role reviewer"
            : def.name;
      const parsed = parseCommandInput(sample);
      expect(parsed.kind).toBe("command");
      if (parsed.kind === "command") {
        expect(parsed.category).toBe(def.category);
        if (def.name === "/skill:<slug>") {
          expect(parsed.skillSlug).toBe("security-audit");
        } else {
          expect(parsed.canonicalName).toBe(def.name);
        }
      }
    }
  });

  it("returns structured invalid results on malformed inputs", () => {
    const malformed = [
      "/",
      "/skill:",
      "/role /skill:security-audit Check @src/auth.ts",
      "/harness",
      "/harness invalid-sub",
      '/goal "unterminated',
      "/scout -> ",
      "-> /review",
    ];

    for (const input of malformed) {
      const parsed = parseCommandInput(input);
      expect(parsed.kind).toBe("invalid");
    }
  });
});

describe("CommandDispatcher", () => {
  it("dispatches all Section 6.3 built-ins, stacked prompts, pipelines, and UI views", async () => {
    const { client, spies } = createSpyHostClient();
    const slots = new TuiSlotRegistry();
    const openedOverlays: CommandViewOpenRequest[] = [];
    const openedDrawers: CommandViewOpenRequest[] = [];
    const openedDashboards: CommandViewOpenRequest[] = [];

    const mockReport: DoctorReport = {
      ok: true,
      exitCode: 0,
      piHome: "/tmp/pi",
      fixApplied: false,
      checks: [],
    };

    const dispatcher = new CommandDispatcher({
      hostClient: client,
      slots,
      piHome: "/tmp/pi",
      getConversationId: () => 42 as ConversationId,
      runDoctorFn: async () => mockReport,
      viewHooks: {
        openOverlay: (req) => {
          openedOverlays.push(req);
        },
        openDrawer: (req) => {
          openedDrawers.push(req);
        },
        openDashboard: (req) => {
          openedDashboards.push(req);
        },
      },
    });

    // Prompt & pipeline
    expect((await dispatcher.dispatch("/role reviewer /skill:sec Check @a.ts")).kind).toBe(
      "prompt",
    );
    expect((await dispatcher.dispatch("/skill:a -> /skill:b -> /review-loop")).kind).toBe(
      "pipeline",
    );
    expect(spies.submitPrompt).toHaveBeenCalledTimes(2);

    // Workflow & prompt-style commands
    for (const cmd of [
      "/scout src",
      "/parallel-scout src",
      "/oracle why",
      "/council design",
      "/review",
      "/parallel-review",
      "/review-loop",
      "/deep-research topic",
      "/skill:custom-skill",
      "/refine",
      "/memory-pin keep this",
      "/goal Ship v1",
      "/heartbeat",
      "/autonomous on",
      "/compact",
    ]) {
      const res = await dispatcher.dispatch(cmd);
      expect(res.ok).toBe(true);
    }
    expect(spies.submitPrompt).toHaveBeenCalledTimes(17);

    // Dashboards
    await dispatcher.dispatch("/workflow");
    await dispatcher.dispatch("/agents");
    await dispatcher.dispatch("/subagents");
    await dispatcher.dispatch("/sim --root-cause rc-auth");
    await dispatcher.dispatch("/preview-context");
    expect(openedDashboards.map((d) => d.view)).toEqual([
      "workflow",
      "agents",
      "subagents",
      "sim",
      "preview-context",
    ]);
    expect(spies.listSimRecords).toHaveBeenCalledWith("rc-auth");
    expect(spies.previewContext).toHaveBeenCalledWith(42);

    // Subagent controls
    await dispatcher.dispatch("/subagents steer sub-1 focus on tests");
    await dispatcher.dispatch("/subagents stop sub-2");
    await dispatcher.dispatch("/subagents retry sub-3");
    expect(spies.steerSubagent).toHaveBeenCalledWith("sub-1", "focus on tests");
    expect(spies.stopSubagent).toHaveBeenCalledWith("sub-2");
    expect(spies.retrySubagent).toHaveBeenCalledWith("sub-3");

    // Role, model, OAuth, harness, RSI, doctor
    await dispatcher.dispatch("/role");
    await dispatcher.dispatch("/role architect");
    await dispatcher.dispatch("/model");
    await dispatcher.dispatch("/model gpt-5");
    await dispatcher.dispatch("/login");
    await dispatcher.dispatch("/login openai");
    await dispatcher.dispatch("/logout openai");
    await dispatcher.dispatch("/harness diff");
    await dispatcher.dispatch("/harness undo --no-log-to-sim");
    await dispatcher.dispatch("/pause-rsi");
    await dispatcher.dispatch("/resume-rsi");
    await dispatcher.dispatch("/doctor");

    expect(spies.switchRole).toHaveBeenCalledWith("architect");
    expect(spies.switchModel).toHaveBeenCalledWith("gpt-5");
    expect(spies.runOAuthLogin).toHaveBeenCalledWith("openai");
    expect(spies.getHarnessDiff).toHaveBeenCalledTimes(1);
    expect(spies.undoLastHarnessEdit).toHaveBeenCalledWith(false);
    expect(spies.setRsiPaused).toHaveBeenNthCalledWith(1, true);
    expect(spies.setRsiPaused).toHaveBeenNthCalledWith(2, false);
    expect(openedOverlays.map((o) => o.view)).toEqual([
      "role-picker",
      "model-picker",
      "oauth-login",
      "oauth-logout",
      "harness-diff",
      "doctor",
    ]);

    // Custom providers & skills drawers + subcommands
    await dispatcher.dispatch("/custom-provider");
    await dispatcher.dispatch('/custom-provider upsert openrouter {"baseUrl":"https://x"}');
    await dispatcher.dispatch("/custom-provider remove openrouter");
    await dispatcher.dispatch("/skills");
    await dispatcher.dispatch("/skills install my-skill git:org/repo");
    await dispatcher.dispatch("/skills remove my-skill");
    expect(openedDrawers.map((d) => d.view)).toEqual(["custom-provider", "skills"]);
    expect(spies.manageCustomProviders).toHaveBeenCalledWith({
      action: "upsert",
      slug: "openrouter",
      payload: { baseUrl: "https://x" },
    });
    expect(spies.manageSkills).toHaveBeenCalledWith({
      action: "install",
      slug: "my-skill",
      source: "git:org/repo",
    });

    // TuiSlotRegistry custom command
    const customExec = vi.fn();
    slots.registerSlashCommand({
      name: "/deploy",
      description: "Deploy release",
      execute: customExec,
    });
    const customRes = await dispatcher.dispatch("/deploy staging");
    expect(customRes.ok).toBe(true);
    expect(customRes.kind).toBe("custom");
    expect(customExec).toHaveBeenCalledWith("staging", {
      commandName: "/deploy",
      args: "staging",
      status: createDefaultHostStatus(),
    });
  });

  it("handles malformed arguments, unknown commands, and host errors without throwing", async () => {
    const { client, spies } = createSpyHostClient();
    spies.switchModel.mockRejectedValueOnce(new Error("model offline"));

    const dispatcher = new CommandDispatcher({ hostClient: client });

    const invalidCases = [
      "/unknown-cmd",
      "/model a b",
      "/login a b",
      "/subagents steer sub-1",
      "/subagents unknown sub-1",
      "/custom-provider remove",
      "/custom-provider upsert my-prov {bad-json",
      "/custom-provider bogus",
      "/skills install",
      "/skills remove",
      "/skills bogus",
      "/harness diff extra",
      "/harness undo --unknown-flag",
      "/sim --root-cause",
      "/sim a b",
      "/pause-rsi extra",
      "/preview-context", // no active conversationId
      "/doctor --bad-flag",
      "/model gpt-5", // host rejection
    ];

    for (const input of invalidCases) {
      const res = await dispatcher.dispatch(input);
      expect(res.ok).toBe(false);
      expect(res.kind).toBe("error");
      expect(res.message && res.message.length > 0).toBe(true);
    }
  });
});
