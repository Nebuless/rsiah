import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createModels,
  createRegistry,
  fauxAssistantMessage,
  fauxProvider,
  Harness,
  MemoryStorage,
  NodeExecutionEnv,
} from "@harsi/core";
import { afterEach, describe, it } from "vitest";
import {
  createWorkflowsEngine,
  DivergentWorkflowReplayError,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("@harsi/workflows: SQLite journal, crash/resume replay, and zero QuickJS", () => {
  it("persists wf_runs and wf_steps in WAL mode and replays after crash with zero duplicate step execution", async () => {
    const root = await makeTempDir("harsi-wf-replay-");
    const piHome = path.join(root, "pi-home");
    const repoDir = path.join(root, "repo");
    await bootstrapHarsiHome(piHome);
    const dbPath = path.join(piHome, "run", "workflows.sqlite");

    let step1Calls = 0;
    let step2Calls = 0;

    // Phase 1: engine 1 executes step1, then crashes during step2 before completion.
    const engine1 = createWorkflowsEngine({
      piHome,
      repoDir,
      journalDbPath: dbPath,
      defaultModel: { provider: "faux", modelId: "faux-1" },
    });

    engine1.defineWorkflowFunction<{ readonly target: string }, { readonly final: string }>({
      name: "crash_demo",
      execute: async (wfCtx, input) => {
        const s1 = await wfCtx.step(
          "step-1-analyze",
          { target: input.target },
          async () => {
            step1Calls += 1;
            return { value: `analyzed:${input.target}`, costUsd: 0.01, tokensUsed: 120 };
          },
          "agent",
        );
        const s2 = await wfCtx.step(
          "step-2-finalize",
          { fromStep1: s1 },
          async () => {
            step2Calls += 1;
            throw new Error("Simulated abrupt worker crash during step 2");
          },
          "agent",
        );
        return { final: `${s1}|${s2}` };
      },
    });

    await assert.rejects(
      () =>
        engine1.executeDirect({
          runId: "run_crash_1",
          workflowName: "crash_demo",
          input: { target: "packages/core" },
        }),
      /Simulated abrupt worker crash during step 2/,
    );
    assert.equal(step1Calls, 1);
    assert.equal(step2Calls, 1);
    await engine1.close();

    // Verify SQLite WAL mode + persisted step state
    const inspectDb = new DatabaseSync(dbPath);
    const journalModeRow = inspectDb.prepare("PRAGMA journal_mode").get() as {
      journal_mode?: string;
    };
    assert.equal(journalModeRow.journal_mode?.toLowerCase(), "wal");
    const runRow = inspectDb
      .prepare("SELECT status, cost_usd, tokens_used FROM wf_runs WHERE run_id = ?")
      .get("run_crash_1") as { status: string; cost_usd: number; tokens_used: number };
    assert.equal(runRow.status, "failed");
    assert.equal(runRow.tokens_used, 120);
    inspectDb.close();

    // Phase 2: fresh engine reopens the exact same SQLite journal; step1 MUST replay from journal.
    const engine2 = createWorkflowsEngine({
      piHome,
      repoDir,
      journalDbPath: dbPath,
      defaultModel: { provider: "faux", modelId: "faux-1" },
    });

    engine2.defineWorkflowFunction<{ readonly target: string }, { readonly final: string }>({
      name: "crash_demo",
      execute: async (wfCtx, input) => {
        const s1 = await wfCtx.step(
          "step-1-analyze",
          { target: input.target },
          async () => {
            step1Calls += 1;
            return { value: `analyzed:${input.target}`, costUsd: 0.01, tokensUsed: 120 };
          },
          "agent",
        );
        const s2 = await wfCtx.step(
          "step-2-finalize",
          { fromStep1: s1 },
          async () => {
            step2Calls += 1;
            return { value: `done:${s1}`, costUsd: 0.02, tokensUsed: 200 };
          },
          "agent",
        );
        return { final: `${s1}|${s2}` };
      },
    });

    const resumed = await engine2.executeDirect<{ readonly final: string }>({
      runId: "run_crash_1",
      workflowName: "crash_demo",
      input: { target: "packages/core" },
    });

    assert.equal(resumed.final, "analyzed:packages/core|done:analyzed:packages/core");
    // Step 1 had ZERO duplicate execution across process restart
    assert.equal(step1Calls, 1);
    assert.equal(step2Calls, 2);

    const completedRun = engine2.journal.getRun("run_crash_1");
    assert.equal(completedRun?.status, "completed");
    assert.equal(completedRun?.tokensUsed, 320);
    assert.ok(Math.abs((completedRun?.costUsd ?? 0) - 0.03) < 1e-9);
    await engine2.close();
  });

  it("replays durable wf.agent steps after SQLite reopen with zero duplicate model calls", async () => {
    const root = await makeTempDir("harsi-wf-agent-replay-");
    const piHome = path.join(root, "pi-home");
    const repoDir = path.join(root, "repo");
    await bootstrapHarsiHome(piHome);
    const dbPath = path.join(piHome, "run", "workflows.sqlite");
    const ctx = BACKGROUND_CONTEXT;

    const faux = fauxProvider({
      models: [{ id: "faux-1", name: "Faux 1" }],
    });
    faux.setResponses([
      fauxAssistantMessage("scout-report: clean"),
      fauxAssistantMessage("post-crash-reviewer: approved"),
    ]);

    const openHarnessFor = async (engine: ReturnType<typeof createWorkflowsEngine>) => {
      const models = createModels();
      models.setProvider(faux.provider);
      const registry = createRegistry();
      registry.install(engine.extension);
      const harness = await Harness.open(
        new MemoryStorage(),
        {
          models,
          registry,
          env: async (target) => new NodeExecutionEnv({ cwd: target.cwd ?? repoDir }),
          settings: { extensions: [engine.extension] },
        },
        ctx,
      );
      engine.attachHarness(harness);
      return harness;
    };

    // Run 1: step1 calls model (callCount=1), step2 crashes
    const engine1 = createWorkflowsEngine({
      piHome,
      repoDir,
      journalDbPath: dbPath,
      defaultModel: { provider: faux.provider.id, modelId: "faux-1" },
    });
    const harness1 = await openHarnessFor(engine1);
    engine1.defineWorkflowFunction<{ readonly topic: string }, { readonly a1: string; readonly a2: string }>({
      name: "two_agent_crash",
      execute: async (wfCtx, input) => {
        const a1 = await wfCtx.agent<string>(`Inspect ${input.topic}`, {
          role: "scout",
          stepKey: "step-1-scout",
        });
        await wfCtx.step("crash-gate", { after: a1.output }, async () => {
          throw new Error("Crash before second agent");
        });
        const a2 = await wfCtx.agent<string>(`Review ${a1.output}`, {
          role: "reviewer",
          stepKey: "step-2-reviewer",
        });
        return { a1: a1.output, a2: a2.output };
      },
    });

    await assert.rejects(
      () =>
        engine1.executeDirect({
          runId: "run_agent_replay",
          workflowName: "two_agent_crash",
          input: { topic: "auth" },
        }),
      /Crash before second agent/,
    );
    assert.equal(faux.state.callCount, 1);
    await harness1.close(ctx);
    await engine1.close();

    // Run 2: reopen SQLite DB, step1 replays from journal (0 extra model calls), step2 runs once
    const engine2 = createWorkflowsEngine({
      piHome,
      repoDir,
      journalDbPath: dbPath,
      defaultModel: { provider: faux.provider.id, modelId: "faux-1" },
    });
    const harness2 = await openHarnessFor(engine2);
    engine2.defineWorkflowFunction<{ readonly topic: string }, { readonly a1: string; readonly a2: string }>({
      name: "two_agent_crash",
      execute: async (wfCtx, input) => {
        const a1 = await wfCtx.agent<string>(`Inspect ${input.topic}`, {
          role: "scout",
          stepKey: "step-1-scout",
        });
        await wfCtx.step("crash-gate", { after: a1.output }, async () => ({ value: "ok" }));
        const a2 = await wfCtx.agent<string>(`Review ${a1.output}`, {
          role: "reviewer",
          stepKey: "step-2-reviewer",
        });
        return { a1: a1.output, a2: a2.output };
      },
    });

    const out = await engine2.executeDirect<{ readonly a1: string; readonly a2: string }>({
      runId: "run_agent_replay",
      workflowName: "two_agent_crash",
      input: { topic: "auth" },
    });
    assert.equal(out.a1, "scout-report: clean");
    assert.equal(out.a2, "post-crash-reviewer: approved");
    // Total model calls across BOTH runs = 2 (1 before crash + 1 after resume = 0 duplicates)
    assert.equal(faux.state.callCount, 2);

    await harness2.close(ctx);
    await engine2.close();
  });

  it("throws DivergentWorkflowReplayError when a replayed step receives changed input", async () => {
    const root = await makeTempDir("harsi-wf-diverge-");
    const piHome = path.join(root, "pi-home");
    const repoDir = path.join(root, "repo");
    await bootstrapHarsiHome(piHome);
    const dbPath = path.join(piHome, "run", "workflows.sqlite");

    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      journalDbPath: dbPath,
      defaultModel: { provider: "faux", modelId: "faux-1" },
    });

    engine.defineWorkflowFunction<{ readonly target: string; readonly version: number }, string>({
      name: "diverge_test",
      execute: async (wfCtx, input) => {
        return wfCtx.step("step-1", { target: input.target }, async () => ({
          value: `ok:${input.target}`,
        }));
      },
    });

    const first = await engine.executeDirect<string>({
      runId: "run_div_1",
      workflowName: "diverge_test",
      input: { target: "alpha", version: 1 },
    });
    assert.equal(first, "ok:alpha");

    await assert.rejects(
      () =>
        engine.executeDirect({
          runId: "run_div_1",
          workflowName: "diverge_test",
          input: { target: "beta", version: 1 },
        }),
      (err: unknown) => {
        assert.ok(err instanceof DivergentWorkflowReplayError);
        assert.equal(err.runId, "run_div_1");
        assert.equal(err.stepKey, "step-1");
        assert.notEqual(err.expectedDigest, err.actualDigest);
        return true;
      },
    );

    await engine.close();
  });

  it("contains zero QuickJS dependencies anywhere in package manifests", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const pkgPaths = [
      path.join(repoRoot, "package.json"),
      path.join(repoRoot, "packages/core/package.json"),
      path.join(repoRoot, "packages/roles/package.json"),
      path.join(repoRoot, "packages/workflows/package.json"),
      path.join(repoRoot, "packages/repl/package.json"),
    ];
    for (const pkgPath of pkgPaths) {
      const raw = await readFile(pkgPath, "utf8");
      assert.equal(
        /quickjs/i.test(raw),
        false,
        `Unexpected QuickJS reference in ${pkgPath}`,
      );
    }
  });
});
