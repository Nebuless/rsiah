import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  type ConversationId,
  createModels,
  createRegistry,
  type Extension,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  Harness,
  MemoryStorage,
  NodeExecutionEnv,
  type ToolExecutionApi,
} from "@harsi/core";
import { createRolesResolver } from "@harsi/roles";
import { afterEach, describe, it } from "vitest";
import { createWorkflowsEngine, WorkflowJournal } from "../src/index.js";

const execFileAsync = promisify(execFile);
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

function makeFakeApi(conversationId: number): ToolExecutionApi {
  return {
    conversationId: conversationId as ConversationId,
  } as unknown as ToolExecutionApi;
}

function getEngineTool(
  engine: ReturnType<typeof createWorkflowsEngine>,
  name: string,
) {
  const tools = engine.extension.tools ?? [];
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    throw new Error(`Tool not found on WorkflowsEngine: ${name}`);
  }
  return tool;
}

async function openTestHarness(params: {
  readonly repoDir: string;
  readonly faux: ReturnType<typeof fauxProvider>;
  readonly extensions: readonly Extension[];
}): Promise<Harness> {
  const models = createModels();
  models.setProvider(params.faux.provider);
  const registry = createRegistry();
  for (const ext of params.extensions) {
    registry.install(ext);
  }
  return Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      env: async (target) => new NodeExecutionEnv({ cwd: target.cwd ?? params.repoDir }),
      settings: {
        extensions: [...params.extensions],
      },
    },
    BACKGROUND_CONTEXT,
  );
}

