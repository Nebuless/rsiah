import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  clampThinkingLevel,
  createModels,
  MODEL_THINKING_LEVELS,
  type HarsiHostClient,
  type ModelThinkingLevel,
} from "@harsi/core";
import {
  syncCustomProvidersIntoModels,
  upsertCustomProvider,
} from "@harsi/providers";
import { describe, expect, it, vi } from "vitest";
import { HarsiTuiApp } from "../src/app.js";
import { CommandDispatcher } from "../src/commands/handlers.js";
import { parseCommandInput } from "../src/commands/parser.js";
import { AutocompleteEngine } from "../src/components/autocomplete.js";
import { EditorBar } from "../src/components/editor-bar.js";
import {
  createDefaultHostStatus,
  createEmptyTaskGraph,
  StatusFooter,
} from "../src/components/status-footer.js";
import { parseInteractiveCliArgs } from "../src/main.js";
import { TuiSlotRegistry } from "../src/slots/registry.js";
import { HARSI_MIDNIGHT_THEME } from "../src/theme/defaults.js";
import { compileTheme } from "../src/theme/loader.js";
import { TuiMainScreen, VirtualTerminal } from "../src/tui-adapter.js";

const stripAnsi = (input: string): string =>
  input.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

function createMockHostClient(
  onSetThinkingLevel: (level: ModelThinkingLevel) => Promise<void> | void,
): HarsiHostClient {
  const noopWatch = <T>(value: T) => ({
    value,
    start: () => undefined,
    stop: () => undefined,
  });
  return {
    watchConversation: () => noopWatch({ conversationId: 1 as never, entries: [], nestedTools: [] }) as never,
    watchTaskGraph: () => noopWatch({ nodes: [] }) as never,
    watchStatus: () => noopWatch(createDefaultHostStatus()) as never,
    submitPrompt: async () => undefined,
    switchModel: async () => undefined,
    switchRole: async () => undefined,
    setThinkingLevel: async (level) => {
      await onSetThinkingLevel(level);
    },
    resolveCheckpoint: async () => undefined,
    steerSubagent: async () => undefined,
    stopSubagent: async () => undefined,
    retrySubagent: async () => undefined,
    getHarnessDiff: async () => "",
    undoLastHarnessEdit: async () => undefined,
    setRsiPaused: async () => undefined,
    previewContext: async () => ({
      conversationId: 1 as never,
      sections: [],
      cacheBoundarySectionIndex: 0,
      totalTokens: 0,
    }),
    listSimRecords: async () => [],
    getAutocompleteIndex: async () => ({
      commands: ["/reasoning", "/model", "/role"],
      workflows: [],
      skills: [],
      roles: [],
      workspaceFiles: [],
      engramTopics: [],
    }),
    manageCustomProviders: async () => ({}),
    manageSkills: async () => ({}),
    runOAuthLogin: async () => undefined,
  };
}

