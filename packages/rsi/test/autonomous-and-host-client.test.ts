import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKGROUND_CONTEXT,
  bootstrapHarsiHome,
  createModels,
  createRegistry,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  GoalDoc,
  NodeExecutionEnv,
  openSqliteHarness,
  pinTier3Digests,
} from "@harsi/core";
import { createReplExtension } from "@harsi/repl";
import { createRolesResolver } from "@harsi/roles";
import { WorkflowsEngine } from "@harsi/workflows";
import {
  CanaryMonitor,
  computeWorkspaceTreeHash,
  createContinualRsiExtension,
  createHarsiHostClient,
  evaluateGuardedGate,
  GateResultCache,
  HeartbeatScheduler,
  parseAutonomousSlashCommand,
  runAutonomousLoop,
  SimStore,
} from "@harsi/rsi";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "harsi-test@example.com"], {
    cwd: dir,
  });
  await execFileAsync("git", ["config", "user.name", "Harsi Test"], {
    cwd: dir,
  });
  await writeFile(path.join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Bounded Autonomous Mode (/goal, /heartbeat, /autonomous --gate)", () => {
  it("parses slash commands, guards --gate commands, caches by git write-tree hash, and enforces bounds & rsiPaused", async () => {
    const piHome = await makeTempDir("harsi-auto-home-");
    const repoDir = await makeTempDir("harsi-auto-repo-");
    const bootstrap = await bootstrapHarsiHome(piHome);
    await initGitRepo(repoDir);

    expect(parseAutonomousSlashCommand("/goal Ship phase 5")).toEqual({
      kind: "goal_set",
      goal: "Ship phase 5",
    });
    expect(
      parseAutonomousSlashCommand("/heartbeat start --interval 5000 --max-ticks 3"),
    ).toEqual({
      kind: "heartbeat_start",
      intervalMs: 5000,
      maxTicks: 3,
    });
    expect(
      parseAutonomousSlashCommand(
        '/autonomous --gate "node -e \'process.exit(0)\'" --max-iterations 4',
      ),
    ).toEqual({
      kind: "autonomous_run",
      gateCommand: "node -e 'process.exit(0)'",
      maxIterations: 4,
    });

    // Guard blocks dangerous gate command
    const cache = new GateResultCache();
    const blockedGate = await evaluateGuardedGate({
      piHome,
      workspaceDir: repoDir,
      gateCommand: `cat ${path.join(piHome, "credentials", "auth.json")}`,
      cache,
    });
    expect(blockedGate.blocked).toBe(true);

    // Gate command runs once on unchanged git write-tree and hits cache on second eval
    const h1 = await computeWorkspaceTreeHash(repoDir);
    const runGateCmd = 'node -e "process.exit(0)"';

    const g1 = await evaluateGuardedGate({
      piHome,
      workspaceDir: repoDir,
      gateCommand: runGateCmd,
      cache,
    });
    expect(g1.blocked).toBe(false);
    if (!g1.blocked) {
      expect(g1.result.passed).toBe(true);
      expect(g1.result.cacheHit).toBe(false);
      expect(g1.result.treeHash).toBe(h1);
    }

    const g2 = await evaluateGuardedGate({
      piHome,
      workspaceDir: repoDir,
      gateCommand: runGateCmd,
      cache,
    });
    expect(g2.blocked).toBe(false);
    if (!g2.blocked) {
      expect(g2.result.cacheHit).toBe(true);
      expect(g2.result.treeHash).toBe(h1);
    }

    // Mutate workspace file -> treeHash changes -> cache miss -> re-runs
    await writeFile(path.join(repoDir, "index.ts"), "export const v = 2;\n", "utf8");
    const h2 = await computeWorkspaceTreeHash(repoDir);
    expect(h2).not.toBe(h1);
    const g3 = await evaluateGuardedGate({
      piHome,
      workspaceDir: repoDir,
      gateCommand: runGateCmd,
      cache,
    });
    expect(g3.blocked).toBe(false);
    if (!g3.blocked) {
      expect(g3.result.cacheHit).toBe(false);
      expect(g3.result.treeHash).toBe(h2);
    }

    // Autonomous loop stops at maxIterations when gate fails, and stops when rsiPaused=true
    let paused = false;
    let iterCalls = 0;
    const maxIterResult = await runAutonomousLoop({
      piHome,
      workspaceDir: repoDir,
      goal: "Pass failing gate",
      gateCommand: 'node -e "process.exit(1)"',
      maxIterations: 2,
      isPaused: () => paused,
      onIteration: async () => {
        iterCalls += 1;
        return { done: false };
      },
    });
    expect(maxIterResult.stopReason).toBe("max_iterations");
    expect(maxIterResult.iterationsExecuted).toBe(2);
    expect(iterCalls).toBe(2);
    // Workspace tree stayed unchanged across 2 iterations (pre/post checks) => 1 miss + 3 hits
    expect(maxIterResult.cacheMisses).toBe(1);
    expect(maxIterResult.cacheHits).toBe(3);

    paused = true;
    const pausedResult = await runAutonomousLoop({
      piHome,
      workspaceDir: repoDir,
      goal: "Paused test",
      gateCommand: 'node -e "process.exit(0)"',
      maxIterations: 5,
      isPaused: () => paused,
      onIteration: async () => ({ done: false }),
    });
    expect(pausedResult.stopReason).toBe("rsi_paused");
    expect(pausedResult.iterationsExecuted).toBe(0);

    // HeartbeatScheduler respects maxTicks and triggerOnce
    let ticks = 0;
    const scheduler = new HeartbeatScheduler({
      maxTicks: 2,
      intervalMs: 1000,
      isPaused: () => false,
      onTick: async () => {
        ticks += 1;
      },
    });
    expect(await scheduler.triggerOnce()).toBe(true);
    expect(await scheduler.triggerOnce()).toBe(false);
    expect(await scheduler.triggerOnce()).toBe(false);
    expect(ticks).toBe(2);
    expect(scheduler.getTickCount()).toBe(2);
  });

  it("computeWorkspaceTreeHash avoids racy-clean .git/index stat-cache bugs on same-length immediate edits", async () => {
    const repoDir = await makeTempDir("harsi-tree-hash-race-");
    await initGitRepo(repoDir);

    const h1 = await computeWorkspaceTreeHash(repoDir);
    // Same-length replacement immediately after git commit (within same second)
    await writeFile(path.join(repoDir, "index.ts"), "export const v = 2;\n", "utf8");
    const h2 = await computeWorkspaceTreeHash(repoDir);
    expect(h2).not.toBe(h1);

    // Repeated calls on unchanged modified tree remain deterministic
    const h2Again = await computeWorkspaceTreeHash(repoDir);
    expect(h2Again).toBe(h2);

    // Another immediate same-length edit changes hash again
    await writeFile(path.join(repoDir, "index.ts"), "export const v = 3;\n", "utf8");
    const h3 = await computeWorkspaceTreeHash(repoDir);
    expect(h3).not.toBe(h2);
    expect(h3).not.toBe(h1);
  });
});

