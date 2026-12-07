import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  fauxToolCall,
  NodeExecutionEnv,
  openSqliteHarness,
  pinTier3Digests,
  RsiFrictionDoc,
  RsiSessionHarnessDoc,
  verifyTier3Digests,
} from "@harsi/core";
import { createReplExtension } from "@harsi/repl";
import { WorkflowsEngine } from "@harsi/workflows";
import {
  type CanaryEvent,
  CanaryMonitor,
  createContinualRsiExtension,
  createRsiOptimizeWorkflow,
  type RsiOptimizeResult,
  type RsiProposal,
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
  await writeFile(path.join(dir, "main.ts"), "export const ok = true;\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: dir });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("E2E RSI Lifecycle (Section 11 with scripted fauxProvider)", () => {
  it("runs 3 errors -> refine.run() -> rsiOptimize (Tier-1 auto-commit + Tier-2 checkpoint approval) -> single-session canary_warning -> multi-session git revert + SIM reverted log", async () => {
    const piHome = await makeTempDir("harsi-e2e-home-");
    const repoDir = await makeTempDir("harsi-e2e-repo-");
    await initGitRepo(repoDir);
    await bootstrapHarsiHome(piHome);
    const harnessDir = path.join(piHome, "harness");
    const pin = await pinTier3Digests(harnessDir);

    const simStore = new SimStore(piHome);
    const faux = fauxProvider({
      models: [{ id: "faux-e2e", name: "Faux E2E" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const workflows = new WorkflowsEngine({
      piHome,
      repoDir,
      defaultModel: { provider: faux.provider.id, modelId: "faux-e2e" },
    });

    const events: CanaryEvent[] = [];
    const canary = new CanaryMonitor({
      piHome,
      simStore,
      tier3Pin: pin,
      windowTurns: 20,
      minTurns: 15,
      minSessions: 2,
      errorSpikeThreshold: 0.15,
      targetedCorrectionThreshold: 3,
      onEvent: (evt) => events.push(evt),
    });

    const thresholdTriggers: Array<{
      readonly conversationId: number;
      readonly eventCount: number;
    }> = [];
    const rsiExt = createContinualRsiExtension({
      piHome,
      workspaceDir: repoDir,
      simStore,
      canary,
      role: "developer",
      frictionThreshold: 3,
      onFrictionThreshold: ({ conversationId, events: batch }) => {
        thresholdTriggers.push({ conversationId, eventCount: batch.length });
      },
    });

    const repl = createReplExtension({
      piHome,
      workspaceDir: repoDir,
      namespaceHandlers: rsiExt.namespaceHandlers,
    });

    const registry = createRegistry();
    registry.install(repl.extension);
    registry.install(rsiExt.extension);
    registry.install(workflows.extension);

    const { harness } = await openSqliteHarness(
      path.join(piHome, "e2e-rsi.sqlite"),
      {
        models,
        registry,
        env: async (target) =>
          new NodeExecutionEnv({ cwd: target.cwd ?? repoDir }),
        settings: {
          extensions: [repl.extension, rsiExt.extension, workflows.extension],
        },
      },
      BACKGROUND_CONTEXT,
    );
    workflows.attachHarness(harness);

    try {
      const conv = await harness.root(BACKGROUND_CONTEXT);
      await conv.configure(
        {
          model: { provider: faux.provider.id, modelId: "faux-e2e" },
          modelTools: [repl.replExecTool, ...rsiExt.tools],
          cwd: repoDir,
        },
        BACKGROUND_CONTEXT,
      );

      // Step 1: 3 failing tool calls + refine.run() in a real conversation
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("repl_exec", {
              code: 'raise RuntimeError("failure-1")',
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("repl_exec", {
              code: 'raise RuntimeError("failure-2")',
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("repl_exec", {
              code: 'raise RuntimeError("failure-3")',
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("refine.run", {
              observation:
                "Validate preconditions before calling runtime helpers",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([
          fauxText("Completed error reproduction and fast-loop refine.run."),
        ]),
      ]);

      await conv.submit(
        {
          type: "input",
          content: [{ type: "text", text: "Run task and refine on errors" }],
        },
        BACKGROUND_CONTEXT,
      );
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await harness.waitForIdle(BACKGROUND_CONTEXT);

      const friction = await harness.snapshot(
        RsiFrictionDoc,
        conv.id,
        BACKGROUND_CONTEXT,
      );
      expect(friction?.events.length).toBeGreaterThanOrEqual(3);
      expect(thresholdTriggers).toHaveLength(1);
      expect(thresholdTriggers[0]).toEqual({
        conversationId: Number(conv.id),
        eventCount: 1,
      });

      const sessionHarness = await harness.snapshot(
        RsiSessionHarnessDoc,
        conv.id,
        BACKGROUND_CONTEXT,
      );
      expect(sessionHarness?.tier1OverlayNotes).toHaveLength(1);
      expect(sessionHarness?.tier1OverlayNotes[0]).toContain(
        "Validate preconditions",
      );

      // Capture pre-failure entryId for conversation.fork() inside rsiOptimize probe
      const entries = await conv.entries(
        { order: "ascending" },
        20,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const preFailureEntryId = String(entries.items[0]!.id);

      // Step 2: Run rsiOptimize Tier-1 in isolated worktree + forked conversation -> auto-commit
      rsiExt.registerWorkflows(workflows, {
        tier3ExpectedPin: pin,
        harness,
        baseline: { gatePass: 0.5, replErrorRate: 0.5, turns: 8, cost: 1.0 },
        proposer: (diag): RsiProposal => ({
          id: "cand-e2e-t1",
          rootCauseId: diag.rootCauseId,
          summary: "Add runtime precondition checklist to prompt/notes.md",
          rationale: "3 REPL failures showed missing precondition checks",
          predictedOutcome: "Zero REPL precondition errors",
          targetPath: "prompt/notes.md",
          action: "add",
          targetNamespaces: ["repl"],
          content: "Check preconditions before calling runtime helpers.\n",
        }),
        evaluator: ({ workspaceProbeDir, forkedConvId }) => {
          expect(workspaceProbeDir).toContain(".pi/worktrees");
          expect(forkedConvId).toBeDefined();
          return {
            candidate: {
              gatePass: 1.0,
              replErrorRate: 0.0,
              turns: 5,
              cost: 0.5,
            },
            regressionPassed: 1,
            regressionTotal: 1,
            observedOutcome: "All preconditions passed in forked probe",
            forkedConvId,
          };
        },
      });

      const t1Out = await workflows.executeDirect<RsiOptimizeResult>({
        runId: "run-e2e-t1",
        workflowName: "rsiOptimize",
        input: {
          piHome,
          workspaceDir: repoDir,
          rootCauseId: "rc-e2e-tier1",
          sourceConvId: String(conv.id),
          preFailureEntryId,
          mode: "sequential",
          candidateCount: 1,
        },
      });
      expect(t1Out.status).toBe("promoted");
      expect(t1Out.tier).toBe(1);
      expect(t1Out.commitSha).toBeTruthy();

      // Step 3: Run rsiOptimize Tier-2 via durable startWorkflow -> parks at checkpoint -> approve -> commits
      workflows.defineWorkflowFunction({
        name: "rsiOptimizeTier2",
        execute: createRsiOptimizeWorkflow({
          piHome,
          workspaceDir: repoDir,
          tier3ExpectedPin: pin,
          simStore,
          canary,
          baseline: { gatePass: 0.5, replErrorRate: 0.4, turns: 10, cost: 1.0 },
          proposer: (diag): RsiProposal => ({
            id: "cand-e2e-t2",
            rootCauseId: diag.rootCauseId,
            summary: "Add verification requirement to roles/developer.md",
            rationale: "Developer role should mandate precondition checks",
            predictedOutcome: "Higher gate pass rate",
            targetPath: "roles/developer.md",
            action: "modify",
            targetNamespaces: ["harness"],
            content:
              "---\nname: developer\ndescription: Developer role\n---\nVerify all preconditions and tests.\n",
          }),
          evaluator: () => ({
            candidate: { gatePass: 1.0, replErrorRate: 0.0, turns: 6, cost: 0.6 },
            regressionPassed: 1,
            regressionTotal: 1,
            observedOutcome: "Improved role instructions",
          }),
        }).execute,
      });

      const t2Handle = await workflows.startWorkflow(
        {
          runId: "run-e2e-t2",
          workflowName: "rsiOptimizeTier2",
          wakeParent: false,
          input: {
            piHome,
            workspaceDir: repoDir,
            rootCauseId: "rc-e2e-tier2",
            mode: "sequential",
            candidateCount: 1,
          },
        },
        BACKGROUND_CONTEXT,
      );
      await waitUntil(
        () => workflows.journal.getRun(t2Handle.run_id)?.status === "parked",
      );

      await workflows.resolveCheckpoint(
        t2Handle.run_id,
        "approve-tier2-edit",
        {
          decision: "approve",
          reason: "Approve Tier-2 role refinement",
        },
        BACKGROUND_CONTEXT,
      );
      const completed = await workflows.waitForRun(t2Handle.run_id);
      expect(completed.status).toBe("completed");
      const t2Out = completed.result as unknown as RsiOptimizeResult;
      expect(t2Out.status).toBe("promoted");
      expect(t2Out.tier).toBe(2);
      expect(t2Out.commitSha).toBeTruthy();

      // Step 4: Single-session canary warning (no revert)
      for (let i = 0; i < 15; i += 1) {
        await canary.recordTurn({
          sessionId: "e2e-sess-A",
          namespace: "harness",
          replCallCount: 1,
          replErrorCount: i < 5 ? 1 : 0,
          targetedCorrection: i >= 12,
          correctionNamespace: i >= 12 ? "harness" : undefined,
        });
      }
      expect(events.filter((e) => e.kind === "canary_warning")).toHaveLength(1);
      expect(events.filter((e) => e.kind === "canary_reverted")).toHaveLength(0);

      // Step 5: Second session breaches -> automatic git revert + SIM "reverted" + Tier-3 intact
      for (let i = 0; i < 15; i += 1) {
        await canary.recordTurn({
          sessionId: "e2e-sess-B",
          namespace: "harness",
          replCallCount: 1,
          replErrorCount: i < 5 ? 1 : 0,
          targetedCorrection: i < 3,
          correctionNamespace: i < 3 ? "harness" : undefined,
        });
      }
      const revertEvts = events.filter((e) => e.kind === "canary_reverted");
      expect(revertEvts).toHaveLength(1);
      expect(revertEvts[0]!.commitSha).toBe(t2Out.commitSha);

      await expect(verifyTier3Digests(pin, harnessDir)).resolves.toBeUndefined();

      const simRecords = await simStore.listRecords();
      expect(simRecords.some((r) => r.outcome === "promoted")).toBe(true);
      expect(
        simRecords.some(
          (r) =>
            r.outcome === "reverted" && r.revertedCommitSha === t2Out.commitSha,
        ),
      ).toBe(true);

      expect(existsSync(path.join(harnessDir, "roles", "developer.md"))).toBe(
        false,
      );
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      await workflows.close();
    }
  }, 30_000);
});
