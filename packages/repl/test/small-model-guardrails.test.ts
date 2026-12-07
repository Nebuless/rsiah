import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  CompactionEntry,
  CompactionTask,
  createModels,
  createRegistry,
  DEFAULT_HARNESS_MANIFEST,
  defineExtension,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  Harness,
  hook,
  MemoryStorage,
  NodeExecutionEnv,
  type CompactionReason,
  type TranscriptContext,
} from "@harsi/core";
import {
  computeAutoCompactThresholdTokens,
  createReplExtension,
  DEFAULT_SMALL_AUTO_COMPACT_THRESHOLD_RATIO,
  DEFAULT_SMALL_MAX_CELLS_SOFT_WARNING,
  formatCellBudgetHint,
  getModelProfileConfig,
  resolveModelProfile,
  shouldAutoCompact,
  type AutoCompactTriggerEvent,
} from "@harsi/repl";
import {
  cleanupSharedTestKernelPython,
  createDurableReplBundle,
  createReplTestFixture,
} from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

afterAll(async () => {
  await cleanupSharedTestKernelPython();
});

function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("");
}

describe("HARS-4: Small-model auto-compaction and per-turn cell-budget guardrails", () => {
  it("exposes configurable maxCellsSoftWarning and autoCompactThresholdRatio on ModelProfileConfig", () => {
    const small = resolveModelProfile("qwen3.5:27b", DEFAULT_HARNESS_MANIFEST);
    expect(small.profile).toBe("small");
    expect(small.maxCellsSoftWarning).toBe(DEFAULT_SMALL_MAX_CELLS_SOFT_WARNING);
    expect(small.maxCellsSoftWarning).toBe(30);
    expect(small.autoCompactThresholdRatio).toBe(DEFAULT_SMALL_AUTO_COMPACT_THRESHOLD_RATIO);
    expect(small.autoCompactThresholdRatio).toBe(0.75);

    const frontier = resolveModelProfile("claude-sonnet-4-6", DEFAULT_HARNESS_MANIFEST);
    expect(frontier.profile).toBe("frontier");
    expect(frontier.maxCellsSoftWarning).toBeUndefined();
    expect(frontier.autoCompactThresholdRatio).toBeUndefined();

    const smallCustom = getModelProfileConfig("small", {
      maxCellsSoftWarning: 30,
      autoCompactThresholdRatio: 0.8,
    });
    expect(smallCustom.maxCellsSoftWarning).toBe(30);
    expect(smallCustom.autoCompactThresholdRatio).toBe(0.8);

    expect(computeAutoCompactThresholdTokens(65_536, 0.75)).toBe(49_152);
    expect(shouldAutoCompact(49_151, 65_536, small)).toBe(false);
    expect(shouldAutoCompact(49_152, 65_536, small)).toBe(true);
    expect(shouldAutoCompact(49_152, 65_536, frontier)).toBe(false);

    const hint = formatCellBudgetHint(30, 30);
    expect(hint).not.toContain("\n");
    expect(hint).toContain("30/30");
    expect(hint).toMatch(/wrap up|summarize/i);
  });

  it("injects soft cell-budget hint once per turn at cell 30 (default) or configured threshold for [small], resets on next turn, keeps system prompt deterministic, and leaves [frontier] unlimited", async () => {
    // 1. [small] profile with configured budget (12) for fast test execution (default is 30)
    const smallBundle = await createDurableReplBundle({
      models: [
        {
          id: "qwen2.5-coder:7b",
          name: "Qwen 2.5 Coder 7B",
          reasoning: false,
          contextWindow: 65_536,
        },
      ],
      replOptions: {
        noSandbox: true,
        maxCellsSoftWarning: 12,
      },
    });
    cleanups.push(smallBundle.cleanup);

    const smallRoot = await smallBundle.harness.root(smallBundle.ctx);
    const observedSystemPrompts: string[] = [];

    const turn1Steps = Array.from({ length: 14 }, (_, idx) => {
      const cellIdx = idx + 1;
      return (context: TranscriptContext) => {
        observedSystemPrompts.push(getCurrentSystemPrompt(context.messages) ?? "");
        return fauxAssistantMessage(
          [fauxToolCall("repl_exec", { code: `print("cell_${cellIdx}")` })],
          { stopReason: "toolUse" },
        );
      };
    });
    turn1Steps.push((context: TranscriptContext) => {
      observedSystemPrompts.push(getCurrentSystemPrompt(context.messages) ?? "");
      return fauxAssistantMessage("Wrapped up turn 1 after cell budget hint.");
    });

    smallBundle.faux.setResponses(turn1Steps);
    const sub1 = await smallRoot.submit(
      { type: "input", content: "Run 14 sequential cells in one turn" },
      smallBundle.ctx,
    );
    expect((await sub1.wait(smallBundle.ctx)).status).toBe("done");
    await smallBundle.harness.waitForIdle(smallBundle.ctx);
    expect(smallBundle.controller.getTurnCellCount(smallRoot.id)).toBe(0);

    const viewAfterTurn1 = await smallRoot.context(smallBundle.ctx);
    const turn1ToolResults = viewAfterTurn1.messages
      .filter((m) => m.role === "toolResult")
      .map((m) => extractTextContent(m.content));

    expect(turn1ToolResults).toHaveLength(14);
    for (let i = 0; i < 11; i++) {
      expect(turn1ToolResults[i]).toBe(`cell_${i + 1}`);
      expect(turn1ToolResults[i]).not.toContain("[repl-budget]");
    }
    // Cell 12 emits the soft budget hint once; subsequent cells in the same turn do not repeat it.
    expect(turn1ToolResults[11]).toContain("cell_12");
    expect(turn1ToolResults[11]).toContain("[repl-budget] Soft cell budget reached (12/12");
    for (let i = 12; i < 14; i++) {
      expect(turn1ToolResults[i]).toBe(`cell_${i + 1}`);
      expect(turn1ToolResults[i]).not.toContain("[repl-budget]");
    }

    // Turn 2: per-turn counter must reset so cell 1 has no budget warning.
    smallBundle.faux.setResponses([
      (context: TranscriptContext) => {
        observedSystemPrompts.push(getCurrentSystemPrompt(context.messages) ?? "");
        return fauxAssistantMessage(
          [fauxToolCall("repl_exec", { code: "print('turn2_cell_1')" })],
          { stopReason: "toolUse" },
        );
      },
      (context: TranscriptContext) => {
        observedSystemPrompts.push(getCurrentSystemPrompt(context.messages) ?? "");
        return fauxAssistantMessage("Turn 2 complete.");
      },
    ]);

    const sub2 = await smallRoot.submit(
      { type: "input", content: "Start turn 2" },
      smallBundle.ctx,
    );
    expect((await sub2.wait(smallBundle.ctx)).status).toBe("done");
    await smallBundle.harness.waitForIdle(smallBundle.ctx);

    const viewAfterTurn2 = await smallRoot.context(smallBundle.ctx);
    const allToolResults = viewAfterTurn2.messages
      .filter((m) => m.role === "toolResult")
      .map((m) => extractTextContent(m.content));
    expect(allToolResults).toHaveLength(15);
    expect(allToolResults[14]).toBe("turn2_cell_1");
    expect(allToolResults[14]).not.toContain("[repl-budget]");

    // Verify system prompt stayed byte-identical across all 17 model calls.
    expect(observedSystemPrompts.length).toBe(17);
    const baseline = observedSystemPrompts[0]!;
    expect(baseline).not.toContain("[repl-budget]");
    for (const sysPrompt of observedSystemPrompts) {
      expect(sysPrompt).toBe(baseline);
    }

    // 2. [small] profile with custom configured threshold (maxCellsSoftWarning: 3)
    const customBundle = await createDurableReplBundle({
      models: [
        {
          id: "qwen2.5-coder:7b",
          name: "Qwen 2.5 Coder 7B",
          reasoning: false,
          contextWindow: 65_536,
        },
      ],
      replOptions: {
        noSandbox: true,
        maxCellsSoftWarning: 3,
      },
    });
    cleanups.push(customBundle.cleanup);
    const customRoot = await customBundle.harness.root(customBundle.ctx);
    customBundle.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("repl_exec", { code: "print('c1')" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("repl_exec", { code: "print('c2')" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("repl_exec", { code: "print('c3')" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done custom threshold."),
    ]);
    const customSub = await customRoot.submit({ type: "input", content: "Run 3 cells" }, customBundle.ctx);
    expect((await customSub.wait(customBundle.ctx)).status).toBe("done");

    const customResults = (await customRoot.context(customBundle.ctx)).messages
      .filter((m) => m.role === "toolResult")
      .map((m) => extractTextContent(m.content));
    expect(customResults).toHaveLength(3);
    expect(customResults[0]).toBe("c1");
    expect(customResults[1]).toBe("c2");
    expect(customResults[2]).toContain("[repl-budget] Soft cell budget reached (3/3");

    // 3. [frontier] profile has unlimited per-turn cells (no budget nudge at 14 cells)
    const frontierBundle = await createDurableReplBundle({
      models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
      replOptions: {
        noSandbox: true,
      },
    });
    cleanups.push(frontierBundle.cleanup);

    const frontierRoot = await frontierBundle.harness.root(frontierBundle.ctx);
    frontierBundle.faux.setResponses([
      ...Array.from({ length: 14 }, (_, idx) =>
        fauxAssistantMessage(
          [fauxToolCall("repl_exec", { code: `print("f_${idx + 1}")` })],
          { stopReason: "toolUse" },
        ),
      ),
      fauxAssistantMessage("Frontier turn finished without budget hint."),
    ]);

    const frontierSub = await frontierRoot.submit(
      { type: "input", content: "Run 14 frontier cells" },
      frontierBundle.ctx,
    );
    expect((await frontierSub.wait(frontierBundle.ctx)).status).toBe("done");

    const frontierResults = (await frontierRoot.context(frontierBundle.ctx)).messages
      .filter((m) => m.role === "toolResult")
      .map((m) => extractTextContent(m.content));
    expect(frontierResults).toHaveLength(14);
    for (let i = 0; i < 14; i++) {
      expect(frontierResults[i]).toBe(`f_${i + 1}`);
      expect(frontierResults[i]).not.toContain("[repl-budget]");
    }
  }, 60_000);

  it("triggers background Pi Durable compaction and beforeCompact hooks when [small] crosses 75% of contextWindow, without triggering on [frontier]", async () => {
    const fixture = await createReplTestFixture();
    cleanups.push(fixture.cleanup);

    const ctx = BACKGROUND_CONTEXT;
    const contextWindow = 65_536;
    const expectedThreshold = 49_152; // 0.75 * 65_536

    const models = createModels();
    const smallFaux = fauxProvider({
      provider: "faux-small",
      models: [
        {
          id: "qwen2.5-coder:7b",
          name: "Qwen 2.5 Coder 7B",
          reasoning: false,
          contextWindow,
        },
      ],
    });
    models.setProvider(smallFaux.provider);

    const beforeCompactEvents: Array<{ reason: CompactionReason; messageCount: number }> = [];
    const probeExtension = defineExtension({
      name: "compaction-probe",
      hooks: [
        hook(CompactionTask, {
          beforeCompact: async (compaction) => {
            beforeCompactEvents.push({
              reason: compaction.reason,
              messageCount: compaction.messages.length,
            });
            return undefined;
          },
        }),
      ],
    });

    const autoCompactEvents: AutoCompactTriggerEvent[] = [];
    const replController = createReplExtension({
      piHome: fixture.piHome,
      workspaceDir: fixture.workspaceDir,
      pythonBin: fixture.venvPython,
      noSandbox: true,
      onAutoCompact: (event) => {
        autoCompactEvents.push(event);
      },
    });
    cleanups.push(() => replController.shutdownAll());

    const registry = createRegistry();
    registry.install(replController.extension);
    registry.install(probeExtension);

    const storage = new MemoryStorage();
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? fixture.workspaceDir }),
        settings: {
          extensions: [replController.extension, probeExtension],
          compaction: {
            enabled: true,
            // Keep backgroundTokens disabled in Pi Durable's built-in pre-request check
            // so only the [small] 75% turn-boundary auto-compact guardrail triggers compaction.
            backgroundTokens: 0,
            reserveTokens: 16_384,
            keepRecentTokens: 1_000,
          },
        },
      },
      ctx,
    );
    cleanups.push(() => harness.close(ctx).catch(() => undefined));

    const root = await harness.root(ctx);
    await root.configure(
      {
        model: { provider: smallFaux.provider.id, modelId: "qwen2.5-coder:7b" },
        modelTools: [replController.replExecTool],
      },
      ctx,
    );

    // Turn 1: Well below 75% (49,152 tokens) -> auto-compaction must NOT trigger.
    smallFaux.setResponses([fauxAssistantMessage("Short reply in turn 1.")]);
    const sub1 = await root.submit({ type: "input", content: "Short prompt" }, ctx);
    expect((await sub1.wait(ctx)).status).toBe("done");
    await harness.waitForIdle(ctx);
    expect(autoCompactEvents).toHaveLength(0);
    expect(replController.getAutoCompactHistory()).toHaveLength(0);

    // Turn 2: Cross 75% of 65,536 (180,000 chars / 3.5 ≈ 51,429 tokens >= 49,152).
    // Queue the turn reply AND the CompactionTask summarization reply.
    const largePayload = "A".repeat(180_000);
    smallFaux.setResponses([
      fauxAssistantMessage("Processed large payload."),
      fauxAssistantMessage("Compacted summary of turns 1 and 2."),
    ]);
    const sub2 = await root.submit({ type: "input", content: largePayload }, ctx);
    expect((await sub2.wait(ctx)).status).toBe("done");
    await harness.waitForIdle(ctx);

    expect(autoCompactEvents).toHaveLength(1);
    const evt = autoCompactEvents[0]!;
    expect(evt.contextWindow).toBe(contextWindow);
    expect(evt.thresholdRatio).toBe(0.75);
    expect(evt.thresholdTokens).toBe(expectedThreshold);
    expect(evt.estimatedTokens).toBeGreaterThanOrEqual(expectedThreshold);
    expect(evt.compactionTaskId).not.toBeNull();
    expect(replController.getAutoCompactHistory()).toHaveLength(1);

    // Wait for the background CompactionTask to settle and verify beforeCompact + CompactionEntry.
    expect(evt.compactionTaskId).not.toBeNull();
    const settledCompact = await harness.waitForTask(evt.compactionTaskId!, ctx);
    expect(settledCompact.state.status).toBe("terminal");
    expect(settledCompact.state.outcome.status).toBe("completed");
    expect(beforeCompactEvents).toHaveLength(1);
    expect(beforeCompactEvents[0]?.reason).toBe("threshold");

    const viewAfterCompact = await root.context(ctx);
    expect(viewAfterCompact.head?.kind).toBe(CompactionEntry.kind);

    // Verify [frontier] model with the same 65,536 contextWindow does NOT trigger [small] auto-compaction.
    const frontierEvents: AutoCompactTriggerEvent[] = [];
    const frontierBundle = await createDurableReplBundle({
      models: [
        {
          id: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          contextWindow,
        },
      ],
      replOptions: {
        noSandbox: true,
        onAutoCompact: (e) => {
          frontierEvents.push(e);
        },
      },
    });
    cleanups.push(frontierBundle.cleanup);

    const frontierRoot = await frontierBundle.harness.root(frontierBundle.ctx);
    frontierBundle.faux.setResponses([
      fauxAssistantMessage("Frontier handled large payload."),
    ]);
    const fSub = await frontierRoot.submit(
      { type: "input", content: "B".repeat(180_000) },
      frontierBundle.ctx,
    );
    expect((await fSub.wait(frontierBundle.ctx)).status).toBe("done");
    await frontierBundle.harness.waitForIdle(frontierBundle.ctx);
    expect(frontierEvents).toHaveLength(0);
    expect(frontierBundle.controller.getAutoCompactHistory()).toHaveLength(0);
  }, 60_000);
});