describe("createHarsiHostClient() Section 10 Contract", () => {
  it("implements all 19 HarsiHostClient methods and Watch handles against real Pi Durable harness", async () => {
    const piHome = await makeTempDir("harsi-hc-home-");
    const repoDir = await makeTempDir("harsi-hc-repo-");
    const bootstrap = await bootstrapHarsiHome(piHome);
    await initGitRepo(repoDir);
    const pin = await pinTier3Digests(path.join(piHome, "harness"));

    const faux = fauxProvider({
      models: [
        { id: "faux-sonnet", name: "Faux Sonnet" },
        { id: "faux-haiku", name: "Faux Haiku" },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxText("Host client response 1")]),
    ]);

    const workflows = new WorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "faux-sonnet" },
    });
    const rolesResolver = createRolesResolver({ piHome, repoDir });
    const simStore = new SimStore(piHome);
    const canary = new CanaryMonitor({
      piHome,
      simStore,
      tier3Pin: pin,
    });
    const rsiExt = createContinualRsiExtension({
      piHome,
      workspaceDir: repoDir,
      simStore,
      canary,
      role: "developer",
    });
    const repl = createReplExtension({
      piHome,
      workspaceDir: repoDir,
      namespaceHandlers: rsiExt.namespaceHandlers,
    });

    const registry = createRegistry();
    registry.install(rolesResolver.extension);
    registry.install(repl.extension);
    registry.install(rsiExt.extension);
    registry.install(workflows.extension);

    const { harness } = await openSqliteHarness(
      path.join(piHome, "host-client.sqlite"),
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? repoDir }),
        settings: {
          extensions: [
            rolesResolver.extension,
            repl.extension,
            rsiExt.extension,
            workflows.extension,
          ],
        },
      },
      BACKGROUND_CONTEXT,
    );
    workflows.attachHarness(harness);

    try {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await root.configure(
        {
          model: { provider: faux.provider.id, modelId: "faux-sonnet" },
          cwd: repoDir,
        },
        BACKGROUND_CONTEXT,
      );

      let oauthInvoked: string | null = null;
      const client = createHarsiHostClient({
        piHome,
        workspaceDir: repoDir,
        harness,
        roles: rolesResolver,
        workflows,
        simStore,
        canary,
        activeConversationId: root.id,
        onOAuthLogin: async (providerId) => {
          oauthInvoked = providerId;
        },
      });

      // 1-3: Watchers
      const statusWatch = client.watchStatus(() => undefined);
      expect(statusWatch.value.rsiPaused).toBe(false);
      expect(statusWatch.value.harnessSha).toBe(
        bootstrap.seedCommitSha.slice(0, 7),
      );
      await statusWatch.stop();

      const graphWatch = client.watchTaskGraph(() => undefined);
      expect(Array.isArray(graphWatch.value.nodes)).toBe(true);
      await graphWatch.stop();

      const convWatch = client.watchConversation(root.id, () => undefined);
      expect(convWatch.value.conversationId).toBe(root.id);
      await convWatch.stop();

      // 4-6: submitPrompt, switchModel, switchRole
      await client.submitPrompt("Hello host client");
      await harness.waitForIdle(BACKGROUND_CONTEXT);

      await client.switchModel(`${faux.provider.id}/faux-haiku`);
      const agentAfterModel = await root.agent(BACKGROUND_CONTEXT);
      expect(agentAfterModel.model?.modelId).toBe("faux-haiku");

      await client.switchRole("scout");
      const activeRole = await rolesResolver.getActiveRole(root.id);
      expect(activeRole.name).toBe("scout");

      // 7: previewContext
      const preview = await client.previewContext(root.id);
      expect(preview.sections.length).toBeGreaterThanOrEqual(5);

      // 8-9: getAutocompleteIndex, manageCustomProviders, manageSkills
      const idx = await client.getAutocompleteIndex();
      expect(idx.roles).toContain("developer");
      expect(idx.commands).toContain("/autonomous");

      await client.manageCustomProviders({
        action: "upsert",
        slug: "local-test",
        payload: {
          name: "Local Test",
          baseUrl: "http://127.0.0.1:11434/v1",
          protocol: "openai-completions",
          models: [{ id: "qwen2.5" }],
        },
      });
      const listedProviders = (await client.manageCustomProviders({
        action: "list",
      })) as { providers: string[] };
      expect(listedProviders.providers).toContain("local-test");

      await client.manageSkills({
        action: "install",
        slug: "verify-build",
        source: "Run npm run build && npm run typecheck",
      });
      const skillsList = (await client.manageSkills({
        action: "list",
      })) as { skills: Array<{ slug: string }> };
      expect(skillsList.skills.some((s) => s.slug === "verify-build")).toBe(true);

      // 10-12: setRsiPaused, getHarnessDiff, listSimRecords
      await client.setRsiPaused(true);
      const statusAfterPause = client.watchStatus(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(statusAfterPause.value.rsiPaused).toBe(true);
      await statusAfterPause.stop();
      await client.setRsiPaused(false);

      await simStore.append({
        rootCauseId: "rc-hc",
        summary: "Test SIM record",
        outcome: "promoted",
        tier: 1,
        mode: "sequential",
        rationale: "Test",
        predictedOutcome: "Pass",
        observedOutcome: "Pass",
        scoreDelta: 0.25,
        changedFiles: ["prompts/notes.md"],
        provenance: { authorRole: "optimizer", timestamp: Date.now() },
      });
      const simList = await client.listSimRecords("rc-hc");
      expect(simList).toHaveLength(1);

      const diff = await client.getHarnessDiff();
      expect(typeof diff).toBe("string");

      // 13: GoalDoc update via /goal prompt
      await client.submitPrompt("/goal Keep tests green");
      const goalSnap = await harness.snapshot(
        GoalDoc,
        root.id,
        BACKGROUND_CONTEXT,
      );
      expect(goalSnap?.activeGoal).toBe("Keep tests green");

      // 14: runOAuthLogin
      await client.runOAuthLogin("anthropic");
      expect(oauthInvoked).toBe("anthropic");

      // 15: undoLastHarnessEdit(false) reverts without logging to SIM; undoLastHarnessEdit(true) reverts and logs to SIM
      const harnessDir = path.join(piHome, "harness");
      const notePath = path.join(harnessDir, "prompt", "notes.md");
      await writeFile(notePath, "First harness edit\n", "utf8");
      await execFileAsync("git", ["add", "prompt/notes.md"], { cwd: harnessDir });
      await execFileAsync("git", ["commit", "-m", "feat: first harness edit"], {
        cwd: harnessDir,
      });

      const simCountBeforeFalse = (await simStore.listRecords()).length;
      await client.undoLastHarnessEdit(false);
      expect(existsSync(notePath)).toBe(false);
      const { stdout: revertSubject1 } = await execFileAsync(
        "git",
        ["log", "-1", "--pretty=%s"],
        { cwd: harnessDir },
      );
      expect(revertSubject1.trim()).toContain("Revert");
      expect((await simStore.listRecords()).length).toBe(simCountBeforeFalse);

      await writeFile(notePath, "Second harness edit\n", "utf8");
      await execFileAsync("git", ["add", "prompt/notes.md"], { cwd: harnessDir });
      await execFileAsync("git", ["commit", "-m", "feat: second harness edit"], {
        cwd: harnessDir,
      });
      const { stdout: secondShaOut } = await execFileAsync(
        "git",
        ["rev-parse", "HEAD"],
        { cwd: harnessDir },
      );
      const secondSha = secondShaOut.trim();

      await client.undoLastHarnessEdit(true);
      expect(existsSync(notePath)).toBe(false);

      const simLogRaw = await readFile(
        path.join(harnessDir, "sim", "sim-log.jsonl"),
        "utf8",
      );
      const simLines = simLogRaw
        .trim()
        .split("\n")
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as { outcome: string; reason?: string; revertedCommitSha?: string });
      expect(
        simLines.some(
          (rec) =>
            rec.outcome === "reverted" &&
            rec.reason === "MANUAL_UNDO" &&
            rec.revertedCommitSha === secondSha,
        ),
      ).toBe(true);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      await workflows.close();
    }
  });

  it("reports per-turn live contextTokens instead of cumulative harness usage and resets on new session", async () => {
    const piHome = await makeTempDir("harsi-ctx-home-");
    const repoDir = await makeTempDir("harsi-ctx-repo-");
    await bootstrapHarsiHome(piHome);
    await initGitRepo(repoDir);
    const pin = await pinTier3Digests(path.join(piHome, "harness"));

    const faux = fauxProvider({
      models: [{ id: "faux-sonnet", name: "Faux Sonnet" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    // Three turns with substantial text so cumulative harness usage >> single-turn context
    const longReply = "alpha beta gamma delta ".repeat(200);
    faux.setResponses([
      fauxAssistantMessage([fauxText(`Turn 1: ${longReply}`)]),
      fauxAssistantMessage([fauxText(`Turn 2: ${longReply}`)]),
      fauxAssistantMessage([fauxText(`Turn 3: ${longReply}`)]),
    ]);

    const rolesResolver = createRolesResolver({ piHome, repoDir });
    const simStore = new SimStore(piHome);
    const canary = new CanaryMonitor({ piHome, simStore, tier3Pin: pin });
    const registry = createRegistry();
    registry.install(rolesResolver.extension);

    const { harness, storage } = await openSqliteHarness(
      path.join(piHome, "ctx-tokens.sqlite"),
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? repoDir }),
        settings: { extensions: [rolesResolver.extension] },
      },
      BACKGROUND_CONTEXT,
    );

    try {
      const root = await harness.root(BACKGROUND_CONTEXT);
      await root.configure(
        {
          model: { provider: faux.provider.id, modelId: "faux-sonnet" },
          cwd: repoDir,
        },
        BACKGROUND_CONTEXT,
      );

      const client = createHarsiHostClient({
        piHome,
        workspaceDir: repoDir,
        harness,
        roles: rolesResolver,
        simStore,
        canary,
        activeConversationId: root.id,
      });

      let latestSnap: { contextTokens: number } = { contextTokens: 0 };
      const statusWatch = client.watchStatus((s) => {
        latestSnap = s;
      });
      latestSnap = statusWatch.value;
      const convWatch = client.watchConversation(root.id, () => undefined);

      try {
        await client.submitPrompt("First");
        await harness.waitForIdle(BACKGROUND_CONTEXT);
        await client.submitPrompt("Second");
        await harness.waitForIdle(BACKGROUND_CONTEXT);
        await client.submitPrompt("Third");
        await harness.waitForIdle(BACKGROUND_CONTEXT);

        // Give the conversation & status watchers a tick to flush
        await new Promise((resolve) => setTimeout(resolve, 60));

        // Trigger a fresh status emission via switchRole to inspect buildStatusSnapshot
        await client.switchRole("developer");
        const cumulativeUsage = await harness.usage(BACKGROUND_CONTEXT);
        const cumulativeTokens = Object.values(cumulativeUsage.models).reduce(
          (sum, item) => sum + (item.totalTokens ?? (item.input ?? 0) + (item.output ?? 0)),
          0,
        );
        expect(cumulativeTokens).toBeGreaterThan(0);
        // Single-turn context must be strictly less than 3-turn cumulative usage
        expect(latestSnap.contextTokens).toBeGreaterThan(0);
        expect(latestSnap.contextTokens).toBeLessThan(cumulativeTokens);

        // Starting a fresh session resets contextTokens to the system prompt baseline (not cumulative)
        const created = await client.createNewSession!();
        const freshPreview = await client.previewContext(created.conversationId);
        expect(latestSnap.contextTokens).toBe(freshPreview.totalTokens);
        expect(latestSnap.contextTokens).toBeLessThan(cumulativeTokens);
      } finally {
        await convWatch.stop();
        await statusWatch.stop();
      }
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      await storage.close(BACKGROUND_CONTEXT);
    }
  });
});