describe("/reasoning command, Tab completion & crtxi-1 thinkingLevelMap", () => {
  it("parses /reasoning and provides Tab completion for both command and levels", () => {
    const parsed = parseCommandInput("/reasoning high");
    expect(parsed.kind).toBe("command");
    if (parsed.kind === "command") {
      expect(parsed.canonicalName).toBe("/reasoning");
      expect(parsed.args).toEqual(["high"]);
    }

    const engine = new AutocompleteEngine({
      index: {
        commands: ["/reasoning", "/model", "/role"],
        workflows: [],
        skills: [],
        roles: ["developer"],
        workspaceFiles: [],
        engramTopics: [],
      },
    });

    // Command completion: `/reas` -> `/reasoning`
    const cmdRes = engine.queryInput("/reas");
    expect(cmdRes?.kind).toBe("slash");
    expect(cmdRes?.items[0]?.value).toBe("/reasoning");

    const appliedCmd = engine.applyCompletion(
      ["/reas"],
      0,
      5,
      cmdRes!.items[0]!,
      cmdRes!.prefix,
    );
    expect(appliedCmd.lines[0]).toBe("/reasoning ");

    // Argument completion after `/reasoning `: all 7 levels
    expect(engine.shouldTriggerFileCompletion(["/reasoning "], 0, 11)).toBe(true);
    const allLevels = engine.queryInput("/reasoning ");
    expect(allLevels?.kind).toBe("argument");
    expect(allLevels?.items.map((i) => i.value)).toEqual(
      expect.arrayContaining([...MODEL_THINKING_LEVELS]),
    );

    // Prefix completion: `/reasoning xh` -> `xhigh`
    const xhRes = engine.queryInput("/reasoning xh");
    expect(xhRes?.kind).toBe("argument");
    expect(xhRes?.items[0]?.value).toBe("xhigh");

    const appliedLevel = engine.applyCompletion(
      ["/reasoning xh"],
      0,
      13,
      xhRes!.items[0]!,
      xhRes!.prefix,
    );
    expect(appliedLevel.lines[0]).toBe("/reasoning xhigh ");
  });

  it("dispatches /reasoning to hostClient.setThinkingLevel and validates input", async () => {
    const setSpy = vi.fn<(level: ModelThinkingLevel) => void>();
    let currentLevel: ModelThinkingLevel = "off";
    const client = createMockHostClient((level) => {
      currentLevel = level;
      setSpy(level);
    });
    const dispatcher = new CommandDispatcher({
      hostClient: client,
      getStatus: () => ({
        ...createDefaultHostStatus(),
        thinkingLevel: currentLevel,
      }),
    });

    const highRes = await dispatcher.dispatch("/reasoning high");
    expect(highRes.ok).toBe(true);
    expect(highRes.message).toContain("high");
    expect(setSpy).toHaveBeenCalledWith("high");

    const statusRes = await dispatcher.dispatch("/reasoning");
    expect(statusRes.ok).toBe(true);
    expect(statusRes.message).toContain("high");

    // `none` alias normalizes to `off`
    const noneRes = await dispatcher.dispatch("/reasoning none");
    expect(noneRes.ok).toBe(true);
    expect(setSpy).toHaveBeenLastCalledWith("off");

    const badRes = await dispatcher.dispatch("/reasoning turbo");
    expect(badRes.ok).toBe(false);
    expect(badRes.message).toContain("Invalid reasoning level");
  });

  it("renders [reasoning:<level>] badge in StatusFooter only when enabled", () => {
    const slots = new TuiSlotRegistry();
    const theme = compileTheme(HARSI_MIDNIGHT_THEME);
    const footerOff = new StatusFooter(
      {
        status: { ...createDefaultHostStatus(), thinkingLevel: "off" },
        taskGraph: createEmptyTaskGraph(),
        theme,
      },
      slots,
    );
    expect(footerOff.render(120).join("\n")).not.toContain("reasoning:");

    const footerHigh = new StatusFooter(
      {
        status: { ...createDefaultHostStatus(), thinkingLevel: "high" },
        taskGraph: createEmptyTaskGraph(),
        theme,
      },
      slots,
    );
    expect(footerHigh.render(120).join("\n")).toContain("[reasoning:high]");
  });

  it("parses --reasoning and --thinking CLI flags", () => {
    const ok1 = parseInteractiveCliArgs(["--reasoning", "xhigh"]);
    expect(ok1.ok).toBe(true);
    if (ok1.ok) {
      expect(ok1.options.thinkingLevel).toBe("xhigh");
    }

    const ok2 = parseInteractiveCliArgs(["--thinking=medium"]);
    expect(ok2.ok).toBe(true);
    if (ok2.ok) {
      expect(ok2.options.thinkingLevel).toBe("medium");
    }

    const bad = parseInteractiveCliArgs(["--reasoning", "ultra"]);
    expect(bad.ok).toBe(false);
  });

  it("preserves thinkingLevelMap on custom providers so xhigh/max are not clamped", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "harsi-reasoning-test-"));
    try {
      await upsertCustomProvider(
        tmp,
        {
          slug: "crtxi-test",
          name: "CRTXI Test",
          protocol: "openai-completions",
          baseUrl: "https://example.invalid/v1",
          models: [
            {
              id: "gpt-6.2-sol",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: "low",
                medium: "medium",
                high: "high",
                xhigh: "xhigh",
                max: "max",
              },
            },
          ],
        },
        { apiKey: "test-key" },
      );

      const models = createModels();
      await syncCustomProvidersIntoModels(models, tmp);
      const model = models.getModel("custom.crtxi-test", "gpt-6.2-sol");
      expect(model).toBeDefined();
      expect(model?.reasoning).toBe(true);
      expect(clampThinkingLevel(model!, "xhigh")).toBe("xhigh");
      expect(clampThinkingLevel(model!, "max")).toBe("max");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("shows [reasoning:<level>] in composer dock bar and emits inline [system] notice on /reasoning", async () => {
    const setSpy = vi.fn<(level: ModelThinkingLevel) => void>();
    const client = createMockHostClient((level) => setSpy(level));
    const terminal = new VirtualTerminal({ columns: 110, rows: 32 });
    const app = new HarsiTuiApp({
      terminal,
      hostClient: client,
      watchConfig: false,
    });

    // Default collapsed dock bar shows [reasoning:off]
    const initialEditor = stripAnsi(app.getEditorBar().render(106).join("\n"));
    expect(initialEditor).toContain("[reasoning:off]");

    const res = await app.submitInput("/reasoning high");
    expect(res.ok).toBe(true);
    expect(setSpy).toHaveBeenCalledWith("high");

    const updatedEditor = stripAnsi(app.getEditorBar().render(106).join("\n"));
    expect(updatedEditor).toContain("[reasoning:high]");
    expect(app.getStatus().thinkingLevel).toBe("high");

    const transcriptText = stripAnsi(app.getTranscript().render(106).join("\n"));
    expect(transcriptText).toContain("Reasoning effort set to high");
  });

  it("accepts highlighted argument completion on Enter in EditorBar (e.g. /reasoning + Down + Enter)", () => {
    const terminal = new VirtualTerminal({ columns: 100, rows: 24 });
    const tui = new TuiMainScreen(terminal);
    const theme = compileTheme(HARSI_MIDNIGHT_THEME);
    const autocomplete = new AutocompleteEngine({
      index: {
        commands: ["/reasoning", "/model"],
        workflows: [],
        skills: [],
        roles: [],
        workspaceFiles: [],
        engramTopics: [],
      },
    });
    const submitted: string[] = [];
    const bar = new EditorBar({
      tui,
      theme,
      autocomplete,
      onSubmit: (text) => {
        submitted.push(text);
      },
    });

    for (const ch of "/reas") {
      bar.handleInput(ch);
    }
    // Tab completes `/reas` -> `/reasoning ` and opens argument options
    bar.handleInput("\t");
    expect(bar.isAutocompleteOpen()).toBe(true);
    // Move down once and press Enter to accept & submit the highlighted argument
    bar.handleInput("\x1b[B");
    const highlighted = bar.getSelectedAutocompleteItem()?.value;
    expect(highlighted).toBeTruthy();
    bar.handleInput("\r");

    expect(submitted).toEqual([`/reasoning ${highlighted}`]);
  });

  it("summarizes thinking, collapses walls of completed REPL cells, shows live status, and aborts on Esc", async () => {
    const abortSpy = vi.fn<() => Promise<void>>(async () => undefined);
    const client: HarsiHostClient = {
      ...createMockHostClient(() => undefined),
      abortActiveRun: abortSpy,
    };
    const terminal = new VirtualTerminal({ columns: 120, rows: 30 });
    const app = new HarsiTuiApp({
      terminal,
      hostClient: client,
      watchConfig: false,
    });

    // Simulate a long transcript (35+ lines) + 5 consecutive completed REPL cells + raw thinking block
    const entries: { id: number; message: Record<string, unknown> }[] = [
      {
        id: 1,
        message: {
          role: "user",
          content: [{ type: "text", text: "Inspect the repo\n" + "line\n".repeat(28) }],
        },
      },
      {
        id: 2,
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking:
                "First paragraph of long chain of thought.\n\n**Checking project structure and stitch files**\nDetails here.",
            },
          ],
        },
      },
    ];
    for (let i = 1; i <= 5; i += 1) {
      entries.push({
        id: 10 + i * 2,
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: `c${i}`,
              name: "repl_exec",
              arguments: { code: `print(${i})`, description: `Step ${i}` },
            },
          ],
        },
      });
      entries.push({
        id: 11 + i * 2,
        message: {
          role: "toolResult",
          toolCallId: `c${i}`,
          toolName: "repl_exec",
          content: [{ type: "text", text: `${i}` }],
          details: { cell: i, durationMs: 100 },
          isError: false,
        },
      });
    }

    app.updateConversation({
      conversationId: 1 as never,
      entries: entries as never,
      isWorking: true,
      thinkingSummary: "Checking project structure and stitch files",
      nestedTools: [],
    });

    const transcriptRendered = stripAnsi(app.getTranscript().render(90).join("\n"));
    // Thinking summarized (not raw first paragraph)
    expect(transcriptRendered).toContain("thought: Checking project structure and stitch files");
    expect(transcriptRendered).not.toContain("First paragraph of long chain of thought");
    // 5 consecutive completed REPL cells collapsed into summary (4 earlier) + latest (#5)
    expect(transcriptRendered).toContain("Completed 4 earlier REPL steps");
    expect(transcriptRendered).toContain("Step 5");
    expect(transcriptRendered).not.toContain("Step 2");
    // Live working status with thinking summary and Esc hint
    expect(transcriptRendered).toContain("Thinking · Checking project structure and stitch files");
    expect(transcriptRendered).toContain("(Esc to stop)");

    // Telemetry rail follows the bottom visible viewport on long transcripts
    app.start();
    app.toggleTelemetryRail();
    const visible = terminal.getVisibleText();
    expect(visible).toContain("TELEMETRY");
    // Verify TELEMETRY appears in the visible bottom 30 rows (not scrolled off-screen at row 0)
    const visibleLines = visible.split(/\r?\n/);
    const bottomViewport = visibleLines.slice(-30).join("\n");
    expect(bottomViewport).toContain("TELEMETRY");

    // Pressing Esc while agent is working aborts the active run
    terminal.sendInput("\x1b");
    app.flushPendingInput();
    expect(abortSpy).toHaveBeenCalledTimes(1);
    const afterEsc = stripAnsi(app.getTranscript().render(90).join("\n"));
    expect(afterEsc).toContain("Stopping agent…");
    app.stop();
  });
});
