import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createModels,
  createRegistry,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  Harness,
  MemoryStorage,
  NodeExecutionEnv,
} from "@harsi/core";
import {
  createReplExtension,
  ensureKernelVenv,
} from "@harsi/repl";
import { createRolesResolver } from "@harsi/roles";
import { afterAll, afterEach, describe, it } from "vitest";
import {
  createWorkflowsEngine,
  type ReviewLoopOutput,
} from "../src/index.js";

const tempDirs: string[] = [];
let sharedVenvDir: string | null = null;
let sharedVenvPython: string | null = null;

async function getSharedTestKernelPython(): Promise<string> {
  if (sharedVenvPython) {
    return sharedVenvPython;
  }
  const base = await mkdtemp(path.join(os.tmpdir(), "harsi-wf-shared-venv-"));
  await bootstrapHarsiHome(base);
  const res = await ensureKernelVenv({ piHome: base, fix: true });
  if (!res.ok) {
    throw new Error(`Failed to provision shared test venv: ${res.summary}`);
  }
  sharedVenvDir = base;
  sharedVenvPython = res.venvPython;
  return res.venvPython;
}

async function cleanupSharedTestKernelPython(): Promise<void> {
  if (sharedVenvDir) {
    const dir = sharedVenvDir;
    sharedVenvDir = null;
    sharedVenvPython = null;
    await rm(dir, { recursive: true, force: true });
  }
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 10_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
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
  await cleanupSharedTestKernelPython();
});