describe("@harsi/workflows: subagents overhaul", () => {
  it("persists subagents to SQLite, marks stale running rows on restart, and preserves sequence IDs", async () => {
    const rootDir = await makeTempDir("harsi-sub-persist-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "repo");
    const dbPath = path.join(rootDir, "workflows.sqlite");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);

    const faux = fauxProvider({
      models: [{ id: "m1", name: "M1" }],
    });
    faux.setResponses([
      fauxAssistantMessage("first result"),
      fauxAssistantMessage("second result"),
    ]);

    const engine1 = createWorkflowsEngine({
      piHome,
      repoDir,
      journalDbPath: dbPath,
      defaultModel: { provider: faux.provider.id, modelId: "m1" },
    });
    const harness1 = await openTestHarness({
      repoDir,
      faux,
      extensions: [engine1.extension],
    });
    engine1.attachHarness(harness1);

    const runTool1 = getEngineTool(engine1, "subagents.run");
    const res1 = await runTool1.execute(
      { role: "scout", prompt: "Inspect repo" },
      makeFakeApi(1),
      BACKGROUND_CONTEXT,
    );
    const details1 = res1.details as { agentId: string };
    assert.equal(details1.agentId, "sub_1");

    const done1 = await engine1.waitForSubagent("sub_1");
    assert.equal(done1.status, "completed");
    assert.equal(done1.output, "first result");

    // Simulate a crashed running subagent left in SQLite before restart
    engine1.journal.upsertSubagent({
      agentId: "sub_5",
      role: "developer",
      prompt: "In-flight before crash",
      workspace: "inherit",
      depth: 1,
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    await engine1.close();
    await harness1.close(BACKGROUND_CONTEXT);

    // Reopen fresh WorkflowsEngine against the same SQLite journal
    const engine2 = createWorkflowsEngine({
      piHome,
      repoDir,
      journalDbPath: dbPath,
      defaultModel: { provider: faux.provider.id, modelId: "m1" },
    });
    const harness2 = await openTestHarness({
      repoDir,
      faux,
      extensions: [engine2.extension],
    });
    engine2.attachHarness(harness2);

    const hydrated1 = engine2.getSubagent("sub_1");
    assert.equal(hydrated1?.status, "completed");
    assert.equal(hydrated1?.output, "first result");

    const hydratedCrash = engine2.getSubagent("sub_5");
    assert.equal(hydratedCrash?.status, "failed");
    assert.match(hydratedCrash?.error ?? "", /restart/i);

    // Next spawned subagent should be sub_6 (no collision with sub_1..sub_5)
    const runTool2 = getEngineTool(engine2, "subagents.run");
    const res2 = await runTool2.execute(
      { role: "scout", prompt: "Follow-up" },
      makeFakeApi(1),
      BACKGROUND_CONTEXT,
    );
    assert.equal((res2.details as { agentId: string }).agentId, "sub_6");
    await engine2.waitForSubagent("sub_6");

    await engine2.close();
    await harness2.close(BACKGROUND_CONTEXT);
  });

  it("enforces maxConcurrentAgents and maxSubagentDepth limits", async () => {
    const rootDir = await makeTempDir("harsi-sub-limits-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "repo");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const faux = fauxProvider({
      models: [{ id: "m1", name: "M1" }],
    });
    faux.setResponses([
      async () => {
        await firstGate;
        return fauxAssistantMessage("slow done");
      },
      fauxAssistantMessage("never reached"),
    ]);

    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "m1" },
      maxConcurrentAgents: 1,
      maxSubagentDepth: 1,
    });
    const harness = await openTestHarness({
      repoDir,
      faux,
      extensions: [engine.extension],
    });
    engine.attachHarness(harness);

    const runTool = getEngineTool(engine, "subagents.run");
    const firstRes = await runTool.execute(
      { role: "scout", prompt: "Hold slot 1" },
      makeFakeApi(100),
      BACKGROUND_CONTEXT,
    );
    const firstRec = firstRes.details as { agentId: string; convId: string };
    assert.equal(firstRec.agentId, "sub_1");

    // Concurrency limit: 2nd concurrent subagent must be rejected
    await assert.rejects(
      () =>
        runTool.execute(
          { role: "scout", prompt: "Exceed concurrency" },
          makeFakeApi(100),
          BACKGROUND_CONTEXT,
        ),
      /Active subagent limit reached/i,
    );

    // Release first subagent so concurrency slot frees up
    releaseFirst();
    await engine.waitForSubagent("sub_1");

    // Depth limit: spawning from sub_1's convId would be depth 2 > maxSubagentDepth (1)
    await assert.rejects(
      () =>
        runTool.execute(
          { role: "scout", prompt: "Nested child" },
          makeFakeApi(Number(firstRec.convId)),
          BACKGROUND_CONTEXT,
        ),
      /nesting depth 2 exceeds maxSubagentDepth \(1\)/i,
    );

    await engine.close();
    await harness.close(BACKGROUND_CONTEXT);
  });

  it("propagates parentCeiling so read-only parent cannot escalate child to developer write tools", async () => {
    const rootDir = await makeTempDir("harsi-sub-ceiling-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "repo");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);

    const faux = fauxProvider({
      models: [{ id: "m1", name: "M1" }],
    });
    faux.setResponses([fauxAssistantMessage("clamped child done")]);

    const roles = createRolesResolver({
      piHome,
      repoDir,
      defaultRole: "scout",
    });
    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "m1" },
      roles,
    });
    const harness = await openTestHarness({
      repoDir,
      faux,
      extensions: [roles.extension, engine.extension],
    });
    engine.attachHarness(harness);

    const parentConv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: faux.provider.id, modelId: "m1" },
          cwd: repoDir,
        },
      },
      BACKGROUND_CONTEXT,
    );
    await roles.setActiveRole(parentConv.id, "scout");

    const runTool = getEngineTool(engine, "subagents.run");
    const childRes = await runTool.execute(
      { role: "developer", prompt: "Attempt escalation" },
      makeFakeApi(Number(parentConv.id)),
      BACKGROUND_CONTEXT,
    );
    const childRec = await engine.waitForSubagent(
      (childRes.details as { agentId: string }).agentId,
    );
    assert.equal(childRec.status, "completed");

    const childRole = await roles.getActiveRole(childRec.convId!);
    assert.ok(!childRole.allowedTools.includes("write"));
    assert.ok(!childRole.allowedTools.includes("edit"));
    assert.ok(!childRole.allowedTools.includes("bash"));

    await engine.close();
    await harness.close(BACKGROUND_CONTEXT);
  });

  it("supports subagents.wait (mode='any', mode='all', timeoutMs) and structured schema output", async () => {
    const rootDir = await makeTempDir("harsi-sub-wait-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "repo");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    let slowStarted!: () => void;
    const slowStartedPromise = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });

    const faux = fauxProvider({
      models: [
        { id: "m1", name: "M1" },
        { id: "m-fast", name: "M Fast" },
      ],
    });
    faux.setResponses([
      async () => {
        slowStarted();
        await slowGate;
        return fauxAssistantMessage("slow finished");
      },
      fauxAssistantMessage(
        [fauxToolCall("workflow_result", { summary: "ok", score: 95 })],
        { stopReason: "toolUse" },
      ),
    ]);

    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "m1" },
    });
    const harness = await openTestHarness({
      repoDir,
      faux,
      extensions: [engine.extension],
    });
    engine.attachHarness(harness);

    const runTool = getEngineTool(engine, "subagents.run");
    const waitTool = getEngineTool(engine, "subagents.wait");

    // sub_1 is slow; wait until it enters the faux provider before spawning sub_2
    await runTool.execute(
      { role: "scout", prompt: "Slow task" },
      makeFakeApi(1),
      BACKGROUND_CONTEXT,
    );
    await slowStartedPromise;

    // sub_2 is fast with custom model + structured schema
    await runTool.execute(
      {
        role: "scout",
        prompt: "Produce structured summary",
        model: `${faux.provider.id}/m-fast`,
        thinkingLevel: "low",
        maxTurns: 4,
        schema: {
          type: "object",
          properties: {
            summary: { type: "string" },
            score: { type: "number" },
          },
          required: ["summary", "score"],
        },
      },
      makeFakeApi(1),
      BACKGROUND_CONTEXT,
    );

    // Wait for ANY: sub_2 finishes quickly while sub_1 is still pending
    const anyRes = (
      await waitTool.execute(
        { agentIds: ["sub_1", "sub_2"], mode: "any" },
        makeFakeApi(1),
        BACKGROUND_CONTEXT,
      )
    ).details as {
      timedOut: boolean;
      completed: string[];
      pending: string[];
      results: Record<string, { model?: string; structuredOutput?: unknown }>;
    };
    assert.equal(anyRes.timedOut, false);
    assert.ok(anyRes.completed.includes("sub_2"));
    assert.deepEqual(anyRes.results.sub_2?.structuredOutput, {
      summary: "ok",
      score: 95,
    });
    assert.equal(anyRes.results.sub_2?.model, `${faux.provider.id}/m-fast`);

    // Wait for ALL with short timeout while sub_1 is still blocked
    const timedOutRes = (
      await waitTool.execute(
        { agentIds: ["sub_1", "sub_2"], mode: "all", timeoutMs: 30 },
        makeFakeApi(1),
        BACKGROUND_CONTEXT,
      )
    ).details as { timedOut: boolean; pending: string[] };
    assert.equal(timedOutRes.timedOut, true);
    assert.deepEqual(timedOutRes.pending, ["sub_1"]);

    // Release slow subagent and wait for ALL
    releaseSlow();
    const allRes = (
      await waitTool.execute(
        { agentIds: ["sub_1", "sub_2"], mode: "all" },
        makeFakeApi(1),
        BACKGROUND_CONTEXT,
      )
    ).details as { timedOut: boolean; completed: string[]; pending: string[] };
    assert.equal(allRes.timedOut, false);
    assert.deepEqual(allRes.pending, []);
    assert.equal(allRes.completed.length, 2);

    await engine.close();
    await harness.close(BACKGROUND_CONTEXT);
  });

  it("supports branch worktree subagents.diff and subagents.cleanup, plus steer & clean retry", async () => {
    const rootDir = await makeTempDir("harsi-sub-git-");
    const piHome = path.join(rootDir, "pi-home");
    const repoDir = path.join(rootDir, "repo");
    await mkdir(repoDir, { recursive: true });
    await bootstrapHarsiHome(piHome);

    // Initialize a real git repo for branch worktree testing
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    await writeFile(path.join(repoDir, "README.md"), "# Base\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoDir });

    const faux = fauxProvider({
      models: [{ id: "m1", name: "M1" }],
    });
    faux.setResponses([
      fauxAssistantMessage("initial run complete"),
      fauxAssistantMessage("steered reply"),
      fauxAssistantMessage("fresh retry reply"),
    ]);

    const engine = createWorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "m1" },
    });
    const harness = await openTestHarness({
      repoDir,
      faux,
      extensions: [engine.extension],
    });
    engine.attachHarness(harness);

    const runTool = getEngineTool(engine, "subagents.run");
    const diffTool = getEngineTool(engine, "subagents.diff");
    const cleanupTool = getEngineTool(engine, "subagents.cleanup");
    const steerTool = getEngineTool(engine, "subagents.steer");
    const retryTool = getEngineTool(engine, "subagents.retry");

    await runTool.execute(
      { role: "developer", prompt: "Work in branch", workspace: "branch" },
      makeFakeApi(1),
      BACKGROUND_CONTEXT,
    );
    const done1 = await engine.waitForSubagent("sub_1");
    assert.equal(done1.status, "completed");
    assert.ok(done1.worktreePath && existsSync(done1.worktreePath));
    assert.ok(done1.branch?.includes("sub_1"));

    // Modify a tracked file inside the isolated worktree
    await writeFile(path.join(done1.worktreePath!, "README.md"), "# Modified\n", "utf8");

    const diffRes = (
      await diffTool.execute({ agentId: "sub_1" }, makeFakeApi(1), BACKGROUND_CONTEXT)
    ).details as { changedFiles: string[]; diff: string; branch?: string };
    assert.ok(diffRes.changedFiles.includes("README.md"));
    assert.match(diffRes.diff, /\+.*# Modified/);
    assert.equal(diffRes.branch, done1.branch);

    // Steer sub_1 and verify updated output
    await steerTool.execute(
      { agentId: "sub_1", message: "Double check" },
      makeFakeApi(1),
      BACKGROUND_CONTEXT,
    );
    const afterSteer = await engine.waitForSubagent("sub_1");
    assert.equal(afterSteer.status, "completed");
    assert.equal(afterSteer.output, "steered reply");

    // Cleanup worktree and verify directory is gone
    const oldWtPath = done1.worktreePath!;
    const cleanRes = (
      await cleanupTool.execute({ agentId: "sub_1" }, makeFakeApi(1), BACKGROUND_CONTEXT)
    ).details as { cleaned: boolean };
    assert.equal(cleanRes.cleaned, true);
    assert.equal(existsSync(oldWtPath), false);

    // Retry sub_1 and verify it creates a brand-new conversation ID
    const prevConvId = afterSteer.convId;
    await retryTool.execute({ agentId: "sub_1" }, makeFakeApi(1), BACKGROUND_CONTEXT);
    const afterRetry = await engine.waitForSubagent("sub_1");
    assert.equal(afterRetry.status, "completed");
    assert.equal(afterRetry.output, "fresh retry reply");
    assert.notEqual(afterRetry.convId, prevConvId);

    await engine.close();
    await harness.close(BACKGROUND_CONTEXT);
  });

  it("exposes WorkflowJournal subagent CRUD cleanly", () => {
    const journal = new WorkflowJournal(":memory:");
    const now = Date.now();
    journal.upsertSubagent({
      agentId: "sub_1",
      parentConvId: "42",
      convId: "43",
      role: "scout",
      model: "openai/gpt-5.4",
      prompt: "hello",
      workspace: "inherit",
      depth: 1,
      status: "completed",
      output: "world",
      structuredOutput: { ok: true },
      costUsd: 0.01,
      tokensUsed: 250,
      createdAt: now,
      updatedAt: now,
    });
    const loaded = journal.getSubagent("sub_1");
    assert.equal(loaded?.agentId, "sub_1");
    assert.equal(loaded?.parentConvId, "42");
    assert.deepEqual(loaded?.structuredOutput, { ok: true });
    assert.equal(journal.listSubagents().length, 1);
    journal.close();
  });
});
