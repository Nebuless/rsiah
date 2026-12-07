import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type AssistantMessage,
  type AssistantMessageEvent,
  BACKGROUND_CONTEXT,
  bool,
  bootstrapHarsiHome,
  createFauxCore,
  createModels,
  createProvider,
  createRegistry,
  type ConversationId,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  Harness,
  int,
  MemoryStorage,
  NodeExecutionEnv,
  obj,
  str,
} from "@harsi/core";
import { createReplExtension, ensureKernelVenv } from "@harsi/repl";
import { detectSandboxBackend } from "@harsi/guardrails";
import { createRolesResolver, expandSkillPrompt, resolveRole } from "@harsi/roles";
import { afterAll, afterEach, describe, it } from "vitest";
import {
  createWorkflowsEngine,
  WorkflowBudgetExceededError,
  type WorkflowBudgetWarning,
  WorkflowResultValidationError,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
let sharedVenvDir: string | null = null;
let sharedVenvPython: string | null = null;

async function getSharedTestKernelPython(): Promise<string> {
  if (sharedVenvPython) {
    return sharedVenvPython;
  }
  const base = await mkdtemp(path.join(os.tmpdir(), "harsi-prim-venv-"));
  await bootstrapHarsiHome(base);
  const res = await ensureKernelVenv({ piHome: base, fix: true });
  if (!res.ok) {
    throw new Error(`Failed to provision shared test venv: ${res.summary}`);
  }
  sharedVenvDir = base;
  sharedVenvPython = res.venvPython;
  return res.venvPython;
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Harsi Test"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "harsi@example.com"], {
    cwd: repoDir,
  });
  await writeFile(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

afterAll(async () => {
  if (sharedVenvDir) {
    const dir = sharedVenvDir;
    sharedVenvDir = null;
    sharedVenvPython = null;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("@harsi/workflows: primitives (skill pipeline, schema/onYield, withWorktree, budgets)", () => {
  it("executes a compiled -> skill chain through wf.pipeline() with stage outputs chained forward", async () => {
    const root = await makeTempDir("harsi-wf-skill-pipe-");
    const piHome = path.join(root, "pi-home");
    const repoDir = path.join(root, "repo");
    await bootstrapHarsiHome(piHome);
    await mkdir(repoDir, { recursive: true });

    const skillsDir = path.join(piHome, "harness", "skills");
    for (const slug of ["plan", "implement", "verify"]) {
      await mkdir(path.join(skillsDir, slug), { recursive: true });
      await writeFile(
        path.join(skillsDir, slug, "SKILL.md"),
        `---\ndescription: ${slug} skill\n---\nPerform ${slug} step carefully.`,
        "utf8",
      );
    }

    const { role: devRole } = await resolveRole("developer", { piHome, repoDir });
    const plan = await expandSkillPrompt(
      "/skill:plan -> /skill:implement -> /skill:verify Build cache module",
      { piHome, repoDir, role: devRole },
    );
    assert.equal(plan.kind, "pipeline");
    if (plan.kind !== "pipeline") {
      throw new Error("Expected pipeline plan");
    }

    const ctx = BACKGROUND_CONTEXT;
    const seenPrompts: string[] = [];
    const faux = fauxProvider({
      models: [{ id: "faux-1", name: "Faux 1" }],
    });
    faux.setResponses([
      (reqCtx) => {
        const last = reqCtx.messages[reqCtx.messages.length - 1];
        seenPrompts.push(JSON.stringify(last?.content ?? ""));
        return fauxAssistantMessage("PLAN_OUT: cache spec");
      },
      (reqCtx) => {
        const last = reqCtx.messages[reqCtx.messages.length - 1];
        seenPrompts.push(JSON.stringify(last?.content ?? ""));
        return fauxAssistantMessage("IMPL_OUT: cache.ts");
      },
      (reqCtx) => {
        const last = reqCtx.messages[reqCtx.messages.length - 1];
        seenPrompts.push(JSON.stringify(last?.content ?? ""));
        return fauxAssistantMessage("VERIFY_OUT: all tests green");
      },
    ]);

    const roles = createRolesResolver({ piHome, repoDir });
    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "faux-1" },
      roles,
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(roles.extension);
    registry.install(engine.extension);

    const harness = await Harness.open(
      new MemoryStorage(),
      {
        models,
        registry,
        env: async (target) => new NodeExecutionEnv({ cwd: target.cwd ?? repoDir }),
        settings: { extensions: [roles.extension, engine.extension] },
      },
      ctx,
    );
    engine.attachHarness(harness);

    try {
      const handle = await engine.startWorkflow(
        {
          workflowName: "__wf_pipeline__",
          input: {
            stages: plan.stages.map((s) => ({
              slug: s.slug,
              name: s.slug,
              skillContent: s.skillContent,
              role: "developer",
            })),
            inputs: plan.initialInput,
          },
          wakeParent: false,
        },
        ctx,
      );
      const outcome = await engine.waitForRun(handle.run_id);
      assert.equal(outcome.status, "completed");
      const res = outcome.result as unknown as {
        readonly finalOutput: string;
        readonly stages: readonly string[];
      };
      assert.equal(res.finalOutput, "VERIFY_OUT: all tests green");
      assert.deepEqual(res.stages, [
        "PLAN_OUT: cache spec",
        "IMPL_OUT: cache.ts",
        "VERIFY_OUT: all tests green",
      ]);
      assert.ok(seenPrompts[0]?.includes("Build cache module"));
      assert.ok(seenPrompts[1]?.includes("PLAN_OUT: cache spec"));
      assert.ok(seenPrompts[2]?.includes("IMPL_OUT: cache.ts"));
    } finally {
      await harness.close(ctx);
      await engine.close();
    }
  });

  it("validates workflow_result with onYield repair (repair-then-succeed and >2 failure exhaustion)", async () => {
    const root = await makeTempDir("harsi-wf-schema-");
    const piHome = path.join(root, "pi-home");
    const repoDir = path.join(root, "repo");
    await bootstrapHarsiHome(piHome);
    await mkdir(repoDir, { recursive: true });
    const ctx = BACKGROUND_CONTEXT;

    const ResultSchema = obj({
      approved: bool(),
      score: int({ minimum: 1, maximum: 100 }),
      note: str({ minLength: 1 }),
    });

    const faux = fauxProvider({
      models: [{ id: "faux-1", name: "Faux 1" }],
    });
    // Case A:
    // 1) plain text without calling workflow_result -> onYield injects repair #1
    // 2) invalid workflow_result call (wrong types) -> tool returns error
    // 3) valid workflow_result call -> succeeds and terminates!
    // Case B (maxRepairTurns=2):
    // 4-6) 3 plain-text turns with no workflow_result -> exhausts 2 repair turns and fails!
    faux.setResponses([
      fauxAssistantMessage("Here are my thoughts without calling the tool."),
      fauxAssistantMessage(
        [fauxToolCall("workflow_result", { approved: "not-a-bool", score: 500 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("workflow_result", { approved: true, score: 95, note: "solid" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("plain text 1"),
      fauxAssistantMessage("plain text 2 (repair 1)"),
      fauxAssistantMessage("plain text 3 (repair 2 exhausted)"),
    ]);

    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "faux-1" },
    });
    engine.defineWorkflowFunction<
      { readonly mode: "succeed" | "exhaust" },
      unknown
    >({
      name: "schema_test",
      execute: async (wfCtx, input) => {
        const res = await wfCtx.agent<{ approved: boolean; score: number; note: string }>(
          `Produce result for ${input.mode}`,
          {
            role: "reviewer",
            schema: ResultSchema,
            maxRepairTurns: 2,
          },
        );
        return res.output;
      },
    });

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

    try {
      const ok = await engine.executeDirect<{
        approved: boolean;
        score: number;
        note: string;
      }>({
        runId: "run_schema_ok",
        workflowName: "schema_test",
        input: { mode: "succeed" },
      });
      assert.deepEqual(ok, { approved: true, score: 95, note: "solid" });

      await assert.rejects(
        () =>
          engine.executeDirect({
            runId: "run_schema_fail",
            workflowName: "schema_test",
            input: { mode: "exhaust" },
          }),
        WorkflowResultValidationError,
      );
    } finally {
      await harness.close(ctx);
      await engine.close();
    }
  });

  it("isolates withWorktree into .pi/worktrees/<runId>/<name>, scopes agent cwd + OS sandbox, and cleans up", async () => {
    const root = await makeTempDir("harsi-wf-worktree-");
    const piHome = path.join(root, "pi-home");
    const repoDir = path.join(root, "repo");
    await bootstrapHarsiHome(piHome);
    await initGitRepo(repoDir);
    const credPath = path.join(piHome, "credentials", "auth.json");
    await writeFile(credPath, JSON.stringify({ secret: "DO_NOT_LEAK" }), "utf8");
    const venvPython = await getSharedTestKernelPython();
    const ctx = BACKGROUND_CONTEXT;

    const faux = fauxProvider({
      models: [{ id: "faux-1", name: "Faux 1" }],
    });
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("repl_exec", {
            code: [
              'fs.write("worktree-only.txt", "isolated-content\\n")',
              "try:",
              `    open(${JSON.stringify(credPath)}, "r").read()`,
              '    print("CRED_UNEXPECTED")',
              "except Exception as exc:",
              '    print("CRED_MASKED", type(exc).__name__)',
            ].join("\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Created worktree-only.txt inside worktree"),
    ]);

    const repl = createReplExtension({
      piHome,
      workspaceDir: repoDir,
      pythonBin: venvPython,
      readOnly: false,
    });
    const roles = createRolesResolver({ piHome, repoDir, repl });
    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "faux-1" },
      repl,
      roles,
    });

    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    registry.install(repl.extension);
    registry.install(roles.extension);
    registry.install(engine.extension);

    const harness = await Harness.open(
      new MemoryStorage(),
      {
        models,
        registry,
        env: async (target) => new NodeExecutionEnv({ cwd: target.cwd ?? repoDir }),
        settings: {
          extensions: [repl.extension, roles.extension, engine.extension],
        },
      },
      ctx,
    );
    engine.attachHarness(harness);

    let observedWtPath = "";
    let observedFileContent = "";
    let observedChildConvId = "";

    engine.defineWorkflowFunction<Record<string, unknown>, { readonly wtPath: string; readonly content: string }>({
      name: "wt_test",
      execute: async (wfCtx) => {
        return wfCtx.withWorktree({ name: "feat-wt" }, async (wtCtx) => {
          observedWtPath = wtCtx.worktreePath;
          assert.ok(
            wtCtx.worktreePath.includes(
              path.join(".pi", "worktrees", wfCtx.runId, "feat-wt"),
            ),
          );
          assert.equal(existsSync(wtCtx.worktreePath), true);

          const agentRes = await wtCtx.agent("Write worktree-only.txt via repl_exec", {
            role: "developer",
          });
          observedChildConvId = agentRes.convId;

          const written = await readFile(
            path.join(wtCtx.worktreePath, "worktree-only.txt"),
            "utf8",
          );
          observedFileContent = written;
          // Main repository directory MUST remain untouched
          assert.equal(existsSync(path.join(repoDir, "worktree-only.txt")), false);

          return { wtPath: wtCtx.worktreePath, content: written };
        });
      },
    });

    try {
      const out = await engine.executeDirect<{
        readonly wtPath: string;
        readonly content: string;
      }>({
        runId: "run_wt_1",
        workflowName: "wt_test",
        input: {},
      });
      assert.equal(out.content, "isolated-content\n");
      assert.equal(observedFileContent, "isolated-content\n");
      assert.ok(observedChildConvId.length > 0);
      if ((await detectSandboxBackend()) !== "none") {
        const childConv = await harness.conversation(
          Number(observedChildConvId) as ConversationId,
          ctx,
        );
        assert.ok(childConv, "Expected child worktree conversation");
        const childView = await childConv.context(ctx);
        const childText = JSON.stringify(childView.messages);
        assert.ok(
          childText.includes("CRED_MASKED"),
          `Expected sandbox credential masking inside worktree, got: ${childText}`,
        );
      }
      // Worktree directory and branch MUST be cleaned up after exit
      assert.equal(existsSync(observedWtPath), false);
      assert.equal(existsSync(path.join(repoDir, "worktree-only.txt")), false);

      const { stdout: wtList } = await execFileAsync("git", ["worktree", "list"], {
        cwd: repoDir,
      });
      assert.equal(wtList.includes("feat-wt"), false);
    } finally {
      await repl.shutdownAll();
      await harness.close(ctx);
      await engine.close();
    }
  }, 15_000);

  it("enforces soft warnings and hard USD/token workflow budgets from docs['pi.usage']", async () => {
    const root = await makeTempDir("harsi-wf-budget-");
    const piHome = path.join(root, "pi-home");
    const repoDir = path.join(root, "repo");
    await bootstrapHarsiHome(piHome);
    await mkdir(repoDir, { recursive: true });
    const ctx = BACKGROUND_CONTEXT;

    const faux = createFauxCore({
      models: [{ id: "metered-model", name: "Metered Model" }],
    });

    faux.setResponses([
      fauxAssistantMessage("step1-ok ".repeat(150)),
      fauxAssistantMessage("step2-over-hard ".repeat(150)),
    ]);

    const wrapStream = (fn: typeof faux.stream): typeof faux.stream =>
      (model, aiCtx, streamOpts) => {
        const stream = fn(model, aiCtx, streamOpts);
        const origPush = stream.push.bind(stream);
        const origEnd = stream.end.bind(stream);
        const stampCost = (msg: AssistantMessage) => {
          msg.usage.cost = {
            input: 0.015,
            output: 0.015,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0.03,
          };
        };
        stream.push = (event: AssistantMessageEvent) => {
          if (event.type === "done") {
            stampCost(event.message);
          }
          return origPush(event);
        };
        stream.end = (result?: AssistantMessage) => {
          if (result) {
            stampCost(result);
          }
          return origEnd(result);
        };
        return stream;
      };

    const meteredProvider = createProvider({
      id: faux.provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: faux.models,
      api: {
        stream: wrapStream(faux.stream),
        streamSimple: wrapStream(faux.streamSimple),
        fetchDeferred: faux.fetchDeferred,
        cancelDeferred: faux.cancelDeferred,
      },
    });

    const warnings: WorkflowBudgetWarning[] = [];
    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: meteredProvider.id, modelId: "metered-model" },
      onBudgetWarning: (w) => {
        warnings.push(w);
      },
    });

    engine.defineWorkflowFunction<Record<string, unknown>, string>({
      name: "budget_test",
      execute: async (wfCtx) => {
        await wfCtx.agent("Step 1", { role: "scout", stepKey: "b1" });
        await wfCtx.agent("Step 2", { role: "scout", stepKey: "b2" });
        return "done";
      },
    });

    const models = createModels();
    models.setProvider(meteredProvider);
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

    try {
      await assert.rejects(
        () =>
          engine.executeDirect({
            runId: "run_budget_1",
            workflowName: "budget_test",
            input: {},
            budget: {
              softUsd: 0.02,
              hardUsd: 0.05,
              softTokens: 100,
              hardTokens: 5000,
            },
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkflowBudgetExceededError);
          assert.equal(err.kind, "cost_usd");
          assert.equal(err.limit, 0.05);
          assert.ok(err.actual > 0.05);
          return true;
        },
      );

      assert.ok(warnings.some((w) => w.kind === "cost_usd" && w.limit === 0.02));
      assert.ok(warnings.some((w) => w.kind === "tokens" && w.limit === 100));
    } finally {
      await harness.close(ctx);
      await engine.close();
    }
  });
});
