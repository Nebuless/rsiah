import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createFauxModels,
  createRegistry,
  fauxAssistantMessage,
  fauxToolCall,
  Harness,
  MemoryStorage,
  NodeExecutionEnv,
} from "@harsi/core";
import {
  createMemoryExtension,
  createMemoryStore,
  type MemoryStore,
} from "@harsi/memory";
import { createReplExtension, ensureKernelVenv } from "@harsi/repl";

let sharedVenvDir: string | null = null;
let sharedVenvPython: string | null = null;

async function getKernelPython(): Promise<string> {
  if (sharedVenvPython) {
    return sharedVenvPython;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "harsi-mem-venv-"));
  await bootstrapHarsiHome(dir);
  const res = await ensureKernelVenv({ piHome: dir, fix: true });
  if (!res.ok) {
    throw new Error(`Failed to setup Python venv: ${res.summary}`);
  }
  sharedVenvDir = dir;
  sharedVenvPython = res.venvPython;
  return res.venvPython;
}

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
  if (sharedVenvDir) {
    await rm(sharedVenvDir, { recursive: true, force: true });
  }
});

describe("AC 4, AC 5, AC 8: MemoryExtension with Pi Durable Harness, ReplExtension mem.* tools, and pre-compaction flush", () => {
  it("routes repl_exec mem.* calls via api.executeTool(), captures inline corrections, triggers 10-turn/15-tool reviews, and flushes summary on real compaction", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "harsi-mem-e2e-"));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));

    const piHome = path.join(rootDir, "pi-home");
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    await bootstrapHarsiHome(piHome);
    const pythonBin = await getKernelPython();

    const store = await createMemoryStore({
      dbPath: path.join(piHome, "sessions", "memory.sqlite"),
      project: "harsi",
      workspaceDir,
    });
    cleanups.push(async () => store.close());

    const replController = createReplExtension({
      piHome,
      workspaceDir,
      pythonBin,
      noSandbox: true,
    });
    cleanups.push(() => replController.shutdownAll());

    const memoryController = createMemoryExtension({
      store,
      defaultRole: "builder",
      defaultModel: "claude-sonnet-4-6",
      hermes: {
        turnThreshold: 10,
        toolCallThreshold: 15,
        flushTimeoutMs: 5_000,
      },
    });

    const { models, faux } = createFauxModels({
      models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    });
    const registry = createRegistry();
    registry.install(replController.extension);
    registry.install(memoryController.extension);

    const storage = new MemoryStorage();
    const ctx = BACKGROUND_CONTEXT;
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? workspaceDir }),
        settings: {
          extensions: [replController.extension, memoryController.extension],
          compaction: {
            enabled: true,
            keepRecentTokens: 1,
            reserveTokens: 1,
          },
        },
      },
      ctx,
    );
    cleanups.push(() => harness.close(ctx).catch(() => undefined));

    const root = await harness.root(ctx);
    await root.configure(
      {
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        modelTools: [replController.replExecTool],
      },
      ctx,
    );

    // 1. Verify mem.* tools are callers:["tools"] only (not exposed directly to model).
    const agent = await root.agent(ctx);
    expect(agent.tools.map((t) => t.name)).toEqual(["repl_exec"]);
    expect(agent.callable.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "mem.current_project",
        "mem.search",
        "mem.timeline",
        "mem.get",
        "mem.save",
        "mem.summary",
      ]),
    );
    for (const tool of Object.values(memoryController.tools)) {
      expect(tool.callers).toEqual(["tools"]);
    }

    // 2. Turn 1: Exercise all 6 Python mem.* namespace calls via repl_exec.
    const pythonScript = [
      "import json",
      "proj = mem.current_project()",
      "s1 = mem.save('Pin Node 22 LTS for node:sqlite support', title='Node Version', tags=['node', 'sqlite'], kind='decision')",
      "s2 = mem.save('Enable SQLite WAL mode for fallback writes', title='WAL Mode', tags=['sqlite'], kind='note')",
      "hits = mem.search('Node 22 LTS', limit=5)",
      "tl = mem.timeline(s1['id'], before=0, after=2)",
      "got = mem.get([s1['id'], s2['id']])",
      "sums = mem.summary(limit=5)",
      "print(json.dumps({",
      "  'project': proj['project'],",
      "  'backend': proj['activeBackend'],",
      "  'saved_ids': [s1['id'], s2['id']],",
      "  'search_hits': len(hits),",
      "  'timeline_len': len(tl),",
      "  'got_len': len(got),",
      "  'summary_ok': sums['ok'],",
      "}))",
    ].join("\n");

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("repl_exec", { code: pythonScript })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Memory namespace round-trip complete."),
    ]);

    const sub1 = await root.submit(
      { type: "input", content: "Run the memory namespace check" },
      ctx,
    );
    const settled1 = await sub1.wait(ctx);
    expect(settled1.status).toBe("done");

    const view1 = await root.context(ctx);
    const toolResult = view1.messages.find((m) => m.role === "toolResult");
    const toolText =
      toolResult && "content" in toolResult
        ? toolResult.content
            .filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("")
        : "";
    expect(toolText).not.toContain("Traceback");
    const parsed = JSON.parse(toolText) as {
      project: string;
      backend: string;
      saved_ids: string[];
      search_hits: number;
      timeline_len: number;
      got_len: number;
      summary_ok: boolean;
    };
    expect(parsed.project).toBe("harsi");
    expect(parsed.backend).toBe("fts5_fallback");
    expect(parsed.saved_ids).toHaveLength(2);
    expect(parsed.search_hits).toBeGreaterThanOrEqual(1);
    expect(parsed.timeline_len).toBe(2);
    expect(parsed.got_len).toBe(2);
    expect(parsed.summary_ok).toBe(true);

    // 3. Turn 2: Inline correction capture via Hermes hook.
    faux.setResponses([fauxAssistantMessage("Noted.")]);
    const sub2 = await root.submit(
      {
        type: "input",
        content: "Actually, always run vitest before merging.",
      },
      ctx,
    );
    expect((await sub2.wait(ctx)).status).toBe("done");

    const corrections = memoryController.getCapturedCorrections();
    expect(corrections).toHaveLength(1);
    expect(corrections[0]?.correction.detected).toBe(true);
    expect(corrections[0]?.savedObservation?.kind).toBe("correction");
    expect(corrections[0]?.savedObservation?.content).toContain("vitest");

    // 4. Turns 3..10: trigger periodic review at 10 turns.
    for (let turn = 3; turn <= 10; turn += 1) {
      faux.setResponses([fauxAssistantMessage(`Ack turn ${turn}`)]);
      const s = await root.submit(
        { type: "input", content: `Regular turn ${turn}` },
        ctx,
      );
      expect((await s.wait(ctx)).status).toBe("done");
    }

    const reviewsAfter10Turns = memoryController.getReviewEvents();
    expect(reviewsAfter10Turns).toHaveLength(1);
    expect(reviewsAfter10Turns[0]?.reason).toBe("turns_threshold");
    expect(reviewsAfter10Turns[0]?.turnsSinceReview).toBe(10);

    // 5. Turn 11: 15 top-level tool calls trigger tool_calls_threshold review.
    const toolCalls = Array.from({ length: 15 }, (_, idx) =>
      fauxToolCall("repl_exec", { code: `print(${idx})` }),
    );
    faux.setResponses([
      fauxAssistantMessage(toolCalls, { stopReason: "toolUse" }),
      fauxAssistantMessage("Executed 15 tool calls."),
    ]);
    const sub11 = await root.submit(
      { type: "input", content: "Run 15 tool calls" },
      ctx,
    );
    expect((await sub11.wait(ctx)).status).toBe("done");

    const reviewsAfter15Tools = memoryController.getReviewEvents();
    expect(reviewsAfter15Tools).toHaveLength(2);
    expect(reviewsAfter15Tools[1]?.reason).toBe("tool_calls_threshold");
    expect(reviewsAfter15Tools[1]?.toolCallsSinceReview).toBe(15);

    // 6. Real Pi Durable compaction triggers beforeCompact flush of mem_session_summary.
    faux.setResponses([
      fauxAssistantMessage("Compacted conversation summary."),
    ]);
    const compactTaskId = await root.compact("Checkpoint session summary", ctx);
    const compactSettled = await harness.waitForTask(compactTaskId, ctx);
    expect(compactSettled.state.status).toBe("terminal");
    expect(compactSettled.state.outcome.status).toBe("completed");

    const flushHistory = memoryController.getFlushHistory();
    expect(flushHistory).toHaveLength(1);
    expect(flushHistory[0]?.flushed).toBe(true);
    expect(flushHistory[0]?.timedOut).toBe(false);

    const storedSummaries = await store.listSessionSummaries(10);
    expect(storedSummaries.length).toBeGreaterThanOrEqual(1);
    expect(storedSummaries[0]?.provenance.source).toBe(
      "hermes.precompact_flush",
    );
  }, 60_000);

  it("aborts pre-compaction flush cleanly at timeout cap when store hangs without wedging real Pi Durable compaction", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "harsi-mem-hang-"));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true }));

    const baseStore = await createMemoryStore({
      dbPath: path.join(rootDir, "memory.sqlite"),
      project: "harsi",
    });
    cleanups.push(async () => baseStore.close());

    // Wrap store so saveSessionSummary hangs until aborted.
    const hungStore = Object.create(baseStore) as MemoryStore;
    hungStore.saveSessionSummary = async (_input, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted on timeout")),
          { once: true },
        );
      });

    const memoryController = createMemoryExtension({
      store: hungStore,
      hermes: {
        flushTimeoutMs: 75,
      },
    });

    const { models, faux } = createFauxModels({
      models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    });
    const registry = createRegistry();
    registry.install(memoryController.extension);

    const storage = new MemoryStorage();
    const ctx = BACKGROUND_CONTEXT;
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? rootDir }),
        settings: {
          extensions: [memoryController.extension],
          compaction: {
            enabled: true,
            keepRecentTokens: 1,
            reserveTokens: 1,
          },
        },
      },
      ctx,
    );
    cleanups.push(() => harness.close(ctx).catch(() => undefined));

    const root = await harness.root(ctx);
    await root.configure(
      { model: { provider: faux.provider.id, modelId: faux.getModel().id } },
      ctx,
    );

    faux.setResponses([
      fauxAssistantMessage("First reply."),
      fauxAssistantMessage("Second reply."),
    ]);
    await (await root.submit({ type: "input", content: "Turn one" }, ctx)).wait(ctx);
    await (await root.submit({ type: "input", content: "Turn two" }, ctx)).wait(ctx);

    faux.setResponses([
      fauxAssistantMessage("Compacted cleanly despite hung memory store."),
    ]);
    const started = Date.now();
    const compactTaskId = await root.compact("Compact with hung store", ctx);
    const settled = await harness.waitForTask(compactTaskId, ctx);
    const elapsed = Date.now() - started;

    expect(settled.state.status).toBe("terminal");
    expect(settled.state.outcome.status).toBe("completed");
    expect(elapsed).toBeLessThan(3_000);
    const history = memoryController.getFlushHistory();
    expect(history).toHaveLength(1);
    expect(history[0]?.flushed).toBe(false);
    expect(history[0]?.timedOut).toBe(true);
  }, 30_000);
});