describe("@harsi/workflows: durable E2E (WorkflowTask, _wf_results, signals, reviewLoop, subagents)", () => {
  it("runs wf.run non-blocking from repl_exec, injects _wf_results[run_id], and wakes parent conversation", async () => {
    const rootDir = await makeTempDir("harsi-wf-e2e-repl-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "workspace");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);
    const venvPython = await getSharedTestKernelPython();
    const ctx = BACKGROUND_CONTEXT;

    const faux = fauxProvider({
      models: [{ id: "faux-1", name: "Faux 1" }],
    });

    const repl = createReplExtension({
      piHome,
      workspaceDir: repoDir,
      pythonBin: venvPython,
      readOnly: false,
    });
    const roles = createRolesResolver({
      piHome,
      repoDir,
      defaultRole: "developer",
      repl,
    });
    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "faux-1" },
      repl,
      roles,
    });

    engine.defineWorkflowFunction<{ readonly msg: string }, { readonly echoed: string }>({
      name: "echo_wf",
      execute: async (wfCtx, input) => {
        return wfCtx.step("echo-step", input, async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return { value: { echoed: input.msg } };
        });
      },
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

    const rootConv = await harness.root(ctx);
    await rootConv.configure(
      {
        model: { provider: faux.provider.id, modelId: "faux-1" },
        modelTools: [repl.replExecTool],
      },
      ctx,
    );

    faux.setResponses([
      // Turn 1: parent calls repl_exec -> wf.run("echo_wf", ...) returns running handle
      fauxAssistantMessage(
        [
          fauxToolCall("repl_exec", {
            code: [
              'h = wf.run("echo_wf", inputs={"msg": "ping"})',
              'print("STARTED", h.run_id, h.status)',
            ].join("\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Workflow started asynchronously."),
      // Turn 2 (automatically triggered by wakeParentConversation): read _wf_results[h.run_id]
      fauxAssistantMessage(
        [
          fauxToolCall("repl_exec", {
            code: [
              "entry = _wf_results[h.run_id]",
              'print("COMPLETED", entry["status"], entry["result"]["echoed"])',
            ].join("\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Confirmed workflow output from _wf_results."),
    ]);

    try {
      await rootConv.submit(
        {
          type: "input",
          content: [{ type: "text", text: "Run echo_wf in background" }],
        },
        ctx,
      );

      // Wait until both the background workflow AND the parent wake-up turn complete
      await waitUntil(() => {
        const runs = engine.journal.listRuns();
        return (
          runs.length === 1 &&
          runs[0]?.status === "completed" &&
          faux.state.callCount >= 4
        );
      });
      await rootConv.waitForIdle(ctx);

      const transcript = await rootConv.context(ctx);
      const serialized = JSON.stringify(transcript.messages);
      assert.ok(serialized.includes("STARTED wf_"), `Expected STARTED handle in ${serialized}`);
      assert.ok(serialized.includes("running"), `Expected running status in ${serialized}`);
      assert.ok(
        serialized.includes("COMPLETED completed ping"),
        `Expected _wf_results wakeup output in ${serialized}`,
      );
    } finally {
      await repl.shutdownAll();
      await harness.close(ctx);
      await engine.close();
    }
  }, 15_000);

  it("supports CheckpointDecisionSignal approve, edit, and reject on parked WorkflowTasks", async () => {
    const rootDir = await makeTempDir("harsi-wf-cp-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "repo");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);
    const ctx = BACKGROUND_CONTEXT;

    const faux = fauxProvider({
      models: [{ id: "faux-1", name: "Faux 1" }],
    });
    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "faux-1" },
    });

    const preCounts = new Map<string, number>();
    const postCounts = new Map<string, number>();

    engine.defineWorkflowFunction<
      { readonly target: string },
      { readonly decision: string; readonly effectiveTarget: string }
    >({
      name: "deploy_with_checkpoint",
      execute: async (wfCtx, input) => {
        const prepared = await wfCtx.step("prepare", { target: input.target }, async () => {
          preCounts.set(wfCtx.runId, (preCounts.get(wfCtx.runId) ?? 0) + 1);
          return { value: `prepared:${input.target}` };
        });

        const cp = await wfCtx.checkpoint("deploy-gate", { target: input.target });
        const edited = cp.editedPayload as { readonly target?: string } | undefined;
        const effectiveTarget = edited?.target ?? input.target;

        await wfCtx.step("deploy", { prepared, effectiveTarget }, async () => {
          postCounts.set(wfCtx.runId, (postCounts.get(wfCtx.runId) ?? 0) + 1);
          return { value: `deployed:${effectiveTarget}` };
        });

        return { decision: cp.decision, effectiveTarget };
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
      // 1) edit
      const editHandle = await engine.startWorkflow(
        {
          runId: "run_cp_edit",
          workflowName: "deploy_with_checkpoint",
          input: { target: "staging" },
          wakeParent: false,
        },
        ctx,
      );
      await waitUntil(() => engine.journal.getRun(editHandle.run_id)?.status === "parked");
      assert.equal(preCounts.get("run_cp_edit"), 1);
      assert.equal(postCounts.get("run_cp_edit"), undefined);

      await engine.resolveCheckpoint(
        "run_cp_edit",
        "deploy-gate",
        { decision: "edit", editedPayload: { target: "prod-canary" } },
        ctx,
      );
      const editOutcome = await engine.waitForRun("run_cp_edit");
      assert.equal(editOutcome.status, "completed");
      assert.deepEqual(editOutcome.result, {
        decision: "edit",
        effectiveTarget: "prod-canary",
      });
      // prepare replayed from SQLite without re-executing
      assert.equal(preCounts.get("run_cp_edit"), 1);
      assert.equal(postCounts.get("run_cp_edit"), 1);

      // 2) approve
      const approveHandle = await engine.startWorkflow(
        {
          runId: "run_cp_approve",
          workflowName: "deploy_with_checkpoint",
          input: { target: "eu-west" },
          wakeParent: false,
        },
        ctx,
      );
      await waitUntil(() => engine.journal.getRun(approveHandle.run_id)?.status === "parked");
      await engine.resolveCheckpoint("run_cp_approve", "deploy-gate", { decision: "approve" }, ctx);
      const approveOutcome = await engine.waitForRun("run_cp_approve");
      assert.equal(approveOutcome.status, "completed");
      assert.deepEqual(approveOutcome.result, {
        decision: "approve",
        effectiveTarget: "eu-west",
      });

      // 3) reject
      const rejectHandle = await engine.startWorkflow(
        {
          runId: "run_cp_reject",
          workflowName: "deploy_with_checkpoint",
          input: { target: "prod" },
          wakeParent: false,
        },
        ctx,
      );
      await waitUntil(() => engine.journal.getRun(rejectHandle.run_id)?.status === "parked");
      await engine.resolveCheckpoint(
        "run_cp_reject",
        "deploy-gate",
        { decision: "reject", reason: "Freeze window active" },
        ctx,
      );
      const rejectOutcome = await engine.waitForRun("run_cp_reject");
      assert.equal(rejectOutcome.status, "failed");
      assert.ok(rejectOutcome.error?.includes("Freeze window active"));
      assert.equal(postCounts.get("run_cp_reject"), undefined);
    } finally {
      await harness.close(ctx);
      await engine.close();
    }
  });

  it("executes reviewLoop across multiple rounds (developer -> shell gate -> reviewer -> feedback -> approve)", async () => {
    const rootDir = await makeTempDir("harsi-wf-reviewloop-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "repo");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);
    const ctx = BACKGROUND_CONTEXT;

    const faux = fauxProvider({
      models: [{ id: "faux-1", name: "Faux 1" }],
    });

    const venvPython = await getSharedTestKernelPython();

    faux.setResponses([
      // Round 1 developer: does not create gate-pass.txt -> shellGate fails!
      fauxAssistantMessage("Round 1: implemented initial handler without marker."),
      // Round 2 developer: creates gate-pass.txt via repl_exec -> shellGate passes -> reviewer runs!
      fauxAssistantMessage(
        [fauxToolCall("repl_exec", { code: 'fs.write("gate-pass.txt", "ok\\n")' })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Round 2: added gate-pass.txt."),
      // Round 2 reviewer: rejects with feedback
      fauxAssistantMessage(
        [
          fauxToolCall("workflow_result", {
            approved: false,
            summary: "Missing approved.txt output",
            issues: ["Create approved.txt"],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      // Round 3 developer: creates approved.txt via repl_exec -> shellGate passes -> reviewer approves!
      fauxAssistantMessage(
        [fauxToolCall("repl_exec", { code: 'fs.write("approved.txt", "verified\\n")' })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Round 3: created approved.txt."),
      // Round 3 reviewer: approves via workflow_result
      fauxAssistantMessage(
        [
          fauxToolCall("workflow_result", {
            approved: true,
            summary: "Shell gate and review criteria passed",
            issues: [],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);

    const repl = createReplExtension({
      piHome,
      workspaceDir: repoDir,
      pythonBin: venvPython,
      readOnly: false,
    });
    const roles = createRolesResolver({
      piHome,
      repoDir,
      defaultRole: "developer",
      repl,
    });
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

    try {
      const handle = await engine.startWorkflow(
        {
          runId: "run_review_loop_1",
          workflowName: "reviewLoop",
          input: {
            task: "Ensure gate-pass.txt and approved.txt exist",
            maxRounds: 4,
            shellGate: "test -f gate-pass.txt",
            criteria: "gate-pass.txt and approved.txt present",
          },
          wakeParent: false,
        },
        ctx,
      );
      const outcome = await engine.waitForRun(handle.run_id);
      assert.equal(outcome.status, "completed");
      const out = outcome.result as unknown as ReviewLoopOutput;
      assert.equal(out.approved, true);
      assert.equal(out.rounds, 3);
      assert.equal(existsSync(path.join(repoDir, "gate-pass.txt")), true);
      assert.equal(existsSync(path.join(repoDir, "approved.txt")), true);
    } finally {
      await repl.shutdownAll();
      await harness.close(ctx);
      await engine.close();
    }
  }, 15_000);

  it("supports subagents.{run,list,inspect,steer,stop,retry} lifecycle via repl_exec", async () => {
    const rootDir = await makeTempDir("harsi-wf-subagents-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "workspace");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);
    const venvPython = await getSharedTestKernelPython();
    const ctx = BACKGROUND_CONTEXT;

    const faux = fauxProvider({
      models: [{ id: "faux-1", name: "Faux 1" }],
    });

    // Concurrency-safe response dispatcher for parent vs child subagent turns
    const dispatchResponse = (reqCtx: { readonly messages: readonly unknown[] }) => {
      const text = JSON.stringify(reqCtx.messages);
      if (text.includes("Check lifecycle of subagents")) {
        if (text.includes("STEER_STOP_RETRY")) {
          return fauxAssistantMessage("Subagent lifecycle verified.");
        }
        if (text.includes("RUN_LIST_INSP")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("repl_exec", {
                code: [
                  'aid = r1["agentId"]',
                  'st = subagents.steer(aid, "Focus on errors")',
                  'sp = subagents.stop(aid)',
                  'rt = subagents.retry(aid)',
                  'print("STEER_STOP_RETRY", st["steered"], sp["stopped"], rt["retried"])',
                ].join("\n"),
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage(
          [
            fauxToolCall("repl_exec", {
              code: [
                'r1 = subagents.run("scout", "Scan module A", workspace="inherit")',
                "listed = subagents.list()",
                'insp = subagents.inspect(r1["agentId"])',
                'print("RUN_LIST_INSP", r1["agentId"], len(listed), insp["role"], insp["status"])',
              ].join("\n"),
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("Subagent reply: done");
    };
    faux.setResponses(Array.from({ length: 12 }, () => dispatchResponse));

    const repl = createReplExtension({
      piHome,
      workspaceDir: repoDir,
      pythonBin: venvPython,
      readOnly: false,
    });
    const roles = createRolesResolver({
      piHome,
      repoDir,
      defaultRole: "developer",
      repl,
    });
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

    const rootConv = await harness.root(ctx);
    await rootConv.configure(
      {
        model: { provider: faux.provider.id, modelId: "faux-1" },
        modelTools: [repl.replExecTool],
      },
      ctx,
    );

    try {
      await rootConv.submit(
        {
          type: "input",
          content: [{ type: "text", text: "Check lifecycle of subagents" }],
        },
        ctx,
      );
      await rootConv.waitForIdle(ctx);
      await engine.waitForSubagent("sub_1").catch(() => undefined);

      const transcript = await rootConv.context(ctx);
      const serialized = JSON.stringify(transcript.messages);
      assert.ok(
        serialized.includes("RUN_LIST_INSP sub_1 1 scout"),
        `Expected subagents.run/list/inspect in ${serialized}`,
      );
      assert.ok(
        serialized.includes("STEER_STOP_RETRY True True True"),
        `Expected subagents.steer/stop/retry in ${serialized}`,
      );
    } finally {
      await repl.shutdownAll();
      await harness.close(ctx);
      await engine.close();
    }
  }, 15_000);
});
